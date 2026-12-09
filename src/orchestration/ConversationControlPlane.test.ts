import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { InboundMessage } from '../types/index.js';
import { ActiveConversationStateLoader } from './ActiveConversationStateLoader.js';
import { ConversationControlPlane, buildSemanticEventMetadata } from './ConversationControlPlane.js';
import { ContextBuilder } from './ContextBuilder.js';
import { createWebsiteConversationEvent } from './CanonicalConversationEvent.js';
import { createInboundConversationEvent } from './CanonicalConversationEvent.js';
import { UiActionIdentityService } from '../services/UiActionIdentityService.js';
import { FormTokenService, initFormTokenService } from '../services/formTokenService.js';
import { getProfileGate } from '../services/profileGate.js';
import { getProfileService } from '../services/profileService.js';
import { Orchestrator } from './Orchestrator.js';

function inbound(text: string): InboundMessage {
  return {
    messageId: 'openwa-message-1',
    from: 'whatsapp:+15550000000',
    to: 'whatsapp:+15550000001',
    timestamp: new Date('2026-10-16T00:00:00.000Z'),
    type: 'text',
    inputType: 'text',
    content: { type: 'text', body: text },
  };
}

describe('ConversationControlPlane', () => {
  it('keeps voice media bytes and provider URLs out of the model event context', () => {
    const secretMediaMarker = 'PRIVATE_AUDIO_BYTES_SHOULD_NOT_REACH_MODEL';
    const event = createInboundConversationEvent({
      ...inbound(''),
      type: 'audio',
      inputType: 'voice',
      content: { type: 'audio', audioUrl: `data:audio/ogg;base64,${secretMediaMarker}`, contentType: 'audio/ogg' },
    }, 'corr-voice-payload-boundary');

    const metadata = buildSemanticEventMetadata(event);

    expect(metadata).toEqual({ channel: 'whatsapp_twilio', eventType: 'audio',
      uiEvent: { action: 'transcribed_audio', contentType: 'audio/ogg' } });
    expect(JSON.stringify(metadata)).not.toContain(secretMediaMarker);
    expect(JSON.stringify(metadata)).not.toContain('data:audio');
  });

  it('passes only the transcribed voice text and bounded audio metadata to the semantic interpreter', async () => {
    const userId = 'whatsapp:+15550000000';
    const marker = 'RAW_AUDIO_PAYLOAD_MUST_NOT_ENTER_MODEL_CONTEXT';
    const event = createInboundConversationEvent({
      ...inbound(''), type: 'audio', inputType: 'voice',
      content: { type: 'audio', audioUrl: `data:audio/ogg;base64,${marker}`, contentType: 'audio/ogg' },
    }, 'corr-transcribed-audio-context');
    const profileGate = vi.spyOn(getProfileGate(), 'check').mockResolvedValue({ complete: false });
    const profile = vi.spyOn(getProfileService(), 'getProfile').mockResolvedValue(null);
    const receivedContext: { current?: unknown } = {};
    const contextBuilder = new ContextBuilder({ findRecentByTraveller: async () => [] });
    const interpretingOrchestrator = new Orchestrator({
      contextBuilder,
      llmInterpreter: { interpret: vi.fn(async (_prompt, context) => {
        receivedContext.current = context;
        return { intent: 'general_inquiry', parameters: {}, missingFields: [], suggestedAction: 'none',
          confidence: 0.9, reasoning: 'answer a general question', responseText: 'Here is an answer.' };
      }) } as any,
    });
    const control = new ConversationControlPlane({
      stateLoader: { loadWithPaused: vi.fn(async () => ({ activeSession: null, pausedSessions: [] })) } as any,
      contextBuilder,
      continuation: { load: vi.fn(async () => null) } as any,
      checkpoints: { accept: vi.fn(async () => true) } as any,
      interpretingOrchestrator,
    });
    try {
      await control.interpretCanonicalEvent(event, 'What can I do in Ella?');
      const serialized = JSON.stringify(receivedContext.current);
      expect(serialized).toContain('What can I do in Ella?');
      expect(serialized).toContain('transcribed_audio');
      expect(serialized).not.toContain(marker);
      expect(serialized).not.toContain('data:audio');
    } finally {
      profileGate.mockRestore();
      profile.mockRestore();
    }
  });

  it('logs a safe correlated stage when authoritative state loading fails before receipt', async () => {
    const userId = 'whatsapp:+15550000000';
    const event = createInboundConversationEvent(inbound('hi'), 'corr-state-load-failure');
    const readFailure = Object.assign(new Error('private database detail'), { code: '08006' });
    const receive = vi.fn();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const control = new ConversationControlPlane({
      stateLoader: { loadWithPaused: vi.fn(async () => { throw readFailure; }) } as any,
      checkpoints: { receive } as any,
    });
    try {
      await expect(control.acceptEvent({ ...event, userId })).rejects.toThrow('private database detail');
      expect(receive).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith('conversation_workflow_transition_failed', expect.objectContaining({
        operation: 'event_authoritative_state_load', correlationId: event.correlationId,
        errorType: 'Error', storageCode: '08006', redacted: true,
      }));
      expect(JSON.stringify(log.mock.calls)).not.toContain('private database detail');
    } finally { log.mockRestore(); }
  });

  it('issues and revalidates website result actions against the exact current result and revision', async () => {
    const userId = 'website-traveller-1';
    const current: any = { flow: 'restaurant', id: 'restaurant-workflow-2', revision: 6,
      verifiedResults: { items: [{ resultId: 'restaurant-result-9', placeId: 'google-place-9',
        position: 1, name: 'Harbour Table' }] } };
    const tokens = initFormTokenService(new FormTokenService());
    vi.spyOn(tokens, 'createWebsiteResultActionToken').mockImplementation(async (requestedUser, formType, binding) => {
      const local = tokens.createToken(requestedUser, formType, { ttlMinutes: binding.ttlMinutes });
      tokens.bindRevision(local, formType, binding.workflowRevision, binding.workflowId);
      return tokens.bindResultAction(local, formType, binding) ? local : null;
    });
    const control = new ConversationControlPlane({ stateLoader: { load: vi.fn(async (requestedUser: string) =>
      requestedUser === userId ? current : null) } as any });
    const token = await control.issueWebsiteResultActionToken(userId, 'restaurant-result-9', 'google-place-9');
    expect(token).toBeTruthy();
    expect(tokens.resolveToken(token!)!).toMatchObject({ userId, formType: 'restaurant',
      workflowId: 'restaurant-workflow-2', workflowRevision: 6, resultId: 'restaurant-result-9',
      resultPlaceId: 'google-place-9', resultAction: 'ask_about_result' });

    const event = createWebsiteConversationEvent({ sourceEventId: 'web-result-action-9',
      correlationId: 'corr-web-result-action-9', userId, channel: 'website_ui', eventType: 'text',
      workflowId: 'restaurant-workflow-2', expectedStateVersion: 6,
      payload: { action: 'ask_about_result', resultId: 'restaurant-result-9', resultPlaceId: 'google-place-9',
        content: { type: 'text', body: 'Tell me more about the place I selected.' } } });
    await expect(control.validateWebsiteResultQuestion(event)).resolves.toMatchObject({
      resultId: 'restaurant-result-9', name: 'Harbour Table', workflow: 'restaurant',
      workflowId: 'restaurant-workflow-2', revision: 6,
    });
    await expect(control.issueWebsiteResultActionToken(userId, 'other-result', 'google-place-9')).resolves.toBeNull();
    await expect(control.validateWebsiteResultQuestion({ ...event, expectedStateVersion: 5 }))
      .rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
    await expect(control.validateWebsiteResultQuestion({ ...event, userId: 'different-user' }))
      .rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
    current.revision = 7;
    await expect(control.validateWebsiteResultQuestion(event)).rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
  });

  it('resolves a Meta result action only against the current user, workflow revision and exact displayed result', async () => {
    const userId = 'whatsapp:+15550000000';
    const current: any = { flow: 'hotel', id: 'hotel-session-1', revision: 7,
      verifiedResults: { items: [{ resultId: 'place-2', position: 2, name: 'Second Stay' }] } };
    const signer = new UiActionIdentityService('s'.repeat(48), 60, () => 1_800_000_000_000);
    const control = new ConversationControlPlane({ stateLoader: { load: vi.fn(async (user: string) =>
      user === userId ? current : null) } as any, uiActionIdentity: signer });
    const conversationId = `conversation:${createHash('sha256').update(userId).digest('hex')}`;
    const token = signer.issue({ userId, conversationId, workflow: 'hotel', workflowId: 'hotel-session-1',
      workflowRevision: 7, resultId: 'place-2', operation: 'request' })!;
    const makeEvent = (selectedId: string, from = userId) => createInboundConversationEvent({
      messageId: `meta-${Math.random()}`, from, to: 'whatsapp:yana', timestamp: new Date(),
      type: 'interactive', inputType: 'interactive',
      content: { type: 'interactive', interactionType: 'button_reply', selectedId },
      metadata: { provider: 'meta' },
    }, 'corr-meta-action');
    const resolved = await control.resolveBoundResultAction(makeEvent(token));
    expect(resolved).toMatchObject({ operation: 'request', position: 2, resultId: 'place-2',
      workflow: 'hotel', workflowId: 'hotel-session-1', workflowRevision: 7 });
    await expect(control.resolveBoundResultAction(makeEvent('book 2')))
      .rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
    await expect(control.resolveBoundResultAction(makeEvent(token, 'whatsapp:+15550000009')))
      .rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
    await expect(control.resolveBoundResultAction(makeEvent(signer.issue({ userId, conversationId, workflow: 'hotel',
      workflowId: 'hotel-session-1', workflowRevision: 6, resultId: 'place-2', operation: 'details' })!)))
      .rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
    await expect(control.resolveBoundResultAction(makeEvent(signer.issue({ userId, conversationId, workflow: 'hotel',
      workflowId: 'hotel-session-1', workflowRevision: 7, resultId: 'other-place', operation: 'details' })!)))
      .rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
    current.revision = 8;
    await expect(control.resolveBoundResultAction(makeEvent(token))).rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
  });

  it('issues result-card actions only for a result in the current displayed batch', async () => {
    const userId = 'whatsapp:+15550000000';
    const current: any = { flow: 'restaurant', id: 'restaurant-session', revision: 3,
      verifiedResults: { items: [{ resultId: 'cafe-1', position: 1, name: 'Cafe One' }] } };
    const signer = new UiActionIdentityService('s'.repeat(48), 60, () => 1_800_000_000_000);
    const control = new ConversationControlPlane({ stateLoader: { load: vi.fn(async () => current) } as any,
      uiActionIdentity: signer });
    const ids = await control.issueResultActionIdentities(userId, 'cafe-1');
    expect(ids).not.toBeNull();
    const conversationId = `conversation:${createHash('sha256').update(userId).digest('hex')}`;
    expect(signer.verify(ids!.details, userId, conversationId)).toMatchObject({ workflow: 'restaurant',
      workflowIdHash: signer.hashIdentity('restaurant-session'), workflowRevision: 3,
      resultIdHash: signer.hashIdentity('cafe-1'), operation: 'details' });
    expect(await control.issueResultActionIdentities(userId, 'unlisted')).toBeNull();
  });

  it('issues and resolves a pending switch button only while its question and source revision remain current', async () => {
    const userId = 'whatsapp:+15550000004';
    const conversationId = `conversation:${createHash('sha256').update(userId).digest('hex')}`;
    const event = createInboundConversationEvent({ messageId: 'switch-confirmation-event', from: userId,
      to: 'whatsapp:yana', timestamp: new Date(), type: 'text', content: { type: 'text', body: 'Switch to rides?' },
      metadata: { provider: 'meta' } },
    'corr-switch-confirmation');
    const transition: any = { action: 'workflow_transition', operation: 'switch',
      source: { workflow: 'hotel', id: 'hotel-1', expectedRevision: 4, expectedLifecycleStatus: 'active' },
      target: { workflow: 'logistics', id: null, expectedRevision: null, expectedLifecycleStatus: 'absent' } };
    const continuationState: any = { pendingQuestion: { text: 'Switch from hotel to a ride request?',
      expectedAnswerType: 'service', workflowId: 'hotel-1', proposedTransition: transition } };
    const active: any = { flow: 'hotel', id: 'hotel-1', revision: 4, lifecycleStatus: 'active' };
    const signer = new UiActionIdentityService('s'.repeat(48), 60, () => 1_800_000_000_000);
    const control = new ConversationControlPlane({ uiActionIdentity: signer,
      stateLoader: { load: vi.fn(async () => active) } as any,
      continuation: { load: vi.fn(async () => continuationState) } as any });
    const actions = await control.issuePendingSwitchActionIdentities(event);
    expect(actions).not.toBeNull();
    const interactiveEvent = createInboundConversationEvent({ messageId: 'switch-confirmation-click', from: userId,
      to: 'whatsapp:yana', timestamp: new Date(), type: 'interactive', inputType: 'interactive',
      content: { type: 'interactive', interactionType: 'button_reply', selectedId: actions!.confirm },
      metadata: { provider: 'meta' } }, 'corr-switch-confirmation-click');
    expect(interactiveEvent.conversationId).toBe(conversationId);
    await expect(control.resolveBoundPendingSwitchAction(interactiveEvent)).resolves.toMatchObject({
      choice: 'confirm', workflow: 'hotel', workflowId: 'hotel-1', workflowRevision: 4,
    });

    continuationState.pendingQuestion.text = 'A different question';
    await expect(control.resolveBoundPendingSwitchAction(interactiveEvent)).rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
    continuationState.pendingQuestion.text = 'Switch from hotel to a ride request?';
    active.revision = 5;
    await expect(control.resolveBoundPendingSwitchAction(interactiveEvent)).rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
  });

  it('authorizes a deterministic itinerary day selection only for the current user workflow and revision', async () => {
    const itinerary = { id: 'trip-1', revision: 4, itinerary: { days: [{}, {}, {}] } };
    const getAuthoritative = vi.fn(async (userId: string) => userId === 'traveller-1' ? itinerary as any : null);
    const control = new ConversationControlPlane({ workflowSessions: { itinerary: { getAuthoritative } } as any });
    const event = createWebsiteConversationEvent({ sourceEventId: 'day-2', correlationId: 'corr-day-2',
      userId: 'traveller-1', channel: 'website_ui', eventType: 'ui_selection', workflowId: 'trip-1',
      expectedStateVersion: 4, payload: { action: 'select_day', selectedDay: 2 } });
    const accepted = { ...event, stateVersion: 4 };
    await expect(control.authorizeDeterministicUiAction(accepted)).resolves.toBe(true);
    await expect(control.authorizeDeterministicUiAction({ ...accepted, expectedStateVersion: 3 }))
      .rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
    await expect(control.authorizeDeterministicUiAction({ ...accepted, payload: { action: 'select_day', selectedDay: 9 } }))
      .rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
    await expect(control.authorizeDeterministicUiAction({ ...accepted, userId: 'other-user' }))
      .rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
    expect(getAuthoritative).toHaveBeenCalledWith('traveller-1');
  });

  it('rejects canonical events at the event-less compatibility boundary', async () => {
    const control = new ConversationControlPlane();
    await expect(control.transitionToDraftForEventlessCompatibility('whatsapp:+15550000000',
      switchPlan('restaurant', { location: 'Colombo' }, { flow: 'hotel', id: 'hotel-1', revision: 1 }), 'restaurants',
      { event: { eventId: 'canonical-event' } } as never)).rejects.toMatchObject({ code: 'INVALID_WORKFLOW_OUTPUT' });
  });
  it('rejects an event-less lifecycle mutation without changing workflow state', async () => {
    const userId = 'whatsapp:+15550000000';
    const hotel: any = { id: 'hotel-1', revision: 3, lifecycleStatus: 'active', flow: 'hotel', state: 'results',
      stage: 'results', schema: 'search_hotels', fields: { location: 'Galle' }, requiredFields: ['location'], updatedAt: '2026-10-16T00:00:00.000Z' };
    let restaurant: any = null;
    const pausedExcursion: any = { id: 'excursion-1', revision: 2, lifecycleStatus: 'paused', flow: 'excursion',
      state: 'awaiting_preferences', stage: 'awaiting_preferences', schema: 'search_excursions', fields: { destination: 'Ella' }, requiredFields: ['destination'], updatedAt: '2026-10-15T00:00:00.000Z' };
    const loader = new ActiveConversationStateLoader({
      loadHotel: vi.fn(async () => hotel), loadRestaurant: vi.fn(async () => restaurant),
      loadExcursion: vi.fn(async () => pausedExcursion), loadLogistics: vi.fn().mockResolvedValue(null), loadItinerary: vi.fn().mockResolvedValue(null),
    });
    const lifecycle = fixtureLifecycle({ hotel, getRestaurant: () => restaurant, setRestaurant: (value) => { restaurant = value; }, excursion: pausedExcursion });
    const control = new ConversationControlPlane({ stateLoader: loader, workflowSessions: lifecycle,
      contextBuilder: new ContextBuilder({ findRecentByTraveller: async () => [] }) });
    await expect(control.transitionToDraftForEventlessCompatibility(userId, switchPlan('restaurant', { location: 'Colombo' }, hotel), 'restaurants in Colombo', { event: undefined }))
      .rejects.toMatchObject({ code: 'INVALID_WORKFLOW_OUTPUT' });
    expect(restaurant).toBeNull();
    expect(hotel.lifecycleStatus).toBe('active');
    expect(pausedExcursion.lifecycleStatus).toBe('paused');
  });

  it('restores the exact prior workflow when draft persistence fails', async () => {
    const hotel: any = { id: 'hotel-1', revision: 3, lifecycleStatus: 'active', flow: 'hotel', state: 'results', stage: 'results', schema: 'search_hotels', fields: { location: 'Galle' }, requiredFields: ['location'], updatedAt: '2026-10-16T00:00:00.000Z' };
    let restaurant: any = null;
    const loader = new ActiveConversationStateLoader({ loadHotel: vi.fn(async () => hotel), loadRestaurant: vi.fn(async () => restaurant), loadExcursion: vi.fn().mockResolvedValue(null), loadLogistics: vi.fn().mockResolvedValue(null), loadItinerary: vi.fn().mockResolvedValue(null) });
    const lifecycle = fixtureLifecycle({ hotel, getRestaurant: () => restaurant, setRestaurant: (value) => { restaurant = value; }, failRestaurantSave: true });
    const control = new ConversationControlPlane({ stateLoader: loader, workflowSessions: lifecycle, contextBuilder: new ContextBuilder({ findRecentByTraveller: async () => [] }) });
    await expect(control.transitionToDraftForEventlessCompatibility('whatsapp:+15550000000', switchPlan('restaurant', { location: 'Colombo' }, hotel), 'restaurants', { event: undefined })).rejects.toThrow();
    expect(hotel.lifecycleStatus).toBe('active');
  });

  it('rejects direct pause-all calls without performing lifecycle writes', async () => {
    const hotel: any = { id: 'hotel-1', revision: 3, lifecycleStatus: 'active', flow: 'hotel', state: 'results', stage: 'results', schema: 'search_hotels', fields: { location: 'Galle' }, requiredFields: ['location'], updatedAt: '2026-10-16T00:00:00.000Z' };
    const pausedExcursion: any = { id: 'excursion-1', revision: 2, lifecycleStatus: 'paused', flow: 'excursion', state: 'awaiting_preferences', stage: 'awaiting_preferences', schema: 'search_excursions', fields: { destination: 'Ella' }, requiredFields: ['destination'], updatedAt: '2026-10-15T00:00:00.000Z' };
    const loader = new ActiveConversationStateLoader({ loadHotel: vi.fn(async () => hotel), loadRestaurant: vi.fn().mockResolvedValue(null), loadExcursion: vi.fn(async () => pausedExcursion), loadLogistics: vi.fn().mockResolvedValue(null), loadItinerary: vi.fn().mockResolvedValue(null) });
    const lifecycle = fixtureLifecycle({ hotel, getRestaurant: () => null, setRestaurant: vi.fn(), excursion: pausedExcursion, failRestaurantSave: true, failHotelResume: true });
    const control = new ConversationControlPlane({ stateLoader: loader, workflowSessions: lifecycle, contextBuilder: new ContextBuilder({ findRecentByTraveller: async () => [] }) });
    await expect(control.pauseCompetingWorkflows('whatsapp:+15550000000', 'restaurant'))
      .rejects.toMatchObject({ code: 'INVALID_WORKFLOW_OUTPUT' });
    expect(hotel.lifecycleStatus).toBe('active');
    expect(pausedExcursion.lifecycleStatus).toBe('paused');
  });
  it('keeps a short restaurant location answer without automatically searching', async () => {
    const stateLoader = new ActiveConversationStateLoader({
      loadHotel: vi.fn().mockResolvedValue(null),
      loadRestaurant: vi.fn().mockResolvedValue({
        flow: 'restaurant',
        state: 'awaiting_preferences',
        stage: 'awaiting_preferences',
        schema: 'search_restaurants',
        fields: {},
        requiredFields: ['location'],
        updatedAt: '2026-10-16T00:00:01.000Z',
      }),
      loadExcursion: vi.fn().mockResolvedValue(null),
      loadLogistics: vi.fn().mockResolvedValue(null),
      loadItinerary: vi.fn().mockResolvedValue(null),
    });
    const controlPlane = new ConversationControlPlane({ stateLoader,
      contextBuilder: new ContextBuilder({ findRecentByTraveller: async () => [] }) });

    const result = await controlPlane.plan({
      inboundMessage: inbound('Kollupitiya'),
      text: 'Kollupitiya',
      correlationId: 'corr-1',
      profileComplete: true,
    });

    expect(result.context.activeSession).toMatchObject({
      flow: 'restaurant',
      activeSchema: 'search_restaurants',
      awaitedField: 'location',
      missingFields: ['location'],
    });
    expect(result.analysis).toMatchObject({
      role: 'answer_to_current_question',
      intent: 'restaurant_search',
      entities: { location: 'Kollupitiya' },
      shouldUseLLM: true,
    });
    expect(result.decision).toMatchObject({
      action: 'continue_flow',
      targetFlow: 'restaurant',
      missingFields: [],
    });
  });

  it('selects the most recently updated workflow without combining vertical state', async () => {
    const stateLoader = new ActiveConversationStateLoader({
      loadHotel: vi.fn().mockResolvedValue({
        flow: 'hotel',
        state: 'showing_results',
        stage: 'results',
        schema: 'search_hotels',
        fields: { location: 'Galle', internalRateToken: 'must-not-leak-from-other-flow' },
        requiredFields: ['location'],
        updatedAt: '2026-10-16T00:00:00.000Z',
      }),
      loadRestaurant: vi.fn().mockResolvedValue({
        flow: 'restaurant',
        state: 'awaiting_preferences',
        stage: 'awaiting_preferences',
        schema: 'search_restaurants',
        fields: {},
        requiredFields: ['location'],
        updatedAt: '2026-10-16T00:00:02.000Z',
      }),
      loadExcursion: vi.fn().mockResolvedValue(null),
      loadLogistics: vi.fn().mockResolvedValue(null),
      loadItinerary: vi.fn().mockResolvedValue(null),
    });

    const state = await stateLoader.load('whatsapp:+15550000000');

    expect(state?.flow).toBe('restaurant');
    expect(state?.collectedFields).toEqual({});
    expect(state?.collectedFields).not.toHaveProperty('internalRateToken');
  });

  it('exposes older workflows as bounded paused context without leaking unknown fields', async () => {
    const stateLoader = new ActiveConversationStateLoader({
      loadHotel: vi.fn().mockResolvedValue({
        flow: 'hotel', state: 'showing_results', stage: 'results', schema: 'search_hotels',
        fields: { location: 'Galle', internalRateToken: 'secret' }, requiredFields: ['location'],
        updatedAt: '2026-10-16T00:00:00.000Z',
      }),
      loadRestaurant: vi.fn().mockResolvedValue({
        flow: 'restaurant', state: 'awaiting_preferences', stage: 'awaiting_preferences', schema: 'search_restaurants',
        fields: { location: 'Mirissa' }, requiredFields: ['location'], updatedAt: '2026-10-16T00:00:02.000Z',
      }),
      loadExcursion: vi.fn().mockResolvedValue(null), loadLogistics: vi.fn().mockResolvedValue(null),
      loadItinerary: vi.fn().mockResolvedValue(null),
    });

    const result = await stateLoader.loadWithPaused('whatsapp:+15550000000');

    expect(result.activeSession?.flow).toBe('restaurant');
    expect(result.pausedSessions).toHaveLength(1);
    expect(result.pausedSessions[0]).toMatchObject({ flow: 'hotel', collectedFields: { location: 'Galle' } });
    expect(result.pausedSessions[0].collectedFields).not.toHaveProperty('internalRateToken');
  });

  it('retains all five paused workflow types so reset can reconcile every persisted request', async () => {
    const flows = ['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary'] as const;
    const stateLoader = new ActiveConversationStateLoader({
      loadHotel: vi.fn().mockResolvedValue({ flow: 'hotel', state: 'awaiting_preferences', stage: 'awaiting_preferences', schema: 'search_hotels', fields: {}, requiredFields: [], lifecycleStatus: 'paused', updatedAt: '2026-10-16T00:00:00.000Z' }),
      loadRestaurant: vi.fn().mockResolvedValue({ flow: 'restaurant', state: 'awaiting_preferences', stage: 'awaiting_preferences', schema: 'search_restaurants', fields: {}, requiredFields: [], lifecycleStatus: 'paused', updatedAt: '2026-10-16T00:00:01.000Z' }),
      loadExcursion: vi.fn().mockResolvedValue({ flow: 'excursion', state: 'awaiting_preferences', stage: 'awaiting_preferences', schema: 'search_excursions', fields: {}, requiredFields: [], lifecycleStatus: 'paused', updatedAt: '2026-10-16T00:00:02.000Z' }),
      loadLogistics: vi.fn().mockResolvedValue({ flow: 'logistics', state: 'awaiting_preferences', stage: 'awaiting_preferences', schema: 'search_logistics', fields: {}, requiredFields: [], lifecycleStatus: 'paused', updatedAt: '2026-10-16T00:00:03.000Z' }),
      loadItinerary: vi.fn().mockResolvedValue({ flow: 'itinerary', state: 'awaiting_preferences', stage: 'awaiting_preferences', schema: 'plan_itinerary', fields: {}, requiredFields: [], lifecycleStatus: 'paused', updatedAt: '2026-10-16T00:00:04.000Z' }),
    });

    const state = await stateLoader.loadWithPaused('whatsapp:+15550000000');

    expect(state.activeSession).toBeNull();
    expect(state.pausedSessions.map((session) => session.flow).sort()).toEqual([...flows].sort());
  });

  it('does not let a recently paused workflow take control from an older active workflow', async () => {
    const stateLoader = new ActiveConversationStateLoader({
      loadHotel: vi.fn().mockResolvedValue({
        id: 'hotel-session', revision: 9, lifecycleStatus: 'paused', flow: 'hotel',
        state: 'showing_results', stage: 'results', schema: 'search_hotels',
        fields: { location: 'Galle' }, requiredFields: ['location'],
        updatedAt: '2026-10-27T10:00:02.000Z',
      }),
      loadRestaurant: vi.fn().mockResolvedValue({
        id: 'restaurant-session', revision: 4, lifecycleStatus: 'active', flow: 'restaurant',
        state: 'awaiting_preferences', stage: 'awaiting_preferences', schema: 'search_restaurants',
        fields: { location: 'Mirissa' }, requiredFields: ['location'],
        updatedAt: '2026-10-27T10:00:01.000Z',
      }),
      loadExcursion: vi.fn().mockResolvedValue(null), loadLogistics: vi.fn().mockResolvedValue(null),
      loadItinerary: vi.fn().mockResolvedValue(null),
    });

    const result = await stateLoader.loadWithPaused('whatsapp:+15550000000');

    expect(result.activeSession).toMatchObject({ flow: 'restaurant', lifecycleStatus: 'active' });
    expect(result.pausedSessions).toContainEqual(expect.objectContaining({
      flow: 'hotel', lifecycleStatus: 'paused', collectedFields: { location: 'Galle' },
    }));
  });

  it('keeps an abandoned paused schema out of active routing until the traveller resumes it', async () => {
    const stateLoader = new ActiveConversationStateLoader({
      loadHotel: vi.fn().mockResolvedValue({
        id: 'abandoned-hotel', revision: 2, lifecycleStatus: 'paused', flow: 'hotel',
        state: 'awaiting_preferences', stage: 'awaiting_preferences', schema: 'search_hotels',
        fields: { location: 'Galle' }, requiredFields: ['location'], updatedAt: '2026-10-27T10:00:00.000Z',
      }),
      loadRestaurant: vi.fn().mockResolvedValue(null), loadExcursion: vi.fn().mockResolvedValue(null),
      loadLogistics: vi.fn().mockResolvedValue(null), loadItinerary: vi.fn().mockResolvedValue(null),
    });

    const result = await stateLoader.loadWithPaused('whatsapp:+15550000000');

    expect(result.activeSession).toBeNull();
    expect(result.pausedSessions).toMatchObject([{ flow: 'hotel', lifecycleStatus: 'paused' }]);
  });

  it('resumes a matching paused form workflow without borrowing fields from the active workflow', async () => {
    const stateLoader = new ActiveConversationStateLoader({
      loadHotel: vi.fn().mockResolvedValue({
        id: 'hotel-session', revision: 9, lifecycleStatus: 'paused', flow: 'hotel',
        state: 'awaiting_preferences', stage: 'awaiting_preferences', schema: 'search_hotels',
        fields: { location: 'Galle', guests: 2 }, requiredFields: ['location', 'guests'],
        updatedAt: '2026-10-27T10:00:01.000Z',
      }),
      loadRestaurant: vi.fn().mockResolvedValue({
        id: 'restaurant-session', revision: 4, lifecycleStatus: 'active', flow: 'restaurant',
        state: 'awaiting_preferences', stage: 'awaiting_preferences', schema: 'search_restaurants',
        fields: { location: 'Mirissa', cuisine: ['Seafood'] }, requiredFields: ['location'],
        updatedAt: '2026-10-27T10:00:02.000Z',
      }),
      loadExcursion: vi.fn().mockResolvedValue(null), loadLogistics: vi.fn().mockResolvedValue(null),
      loadItinerary: vi.fn().mockResolvedValue(null),
    });
    const controlPlane = new ConversationControlPlane({ stateLoader,
      contextBuilder: new ContextBuilder({ findRecentByTraveller: async () => [] }) });

    const result = await controlPlane.reconcileFormSubmission(
      'whatsapp:+15550000000', 'hotel', { additionalPreferences: 'Quiet room' },
      { id: 'hotel-session', revision: 9 }
    );

    expect(result.collectedFields).toMatchObject({
      location: 'Galle', guests: 2, additionalPreferences: 'Quiet room',
    });
    expect(result.collectedFields).not.toHaveProperty('cuisine');
  });

  it('rejects a stale form workflow version', async () => {
    const stateLoader = new ActiveConversationStateLoader({
      loadHotel: vi.fn().mockResolvedValue({
        id: 'hotel-session', revision: 10, lifecycleStatus: 'paused', flow: 'hotel',
        state: 'awaiting_preferences', stage: 'awaiting_preferences', schema: 'search_hotels',
        fields: { location: 'Galle' }, requiredFields: ['location'],
        updatedAt: '2026-10-27T10:00:01.000Z',
      }),
      loadRestaurant: vi.fn().mockResolvedValue(null), loadExcursion: vi.fn().mockResolvedValue(null),
      loadLogistics: vi.fn().mockResolvedValue(null), loadItinerary: vi.fn().mockResolvedValue(null),
    });
    const controlPlane = new ConversationControlPlane({ stateLoader,
      contextBuilder: new ContextBuilder({ findRecentByTraveller: async () => [] }) });

    await expect(controlPlane.reconcileFormSubmission(
      'whatsapp:+15550000000', 'hotel', { additionalPreferences: 'Quiet room' },
      { id: 'hotel-session', revision: 9 }
    )).rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
  });

  it('exposes only the latest displayed batch with stable result ids', async () => {
    const stateLoader = new ActiveConversationStateLoader({
      loadHotel: vi.fn().mockResolvedValue({
        id: 'hotel-session', revision: 4, flow: 'hotel', state: 'showing_results', stage: 'results',
        schema: 'search_hotels', fields: { location: 'Galle' }, requiredFields: ['location'],
        updatedAt: '2026-10-22T00:00:00.000Z', latestDisplayedBatchIndex: 1,
        resultBatches: [
          [{ id: 'old-1', name: 'Old One' }],
          [{ id: 'current-1', name: 'Current One' }, { id: 'current-2', name: 'Current Two' }],
        ],
      }),
      loadRestaurant: vi.fn().mockResolvedValue(null), loadExcursion: vi.fn().mockResolvedValue(null),
      loadLogistics: vi.fn().mockResolvedValue(null), loadItinerary: vi.fn().mockResolvedValue(null),
    });

    const state = await stateLoader.load('whatsapp:+15550000000');

    expect(state?.verifiedResults?.items).toEqual([
      { resultId: 'current-1', position: 1, name: 'Current One', rating: undefined },
      { resultId: 'current-2', position: 2, name: 'Current Two', rating: undefined },
    ]);
  });

  it('reconciles a form patch through CORE while preserving unrelated valid fields', async () => {
    const stateLoader = new ActiveConversationStateLoader({
      loadHotel: vi.fn().mockResolvedValue({
        id: 'hotel-session', revision: 7, flow: 'hotel', state: 'awaiting_preferences', stage: 'awaiting_preferences',
        schema: 'search_hotels',
        fields: { location: 'Galle', checkinDate: '2026-11-10', checkoutDate: '2026-11-12', guests: 2 },
        requiredFields: ['location', 'checkinDate', 'checkoutDate', 'guests'],
        updatedAt: '2026-10-22T00:00:00.000Z',
      }),
      loadRestaurant: vi.fn().mockResolvedValue(null), loadExcursion: vi.fn().mockResolvedValue(null),
      loadLogistics: vi.fn().mockResolvedValue(null), loadItinerary: vi.fn().mockResolvedValue(null),
    });
    const controlPlane = new ConversationControlPlane({ stateLoader,
      contextBuilder: new ContextBuilder({ findRecentByTraveller: async () => [] }) });

    const result = await controlPlane.reconcileFormSubmission(
      'whatsapp:+15550000000',
      'hotel',
      { additionalPreferences: 'Quiet room' }
    );

    expect(result.collectedFields).toMatchObject({
      location: 'Galle', checkinDate: '2026-11-10', checkoutDate: '2026-11-12', guests: 2,
      additionalPreferences: 'Quiet room',
    });
    expect(result.missingFields).toContain('rooms');
    expect(result.missingFields).not.toContain('location');
  });
});

function switchPlan(flow: 'restaurant' | 'excursion', fields: Record<string, unknown>, active: any): any {
  return { context: { activeSession: { flow: active.flow, id: active.id, revision: active.revision, collectedFields: active.fields } },
    decision: { action: 'switch_flow', targetFlow: flow, entities: fields,
      sessionPatch: { flow, collectedFields: fields, requiredFields: ['location'], missingFields: [] } } };
}

function fixtureLifecycle(input: { hotel: any; getRestaurant: () => any; setRestaurant: (value: any) => void; excursion?: any; failRestaurantSave?: boolean; failHotelResume?: boolean }): any {
  const noop = { pause: vi.fn(async () => undefined), resume: vi.fn(async () => undefined), saveAwaitingPreferences: vi.fn(async () => undefined) };
  return {
    hotel: { pause: vi.fn(async () => { input.hotel.lifecycleStatus = 'paused'; }), resume: vi.fn(async () => { if (input.failHotelResume) throw new Error('resume failed'); input.hotel.lifecycleStatus = 'active'; }), saveAwaitingPreferences: noop.saveAwaitingPreferences },
    restaurant: { pause: noop.pause, resume: noop.resume, saveAwaitingPreferences: vi.fn(async (_user: string, fields: Record<string, unknown>) => {
      if (input.failRestaurantSave) throw new Error('persist failed');
      input.setRestaurant({ id: 'restaurant-1', revision: 1, lifecycleStatus: 'active', flow: 'restaurant', state: 'awaiting_preferences', stage: 'awaiting_preferences', schema: 'search_restaurants', fields, requiredFields: ['location'], updatedAt: '2026-10-16T00:01:00.000Z' });
    }) },
    excursion: { pause: vi.fn(async () => { if (input.excursion?.lifecycleStatus === 'active') input.excursion.lifecycleStatus = 'paused'; }), resume: noop.resume, saveAwaitingPreferences: noop.saveAwaitingPreferences },
    logistics: noop, itinerary: noop,
  };
}
