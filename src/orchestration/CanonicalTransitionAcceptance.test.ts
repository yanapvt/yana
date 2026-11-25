import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInboundConversationEvent } from './CanonicalConversationEvent.js';
import { ActiveConversationStateLoader } from './ActiveConversationStateLoader.js';
import { ConversationControlPlane, initConversationControlPlane } from './ConversationControlPlane.js';
import { ContextBuilder } from './ContextBuilder.js';
import { Orchestrator, type LLMInterpretation, type OrchestrationFlow } from './Orchestrator.js';
import { JourneyEventCheckpointService } from '../services/JourneyEventCheckpointService.js';
import { ConversationContinuationService } from '../services/ConversationContinuationService.js';
import { getCanonicalMessageProcessor } from '../services/CanonicalMessageProcessor.js';
import { initProfileGate } from '../services/profileGate.js';
import { initProfileService } from '../services/profileService.js';

const userId = 'whatsapp:+94770000111';
const profile = { id: 'profile-1', userId, revision: 1, form: {
  preferredName: 'Sam', phone: '+94770000111', email: 'sam@example.test', nationality: 'LK',
  language: 'en', currency: 'USD', marketingConsent: false,
}, createdAt: new Date(), updatedAt: new Date() } as any;

afterEach(() => {
  // Restore singleton wiring rather than allowing this isolated fixture to
  // bleed into unrelated tests.
  initConversationControlPlane();
  initProfileGate();
  initProfileService();
});

describe('canonical transition acceptance', () => {
  it.each([
    ['restaurant', 'restaurant_search', { location: 'Colombo' }],
    ['excursion', 'excursion_search', { destination: 'Kandy' }],
  ] as const)('moves hotel to %s through canonical interpretation without starting a provider search', async (flow, intent, fields) => {
    const fixture = installFixture('hotel', proposal(intent, fields, 'switch'));
    const event = inbound(`switch-${flow}`, flow === 'restaurant' ? 'Let’s look at restaurants in Colombo instead.' : 'Let’s look at activities in Kandy instead.');
    const providerSearch = vi.fn();

    const result = await getCanonicalMessageProcessor().process(event, async (_accepted, plan) => {
      expect(plan?.decision).toMatchObject({ action: 'switch_flow', targetFlow: flow });
      expect(plan?.decision.sessionPatch?.collectedFields).toMatchObject(fields);
      const active = await fixture.control.transitionToDraft(userId, plan!, event.payload.content.body as string);
      // This adapter represents the production response handoff.  It observes
      // execution authority but deliberately does not execute a draft-only plan.
      if (plan?.decision.action === 'execute_search') await providerSearch();
      return active;
    });

    expect(fixture.interpret).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ flow, lifecycleStatus: 'active', collectedFields: fields });
    expect(fixture.sessions.hotel.lifecycleStatus).toBe('paused');
    expect(fixture.sessions[flow].lifecycleStatus).toBe('active');
    expect(providerSearch).not.toHaveBeenCalled();
  });

  it('rejects duplicate canonical delivery before a second transition can persist', async () => {
    const fixture = installFixture('hotel', proposal('restaurant_search', { location: 'Colombo' }, 'switch'));
    const first = inbound('duplicate-switch', 'Let’s look at restaurants in Colombo instead.');
    const retry = inbound('duplicate-switch', 'Let’s look at restaurants in Colombo instead.');
    const transition = vi.fn(async (plan: any) => fixture.control.transitionToDraft(userId, plan, 'restaurants'));
    const handle = async (_accepted: unknown, plan: any) => transition(plan);

    await expect(getCanonicalMessageProcessor().process(first, handle)).resolves.toMatchObject({ flow: 'restaurant' });
    await expect(getCanonicalMessageProcessor().process(retry, handle)).rejects.toMatchObject({ code: 'DUPLICATE_EVENT' });
    expect(transition).toHaveBeenCalledOnce();
    expect(fixture.sessions.restaurant.revision).toBe(1);
  });

  it('continues a restaurant location answer through CORE without authorising a search', async () => {
    const fixture = installFixture('restaurant', proposal('restaurant_search', { location: 'Colombo' }, 'continue'), {
      continuation: { topic: 'restaurant', pendingQuestion: { text: 'Which town or area would you prefer for dining?', expectedAnswerType: 'location' } },
    });
    const event = inbound('restaurant-location', 'Colombo');
    const providerSearch = vi.fn();

    const result = await getCanonicalMessageProcessor().process(event, async (_accepted, plan) => {
      expect(plan?.decision).toMatchObject({ action: 'continue_flow', targetFlow: 'restaurant' });
      const patch = plan?.decision.sessionPatch?.collectedFields ?? {};
      await fixture.lifecycle.restaurant.saveAwaitingPreferences(userId, patch, { originalMessage: 'Colombo' });
      if (plan?.decision.action === 'execute_search') await providerSearch();
      return fixture.sessions.restaurant;
    });

    expect(result.fields).toMatchObject({ location: 'Colombo' });
    expect(fixture.sessions.restaurant.lifecycleStatus).toBe('active');
    expect(providerSearch).not.toHaveBeenCalled();
  });

  it('keeps hotel exploration and booking drafts non-operational until CORE authorises search', async () => {
    const explore = installFixture(null, proposal('hotel_search', { location: 'Galle' }, 'none', 'none'));
    const exploreEvent = inbound('hotel-explore', 'What are some nice places to stay around Galle?');
    const search = vi.fn();
    const explorePlan = await getCanonicalMessageProcessor().process(exploreEvent, async (_event, plan) => {
      if (plan?.decision.action === 'execute_search') await search();
      return plan;
    });
    expect(explorePlan?.decision.action).not.toBe('execute_search');
    expect(search).not.toHaveBeenCalled();

    const booking = installFixture(null, proposal('hotel_search', { location: 'Galle' }, 'none', 'ask_missing'));
    const bookingPlan = await getCanonicalMessageProcessor().process(inbound('hotel-booking', 'I want to book a hotel around Galle.'), async (_event, plan) => plan);
    expect(bookingPlan?.decision).toMatchObject({ action: 'continue_flow', targetFlow: 'hotel' });
    expect(bookingPlan?.decision.action).not.toBe('execute_search');
    expect(booking.interpret).toHaveBeenCalledOnce();

    const authorized = installFixture(null, proposal('hotel_search', {
      location: 'Galle', checkinDate: '2026-12-10', checkoutDate: '2026-12-12', guests: 2,
    }, 'none', 'execute_tool', 'search'));
    const authorizedSearch = vi.fn();
    const authorizedPlan = await getCanonicalMessageProcessor().process(
      inbound('hotel-authorized-search', 'Show me hotel options around Galle for these dates.'),
      async (_event, plan) => {
        if (plan?.decision.action === 'execute_search') await authorizedSearch();
        return plan;
      }
    );
    expect(authorizedPlan?.decision).toMatchObject({ action: 'execute_search', targetFlow: 'hotel' });
    expect(authorizedSearch).toHaveBeenCalledOnce();
  });
});

function proposal(intent: LLMInterpretation['intent'], entities: Record<string, unknown>, taskTransition: NonNullable<LLMInterpretation['taskTransition']>, suggestedAction: NonNullable<LLMInterpretation['suggestedAction']> = 'none', action: 'none' | 'search' = 'none'): LLMInterpretation {
  return { role: 'new_intent', intent, entities, confidence: 0.99, missingFields: [], taskTransition,
    suggestedAction, proposedAction: { name: action, arguments: {} }, responseText: 'I can help with that.' };
}

function inbound(sourceEventId: string, body: string) {
  return createInboundConversationEvent({ messageId: sourceEventId, from: userId, to: 'whatsapp:yana',
    timestamp: new Date('2026-11-21T00:00:00.000Z'), type: 'text', inputType: 'text', content: { type: 'text', body } }, `corr-${sourceEventId}`);
}

function installFixture(active: OrchestrationFlow | null, interpretation: LLMInterpretation,
  options: { continuation?: { topic: string; pendingQuestion: { text: string; expectedAnswerType: string } } } = {}) {
  const sessions: Record<string, any> = {
    hotel: session('hotel', active === 'hotel' ? 'active' : 'paused', active === 'hotel' ? { location: 'Galle' } : {}),
    restaurant: session('restaurant', active === 'restaurant' ? 'active' : 'paused', {}),
    excursion: session('excursion', 'paused', {}), logistics: session('logistics', 'paused', {}), itinerary: session('itinerary', 'paused', {}),
  };
  const loader = new ActiveConversationStateLoader({
    loadHotel: async () => candidate(sessions.hotel), loadRestaurant: async () => candidate(sessions.restaurant),
    loadExcursion: async () => candidate(sessions.excursion), loadLogistics: async () => candidate(sessions.logistics),
    // Keep the unrelated itinerary lifecycle dependency isolated for pause
    // calls, but absent from state loading so CORE never reaches the global
    // itinerary workspace singleton during this fixture.
    loadItinerary: async () => null,
  });
  const lifecycle: any = Object.fromEntries(Object.keys(sessions).map((flow) => [flow, {
    pause: vi.fn(async () => { sessions[flow].lifecycleStatus = 'paused'; }),
    resume: vi.fn(async () => { sessions[flow].lifecycleStatus = 'active'; }),
    saveAwaitingPreferences: vi.fn(async (_user: string, fields: Record<string, unknown>) => {
      sessions[flow] = { ...sessions[flow], lifecycleStatus: 'active', revision: sessions[flow].revision + 1,
        fields: { ...sessions[flow].fields, ...fields }, updatedAt: new Date().toISOString() };
    }),
  }]));
  const records = new Map<string, any>();
  const checkpoints = new JourneyEventCheckpointService({
    saveAccepted: async (checkpoint) => {
      if ([...records.values()].some((stored) => stored.idempotencyKey === checkpoint.idempotencyKey)) return false;
      records.set(checkpoint.userId, checkpoint); return true;
    }, findByUserId: async (id) => records.get(id) ?? null,
  }, { setJson: async () => undefined } as any);
  const continuation = new ConversationContinuationService({
    find: async () => options.continuation ? { ...options.continuation, outboundQuestion: null, revision: 1, generation: 1, eventId: null } : null,
    save: async () => null, updateOutbound: async () => null, updateOutboundByProviderId: async () => null,
  }, { setJson: async () => undefined } as any);
  const interpret = vi.fn(async () => interpretation);
  const contextBuilder = new ContextBuilder({ findRecentByTraveller: async () => [] } as any, { findForContext: async () => [] });
  const orchestrator = new Orchestrator({ contextBuilder, llmInterpreter: { interpret } });
  const control = new ConversationControlPlane({ checkpoints, continuation, contextBuilder, stateLoader: loader,
    orchestrator, interpretingOrchestrator: orchestrator, workflowSessions: lifecycle });
  initProfileService({ getProfile: async () => profile } as any);
  initProfileGate({ check: async () => ({ complete: true }) } as any);
  initConversationControlPlane(control);
  return { control, sessions, lifecycle, interpret };
}

function session(flow: string, lifecycleStatus: 'active' | 'paused', fields: Record<string, unknown>) {
  return { id: `${flow}-1`, revision: 0, lifecycleStatus, flow, state: 'awaiting_preferences',
    stage: 'awaiting_preferences', schema: `search_${flow === 'hotel' ? 'hotels' : flow === 'restaurant' ? 'restaurants' : flow === 'excursion' ? 'excursions' : flow}`,
    fields, requiredFields: ['location'], updatedAt: '2026-11-20T00:00:00.000Z' };
}

function candidate(value: any) {
  // A paused service is still supplied so ActiveConversationStateLoader can
  // verify that only the new authoritative workflow is selected as active.
  return value;
}
