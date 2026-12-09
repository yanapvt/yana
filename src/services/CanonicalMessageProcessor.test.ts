import { describe, expect, it, vi } from 'vitest';
import { createInboundConversationEvent, createWebsiteConversationEvent } from '../orchestration/CanonicalConversationEvent.js';
import { getConversationControlPlane } from '../orchestration/ConversationControlPlane.js';
import { CanonicalMessageProcessor, getCanonicalMessageProcessor } from './CanonicalMessageProcessor.js';
import { LLMServiceError } from './LLMService.js';

vi.mock('./WorkflowLockService.js', () => ({
  withWorkflowLock: async (_userId: string, operation: () => Promise<unknown>) => operation(),
}));

describe('CanonicalMessageProcessor', () => {
  it('accepts an exact WhatsApp reminder opt-out without requiring the model', async () => {
    const event = createInboundConversationEvent({
      messageId: 'wa-stop-reminders', from: 'whatsapp:+94770000002', to: 'whatsapp:yana',
      timestamp: new Date(), type: 'text', content: { type: 'text', body: 'stop reminders' },
    }, 'corr-stop-reminders');
    const controlPlane = { acceptEvent: vi.fn(async () => event),
      interpretCanonicalEvent: vi.fn(async () => { throw new Error('model unavailable'); }) } as any;
    const result = await new CanonicalMessageProcessor(controlPlane).process(event,
      async (_accepted, semanticPlan, semanticFailure) => ({ semanticPlan, semanticFailure }));
    expect(controlPlane.interpretCanonicalEvent).not.toHaveBeenCalled();
    expect(result).toEqual({ semanticPlan: undefined, semanticFailure: undefined });
  });
  it('logs sanitized opt-in development diagnostics and still rejects unexpected failures', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'safe-diagnostic', correlationId: 'safe-correlation',
      userId: 'whatsapp:+94770000002', channel: 'website_ui', eventType: 'text',
      payload: { content: { type: 'text', body: 'private traveller message' } } });
    const failure = new Error('private traveller message and secret-token');
    failure.stack = 'Error: private traveller message and secret-token\n    at interpret (/workspace/src/service.ts:42:7)';
    const controlPlane = { acceptEvent: vi.fn(async () => event),
      interpretCanonicalEvent: vi.fn(async () => { throw failure; }) } as any;
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubEnv('YANA_DEVELOPMENT_SEMANTIC_DIAGNOSTICS', 'true');
    try {
      await expect(new CanonicalMessageProcessor(controlPlane).process(event, async () => 'unexpected')).rejects.toBe(failure);
      expect(log).toHaveBeenCalledWith('development_semantic_failure', expect.objectContaining({
        stage: 'interpretCanonicalEvent', correlationId: 'safe-correlation', errorType: 'Error', frames: ['service.ts:42:7'],
      }));
      expect(JSON.stringify(log.mock.calls)).not.toContain('private traveller message');
      expect(JSON.stringify(log.mock.calls)).not.toContain('secret-token');
    } finally { vi.unstubAllEnvs(); log.mockRestore(); }
  });
  it('uses the explicitly injected control plane for acceptance and interpretation', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'injected-cp', correlationId: 'corr-injected-cp',
      userId: 'whatsapp:+94770000002', channel: 'website_ui', eventType: 'text',
      payload: { content: { type: 'text', body: 'hello' } } });
    const semantic = { decision: { action: 'answer_general_question' } } as any;
    const controlPlane = {
      acceptEvent: vi.fn(async () => event),
      interpretCanonicalEvent: vi.fn(async () => semantic),
    } as any;
    const processor = new CanonicalMessageProcessor(controlPlane);
    await expect(processor.process(event, async (_accepted, plan) => plan)).resolves.toBe(semantic);
    expect(controlPlane.acceptEvent).toHaveBeenCalledWith(event);
    expect(controlPlane.interpretCanonicalEvent).toHaveBeenCalledWith(event);
  });

  it('keeps website result selection on central interpretation with the server-verified result name', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'web-place-question',
      correlationId: 'corr-web-place-question', userId: 'website-user-9', channel: 'website_ui', eventType: 'text',
      workflowId: 'restaurant-workflow-2', expectedStateVersion: 6,
      payload: { action: 'ask_about_result', resultId: 'restaurant-result-9', resultPlaceId: 'google-place-9',
        content: { type: 'text', body: 'Tell me more about the place I selected.' } } });
    const semantic = { decision: { action: 'answer_general_question' } } as any;
    const controlPlane = {
      acceptEvent: vi.fn(async () => ({ ...event, stateVersion: 6 })),
      validateWebsiteResultQuestion: vi.fn(async () => ({ resultId: 'restaurant-result-9',
        name: 'Harbour Table', workflow: 'restaurant', workflowId: 'restaurant-workflow-2', revision: 6 })),
      interpretCanonicalEvent: vi.fn(async () => semantic),
    } as any;
    const handle = vi.fn(async (accepted: any, plan: any) => ({ accepted, plan }));

    const result = await new CanonicalMessageProcessor(controlPlane).process(event, handle);

    expect(controlPlane.interpretCanonicalEvent).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({ content: { type: 'text', body: 'Tell me more about Harbour Table.' } }),
    }));
    expect(handle).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({ content: { type: 'text', body: 'Tell me more about Harbour Table.' } }),
    }), semantic, undefined);
    expect(result).toMatchObject({ plan: semantic });
  });

  it('fails closed for a website result action when current result verification is unavailable', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'web-place-stale',
      correlationId: 'corr-web-place-stale', userId: 'website-user-10', channel: 'website_ui', eventType: 'text',
      workflowId: 'restaurant-workflow-2', expectedStateVersion: 6,
      payload: { action: 'ask_about_result', resultId: 'stale-result', resultPlaceId: 'google-place-9',
        content: { type: 'text', body: 'Tell me more about the place I selected.' } } });
    const controlPlane = {
      acceptEvent: vi.fn(async () => event),
      validateWebsiteResultQuestion: vi.fn(async () => { throw new LLMServiceError('stale', 'STALE_WORKFLOW', false); }),
      interpretCanonicalEvent: vi.fn(), recordRejectedEvent: vi.fn(async () => undefined),
    } as any;
    await expect(new CanonicalMessageProcessor(controlPlane).process(event, vi.fn()))
      .rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
    expect(controlPlane.interpretCanonicalEvent).not.toHaveBeenCalled();
    expect(controlPlane.recordRejectedEvent).toHaveBeenCalledOnce();
  });

  it('releases a received event claim when the business callback fails so an idempotent retry can claim it', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'callback-retry', correlationId: 'corr-callback-retry',
      userId: 'whatsapp:+94770000002', channel: 'website_form', eventType: 'form_submission',
      payload: { formType: 'hotel', fields: { location: 'Ella' } } });
    const failure = new Error('temporary persistence failure');
    const controlPlane = {
      acceptEvent: vi.fn(async () => ({ ...event, metadata: { ...event.metadata, processingClaimId: 'claim-1' } })),
      interpretCanonicalEvent: vi.fn(async () => ({ decision: { action: 'continue_flow' } })),
      recordInterpretationFailure: vi.fn(async () => undefined),
    } as any;
    const processor = new CanonicalMessageProcessor(controlPlane);

    await expect(processor.process(event, async () => { throw failure; })).rejects.toBe(failure);

    expect(controlPlane.recordInterpretationFailure).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ processingClaimId: 'claim-1' }) }), failure);
  });

  it('logs only safe correlation and error identity for business-handler failures outside production', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'safe-handler-diagnostic',
      correlationId: 'safe-handler-correlation', userId: 'whatsapp:+94770000002', channel: 'website_form',
      eventType: 'form_submission', payload: { formType: 'hotel', fields: { destination: 'private place' } } });
    const failure = Object.assign(new Error('private form value and secret-token'), { code: 'DB_WRITE_FAILED' });
    failure.stack = 'Error: private form value and secret-token\n    at save (/workspace/src/storage/repo.ts:9:2)';
    const controlPlane = { acceptEvent: vi.fn(async () => ({ ...event,
        metadata: { ...event.metadata, processingClaimId: 'claim-safe-handler' } })),
      interpretCanonicalEvent: vi.fn(async () => ({ decision: { action: 'continue_flow' } })),
      recordInterpretationFailure: vi.fn(async () => undefined) } as any;
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubEnv('NODE_ENV', 'test');
    try {
      await expect(new CanonicalMessageProcessor(controlPlane).process(event,
        async () => { throw failure; })).rejects.toBe(failure);
      expect(log).toHaveBeenCalledWith('canonical_business_handler_failed', expect.objectContaining({
        stage: 'authorized_business_handler', correlationId: event.correlationId, eventId: event.eventId,
        eventType: 'form_submission', errorType: 'Error', code: 'DB_WRITE_FAILED', stackFrames: ['repo.ts:9:2'],
      }));
      expect(JSON.stringify(log.mock.calls)).not.toContain('private form value');
      expect(JSON.stringify(log.mock.calls)).not.toContain('secret-token');
    } finally { vi.unstubAllEnvs(); log.mockRestore(); }
  });

  it('keeps separately constructed processors bound to their own control planes', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'isolated-cp', correlationId: 'corr-isolated-cp',
      userId: 'whatsapp:+94770000003', channel: 'website_ui', eventType: 'text',
      payload: { content: { type: 'text', body: 'hello' } } });
    const first = { acceptEvent: vi.fn(async () => event), interpretCanonicalEvent: vi.fn(async () => undefined) } as any;
    const second = { acceptEvent: vi.fn(async () => event), interpretCanonicalEvent: vi.fn(async () => undefined) } as any;
    await Promise.all([
      new CanonicalMessageProcessor(first).process(event, async () => undefined),
      new CanonicalMessageProcessor(second).process(event, async () => undefined),
    ]);
    expect(first.acceptEvent).toHaveBeenCalledOnce();
    expect(second.acceptEvent).toHaveBeenCalledOnce();
    expect(first.interpretCanonicalEvent).toHaveBeenCalledOnce();
    expect(second.interpretCanonicalEvent).toHaveBeenCalledOnce();
  });

  it('passes WhatsApp and website text through the same accepted session and workflow boundary', async () => {
    const userId = 'whatsapp:+94770000001';
    const whatsapp = createInboundConversationEvent({
      messageId: 'wa-1', from: userId, to: 'whatsapp:yana', timestamp: new Date(),
      type: 'text', content: { type: 'text', body: 'Plan a trip' },
    }, 'corr-wa');
    const website = createWebsiteConversationEvent({
      sourceEventId: 'web-1', correlationId: 'corr-web', userId,
      channel: 'website_ui', eventType: 'text',
      payload: { content: { type: 'text', body: 'Saturday works' } },
    });
    const accept = vi.spyOn(getConversationControlPlane(), 'acceptEvent').mockImplementation(async (event) => ({
      ...event, sessionId: 'session:shared', workflowId: 'trip-1', stateVersion: 4,
    }));
    const interpret = vi.spyOn(getConversationControlPlane(), 'interpretCanonicalEvent').mockResolvedValue(undefined);
    try {
      const processor = getCanonicalMessageProcessor();
      const first = await processor.process(whatsapp, async (event) => event);
      const second = await processor.process(website, async (event) => event);
      expect(first).toMatchObject({ sessionId: 'session:shared', workflowId: 'trip-1', stateVersion: 4 });
      expect(second).toMatchObject({ sessionId: 'session:shared', workflowId: 'trip-1', stateVersion: 4 });
      expect(first.eventId).not.toBe(second.eventId);
      expect(accept).toHaveBeenCalledTimes(2);
      expect(interpret).toHaveBeenCalledTimes(2);
    } finally { accept.mockRestore(); interpret.mockRestore(); }
  });

  it('does not execute a deterministic UI action after an idempotency rejection', async () => {
    const event = createWebsiteConversationEvent({
      sourceEventId: 'selection-1', correlationId: 'corr-ui', userId: 'whatsapp:+94770000001',
      channel: 'website_ui', eventType: 'ui_selection', workflowId: 'trip-1',
      expectedStateVersion: 2, payload: { action: 'select_day', selectedDay: 2 },
    });
    const accept = vi.spyOn(getConversationControlPlane(), 'acceptEvent')
      .mockResolvedValueOnce({ ...event, sessionId: 'session:shared', stateVersion: 2 })
      .mockRejectedValueOnce(new Error('duplicate'));
    const authorize = vi.spyOn(getConversationControlPlane(), 'authorizeDeterministicUiAction').mockResolvedValue(true);
    const execute = vi.fn().mockResolvedValue('selected');
    const interpret = vi.spyOn(getConversationControlPlane(), 'interpretCanonicalEvent').mockResolvedValue(undefined);
    try {
      const processor = getCanonicalMessageProcessor();
      await expect(processor.process(event, execute)).resolves.toBe('selected');
      await expect(processor.process(event, execute)).rejects.toThrow('duplicate');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(interpret).not.toHaveBeenCalled();
    } finally { accept.mockRestore(); authorize.mockRestore(); interpret.mockRestore(); }
  });

  it('skips LLM interpretation only after ControlPlane validates the bound itinerary selection', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'day-selection', correlationId: 'corr-day-selection',
      userId: 'whatsapp:+94770000001', channel: 'website_ui', eventType: 'ui_selection', workflowId: 'trip-1',
      expectedStateVersion: 4, payload: { action: 'select_day', selectedDay: 2 } });
    const plan = { acceptEvent: vi.fn(async () => ({ ...event, stateVersion: 4 })),
      authorizeDeterministicUiAction: vi.fn(async () => true),
      interpretCanonicalEvent: vi.fn(async () => { throw new Error('LLM must not be called'); }) } as any;
    const runAction = vi.fn(async () => 'day selected');
    await expect(new CanonicalMessageProcessor(plan).process(event, runAction)).resolves.toBe('day selected');
    expect(plan.authorizeDeterministicUiAction).toHaveBeenCalledOnce();
    expect(plan.interpretCanonicalEvent).not.toHaveBeenCalled();
    expect(runAction).toHaveBeenCalledOnce();
  });

  it('rejects a stale deterministic UI selection without invoking LLM or the action handler', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'stale-day-selection', correlationId: 'corr-stale-day',
      userId: 'whatsapp:+94770000001', channel: 'website_ui', eventType: 'ui_selection', workflowId: 'trip-1',
      expectedStateVersion: 4, payload: { action: 'select_day', selectedDay: 2 } });
    const stale = new LLMServiceError('The itinerary selection is stale', 'STALE_WORKFLOW', false);
    const controlPlane = { acceptEvent: vi.fn(async () => ({ ...event, stateVersion: 4 })),
      authorizeDeterministicUiAction: vi.fn(async () => { throw stale; }),
      interpretCanonicalEvent: vi.fn(), recordRejectedEvent: vi.fn(async () => undefined) } as any;
    const runAction = vi.fn();
    await expect(new CanonicalMessageProcessor(controlPlane).process(event, runAction)).rejects.toBe(stale);
    expect(controlPlane.interpretCanonicalEvent).not.toHaveBeenCalled();
    expect(controlPlane.recordRejectedEvent).toHaveBeenCalledWith(expect.objectContaining({ eventId: event.eventId }));
    expect(runAction).not.toHaveBeenCalled();
  });

  it.each([
    ['form', 'form_submission', { formType: 'hotel', fields: { location: 'Galle' } }],
    ['card action', 'ui_action', { action: 'show_details', resultId: 'place-1' }],
  ] as const)('runs %s through semantic interpretation before CORE callback', async (_name, eventType, payload) => {
    const event = createWebsiteConversationEvent({ sourceEventId: `semantic-${eventType}`,
      correlationId: `corr-${eventType}`, userId: 'whatsapp:+94770000001',
      channel: eventType === 'form_submission' ? 'website_form' : 'website_ui', eventType: eventType as any,
      payload: payload as Record<string, unknown> });
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockResolvedValue(event);
    const semantic = { analysis: { command: 'details', entities: { selection: 2, resultId: 'place-2' } },
      decision: { action: 'no_op' } } as any;
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent').mockResolvedValue(semantic);
    const execute = vi.fn(async (_accepted, plan) => plan);
    try {
      await expect(getCanonicalMessageProcessor().process(event, execute)).resolves.toBe(semantic);
      expect(interpret).toHaveBeenCalledWith(event);
      expect(execute).toHaveBeenCalledWith(event, semantic, undefined);
    } finally { accept.mockRestore(); interpret.mockRestore(); }
  });

  it('runs a WhatsApp button through semantic interpretation before CORE callback', async () => {
    const event = createInboundConversationEvent({ messageId: 'button-semantic', from: 'whatsapp:+94770000001',
      to: 'whatsapp:yana', timestamp: new Date(), type: 'interactive', inputType: 'interactive',
      content: { type: 'interactive', interactionType: 'button_reply', selectedId: 'hotel:1', selectedTitle: 'View hotel' } }, 'corr-button');
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockResolvedValue(event);
    const semantic = { decision: { action: 'no_op' } } as any;
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent').mockResolvedValue(semantic);
    const execute = vi.fn(async (_accepted, plan) => plan);
    try {
      await expect(getCanonicalMessageProcessor().process(event, execute)).resolves.toBe(semantic);
      expect(interpret).toHaveBeenCalledWith(event);
    } finally { accept.mockRestore(); interpret.mockRestore(); }
  });

  it('resolves a server-bound result action before semantic interpretation and passes the verified selection to CORE', async () => {
    const event = createInboundConversationEvent({ messageId: 'bound-result-action', from: 'whatsapp:+94770000001',
      to: 'whatsapp:yana', timestamp: new Date(), type: 'interactive', inputType: 'interactive',
      content: { type: 'interactive', interactionType: 'button_reply', selectedId: 'yana1.opaque.signature' },
      metadata: { provider: 'meta' } }, 'corr-bound-result');
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockImplementation(async accepted => accepted);
    const resolve = vi.spyOn(controlPlane, 'resolveBoundResultAction').mockResolvedValue({
      operation: 'details', position: 2, resultId: 'place-2', workflow: 'restaurant',
      workflowId: 'restaurant-session', workflowRevision: 5,
    });
    const semantic = { analysis: { command: 'details', entities: { selection: 2, resultId: 'place-2' } },
      decision: { action: 'no_op' } } as any;
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent').mockResolvedValue(semantic);
    const execute = vi.fn(async (_accepted, plan) => plan);
    try {
      await expect(getCanonicalMessageProcessor().process(event, execute)).resolves.toBe(semantic);
      expect(interpret.mock.calls[0]?.[0]).toMatchObject({
        payload: { content: { selectedId: 'details 2' } },
        metadata: { authorizedUiAction: 'details 2', authorizedUiWorkflowId: 'restaurant-session',
          authorizedUiWorkflowRevision: 5, authorizedUiResultId: 'place-2' },
      });
      expect(execute.mock.calls[0]?.[0]).toMatchObject({ metadata: { authorizedUiAction: 'details 2' } });
    } finally { resolve.mockRestore(); accept.mockRestore(); interpret.mockRestore(); }
  });

  it('resolves a pending-switch UI confirmation before interpretation but keeps CORE in the path', async () => {
    const event = createInboundConversationEvent({ messageId: 'bound-switch-confirm', from: 'whatsapp:+94770000001',
      to: 'whatsapp:yana', timestamp: new Date(), type: 'interactive', inputType: 'interactive',
      content: { type: 'interactive', interactionType: 'button_reply', selectedId: 'yana2.signed-confirmation.signature' },
      metadata: { provider: 'meta' } }, 'corr-bound-switch-confirm');
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockImplementation(async accepted => accepted);
    const resolvePending = vi.spyOn(controlPlane, 'resolveBoundPendingSwitchAction').mockResolvedValue({
      choice: 'confirm', workflow: 'hotel', workflowId: 'hotel-session', workflowRevision: 5,
    });
    const semantic = { decision: { action: 'switch_flow', targetFlow: 'excursion' } } as any;
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent').mockResolvedValue(semantic);
    const handle = vi.fn(async (accepted: any, plan: any) => ({ accepted, plan }));
    try {
      const result = await new CanonicalMessageProcessor(controlPlane).process(event, handle);
      expect(interpret).toHaveBeenCalledWith(expect.objectContaining({
        payload: { content: expect.objectContaining({ selectedId: 'Yes', selectedTitle: 'Yes' }) },
        metadata: expect.objectContaining({ authorizedUiAction: 'Yes',
          authorizedPendingSwitchWorkflowId: 'hotel-session', authorizedPendingSwitchWorkflowRevision: 5,
          authorizedPendingSwitchChoice: 'confirm' }),
      }));
      expect(handle).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({
        authorizedUiAction: 'Yes', authorizedPendingSwitchChoice: 'confirm',
      }) }), semantic, undefined);
      expect(result).toMatchObject({ plan: semantic });
    } finally { interpret.mockRestore(); resolvePending.mockRestore(); accept.mockRestore(); }
  });

  it('uses the same canonical idempotency identity when a signed Meta result action is redelivered with a new provider message ID', async () => {
    const makeEvent = (messageId: string) => createInboundConversationEvent({ messageId,
      from: 'whatsapp:+94770000001', to: 'whatsapp:yana', timestamp: new Date(), type: 'interactive',
      inputType: 'interactive', content: { type: 'interactive', interactionType: 'button_reply',
        selectedId: 'yana1.signed-action-token.signature' }, metadata: { provider: 'meta' } }, `corr-${messageId}`);
    const controlPlane = getConversationControlPlane();
    const captured: any[] = [];
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockImplementation(async event => { captured.push(event); return event; });
    const resolve = vi.spyOn(controlPlane, 'resolveBoundResultAction').mockResolvedValue(null);
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent').mockResolvedValue({ decision: { action: 'no_op' } } as any);
    const processor = getCanonicalMessageProcessor();
    try {
      await processor.process(makeEvent('meta-message-1'), async () => undefined);
      await processor.process(makeEvent('meta-message-2'), async () => undefined);
      expect(captured[0].sourceEventId).not.toBe(captured[1].sourceEventId);
      expect(captured[0].idempotencyKey).toBe(captured[1].idempotencyKey);
      expect(captured[0].idempotencyKey).not.toBe(makeEvent('meta-message-3').idempotencyKey);
    } finally { interpret.mockRestore(); resolve.mockRestore(); accept.mockRestore(); }
  });

  it('rejects a signed result action when the semantic proposal changes its operation or result', async () => {
    const event = createInboundConversationEvent({ messageId: 'bound-result-mismatch', from: 'whatsapp:+94770000001',
      to: 'whatsapp:yana', timestamp: new Date(), type: 'interactive', inputType: 'interactive',
      content: { type: 'interactive', interactionType: 'button_reply', selectedId: 'yana1.opaque.signature' },
      metadata: { provider: 'meta' } }, 'corr-bound-result-mismatch');
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockImplementation(async accepted => accepted);
    const resolve = vi.spyOn(controlPlane, 'resolveBoundResultAction').mockResolvedValue({
      operation: 'details', position: 2, resultId: 'place-2', workflow: 'restaurant',
      workflowId: 'restaurant-session', workflowRevision: 5,
    });
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent').mockResolvedValue({
      analysis: { command: 'book', entities: { selection: 2, resultId: 'place-2' } },
    } as any);
    const reject = vi.spyOn(controlPlane, 'recordRejectedEvent').mockResolvedValue();
    const execute = vi.fn();
    try {
      await expect(getCanonicalMessageProcessor().process(event, execute)).rejects.toMatchObject({ code: 'STALE_WORKFLOW' });
      expect(reject).toHaveBeenCalledWith(expect.objectContaining({ eventId: event.eventId,
        idempotencyKey: expect.not.stringMatching(event.idempotencyKey) }));
      expect(execute).not.toHaveBeenCalled();
    } finally {
      reject.mockRestore(); interpret.mockRestore(); resolve.mockRestore(); accept.mockRestore();
    }
  });

  it('keeps a signed result action non-executable when semantic interpretation must be retried', async () => {
    const event = createInboundConversationEvent({ messageId: 'bound-result-timeout', from: 'whatsapp:+94770000001',
      to: 'whatsapp:yana', timestamp: new Date(), type: 'interactive', inputType: 'interactive',
      content: { type: 'interactive', interactionType: 'button_reply', selectedId: 'yana1.opaque.signature' },
      metadata: { provider: 'meta' } }, 'corr-bound-result-timeout');
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockImplementation(async accepted => accepted);
    const resolve = vi.spyOn(controlPlane, 'resolveBoundResultAction').mockResolvedValue({
      operation: 'request', position: 2, resultId: 'place-2', workflow: 'hotel',
      workflowId: 'hotel-session', workflowRevision: 5,
    });
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent')
      .mockRejectedValue(new LLMServiceError('timeout', 'PROVIDER_TIMEOUT', true));
    const execute = vi.fn(async (_event, plan, failure) => ({ plan, failure }));
    try {
      await expect(getCanonicalMessageProcessor().process(event, execute)).resolves.toMatchObject({
        plan: undefined, failure: { category: 'transient_provider_failure', retryable: true },
      });
      expect(execute.mock.calls[0]?.[0]).toMatchObject({ metadata: { authorizedUiAction: 'book 2' } });
      expect(execute).toHaveBeenCalledOnce();
    } finally { interpret.mockRestore(); resolve.mockRestore(); accept.mockRestore(); }
  });

  it('passes recognised transient model failure to an independently authorised callback without a plan', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'form-timeout', correlationId: 'corr-timeout',
      userId: 'whatsapp:+94770000001', channel: 'website_form', eventType: 'form_submission',
      payload: { formType: 'hotel', fields: { location: 'Galle' } } });
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockResolvedValue(event);
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent')
      .mockRejectedValue(new LLMServiceError('timeout', 'PROVIDER_TIMEOUT', true));
    const execute = vi.fn(async (_event, plan, failure) => ({ plan, failure }));
    try {
      await expect(getCanonicalMessageProcessor().process(event, execute)).resolves.toMatchObject({
        plan: undefined, failure: { category: 'transient_provider_failure', code: 'PROVIDER_TIMEOUT' },
      });
      expect(execute).toHaveBeenCalledOnce();
    } finally { accept.mockRestore(); interpret.mockRestore(); }
  });

  it('passes a bounded provider cooldown to the canonical failure handler', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'rate-limited', correlationId: 'corr-rate-limited',
      userId: 'whatsapp:+94770000001', channel: 'website_form', eventType: 'form_submission',
      payload: { formType: 'hotel', fields: { location: 'Galle' } } });
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockResolvedValue(event);
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent')
      .mockRejectedValue(new LLMServiceError('rate limited', 'PROVIDER_RATE_LIMITED', true,
        { status: 429, retryAfterMs: 22_000 }));
    const execute = vi.fn(async (_event, plan, failure) => ({ plan, failure }));
    try {
      await expect(getCanonicalMessageProcessor().process(event, execute)).resolves.toMatchObject({
        plan: undefined, failure: { category: 'transient_provider_failure', code: 'PROVIDER_RATE_LIMITED',
          retryable: true, retryAfterMs: 22_000 },
      });
    } finally { accept.mockRestore(); interpret.mockRestore(); }
  });

  it('does not swallow configuration or programming failures as model failures', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'bad-config', correlationId: 'corr-config',
      userId: 'whatsapp:+94770000001', channel: 'website_ui', eventType: 'ui_action', payload: { action: 'select_day' } });
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockResolvedValue(event);
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent')
      .mockRejectedValue(new LLMServiceError('key missing', 'MISSING_API_KEY', false));
    const execute = vi.fn();
    try {
      await expect(getCanonicalMessageProcessor().process(event, execute)).rejects.toMatchObject({ code: 'MISSING_API_KEY' });
      expect(execute).not.toHaveBeenCalled();
    } finally { accept.mockRestore(); interpret.mockRestore(); }
  });

  it('allows an independently authorised form commit to proceed while surfacing configuration failure', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'form-config', correlationId: 'corr-form-config',
      userId: 'whatsapp:+94770000001', channel: 'website_form', eventType: 'form_submission', workflowId: 'hotel-1',
      expectedStateVersion: 2, payload: { formType: 'hotel', fields: { location: 'Galle' } } });
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockResolvedValue(event);
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent')
      .mockRejectedValue(new LLMServiceError('key missing', 'MISSING_API_KEY', false));
    const execute = vi.fn(async (_event, _plan, failure) => failure);
    try {
      await expect(getCanonicalMessageProcessor().process(event, execute)).resolves.toMatchObject({
        category: 'configuration_error', code: 'MISSING_API_KEY',
      });
      expect(execute).toHaveBeenCalledOnce();
    } finally { accept.mockRestore(); interpret.mockRestore(); }
  });

  it('classifies malformed model output as non-executable and never supplies a semantic plan', async () => {
    const event = createWebsiteConversationEvent({ sourceEventId: 'bad-output', correlationId: 'corr-output',
      userId: 'whatsapp:+94770000001', channel: 'website_ui', eventType: 'ui_action', payload: { action: 'select_day' } });
    const controlPlane = getConversationControlPlane();
    const accept = vi.spyOn(controlPlane, 'acceptEvent').mockResolvedValue(event);
    const interpret = vi.spyOn(controlPlane, 'interpretCanonicalEvent')
      .mockRejectedValue(new LLMServiceError('invalid response', 'PARSE_ERROR', false));
    const execute = vi.fn(async (_event, plan, failure) => ({ plan, failure }));
    try {
      await expect(getCanonicalMessageProcessor().process(event, execute)).resolves.toMatchObject({
        plan: undefined, failure: { category: 'invalid_model_proposal', code: 'PARSE_ERROR' },
      });
    } finally { accept.mockRestore(); interpret.mockRestore(); }
  });
});
