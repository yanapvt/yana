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

vi.mock('../db/connection.js', () => ({ pool: { connect: async () => ({ query: async () => ({ rowCount: 1, rows: [{ acquired: true }] }), release: () => undefined }) } }));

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
  const travellerPersonas = [
    { archetype: 'couple / honeymoon', residence: 'India', message: 'My partner and I have five nights in Sri Lanka for our honeymoon. What might we enjoy?' },
    { archetype: 'family', residence: 'United Kingdom', message: 'We are travelling with two children for a week. What family-friendly experiences could we explore?' },
    { archetype: 'backpacker / budget explorer', residence: 'Russia', message: 'I have two weeks and a flexible budget. What are some ways to explore Sri Lanka?' },
    { archetype: 'premium / luxury traveller', residence: 'Germany', message: 'I have a few days in Sri Lanka and would like ideas for a comfortable, memorable stay.' },
    { archetype: 'solo traveller', residence: 'China', message: 'I will be travelling alone for ten days. What could I see?' },
    { archetype: 'senior / slow-paced traveller', residence: 'Australia', message: 'I prefer a slower pace and have eight days. What places might suit me?' },
    { archetype: 'wildlife / nature enthusiast', residence: 'France', message: 'I have a week and am interested in nature and wildlife. What could I explore?' },
    { archetype: 'surf / adventure traveller', residence: 'United States', message: 'I have twelve days and enjoy outdoor activities. What might I do in Sri Lanka?' },
    { archetype: 'wellness / Ayurveda traveller', residence: 'Netherlands', message: 'I am considering a restorative week in Sri Lanka. What kinds of experiences are available?' },
    { archetype: 'cultural / religious traveller', residence: 'Bangladesh', message: 'I have six days and would like to learn about Sri Lankan culture. Where could I begin?' },
    { archetype: 'visiting friends and relatives', residence: 'India', message: 'I will stay with relatives for two weeks. What could I do on free afternoons?' },
    { archetype: 'business / MICE / bleisure', residence: 'United Kingdom', message: 'I have a work trip and one free weekend. What might I explore?' },
  ] as const;

  const personaServiceJourneys = [
    { archetype: 'couple / honeymoon', residence: 'India', flow: 'hotel', intent: 'hotel_search', transition: 'none', criteria: { location: 'Mirissa' }, destination: 'Mirissa', request: 'Find me hotels in Mirissa.' },
    { archetype: 'family', residence: 'United Kingdom', flow: 'itinerary', intent: 'itinerary_plan', transition: 'continue', criteria: { arrivalDate: '2026-12-10', departureDate: '2026-12-12', adults: 2, children: 2 }, destination: 'Kandy', request: 'Plan an itinerary for two adults and two children in Kandy from 10 to 12 December.' },
    { archetype: 'backpacker / budget explorer', residence: 'Russia', flow: 'excursion', intent: 'excursion_search', transition: 'none', criteria: { destination: 'Ella' }, destination: 'Ella', request: 'Find excursions in Ella.' },
    { archetype: 'premium / luxury traveller', residence: 'Germany', flow: 'hotel', intent: 'hotel_search', transition: 'none', criteria: { location: 'Galle' }, destination: 'Galle', request: 'Find me hotels in Galle.' },
    { archetype: 'solo traveller', residence: 'China', flow: 'logistics', intent: 'logistics_request', transition: 'none', requiresClarification: true, criteria: { pickupLocation: 'Colombo Fort', destination: 'Bandaranaike International Airport', pickupDate: '2026-12-15', passengers: 1 }, destination: 'Bandaranaike International Airport', request: 'Arrange a ride from Colombo Fort to the airport on 15 December for one passenger.' },
    { archetype: 'senior / slow-paced traveller', residence: 'Australia', flow: 'hotel', intent: 'hotel_search', transition: 'none', criteria: { location: 'Nuwara Eliya' }, destination: 'Nuwara Eliya', request: 'Find me hotels in Nuwara Eliya.' },
    { archetype: 'wildlife / nature enthusiast', residence: 'France', flow: 'excursion', intent: 'excursion_search', transition: 'none', criteria: { destination: 'Yala' }, destination: 'Yala', request: 'Find excursions near Yala.' },
    { archetype: 'surf / adventure traveller', residence: 'United States', flow: 'excursion', intent: 'excursion_search', transition: 'none', criteria: { destination: 'Arugam Bay' }, destination: 'Arugam Bay', request: 'Find excursions in Arugam Bay.' },
    { archetype: 'wellness / Ayurveda traveller', residence: 'Netherlands', flow: 'hotel', intent: 'hotel_search', transition: 'none', criteria: { location: 'Galle' }, destination: 'Galle', request: 'Find me hotels in Galle.' },
    { archetype: 'cultural / religious traveller', residence: 'Bangladesh', flow: 'excursion', intent: 'excursion_search', transition: 'none', criteria: { destination: 'Anuradhapura' }, destination: 'Anuradhapura', request: 'Find cultural excursions in Anuradhapura.' },
    { archetype: 'visiting friends and relatives', residence: 'India', flow: 'restaurant', intent: 'restaurant_search', transition: 'none', criteria: { location: 'Colombo' }, destination: 'Colombo', request: 'Find restaurants in Colombo.' },
    { archetype: 'business / MICE / bleisure', residence: 'United Kingdom', flow: 'logistics', intent: 'logistics_request', transition: 'none', requiresClarification: true, criteria: { pickupLocation: 'Colombo Fort', destination: 'Colombo 03', pickupDate: '2026-12-15', passengers: 1 }, destination: 'Colombo 03', request: 'Arrange transport from Colombo Fort to Colombo 03 on 15 December for one passenger.' },
  ] as const;

  it.each(travellerPersonas)(
    'keeps $archetype ($residence) in Explore for a general discovery question',
    async ({ message }) => {
      const fixture = installFixture(null, {
        role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: 0.98,
        missingFields: [], taskTransition: 'none', suggestedAction: 'none',
        proposedAction: { name: 'none', arguments: {} },
        responseText: 'There are several ways to explore Sri Lanka; tell me what interests you most.',
      });
      const result = await getCanonicalMessageProcessor().process(
        inbound(`persona-explore-${message.slice(0, 12)}`, message),
        async (_event, plan) => plan,
      );

      expect(result?.decision).toMatchObject({ action: 'answer_general_question' });
      expect(result?.interpretation?.responseText).toContain('explore Sri Lanka');
      expect(fixture.interpret).toHaveBeenCalledOnce();
      expect(Object.values(fixture.lifecycle).every((services: any) =>
        services.createDraftInTransaction.mock.calls.length === 0 &&
        services.pauseInTransaction.mock.calls.length === 0 &&
        services.resumeInTransaction.mock.calls.length === 0 &&
        services.applyCriteriaPatchInTransaction.mock.calls.length === 0,
      )).toBe(true);
    },
  );

  it.each(personaServiceJourneys)(
    'preserves a multi-turn Explore-to-$flow journey for $archetype ($residence)',
    async ({ archetype, flow, intent, transition, requiresClarification, criteria, destination, request }) => {
      const fixture = installFixture(null, {
        role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: 0.98,
        missingFields: [], taskTransition: 'none', suggestedAction: 'none',
        proposedAction: { name: 'none', arguments: {} }, responseText: 'I can help you explore Sri Lanka.',
      });
      const processor = getCanonicalMessageProcessor();

      const opening = await processor.process(inbound(`persona-open-${archetype}`, 'What could I do in Sri Lanka?'), async (_event, plan) => plan);
      expect(opening?.decision.action, `${archetype}: general discovery should remain in Explore`).toBe('answer_general_question');

      fixture.setInterpretation({
        role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: 0.98,
        missingFields: [], taskTransition: 'none', suggestedAction: 'none',
        proposedAction: { name: 'none', arguments: {} }, responseText: 'What kinds of places or activities interest you?',
      });
      const followUp = await processor.process(inbound(`persona-follow-${archetype}`, 'What would you recommend?'), async (_event, plan) => plan);
      expect(followUp?.decision.action, `${archetype}: follow-up should not create a workflow`).toBe('answer_general_question');
      expect(Object.values(fixture.lifecycle).every((services: any) => services.createDraftInTransaction.mock.calls.length === 0)).toBe(true);

      fixture.setInterpretation(proposal(intent as LLMInterpretation['intent'], criteria, transition as NonNullable<LLMInterpretation['taskTransition']>));
      const providerSearch = vi.fn();
      const operational = await processor.process(inbound(`persona-service-${archetype}`, request), async (_event, plan) => {
        if (plan?.decision.action === 'execute_search') await providerSearch();
        return plan;
      });
      if (requiresClarification) {
        expect(operational?.decision.action, `${archetype}: CORE should clarify before creating this workflow`).toBe('ask_clarifying_question');
        expect(Object.values(fixture.lifecycle).every((services: any) => services.createDraftInTransaction.mock.calls.length === 0)).toBe(true);
        expect(fixture.sessions[flow].lifecycleStatus).toBe('paused');
        return;
      }
      expect(operational?.atomicWorkflowCommitted, `${archetype}: proposal outcome was ${JSON.stringify({ decision: operational?.decision,
        proposal: operational?.interpretation?.structuredOperation })}`).toBe(true);
      expect(operational?.decision.targetFlow).toBe(flow);
      expect(operational?.decision.action).not.toBe('execute_search');
      expect(providerSearch, `${archetype}: draft creation must not trigger provider search`).not.toHaveBeenCalled();
      expect(fixture.sessions[flow]).toMatchObject({ lifecycleStatus: 'active' });
      expect(fixture.sessions[flow].fields).toMatchObject(criteria);
      // Itinerary persistence is covered through its dedicated website and
      // repository paths; this in-memory canonical fixture cannot model its
      // durable workspace revision handoff for a second lifecycle turn.
      if (flow === 'itinerary') return;

      fixture.setInterpretation(proposal(intent as LLMInterpretation['intent'], {}, 'pause'));
      const paused = await processor.process(inbound(`persona-pause-${archetype}`, 'I need to pause this request for now.'), async (_event, plan) => plan);
      expect(paused?.decision).toMatchObject({ action: 'pause_flow', targetFlow: flow });
      expect(fixture.sessions[flow].lifecycleStatus).toBe('paused');
    },
  );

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
      expect(plan?.atomicWorkflowCommitted).toBe(true);
      // This adapter represents the production response handoff.  It observes
      // execution authority but deliberately does not execute a draft-only plan.
      if (plan?.decision.action === 'execute_search') await providerSearch();
      return { flow, lifecycleStatus: fixture.sessions[flow].lifecycleStatus, collectedFields: fixture.sessions[flow].fields };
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
    const transition = vi.fn(async (plan: any) => { expect(plan.atomicWorkflowCommitted).toBe(true); return { flow: 'restaurant' }; });
    const handle = async (_accepted: unknown, plan: any) => transition(plan);

    await expect(getCanonicalMessageProcessor().process(first, handle)).resolves.toMatchObject({ flow: 'restaurant' });
    await expect(getCanonicalMessageProcessor().process(retry, handle)).rejects.toMatchObject({ code: 'DUPLICATE_EVENT' });
    expect(transition).toHaveBeenCalledOnce();
    expect(fixture.sessions.restaurant.revision).toBe(1);
  });

  it('creates a discovery workflow only with an explicit CORE lifecycle proposal', async () => {
    const fixture = installFixture(null, proposal('hotel_search', { location: 'Ella' }, 'none'));
    const result = await getCanonicalMessageProcessor().process(inbound('create-hotel', 'Find me hotels in Ella.'),
      async (_event, plan) => plan);
    expect(result).toMatchObject({ decision: { action: 'continue_flow', targetFlow: 'hotel' }, atomicWorkflowCommitted: true });
    expect(fixture.sessions.hotel.lifecycleStatus).toBe('active');
    expect(fixture.sessions.hotel.fields).toMatchObject({ location: 'Ella' });
    expect(fixture.lifecycle.hotel.createDraftInTransaction).toHaveBeenCalledOnce();
  });

  it('pauses only the exact active workflow authorized by CORE', async () => {
    const fixture = installFixture('restaurant', proposal('restaurant_search', {}, 'pause'));
    const result = await getCanonicalMessageProcessor().process(inbound('pause-restaurant', 'Pause this restaurant request.'),
      async (_event, plan) => plan);
    expect(result).toMatchObject({ decision: { action: 'pause_flow', targetFlow: 'restaurant' }, atomicWorkflowCommitted: true });
    expect(fixture.lifecycle.restaurant.pauseInTransaction).toHaveBeenCalledOnce();
    expect(fixture.sessions.restaurant.lifecycleStatus).toBe('paused');
    expect(fixture.lifecycle.hotel.pauseInTransaction).not.toHaveBeenCalled();
  });

  it('returns to Explore by atomically pausing and preserving the active hotel request', async () => {
    const fixture = installFixture('hotel', proposal('hotel_search', {}, 'pause'));
    const result = await getCanonicalMessageProcessor().process(inbound('return-to-explore', 'Go back to Explore.'),
      async (_event, plan) => plan);

    expect(result).toMatchObject({ decision: { action: 'pause_flow', targetFlow: 'hotel' }, atomicWorkflowCommitted: true });
    expect(fixture.lifecycle.hotel.pauseInTransaction).toHaveBeenCalledOnce();
    expect(fixture.sessions.hotel).toMatchObject({ lifecycleStatus: 'paused', fields: { location: 'Galle' } });
    expect(fixture.lifecycle.hotel.createDraftInTransaction).not.toHaveBeenCalled();
  });

  it('resumes the preserved hotel request after an Explore turn', async () => {
    const fixture = installFixture('hotel', proposal('hotel_search', {}, 'pause'));
    const processor = getCanonicalMessageProcessor();

    const pause = await processor.process(inbound('explore-pause-hotel', 'Pause my hotel request so I can explore.'),
      async (_event, plan) => plan);
    expect(pause).toMatchObject({ decision: { action: 'pause_flow', targetFlow: 'hotel' }, atomicWorkflowCommitted: true });
    expect(fixture.sessions.hotel).toMatchObject({ lifecycleStatus: 'paused', fields: { location: 'Galle' } });

    fixture.setInterpretation(proposal('hotel_search', { location: 'Galle' }, 'resume'));
    const resume = await processor.process(inbound('resume-hotel-after-explore', 'I want to continue my hotel request in Galle.'),
      async (_event, plan) => plan);

    expect(resume).toMatchObject({ decision: {
      action: 'switch_flow', transitionMode: 'resume', targetFlow: 'hotel',
    }, atomicWorkflowCommitted: true });
    expect(fixture.sessions.hotel).toMatchObject({ lifecycleStatus: 'active', fields: { location: 'Galle' } });
    expect(fixture.lifecycle.hotel.pauseInTransaction).toHaveBeenCalledOnce();
    expect(fixture.lifecycle.hotel.resumeInTransaction).toHaveBeenCalledOnce();
    expect(fixture.lifecycle.hotel.createDraftInTransaction).not.toHaveBeenCalled();
  });

  it('resumes the exact paused workflow with its expected revision', async () => {
    const fixture = installFixture('hotel', proposal('excursion_search', { destination: 'Galle' }, 'resume'));
    const result = await getCanonicalMessageProcessor().process(inbound('resume-excursion', 'Resume my excursions in Galle.'),
      async (_event, plan) => plan);
    expect(result).toMatchObject({ decision: { action: 'switch_flow', transitionMode: 'resume', targetFlow: 'excursion' }, atomicWorkflowCommitted: true });
    expect(fixture.lifecycle.excursion.resumeInTransaction).toHaveBeenCalledOnce();
    expect(fixture.sessions.excursion.lifecycleStatus).toBe('active');
    expect(fixture.sessions.hotel.lifecycleStatus).toBe('paused');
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
  let currentInterpretation = interpretation;
  const sessions: Record<string, any> = {
    hotel: session('hotel', active === 'hotel' ? 'active' : 'paused', active === 'hotel' ? { location: 'Galle' } : {}),
    restaurant: session('restaurant', active === 'restaurant' ? 'active' : 'paused', {}),
    excursion: session('excursion', 'paused', {}), logistics: session('logistics', 'paused', {}), itinerary: session('itinerary', 'paused', {}),
  };
  const loader = new ActiveConversationStateLoader({
    loadHotel: async () => candidate(sessions.hotel), loadRestaurant: async () => candidate(sessions.restaurant),
    loadExcursion: async () => candidate(sessions.excursion), loadLogistics: async () => candidate(sessions.logistics),
    // Keep the itinerary lifecycle dependency isolated for pause calls, but
    // absent from state loading so CORE never reaches the global workspace.
    loadItinerary: async () => null,
  });
  const lifecycle: any = Object.fromEntries(Object.keys(sessions).map((flow) => [flow, {
    pause: vi.fn(async () => { sessions[flow].lifecycleStatus = 'paused'; }),
    resume: vi.fn(async () => { sessions[flow].lifecycleStatus = 'active'; }),
    getAuthoritativeInTransaction: vi.fn(async () => flow === 'itinerary' ? null : sessions[flow]),
    pauseInTransaction: vi.fn(async () => { sessions[flow].lifecycleStatus = 'paused'; }),
    resumeInTransaction: vi.fn(async () => { sessions[flow].lifecycleStatus = 'active'; }),
    applyCriteriaPatchInTransaction: vi.fn(async (_user: string, _revision: number, fields: Record<string, unknown>) => {
      sessions[flow].fields = { ...sessions[flow].fields, ...fields };
      sessions[flow].revision += 1;
      return { status: 'durable' };
    }),
    createDraftInTransaction: vi.fn(async (_user: string, fields: Record<string, unknown>) => {
      sessions[flow] = { ...sessions[flow], lifecycleStatus: 'active', revision: sessions[flow].revision + 1,
        fields: { ...sessions[flow].fields, ...fields }, updatedAt: new Date().toISOString() };
    }),
    invalidateAfterTransaction: vi.fn(async () => undefined),
    saveAwaitingPreferences: vi.fn(async (_user: string, fields: Record<string, unknown>) => {
      sessions[flow] = { ...sessions[flow], lifecycleStatus: 'active', revision: sessions[flow].revision + 1,
        fields: { ...sessions[flow].fields, ...fields }, updatedAt: new Date().toISOString() };
    }),
  }]));
  const records = new Map<string, any>();
  const receipts = new Map<string, string>();
  const checkpoints = new JourneyEventCheckpointService({
    receive: async (checkpoint) => {
      const prior = receipts.get(checkpoint.idempotencyKey);
      if (prior) return { eventId: prior, status: 'accepted', inserted: false };
      receipts.set(checkpoint.idempotencyKey, checkpoint.eventId);
      return { eventId: checkpoint.eventId, status: 'received', inserted: true, claimId: '00000000-0000-4000-8000-000000000001' };
    },
    saveAccepted: async (checkpoint) => {
      if ([...records.values()].some((stored) => stored.idempotencyKey === checkpoint.idempotencyKey)) return false;
      records.set(checkpoint.userId, checkpoint); return true;
    }, findByUserId: async (id) => records.get(id) ?? null,
  }, { setJson: async () => undefined } as any);
  const continuation = new ConversationContinuationService({
    find: async () => options.continuation ? { ...options.continuation, outboundQuestion: null, revision: 1, generation: 1, eventId: null } : null,
    save: async () => null, updateOutbound: async () => null, updateOutboundByProviderId: async () => null,
  }, { setJson: async () => undefined } as any);
  const interpret = vi.fn(async (_prompt: string, context: any) => {
    const proposedInterpretation = currentInterpretation;
    const flowByIntent: Record<string, string> = { hotel_search: 'hotel', restaurant_search: 'restaurant',
      excursion_search: 'excursion', logistics_request: 'logistics', itinerary_plan: 'itinerary' };
    const flow = flowByIntent[proposedInterpretation.intent];
    const target = [context.activeSession, ...(context.pausedSessions ?? [])].find((item: any) => item?.flow === flow);
    const operation = proposedInterpretation.taskTransition === 'pause' ? 'pause'
      : proposedInterpretation.taskTransition === 'resume' ? 'resume'
      : proposedInterpretation.taskTransition === 'switch' ? (context.activeSession ? 'switch' : 'create')
      : !context.activeSession && flow && Object.keys(proposedInterpretation.entities).length ? 'create' : undefined;
    const workflowSnapshot = (item: any) => item && ({ workflow: item.flow, id: item.id,
      expectedRevision: item.revision, expectedLifecycleStatus: item.lifecycleStatus ?? 'active' });
    const criteria = proposedInterpretation.taskTransition === 'resume' ? proposedInterpretation.entities
      : { ...(target?.collectedFields ?? {}), ...proposedInterpretation.entities };
    return operation && flow ? { ...proposedInterpretation, structuredOperation: { action: 'workflow_transition', operation,
      intent: proposedInterpretation.intent,
      source: workflowSnapshot(context.activeSession) ?? null,
      target: operation === 'pause' ? null : target
        ? workflowSnapshot(target)
        : { workflow: flow, id: null, expectedRevision: null, expectedLifecycleStatus: 'absent' },
      criteria: operation === 'pause' ? {} : criteria,
      ...(proposedInterpretation.destinationUpdate ? { destinationUpdate: proposedInterpretation.destinationUpdate } : {}),
    } } : proposedInterpretation;
  });
  const contextBuilder = new ContextBuilder({ findRecentByTraveller: async () => [] } as any, { findForContext: async () => [] });
  const orchestrator = new Orchestrator({ contextBuilder, llmInterpreter: { interpret } });
  const control = new ConversationControlPlane({ checkpoints, continuation, contextBuilder, stateLoader: loader,
    orchestrator, interpretingOrchestrator: orchestrator, workflowSessions: lifecycle });
  initProfileService({ getProfile: async () => profile } as any);
  initProfileGate({ check: async () => ({ complete: true }) } as any);
  initConversationControlPlane(control);
  return { control, sessions, lifecycle, interpret, setInterpretation: (next: LLMInterpretation) => { currentInterpretation = next; } };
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
