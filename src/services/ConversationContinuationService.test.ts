import { describe, expect, it, vi } from 'vitest';
import { normalizeInboundMessage } from '../utils/messageNormalizer.js';
import { createInboundConversationEvent } from '../orchestration/CanonicalConversationEvent.js';
import { ContextBuilder, modelContext } from '../orchestration/ContextBuilder.js';
import type { OrchestrationResult } from '../orchestration/Orchestrator.js';
import type { ConversationContinuation, ConversationContinuationRepository } from '../storage/JourneyEventCheckpointRepository.js';
import { FixtureStateStore } from '../tests/fixtures/sessionStorage.js';
import { ConversationContinuationService } from './ConversationContinuationService.js';

const traveller = 'whatsapp:+94770000001';
function event(text: string, id: string) {
  return { ...createInboundConversationEvent(normalizeInboundMessage({ MessageSid: id,
    From: traveller, To: 'whatsapp:+14155238886', Body: text }), id),
    sessionId: 'session:continuation' };
}
function proposal(intent: string, question?: { text: string; expectedAnswerType: string }): OrchestrationResult {
  const flow = intent === 'excursion_search' ? 'excursion' : intent === 'hotel_search' ? 'hotel' : 'none';
  return { analysis: { role: 'new_intent' },
    interpretation: { role: 'new_intent', intent, entities: {}, confidence: 0.9,
    responseText: question?.text, followUpQuestion: question },
    decision: { action: 'answer_general_question', intent: intent as any,
    targetFlow: question ? flow : 'none', confidence: 0.9, entities: {}, missingFields: [], reason: 'test' },
    context: { activeSession: undefined } } as OrchestrationResult;
}
function acceptedAnswer(): OrchestrationResult {
  return { ...proposal('excursion_search'), analysis: { role: 'answer_to_current_question' },
    decision: { ...proposal('excursion_search').decision, action: 'continue_flow',
      targetFlow: 'excursion' } } as OrchestrationResult;
}
function observed(reply: string, flow?: 'hotel' | 'excursion') {
  return { reply, activeSession: flow ? { id: `${flow}-task`, flow,
    collectedFields: {}, requiredFields: [], missingFields: [] } : null, pausedSessions: [] };
}
function fixture() {
  let acceptedEventId = '';
  let state: ConversationContinuation | null = null;
  const repository: ConversationContinuationRepository = {
    find: async () => structuredClone(state),
    save: async (_user, _conversation, id, patch, reset) => {
      if (id !== acceptedEventId) return null;
      state = { ...structuredClone(patch), revision: (state?.revision ?? 0) + 1,
        generation: (state?.generation ?? 0) + Number(reset), eventId: id, acceptedEventId: id,
        destinationContext: reset ? null : state?.destinationContext ?? null };
      return structuredClone(state);
    },
    saveUnaccepted: async (_user, _conversation, id, expected, revision, patch) => {
      if ((state?.acceptedEventId ?? null) !== expected || (state?.revision ?? 0) !== revision || state?.eventId === id) return null;
      state = { ...structuredClone(patch), revision: revision + 1,
        generation: state?.generation ?? 0, eventId: id, acceptedEventId: expected,
        destinationContext: state?.destinationContext ?? null };
      return structuredClone(state);
    },
    commitDestination: async (_user, _conversation, id, revision, context) => {
      if ((state?.revision ?? 0) !== revision || state?.acceptedEventId !== id) return null;
      state = { ...state, destinationContext: structuredClone(context), revision: revision + 1,
        eventId: id, acceptedEventId: id };
      return structuredClone(state);
    },
    updateOutbound: async (_user, _conversation, id, status) => {
      if (!state?.outboundQuestion || state.outboundQuestion.eventId !== id || state.eventId !== id) return null;
      state.pendingQuestion = status === 'failed' ? state.outboundQuestion.priorQuestion ?? null
        : state.outboundQuestion.question;
      state.outboundQuestion.status = status;
      return structuredClone(state);
    },
    updateOutboundByProviderId: async () => null,
  };
  return { repository, accept: (id: string) => { acceptedEventId = id; } };
}

describe('structured conversational continuation (Phase 8 Stage 1)', () => {
  it('records only safe storage diagnostics when unaccepted continuation persistence fails', async () => {
    const base = fixture();
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const service = new ConversationContinuationService({ ...base.repository,
      saveUnaccepted: async () => { throw Object.assign(new Error('private traveller text'), { code: '23505' }); },
    }, new FixtureStateStore() as any);
    try {
      await expect(service.recordUnaccepted({ ...event('private traveller text', 'SM-unaccepted-failure'),
        metadata: { ...event('private traveller text', 'SM-unaccepted-failure').metadata,
          processingClaimId: '11111111-1111-4111-8111-111111111111' } }, null, 0,
      { topic: 'excursion', pendingQuestion: null, outboundQuestion: null }, 'clarification'))
        .rejects.toMatchObject({ status: 'failed' });
      expect(log).toHaveBeenCalledWith('conversation_continuation_persistence_failed', expect.objectContaining({
        stage: 'save_unaccepted_outcome', eventId: expect.any(String), storageCode: '23505',
      }));
      expect(JSON.stringify(log.mock.calls)).not.toContain('private traveller text');
    } finally { log.mockRestore(); }
  });

  it('surfaces a stale unaccepted continuation as a conflict', async () => {
    const base = fixture();
    const service = new ConversationContinuationService({ ...base.repository,
      saveUnaccepted: async () => null }, new FixtureStateStore() as any);
    await expect(service.recordUnaccepted(event('Which area?', 'SM-stale-unaccepted'), null, 0,
      { topic: 'excursion', pendingQuestion: null, outboundQuestion: null }, 'clarification'))
      .rejects.toMatchObject({ status: 'conflict' });
  });

  it('preserves activities and the location question for a short answer, then resets', async () => {
    const durable = fixture();
    const cache = new FixtureStateStore();
    const service = new ConversationContinuationService(durable.repository, cache as any);
    const activities = event('activities', 'SM-activities');
    durable.accept(activities.eventId);
    await service.record(activities, proposal('excursion_search',
      { text: 'Which area would you like to explore', expectedAnswerType: 'location' }),
      observed('Which area would you like to explore'));
    await service.recordOutbound(activities, 'provider_accepted');
    cache.clear();
    const colombo = event('Colombo', 'SM-colombo');
    durable.accept(colombo.eventId);
    const recovered = await new ConversationContinuationService(durable.repository,
      new FixtureStateStore() as any).load(colombo);
    expect(recovered).toMatchObject({ topic: 'excursion',
      pendingQuestion: { text: 'Which area would you like to explore', expectedAnswerType: 'location' } });
    const context = new ContextBuilder().build({ inboundMessage: normalizeInboundMessage({
      MessageSid: 'SM-colombo', From: traveller, To: 'whatsapp:+14155238886', Body: 'Colombo' }),
      text: 'Colombo', profileComplete: true, continuation: recovered,
      conversationHistory: [{ role: 'assistant', content: 'A generic welcome without a question mark.' }] });
    expect(modelContext(context)).toMatchObject({ conversationTopic: 'excursion',
      pendingQuestion: { expectedAnswerType: 'location' } });
    await service.record(colombo, acceptedAnswer(), observed('Got it, Colombo.', 'excursion'));
    expect((await service.load(colombo))?.topic).toBe('excursion');
    expect((await service.load(colombo))?.pendingQuestion).toBeNull();
    const reset = event('reset', 'SM-reset');
    durable.accept(reset.eventId);
    await service.reset(reset);
    expect(await service.load(reset)).toMatchObject({ topic: null, pendingQuestion: null, generation: 1 });
  });

  it('keeps accommodation and the airport clarification separate from a workflow', async () => {
    const durable = fixture();
    const service = new ConversationContinuationService(durable.repository, new FixtureStateStore() as any);
    const stay = event('A place near the airport with a beach view', 'SM-stay');
    durable.accept(stay.eventId);
    await service.record(stay, proposal('hotel_search',
      { text: 'Which airport do you mean', expectedAnswerType: 'airport' }),
      observed('Which airport do you mean'));
    await service.recordOutbound(stay, 'provider_accepted');
    expect(await service.load(stay)).toMatchObject({ topic: 'hotel',
      pendingQuestion: { expectedAnswerType: 'airport' } });
    const stale = event('late result', 'SM-stale');
    await expect(service.record(stale, proposal('excursion_search'), observed('Which area?', 'excursion')))
      .rejects.toMatchObject({ status: 'failed' });
    expect((await service.load(stay))?.topic).toBe('hotel');
  });

  it('uses the persisted workflow outcome instead of a service intent for the current topic', async () => {
    const durable = fixture();
    const service = new ConversationContinuationService(durable.repository, new FixtureStateStore() as any);
    const start = event('activities', 'SM-start-activity');
    durable.accept(start.eventId);
    await service.record(start, proposal('excursion_search'), observed('Tell me about activities.', 'excursion'));
    const side = event('What hotels are nearby?', 'SM-side-hotel');
    durable.accept(side.eventId);
    await service.record(side, proposal('hotel_search'), observed('Here are some stay ideas.', 'excursion'));
    expect(await service.load(side)).toMatchObject({ topic: 'excursion' });
    const switchEvent = event('Hotels', 'SM-switch-hotel');
    durable.accept(switchEvent.eventId);
    await service.record(switchEvent, proposal('hotel_search'), observed('Let us explore stays.', 'hotel'));
    expect(await service.load(switchEvent)).toMatchObject({ topic: 'hotel' });
  });

  it('does not allow a delayed pre-reset decision to restore the old topic', async () => {
    const durable = fixture();
    const service = new ConversationContinuationService(durable.repository, new FixtureStateStore() as any);
    const before = event('activities', 'SM-before-reset');
    durable.accept(before.eventId);
    await service.record(before, proposal('excursion_search'), observed('Activities?', 'excursion'));
    const reset = event('reset', 'SM-reset-boundary');
    durable.accept(reset.eventId);
    await service.reset(reset);
    await expect(service.record(before, proposal('hotel_search'), observed('Hotels?', 'hotel')))
      .rejects.toMatchObject({ status: 'failed' });
    const after = event('Hello', 'SM-after-reset');
    durable.accept(after.eventId);
    await service.record(after, proposal('general_inquiry'), observed('Hello again.'));
    expect(await service.load(after)).toMatchObject({ topic: null, pendingQuestion: null, generation: 1 });
  });

  it('keeps the pending location after model failure so the next short answer can use it', async () => {
    const durable = fixture();
    const service = new ConversationContinuationService(durable.repository, new FixtureStateStore() as any);
    const first = event('Activities', 'SM-question');
    durable.accept(first.eventId);
    await service.record(first, proposal('excursion_search',
      { text: 'Which area?', expectedAnswerType: 'location' }), observed('Which area?'));
    await service.commitDestination(first, 1,
      { current: 'Mirissa', comparisons: [], sourceEventId: first.eventId });
    await service.recordOutbound(first, 'provider_accepted');
    const failed = event('Can you help?', 'SM-model-failed');
    failed.metadata = { ...failed.metadata, lifecycleReceipt: true };
    durable.accept(failed.eventId);
    await service.record(failed, undefined, observed('I could not process that.'), true);
    expect(await service.load(failed)).toMatchObject({ topic: 'excursion', revision: 3,
      pendingQuestion: { text: 'Which area?', expectedAnswerType: 'location' },
      destinationContext: { current: 'Mirissa', comparisons: [], sourceEventId: first.eventId } });
    const answer = event('Colombo', 'SM-answer');
    const continuation = await service.load(answer);
    const context = new ContextBuilder().build({ inboundMessage: normalizeInboundMessage({
      MessageSid: 'SM-answer', From: traveller, To: 'whatsapp:+14155238886', Body: 'Colombo' }),
      text: 'Colombo', profileComplete: true, continuation });
    expect(context.pendingQuestion?.expectedAnswerType).toBe('location');
    durable.accept(answer.eventId);
    await service.record(answer, acceptedAnswer(), observed('Got it, Colombo.', 'excursion'));
    expect((await service.load(answer))?.pendingQuestion).toBeNull();
  });

  it('persists an Explore follow-up independently of an active excursion workflow', async () => {
    const durable = fixture();
    const service = new ConversationContinuationService(durable.repository, new FixtureStateStore() as any);
    const question = event('Where can I celebrate my honeymoon in Sri Lanka?', 'SM-honeymoon');
    durable.accept(question.eventId);
    const result: OrchestrationResult = {
      ...proposal('general_inquiry', { text: 'Which part of Sri Lanka would you like to celebrate in?',
        expectedAnswerType: 'destination' }),
      analysis: { role: 'new_intent' },
      interpretation: { role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: 0.95,
        responseText: 'Which part of Sri Lanka would you like to celebrate in?',
        followUpQuestion: { text: 'Which part of Sri Lanka would you like to celebrate in?',
          expectedAnswerType: 'destination' } },
      decision: { action: 'answer_general_question', intent: 'general_inquiry', targetFlow: 'excursion',
        confidence: 0.95, entities: {}, missingFields: [], reason: 'Ask a contextual destination follow-up.' },
      context: { activeSession: { id: 'excursion-active', flow: 'excursion', collectedFields: {},
        requiredFields: [], missingFields: [] } },
    } as OrchestrationResult;
    await service.record(question, result, observed(result.interpretation!.responseText!, 'excursion'));
    await service.recordOutbound(question, 'provider_accepted');

    const answer = event('In Mirissa', 'SM-mirissa');
    const stored = await service.load(answer);
    expect(stored).toMatchObject({ topic: 'explore', pendingQuestion: {
      text: 'Which part of Sri Lanka would you like to celebrate in?', expectedAnswerType: 'location',
    } });
    expect(stored?.pendingQuestion).not.toHaveProperty('workflowId');
  });

  it('recovers one clear delivered date question when the model omitted follow-up metadata', async () => {
    const durable = fixture();
    const service = new ConversationContinuationService(durable.repository, new FixtureStateStore() as any);
    const question = event('Can you make me a day plan?', 'SM-itinerary-date-question');
    durable.accept(question.eventId);
    const result = { ...proposal('general_inquiry'),
      analysis: { role: 'new_intent' },
      interpretation: { role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: 0.95,
        responseText: 'Sure—what day would you like the plan for?' },
      decision: { action: 'answer_general_question', intent: 'general_inquiry', targetFlow: 'none',
        confidence: 0.95, entities: {}, missingFields: [], reason: 'Answer the planning question.' },
    } as OrchestrationResult;
    await service.record(question, result, observed('Sure—what day would you like the plan for?'));

    const nextTurn = event('6 December', 'SM-itinerary-date-answer');
    const continuation = await service.load(nextTurn);
    expect(continuation).toMatchObject({ topic: 'explore', pendingQuestion: {
      text: 'Sure—what day would you like the plan for?', expectedAnswerType: 'date',
    } });
    const context = new ContextBuilder().build({ inboundMessage: normalizeInboundMessage({
      MessageSid: 'SM-itinerary-date-answer', From: traveller, To: 'whatsapp:+14155238886', Body: '6 December' }),
      text: '6 December', profileComplete: true, continuation });
    expect(context.pendingQuestion?.expectedAnswerType).toBe('date');
  });

  it('closes an answered Explore question when the traveller gives a short preference', async () => {
    const durable = fixture();
    const service = new ConversationContinuationService(durable.repository, new FixtureStateStore() as any);
    const question = event('What matters most for the honeymoon?', 'SM-explore-question');
    durable.accept(question.eventId);
    const asked = { ...proposal('general_inquiry', { text: 'What matters most for the honeymoon?',
      expectedAnswerType: 'preference' }), analysis: { role: 'new_intent' },
      interpretation: { role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: 0.95,
        responseText: 'What matters most for the honeymoon?',
        followUpQuestion: { text: 'What matters most for the honeymoon?', expectedAnswerType: 'preference' } },
      decision: { action: 'answer_general_question', intent: 'general_inquiry', targetFlow: 'none',
        confidence: 0.95, entities: {}, missingFields: [], reason: 'Ask a temporary Explore question.' } } as OrchestrationResult;
    await service.record(question, asked, observed('What matters most for the honeymoon?'));

    const answer = event('Somewhere quiet and romantic', 'SM-explore-preference');
    durable.accept(answer.eventId);
    const answered = { ...proposal('general_inquiry'), analysis: { role: 'answer_to_current_question' },
      interpretation: { role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: 0.95,
        responseText: 'I will keep that as a preference for this conversation.' },
      decision: { action: 'answer_general_question', intent: 'general_inquiry', targetFlow: 'none',
        confidence: 0.95, entities: {}, missingFields: [], reason: 'Answer the active Explore question.' } } as OrchestrationResult;
    await service.record(answer, answered, observed(answered.interpretation!.responseText!));

    expect(await service.load(answer)).toMatchObject({ topic: 'explore', pendingQuestion: null });
  });

  it('persists a switch confirmation and closes it on No without changing the active workflow', async () => {
    const durable = fixture();
    const service = new ConversationContinuationService(durable.repository, new FixtureStateStore() as any);
    const prior = event('Activities', 'SM-switch-prior');
    durable.accept(prior.eventId);
    const active = { id: 'excursion-task', flow: 'excursion' as const, revision: 3,
      lifecycleStatus: 'active' as const, collectedFields: {}, requiredFields: [], missingFields: [] };
    await service.record(prior, proposal('excursion_search', {
      text: 'Which area?', expectedAnswerType: 'location',
    }), { reply: 'Which area?', activeSession: active, pausedSessions: [] });

    const prompt = event('I need to book a cab', 'SM-switch-prompt');
    prompt.metadata = { ...prompt.metadata, lifecycleReceipt: true };
    const switchQuestion = 'Would you like to pause the excursion and switch to transport?';
    await service.record(prompt, { ...proposal('logistics_request', {
      text: switchQuestion, expectedAnswerType: 'service',
    }), context: { activeSession: active, message: { text: 'I need to book a cab' } },
      analysis: { role: 'new_intent' },
      interpretation: { role: 'new_intent', intent: 'logistics_request', entities: {}, confidence: .99,
        responseText: switchQuestion, followUpQuestion: { text: switchQuestion, expectedAnswerType: 'service' },
        taskTransition: 'switch', proposedAction: { name: 'none', arguments: {} },
        structuredOperation: { action: 'workflow_transition', operation: 'switch', intent: 'logistics_request',
          source: { workflow: 'excursion', id: 'excursion-task', expectedRevision: 3,
            expectedLifecycleStatus: 'active' },
          target: { workflow: 'logistics', id: null, expectedRevision: null,
            expectedLifecycleStatus: 'absent' }, criteria: {} } },
      decision: { action: 'ask_clarifying_question', intent: 'excursion_search', targetFlow: 'excursion',
        confidence: .99, entities: {}, missingFields: [],
        reason: 'Confirm whether to switch from excursion to logistics.' } } as OrchestrationResult,
    { reply: switchQuestion, activeSession: active, pausedSessions: [] });
    expect(await service.load(prompt)).toMatchObject({ topic: 'excursion', pendingQuestion: {
      text: switchQuestion, expectedAnswerType: 'service',
      proposedTransition: { action: 'workflow_transition', operation: 'switch',
        source: { workflow: 'excursion', id: 'excursion-task', expectedRevision: 3 },
        target: { workflow: 'logistics', expectedLifecycleStatus: 'absent' }, criteria: {} },
    } });

    const decline = event('No', 'SM-switch-decline');
    durable.accept(decline.eventId);
    const declined = { ...proposal('smalltalk'), context: { activeSession: active, message: { text: 'No' } },
      analysis: { role: 'smalltalk' },
      interpretation: { role: 'smalltalk', intent: 'smalltalk', entities: {}, confidence: .99,
        responseText: 'Okay, I will keep your excursion request.' },
      decision: { action: 'answer_smalltalk', intent: 'smalltalk', targetFlow: 'excursion',
        confidence: .99, entities: {}, missingFields: [], reason: 'The traveller declined the switch.' } } as OrchestrationResult;
    await service.record(decline, declined,
      { reply: declined.interpretation!.responseText!, activeSession: active, pausedSessions: [] });

    expect(await service.load(decline)).toMatchObject({ topic: 'excursion', pendingQuestion: null });
  });


  it('rejects an unaccepted intent but records a displayed, validated question and an active transition', async () => {
    const durable = fixture();
    const service = new ConversationContinuationService(durable.repository, new FixtureStateStore() as any);
    const proposed = event('Hotels', 'SM-proposal');
    durable.accept(proposed.eventId);
    await service.record(proposed, proposal('hotel_search'), observed('Which hotel?'));
    expect((await service.load(proposed))?.topic).toBeNull();
    const rejected = event('Activities', 'SM-rejected');
    durable.accept(rejected.eventId);
    await service.record(rejected, { ...proposal('excursion_search'),
      decision: { ...proposal('excursion_search').decision, action: 'ask_clarifying_question', targetFlow: 'none' } },
    observed('Could you clarify?'));
    expect((await service.load(rejected))?.topic).toBeNull();
    const accepted = event('Activities', 'SM-accepted');
    durable.accept(accepted.eventId);
    await service.record(accepted, proposal('excursion_search',
      { text: 'Which area?', expectedAnswerType: 'location' }), observed('Which area?'));
    expect((await service.load(accepted))?.topic).toBe('excursion');
    const workflow = event('Colombo', 'SM-workflow');
    durable.accept(workflow.eventId);
    await service.record(workflow, proposal('hotel_search'), observed('Saved.', 'hotel'));
    expect((await service.load(workflow))?.topic).toBe('hotel');
  });
});
