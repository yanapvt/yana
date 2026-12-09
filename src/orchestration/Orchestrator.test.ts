import { describe, expect, it, vi } from 'vitest';
import type { InboundMessage } from '../types/index.js';
import { Orchestrator, type LLMInterpreter } from './Orchestrator.js';
import { DecisionEngine } from './DecisionEngine.js';

function inbound(text: string): InboundMessage {
  return {
    messageId: 'SM1',
    from: 'whatsapp:+15550000000',
    to: 'whatsapp:+14155238886',
    timestamp: new Date('2026-06-22T00:00:00.000Z'),
    type: 'text',
    inputType: 'text',
    content: { type: 'text', body: text },
  };
}

describe('Orchestrator', () => {
  it('handles the explicit Reset control command without depending on model availability', async () => {
    const interpreter: LLMInterpreter = { interpret: vi.fn().mockRejectedValue(new Error('model unavailable')) };
    const result = await new Orchestrator({ llmInterpreter: interpreter }).plan({
      inboundMessage: inbound('Reset'), text: 'Reset', profileComplete: true,
    });
    expect(result.analysis).toMatchObject({ role: 'command', command: 'reset' });
    expect(interpreter.interpret).not.toHaveBeenCalled();
  });

  it('validates a conversational activities question without activating a transactional workflow', async () => {
    const result = await new Orchestrator({ llmInterpreter: { interpret: async () => ({
      role: 'new_intent', intent: 'excursion_search', entities: {}, confidence: 0.9,
      suggestedAction: 'none', responseText: 'Which area would you like to explore?',
      followUpQuestion: { text: 'Which area would you like to explore?', expectedAnswerType: 'location' },
    }) } }).plan({ inboundMessage: inbound('Activities'), text: 'Activities', profileComplete: true });
    expect(result.decision).toMatchObject({ action: 'answer_general_question', targetFlow: 'excursion' });
    expect(result.interpretation?.followUpQuestion).toMatchObject({ expectedAnswerType: 'location' });
  });

  it('turns an uncertain hotel interpretation into a specific clarification without creating a workflow', async () => {
    const result = await new Orchestrator({ llmInterpreter: { interpret: async () => ({
      role: 'new_intent', intent: 'hotel_search', entities: { location: 'Colombo' }, confidence: 0,
      suggestedAction: 'none', responseText: 'Could you clarify what you would like to do?',
    }) } }).plan({ inboundMessage: inbound('Can you help me find a hotel in Colombo?'),
      text: 'Can you help me find a hotel in Colombo?', profileComplete: true });

    expect(result.decision).toMatchObject({ action: 'ask_clarifying_question', targetFlow: 'none' });
    expect(result.decision.sessionPatch).toBeUndefined();
    expect(result.interpretation?.responseText).toContain('What check-in date and how many guests');
    expect(result.interpretation?.responseText).toContain('I haven’t started a search yet');
  });

  it('retains an explicit Explore follow-up so a short destination answer has pending context', async () => {
    const question = 'Which part of Sri Lanka would you like to explore for your honeymoon?';
    const result = await new Orchestrator({ llmInterpreter: { interpret: async () => ({
      role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: 0.99,
      suggestedAction: 'ask_missing', responseText: question,
      followUpQuestion: { text: question, expectedAnswerType: 'location' },
    }) } }).plan({ inboundMessage: inbound('Where can I celebrate my honeymoon?'),
      text: 'Where can I celebrate my honeymoon?', profileComplete: true });

    expect(result.decision.action).toBe('answer_general_question');
    expect(result.interpretation?.followUpQuestion).toEqual({
      text: question, expectedAnswerType: 'location',
    });
  });

  it('keeps the activities question when Colombo is a short answer before a workflow exists', async () => {
    const interpreter: LLMInterpreter = { interpret: vi.fn().mockResolvedValue({
      role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: 0.88,
      responseText: 'How can I help with your trip?', suggestedAction: 'none',
    }) };
    const result = await new Orchestrator({ llmInterpreter: interpreter }).plan({
      inboundMessage: inbound('Colombo.'), text: 'Colombo.', profileComplete: true,
      continuation: { topic: 'excursion', pendingQuestion: {
        text: 'Which area would you like to explore', expectedAnswerType: 'location' },
        revision: 1, generation: 0, eventId: 'prior' },
      conversationHistory: [{ role: 'user', content: 'What activities can we do?' },
        { role: 'assistant', content: 'Which area would you like to explore' }],
    });
    expect(result.analysis).toMatchObject({ role: 'answer_to_current_question',
      intent: 'excursion_search', entities: { destination: 'Colombo' } });
    expect(result.decision).toMatchObject({ action: 'continue_flow', targetFlow: 'excursion',
      entities: { destination: 'Colombo' } });
    expect(result.decision.sessionPatch?.collectedFields).toMatchObject({ destination: 'Colombo' });
    expect(result.interpretation?.responseText).toContain('Colombo');
    expect(result.interpretation?.responseText).not.toContain('How can I help');
    expect(result.interpretation?.followUpQuestion).toMatchObject({ expectedAnswerType: 'preference' });
    expect(interpreter.interpret).toHaveBeenCalledOnce();
  });

  it('treats Hotels as a topic change rather than a location answer', async () => {
    const interpreter: LLMInterpreter = { interpret: vi.fn().mockResolvedValue({
      role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: 0.9,
      responseText: 'I can help you explore stays.', suggestedAction: 'none',
      taskTransition: 'switch',
    }) };
    const result = await new Orchestrator({ llmInterpreter: interpreter }).plan({
      inboundMessage: inbound('Hotels'), text: 'Hotels', profileComplete: true,
      continuation: { topic: 'excursion', pendingQuestion: {
        text: 'Which area would you like to explore', expectedAnswerType: 'location' },
        revision: 1, generation: 0, eventId: 'prior' },
    });
    expect(result.analysis).toMatchObject({ intent: 'hotel_search', role: 'new_intent' });
    expect(result.analysis.entities).not.toHaveProperty('destination');
    expect(result.analysis.entities).not.toHaveProperty('location');
    expect(interpreter.interpret).toHaveBeenCalledOnce();
  });

  it('does not treat Hotels as the answer to an active activities location field', async () => {
    const interpreter: LLMInterpreter = { interpret: vi.fn().mockResolvedValue({
      role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: 0.9,
      responseText: 'Let us look at stays.', taskTransition: 'switch', suggestedAction: 'none',
    }) };
    const result = await new Orchestrator({ llmInterpreter: interpreter }).plan({
      inboundMessage: inbound('Hotels'), text: 'Hotels', profileComplete: true,
      activeSession: { flow: 'excursion', state: 'collecting_required_details',
        awaitedField: 'destination', collectedFields: {}, requiredFields: ['destination'],
        missingFields: ['destination'] },
      continuation: { topic: 'excursion', pendingQuestion: {
        text: 'Which area would you like to explore', expectedAnswerType: 'location' },
        revision: 2, generation: 0, eventId: 'prior' },
    });
    expect(result.analysis.intent).toBe('hotel_search');
    expect(result.analysis.entities).not.toHaveProperty('destination');
    expect(result.decision.entities).not.toHaveProperty('destination');
  });

  it('validates a clear activities-to-hotels switch without optional model transition metadata', async () => {
    const result = await new Orchestrator({ llmInterpreter: { interpret: async () => ({
      role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: 0.95,
      responseText: 'Which area would you prefer for your hotel?', suggestedAction: 'none',
    }) } }).plan({
      inboundMessage: inbound("Let's look at hotels instead."),
      text: "Let's look at hotels instead.", profileComplete: true,
      activeSession: { flow: 'excursion', state: 'awaiting_preferences',
        collectedFields: { destination: 'Kandy' }, requiredFields: ['destination'], missingFields: [] },
      continuation: { topic: 'excursion', pendingQuestion: null,
        revision: 1, generation: 0, eventId: 'prior' },
    });
    expect(result.decision).toMatchObject({ action: 'switch_flow', targetFlow: 'hotel' });
    expect(result.interpretation?.responseText).toContain('hotel');
  });

  it('keeps a question mentioning hotels inside the activities conversation', async () => {
    const result = await new Orchestrator({ llmInterpreter: { interpret: async () => ({
      role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: 0.95,
      responseText: 'I can help you compare nearby stays after the activity.', suggestedAction: 'none',
    }) } }).plan({
      inboundMessage: inbound('Are there hotels near the activity?'),
      text: 'Are there hotels near the activity?', profileComplete: true,
      activeSession: { flow: 'excursion', state: 'awaiting_preferences',
        collectedFields: { destination: 'Kandy' }, requiredFields: ['destination'], missingFields: [] },
    });
    expect(result.decision).toMatchObject({ action: 'answer_general_question', targetFlow: 'excursion' });
    expect(result.decision.sessionPatch).toBeUndefined();
  });

  it('answers an architectural-interest follow-up in Explore without switching an active restaurant workflow', async () => {
    const activeSession = { id: 'restaurant-17', revision: 8, flow: 'restaurant' as const,
      state: 'showing_results', activeSchema: 'search_restaurants', collectedFields: { location: 'Colombo' },
      requiredFields: ['location'], missingFields: [] };
    const result = await new Orchestrator({ llmInterpreter: { interpret: async () => ({
      role: 'new_intent', intent: 'excursion_search', entities: {}, confidence: .97,
      taskTransition: 'switch', responseText: 'She may enjoy Colombo’s architecture and design heritage.',
      followUpQuestion: { text: 'Would you like ideas for architecture-related places?', expectedAnswerType: 'preference' },
      proposedAction: { name: 'none', arguments: {} },
    }) } }).plan({ inboundMessage: inbound("She's an architect. Is there something she would like?"),
      text: "She's an architect. Is there something she would like?", profileComplete: true, activeSession,
      conversationHistory: [{ role: 'user', content: 'What romantic things could I do in Colombo with my wife?' },
        { role: 'assistant', content: 'You could explore the city’s architecture and waterfront.' }] });
    expect(result.decision).toMatchObject({ action: 'answer_general_question', targetFlow: 'restaurant' });
    expect(result.decision.sessionPatch).toBeUndefined();
    expect(result.context.activeSession).toEqual(activeSession);
  });

  it('routes an explicit day-itinerary request to CORE instead of treating it as informational', async () => {
    const activeSession = { id: 'restaurant-18', revision: 3, flow: 'restaurant' as const,
      state: 'showing_results', activeSchema: 'search_restaurants', collectedFields: { location: 'Colombo' },
      requiredFields: ['location'], missingFields: [] };
    const result = await new Orchestrator({ llmInterpreter: { interpret: async () => ({
      role: 'new_intent', intent: 'itinerary_plan', entities: {}, confidence: .97,
      taskTransition: 'switch', responseText: 'I can help plan a day itinerary. What date should I plan for?',
      followUpQuestion: { text: 'What date should I plan for?', expectedAnswerType: 'date' },
      proposedAction: { name: 'none', arguments: {} },
      structuredOperation: { action: 'workflow_transition', operation: 'switch', intent: 'itinerary_plan',
        source: { workflow: 'restaurant', id: activeSession.id, expectedRevision: activeSession.revision,
          expectedLifecycleStatus: 'active' },
        target: { workflow: 'itinerary', id: null, expectedRevision: null, expectedLifecycleStatus: 'absent' },
        criteria: {} },
    }) } }).plan({ inboundMessage: inbound('Can we plan a day itinerary?'),
      text: 'Can we plan a day itinerary?', profileComplete: true, activeSession });
    expect(result.decision.action).toBe('switch_flow');
    expect(result.decision.targetFlow).toBe('itinerary');
    expect(new DecisionEngine().decideWorkflowLifecycle(result).outcome).toBe('authorized');
  });

  it('creates an itinerary draft for a clear planning request without authorizing a provider search', async () => {
    const result = await new Orchestrator({ llmInterpreter: { interpret: async () => ({
      role: 'new_intent', intent: 'itinerary_plan', entities: {}, confidence: .97,
      taskTransition: 'continue', responseText: 'I can help plan your itinerary. What dates are you considering?',
      followUpQuestion: { text: 'What dates are you considering?', expectedAnswerType: 'date' },
      proposedAction: { name: 'none', arguments: {} },
      structuredOperation: { action: 'workflow_transition', operation: 'create', intent: 'itinerary_plan',
        source: null, target: { workflow: 'itinerary', id: null, expectedRevision: null,
          expectedLifecycleStatus: 'absent' }, criteria: {} },
    }) } }).plan({ inboundMessage: inbound('I want to plan an itinerary.'),
      text: 'I want to plan an itinerary.', profileComplete: true });
    expect(result.decision).toMatchObject({ action: 'continue_flow', targetFlow: 'itinerary' });
    expect(result.interpretation?.followUpQuestion?.text).toBe('What dates are you considering?');
    expect(result.decision.action).not.toBe('execute_search');
    expect(new DecisionEngine().decideWorkflowLifecycle(result).outcome).toBe('authorized');
  });

  it('grounds a named restaurant transport destination to one displayed place and address', async () => {
    const activeSession = { id: 'restaurant-results', revision: 5, flow: 'restaurant' as const,
      lifecycleStatus: 'active' as const, state: 'showing_results', activeSchema: 'search_restaurants',
      collectedFields: { location: 'Colombo' }, requiredFields: ['location'], missingFields: [],
      verifiedResults: { source: 'google_places', retrievedAt: '2026-12-02T00:00:00.000Z', items: [
        { resultId: 'place-wildish', placeId: 'place-wildish', position: 1,
          name: 'Wildish Restaurant', address: 'Lotus Road, Colombo 00100' },
      ] } };
    const result = await new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => {
      expect(context.activeSession?.verifiedResults?.items[0]).toMatchObject({
        name: 'Wildish Restaurant', address: 'Lotus Road, Colombo 00100', placeId: 'place-wildish',
      });
      return { role: 'new_intent', intent: 'logistics_request', entities: { destination: 'Wildish' },
        confidence: .98, taskTransition: 'switch', responseText: 'I’ll use Wildish Restaurant as the ride destination. Where should the driver pick you up?',
        followUpQuestion: { text: 'Where should the driver pick you up?', expectedAnswerType: 'location' },
        proposedAction: { name: 'none', arguments: {} },
        structuredOperation: { action: 'workflow_transition', operation: 'switch', intent: 'logistics_request',
          source: { workflow: 'restaurant', id: activeSession.id, expectedRevision: 5, expectedLifecycleStatus: 'active' },
          target: { workflow: 'logistics', id: null, expectedRevision: null, expectedLifecycleStatus: 'absent' },
          criteria: { destination: 'Lotus Road, Colombo 00100', destinationName: 'Wildish Restaurant',
            destinationAddress: 'Lotus Road, Colombo 00100', destinationPlaceId: 'place-wildish' } } };
    } } }).plan({ inboundMessage: inbound('I want to book a cab to go to Wildish restaurant.'),
      text: 'I want to book a cab to go to Wildish restaurant.', profileComplete: true, activeSession });
    expect(result.decision).toMatchObject({ action: 'switch_flow', targetFlow: 'logistics',
      entities: { destination: 'Lotus Road, Colombo 00100', destinationName: 'Wildish Restaurant',
        destinationAddress: 'Lotus Road, Colombo 00100', destinationPlaceId: 'place-wildish' } });
    expect(new DecisionEngine().decideWorkflowLifecycle(result).outcome).toBe('authorized');
  });

  it('clarifies rather than inventing a restaurant destination without a unique displayed result', () => {
    const current = { ...({} as any), ...{
      userId: 'whatsapp:+15550000000', profileComplete: true,
      message: { messageId: 'm', from: 'whatsapp:+15550000000', inputType: 'text',
        text: 'I want a cab to Wildish restaurant.' }, metadata: {},
      activeSession: { id: 'restaurant-results-ambiguous', revision: 5, flow: 'restaurant',
        lifecycleStatus: 'active', state: 'showing_results', activeSchema: 'search_restaurants',
        collectedFields: { location: 'Colombo' }, requiredFields: ['location'], missingFields: [],
        verifiedResults: { source: 'google_places', retrievedAt: '2026-12-02T00:00:00.000Z', items: [] } },
    } };
    const decision = new DecisionEngine().decide({ context: current,
      analysis: { role: 'new_intent', intent: 'logistics_request', targetFlow: 'logistics', entities: {},
        confidence: .98, rawText: current.message.text, shouldUseLLM: true },
      interpretation: { role: 'new_intent', intent: 'logistics_request', entities: { destination: 'Wildish' },
        confidence: .98, taskTransition: 'switch', responseText: 'I can help arrange a ride.',
        proposedAction: { name: 'none', arguments: {} } } });
    expect(decision).toMatchObject({ action: 'ask_clarifying_question', targetFlow: 'logistics', entities: {},
      reason: 'Clarify the restaurant destination before creating a transport request.' });
  });

  it.each(['ok', 'yes', 'sure', 'go ahead'])('resolves %s against the pending transport switch and retains CORE authorization', async (answer) => {
    const activeSession = { id: 'restaurant-switch-source', revision: 4, flow: 'restaurant' as const,
      lifecycleStatus: 'active' as const, state: 'showing_results', activeSchema: 'search_restaurants',
      collectedFields: { location: 'Colombo' }, requiredFields: ['location'], missingFields: [] };
    const question = 'Would you like to switch from your restaurant request to transport?';
    const history = [{ role: 'user' as const, content: 'I need to book a cab' },
      { role: 'assistant' as const, content: question }];
    const result = await new Orchestrator({ llmInterpreter: { interpret: async (_prompt, context) => {
      expect(context.pendingQuestion).toMatchObject({ text: question, expectedAnswerType: 'service' });
      const target = { workflow: 'logistics' as const, id: null, expectedRevision: null,
        expectedLifecycleStatus: 'absent' as const };
      return { role: 'new_intent', intent: 'logistics_request', entities: {}, confidence: .99,
        taskTransition: 'switch', responseText: 'I’ll keep your restaurant request and start the ride request.',
        proposedAction: { name: 'none', arguments: {} },
        structuredOperation: { action: 'workflow_transition', operation: 'switch', intent: 'logistics_request',
          source: { workflow: 'restaurant', id: activeSession.id, expectedRevision: 4,
            expectedLifecycleStatus: 'active' }, target, criteria: {} } };
    } } }).plan({ inboundMessage: inbound(answer), text: answer, profileComplete: true, activeSession,
      conversationTopic: 'restaurant', continuation: { topic: 'restaurant',
        pendingQuestion: { text: question, expectedAnswerType: 'service', proposedTransition: {
          action: 'workflow_transition', operation: 'switch', intent: 'logistics_request',
          source: { workflow: 'restaurant', id: activeSession.id, expectedRevision: 4,
            expectedLifecycleStatus: 'active' },
          target: { workflow: 'logistics', id: null, expectedRevision: null,
            expectedLifecycleStatus: 'absent' }, criteria: {},
        } },
        revision: 9, generation: 0, eventId: 'switch-question-event' },
      conversationHistory: history });
    expect(result.decision).toMatchObject({ action: 'switch_flow', targetFlow: 'logistics' });
    const authorization = new DecisionEngine().decideWorkflowLifecycle(result);
    expect(authorization.outcome).toBe('authorized');
  });

  it('does not let an affirmative confirmation silently change the persisted switch target', async () => {
    const activeSession = { id: 'restaurant-switch-source', revision: 4, flow: 'restaurant' as const,
      lifecycleStatus: 'active' as const, state: 'showing_results', activeSchema: 'search_restaurants',
      collectedFields: { location: 'Colombo' }, requiredFields: ['location'], missingFields: [] };
    const pendingQuestion = { text: 'Would you like to switch from your restaurant request to transport?',
      expectedAnswerType: 'service', proposedTransition: {
        action: 'workflow_transition' as const, operation: 'switch' as const, intent: 'logistics_request',
        source: { workflow: 'restaurant' as const, id: activeSession.id, expectedRevision: 4,
          expectedLifecycleStatus: 'active' as const },
        target: { workflow: 'logistics' as const, id: null, expectedRevision: null,
          expectedLifecycleStatus: 'absent' as const }, criteria: {},
      } };
    const result = await new Orchestrator({ llmInterpreter: { interpret: async () => ({
      role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: .99,
      taskTransition: 'switch', proposedAction: { name: 'none', arguments: {} },
      structuredOperation: { action: 'workflow_transition', operation: 'switch', intent: 'hotel_search',
        source: { workflow: 'restaurant', id: activeSession.id, expectedRevision: 4,
          expectedLifecycleStatus: 'active' },
        target: { workflow: 'hotel', id: null, expectedRevision: null,
          expectedLifecycleStatus: 'absent' }, criteria: {} },
    }) } }).plan({ inboundMessage: inbound('ok'), text: 'ok', profileComplete: true, activeSession,
      continuation: { topic: 'restaurant', pendingQuestion, revision: 10, generation: 0,
        eventId: 'switch-question-event' },
      conversationHistory: [{ role: 'user', content: 'I need a cab.' },
        { role: 'assistant', content: pendingQuestion.text }] });

    expect(result.decision.action).not.toBe('switch_flow');
    expect(new DecisionEngine().decideWorkflowLifecycle(result).outcome).not.toBe('authorized');
  });

  it('rejects a model switch proposal for an informational hotel question', async () => {
    const result = await new Orchestrator({ llmInterpreter: { interpret: async () => ({
      role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: 0.95,
      taskTransition: 'switch', responseText: 'Which hotel area would you prefer?',
      suggestedAction: 'none',
    }) } }).plan({
      inboundMessage: inbound('Are there hotels near the activity?'),
      text: 'Are there hotels near the activity?', profileComplete: true,
      activeSession: { flow: 'excursion', state: 'awaiting_preferences',
        collectedFields: { destination: 'Kandy' }, requiredFields: ['destination'], missingFields: [] },
    });
    // An informational hotel question should be answered in the active
    // excursion context; it must not be misrouted into a hotel workflow or
    // force the traveller through a service-switch confirmation.
    expect(result.decision).toMatchObject({ action: 'answer_general_question', targetFlow: 'excursion' });
    expect(result.decision.sessionPatch).toBeUndefined();
  });

  it('allows a direct hotel search without a preliminary form', async () => {
    const result = await new Orchestrator({ llmInterpreter: { interpret: async () => ({
      role: 'new_intent', intent: 'hotel_search', confidence: 0.95,
      entities: { location: 'Colombo', durationNights: 2 },
      proposedAction: { name: 'search', arguments: { schemaId: 'search_hotels' } },
      responseText: 'I will look for stays in Colombo.',
    }) } }).plan({
      inboundMessage: inbound('Find me a hotel in Colombo for two nights.'),
      text: 'Find me a hotel in Colombo for two nights.', profileComplete: true,
    });
    expect(result.decision).toMatchObject({ action: 'execute_search', targetFlow: 'hotel',
      entities: { location: 'Colombo', durationNights: 2 } });
  });

  it('keeps an ambiguous airport question open while recognizing a hotel request', async () => {
    const interpreter: LLMInterpreter = { interpret: vi.fn().mockResolvedValue({
      role: 'new_intent', intent: 'hotel_search', entities: {}, confidence: 0.9,
      responseText: 'Which airport do you mean?', suggestedAction: 'clarify',
      clarificationRequired: true, question: 'Which airport do you mean?',
    }) };
    const result = await new Orchestrator({ llmInterpreter: interpreter }).plan({
      inboundMessage: inbound('Hotels'), text: 'Hotels', profileComplete: true,
      continuation: { topic: 'hotel', pendingQuestion: {
        text: 'Which airport do you mean?', expectedAnswerType: 'airport' },
        revision: 1, generation: 0, eventId: 'prior' },
    });
    expect(result.analysis.intent).toBe('hotel_search');
    expect(result.analysis.entities).not.toHaveProperty('location');
    expect(result.decision.action).toBe('ask_clarifying_question');
  });
  it('grounds an airport answer in the hotel journey and retains the beachfront preference', async () => {
    const interpreter: LLMInterpreter = { interpret: vi.fn().mockResolvedValue({
      role: 'answer_to_current_question', intent: 'hotel_search', confidence: 0.9,
      entities: { location: 'Colombo Airport', additionalPreferences: 'beachfront view' },
      responseText: 'I can look for beachfront stays near Colombo Airport.',
      suggestedAction: 'none',
    }) };
    const result = await new Orchestrator({ llmInterpreter: interpreter }).plan({
      inboundMessage: inbound('Colombo Airport'), text: 'Colombo Airport', profileComplete: true,
      activeSession: { flow: 'hotel', collectedFields: { additionalPreferences: 'beachfront view' },
        requiredFields: ['location'], missingFields: ['location'] },
      continuation: { topic: 'hotel', pendingQuestion: {
        text: 'Which airport do you mean?', expectedAnswerType: 'airport' },
        revision: 1, generation: 0, eventId: 'prior' },
      conversationHistory: [{ role: 'user', content: 'A place near the airport with a beach view' },
        { role: 'assistant', content: 'Which airport do you mean?' }],
    });
    expect(result.analysis).toMatchObject({ role: 'answer_to_current_question',
      intent: 'hotel_search', entities: { location: 'Colombo Airport' } });
    expect(result.decision).toMatchObject({ action: 'continue_flow', targetFlow: 'hotel',
      entities: { location: 'Colombo Airport' } });
    expect(result.decision.entities).not.toHaveProperty('additionalPreferences');
    expect(result.decision.sessionPatch?.collectedFields).toMatchObject({
      location: 'Colombo Airport', additionalPreferences: 'beachfront view',
    });
  });

  it('keeps an explicit transport request distinct from an airport answer', async () => {
    const interpreter: LLMInterpreter = { interpret: vi.fn().mockResolvedValue({
      role: 'new_intent', intent: 'logistics_request', confidence: 0.9,
      entities: {}, responseText: 'I can help with a transfer.', taskTransition: 'switch',
      suggestedAction: 'none',
    }) };
    const result = await new Orchestrator({ llmInterpreter: interpreter }).plan({
      inboundMessage: inbound('Find an airport transfer'), text: 'Find an airport transfer',
      profileComplete: true,
      continuation: { topic: 'hotel', pendingQuestion: {
        text: 'Which airport do you mean?', expectedAnswerType: 'airport' },
        revision: 1, generation: 0, eventId: 'prior' },
    });
    expect(result.analysis.intent).toBe('logistics_request');
    expect(result.analysis.entities).not.toHaveProperty('location');
    expect(result.analysis.entities).not.toHaveProperty('pickupLocation');
  });
  it('takes a short guest count as an answer rather than a numbered booking command', async () => {
    const interpreter: LLMInterpreter = { interpret: vi.fn().mockResolvedValue({
      role: 'answer_to_current_question', intent: 'hotel_search', confidence: 0.9,
      entities: { guests: 2 }, suggestedAction: 'none', responseText: 'Two guests noted.',
    }) };
    const result = await new Orchestrator({ llmInterpreter: interpreter }).plan({
      inboundMessage: inbound('2'), text: '2', profileComplete: true,
      continuation: { topic: 'hotel', pendingQuestion: {
        text: 'How many guests?', expectedAnswerType: 'guests' },
        revision: 1, generation: 0, eventId: 'prior' },
    });
    expect(result.analysis).toMatchObject({ role: 'answer_to_current_question',
      entities: { guests: 2 } });
    expect(result.decision.action).toBe('continue_flow');
    expect(result.decision.entities.guests).toBe(2);
  });
  it('uses the primary interpreter for a natural-language hotel request', async () => {
    const llmInterpreter: LLMInterpreter = {
      interpret: vi.fn(),
    };

    const result = await new Orchestrator({ llmInterpreter }).plan({
      inboundMessage: inbound('find a hotel in Colombo'),
      text: 'find a hotel in Colombo',
      profileComplete: false,
    });

    expect(result.decision.action).toBe('require_profile');
    expect(result.decision.confidence).toBe(0.9);
    expect(llmInterpreter.interpret).toHaveBeenCalledTimes(1);
  });

  it('uses the same interpreter to understand a short answer in an active journey', async () => {
    const llmInterpreter: LLMInterpreter = {
      interpret: vi.fn().mockResolvedValue({
        role: 'extra_preference',
        intent: 'restaurant_search',
        entities: { guests: 2 },
        confidence: 0.88,
      }),
    };

    const result = await new Orchestrator({ llmInterpreter }).plan({
      inboundMessage: inbound('for two please'),
      text: 'for two please',
      profileComplete: true,
      activeSession: {
        flow: 'restaurant',
        state: 'collecting_required_details',
        activeSchema: 'search_restaurants',
        collectedFields: { location: 'Colombo' },
        requiredFields: ['location', 'guests'],
        missingFields: ['guests'],
      },
    });

    expect(result.prompt).toContain('Do not execute tools');
    expect(llmInterpreter.interpret).toHaveBeenCalledOnce();
    expect(result.interpretation?.entities).toEqual({ guests: 2 });
    expect(result.decision.action).toBe('continue_flow');
    expect(result.memoryUpdate.shouldPersist).toBe(true);
  });
});
