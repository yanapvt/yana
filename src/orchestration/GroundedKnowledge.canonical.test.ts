import { describe, expect, it, vi } from 'vitest';
import { createWebsiteConversationEvent } from './CanonicalConversationEvent.js';
import { ConversationControlPlane } from './ConversationControlPlane.js';
import { Orchestrator } from './Orchestrator.js';
import { ContextBuilder } from './ContextBuilder.js';
import { CanonicalMessageProcessor } from '../services/CanonicalMessageProcessor.js';

const groundedGenerator = vi.hoisted(() => ({
  generateUIContent: vi.fn(async (_prompt: Record<string, unknown>) => 'Unsupported additional claim'),
}));

vi.mock('../services/profileGate.js', () => ({ getProfileGate: () => ({ check: async () => ({ complete: true }) }) }));
vi.mock('../services/profileService.js', () => ({ getProfileService: () => ({ getProfile: async () => ({ form: {} }) }) }));
vi.mock('../db/connection.js', () => ({ pool: { connect: async () => ({ query: vi.fn(), release: vi.fn() }) } }));
vi.mock('../services/LLMService.js', async (original) => {
  const actual = await original<typeof import('../services/LLMService.js')>();
  return { ...actual, getLLMService: () => groundedGenerator };
});

describe('canonical knowledge response', () => {
  it('passes a semantic proposal through the real decision engine and control plane before grounding', async () => {
    const interpreter = { interpret: vi.fn(async () => ({ role: 'question_or_faq' as const,
      intent: 'general_inquiry' as const, entities: {}, confidence: 0.98,
      responseText: 'A proposed answer.', taskTransition: 'none' as const,
      knowledgeRequest: { destinations: ['Sigiriya'], topics: [], informationNeed: 'What is Sigiriya?' } })) };
    const loader = { loadWithPaused: async () => ({ activeSession: null, pausedSessions: [] }) };
    const checkpoints = { receive: vi.fn(async (event) => ({ eventId: event.eventId, status: 'received', inserted: true, claimId: '00000000-0000-4000-8000-000000000001' })), accept: vi.fn(async () => true), acceptInTransaction: vi.fn(async () => true), recover: vi.fn(async () => null) };
    const control = new ConversationControlPlane({ stateLoader: loader as any,
      checkpoints: checkpoints as any, continuation: { load: async () => ({ revision: 0, destinationContext: null }),
        commitDestinationInTransaction: async () => ({ revision: 1 }) } as any,
      contextBuilder: new ContextBuilder({ findRecentByTraveller: async () => [] }),
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: interpreter }) });
    const event = createWebsiteConversationEvent({ sourceEventId: 'knowledge-1', correlationId: 'knowledge-corr',
      userId: 'synthetic-user', channel: 'website_ui', eventType: 'text',
      payload: { content: { type: 'text', body: 'Tell me about Sigiriya' } } });
    const result = await new CanonicalMessageProcessor(control).process(event, async (_event, result) => result,
      { alreadyLocked: true });
    expect(interpreter.interpret).toHaveBeenCalledOnce();
    expect(checkpoints.acceptInTransaction).toHaveBeenCalledOnce();
    expect(result?.decision.action).toBe('answer_general_question');
    expect(result?.interpretation?.responseText).toContain('ancient urban planning');
    expect(result?.interpretation?.responseText).toContain('https://whc.unesco.org/en/list/202/');
    expect(result?.interpretation?.responseText).not.toContain('Unsupported');
    expect(JSON.stringify(groundedGenerator.generateUIContent.mock.calls.at(-1)?.[0])).toContain('ancient urban planning');
    expect(JSON.stringify(groundedGenerator.generateUIContent.mock.calls.at(-1)?.[0])).toContain('https://whc.unesco.org/en/list/202/');
    expect(result?.memoryUpdate.shouldPersist).toBe(false);
  });

  it('reuses an exact authoritative Colombo destination on a restaurant-food follow-up mislabeled as set', async () => {
    groundedGenerator.generateUIContent.mockReset().mockResolvedValue('Unsupported additional claim');
    const interpreter = { interpret: vi.fn(async () => ({ role: 'question_or_faq' as const,
      intent: 'general_inquiry' as const, entities: {}, confidence: 0.98,
      responseText: 'I can help you find restaurants.', taskTransition: 'none' as const,
      knowledgeRequest: { destinations: ['Colombo'], topics: ['food', 'hoppers'],
        informationNeed: 'What Sri Lankan dishes use hoppers, and can I find them in Colombo?', contextAction: 'set' as const } })) };
    const checkpoints = { receive: vi.fn(async (event) => ({ eventId: event.eventId, status: 'received', inserted: true,
      claimId: '00000000-0000-4000-8000-000000000091' })), accept: vi.fn(async () => true),
      acceptInTransaction: vi.fn(async () => true), recover: vi.fn(async () => null) };
    const commitDestinationInTransaction = vi.fn(async (_event: unknown, _revision: number, destinationContext: any) => ({
      revision: 8, destinationContext,
    }));
    const control = new ConversationControlPlane({ stateLoader: { loadWithPaused: async () => ({ activeSession: null,
      pausedSessions: [] }) } as any, checkpoints: checkpoints as any,
      continuation: { load: async () => ({ revision: 7,
        destinationContext: { current: 'Colombo', comparisons: [], sourceEventId: 'prior-colombo' } }),
        commitDestinationInTransaction } as any,
      contextBuilder: new ContextBuilder({ findRecentByTraveller: async () => [] }),
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: interpreter }) });
    const event = createWebsiteConversationEvent({ sourceEventId: 'colombo-hoppers-followup',
      correlationId: 'colombo-hoppers-followup-corr', userId: 'synthetic-user', channel: 'website_ui',
      eventType: 'text', payload: { content: { type: 'text', body: 'Show me restaurants that serve hoppers.' } } });
    const result = await new CanonicalMessageProcessor(control).process(event, async (_event, proposal) => proposal,
      { alreadyLocked: true });
    expect(result?.decision.action).toBe('answer_general_question');
    expect(result?.interpretation?.responseText).toContain('hoppers');
    expect(result?.interpretation?.responseText).toContain('https://www.srilanka.travel/culinary-tourism/food-range.php');
    expect(JSON.stringify(groundedGenerator.generateUIContent.mock.calls.at(-1)?.[0])).toContain('sri-lanka-cuisine-staples');
    expect(JSON.stringify(groundedGenerator.generateUIContent.mock.calls.at(-1)?.[0])).toContain('does not identify particular restaurants');
    expect(commitDestinationInTransaction).toHaveBeenCalledOnce();
    expect(result?.context.destinationContext?.current).toBe('Colombo');
    expect(result?.memoryUpdate.shouldPersist).toBe(false);
  });

  it.each([
    ['What can I do in Colombo?', ['Colombo'], ['museum'], 'Colombo National Museum'],
    ['What is nearby Ella for a walk?', ['Ella'], ['hiking'], 'Little Adam'],
    ['Tell me about wildlife at Udawalawe.', ['Udawalawe'], ['wildlife'], 'elephants and water birds'],
    ['Compare Yala and Wilpattu.', ['Yala', 'Wilpattu'], ['wildlife'], 'Yala National Park'],
    ['How does the weather vary by season in Sri Lanka?', ['Sri Lanka'], ['weather'], 'southwest monsoon (May–September)'],
    ['How do I visit wildlife areas responsibly in Sri Lanka?', ['Sri Lanka'], ['wildlife', 'responsible viewing'], 'national-park entry requires a permit'],
    ['What should I know about temple customs in Sri Lanka?', ['Sri Lanka'], ['culture', 'customs'], 'follow posted rules'],
    ['How should I plan a train trip in Sri Lanka?', ['Sri Lanka'], ['train', 'transport'], 'Sri Lanka Railways publishes route timetables'],
    ['What beach is near Galle?', ['Galle'], ['nearby', 'beach'], 'Unawatuna is a coastal destination near Galle'],
  ])('grounds the natural-language question "%s" through canonical ingress', async (question, destinations, topics, expected) => {
    const interpreter = { interpret: vi.fn(async () => ({ role: 'question_or_faq' as const,
      intent: 'general_inquiry' as const, entities: {}, confidence: 0.98,
      responseText: 'A proposed answer.', taskTransition: 'none' as const,
      knowledgeRequest: { destinations, topics, informationNeed: question,
        ...(destinations.length > 1 ? { contextAction: 'compare' as const } :
          destinations[0] === 'Sri Lanka' ? { contextAction: 'none' as const } : { contextAction: 'set' as const }) } })) };
    const checkpoints = { receive: vi.fn(async (event) => ({ eventId: event.eventId, status: 'received', inserted: true,
      claimId: '00000000-0000-4000-8000-000000000004' })), accept: vi.fn(async () => true),
      acceptInTransaction: vi.fn(async () => true), recover: vi.fn(async () => null) };
    const control = new ConversationControlPlane({ stateLoader: { loadWithPaused: async () => ({ activeSession: null,
      pausedSessions: [] }) } as any, checkpoints: checkpoints as any,
      continuation: { load: async () => ({ revision: 0, destinationContext: null }),
        commitDestinationInTransaction: async (_event: unknown, _revision: number, destinationContext: unknown) => ({
          revision: 1, destinationContext,
        }) } as any,
      contextBuilder: new ContextBuilder({ findRecentByTraveller: async () => [] }),
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: interpreter }) });
    const event = createWebsiteConversationEvent({ sourceEventId: `knowledge-${destinations.join('-')}`,
      correlationId: `knowledge-corr-${destinations.join('-')}`, userId: 'synthetic-user',
      channel: 'website_ui', eventType: 'text', payload: { content: { type: 'text', body: question } } });
    const result = await new CanonicalMessageProcessor(control).process(event, async (_event, proposal) => proposal,
      { alreadyLocked: true });
    expect(result?.decision.action).toBe('answer_general_question');
    expect(result?.interpretation?.responseText).toContain(expected);
    expect(result?.interpretation?.responseText).toContain('Source:');
    expect(result?.interpretation?.responseText).not.toContain('open today');
    expect(result?.interpretation?.responseText).not.toContain('live availability');
    expect(result?.memoryUpdate.shouldPersist).toBe(false);
    if (destinations[0] === 'Sri Lanka') {
      expect(checkpoints.acceptInTransaction).toHaveBeenCalledOnce();
      expect(result?.context.destinationContext?.current).toBe('Sri Lanka');
    } else expect(checkpoints.acceptInTransaction).toHaveBeenCalledOnce();
  });

  it('grounds an informational follow-up during the same active workflow after CORE validation', async () => {
    const interpreter = { interpret: vi.fn(async () => ({ role: 'question_or_faq' as const,
      intent: 'general_inquiry' as const, entities: {}, confidence: 0.98,
      responseText: 'A proposed answer.', taskTransition: 'none' as const,
      knowledgeRequest: { destinations: ['Ella'], topics: ['hiking'], informationNeed: 'What can I do nearby?', contextAction: 'reference' as const } })) };
    const activeSession = { id: 'hotel-1', revision: 3, lifecycleStatus: 'active', flow: 'hotel',
      state: 'awaiting_preferences', stage: 'awaiting_preferences', schema: 'search_hotels',
      fields: { location: 'Ella' }, collectedFields: { location: 'Ella' }, requiredFields: [], missingFields: [],
      updatedAt: '2026-11-27T00:00:00.000Z' };
    const loader = { loadWithPaused: async () => ({ activeSession, pausedSessions: [] }) };
    const checkpoints = { receive: vi.fn(async (event) => ({ eventId: event.eventId, status: 'received', inserted: true, claimId: '00000000-0000-4000-8000-000000000002' })), accept: vi.fn(async () => true), acceptInTransaction: vi.fn(async () => true), recover: vi.fn(async () => null) };
    const control = new ConversationControlPlane({ stateLoader: loader as any,
      checkpoints: checkpoints as any, continuation: { load: async () => ({ revision: 2,
        destinationContext: { current: 'Ella', comparisons: [], sourceEventId: 'prior-event' } }),
        commitDestinationInTransaction: async () => ({ revision: 3,
          destinationContext: { current: 'Ella', comparisons: [], sourceEventId: 'prior-event' } }) } as any,
      contextBuilder: new ContextBuilder({ findRecentByTraveller: async () => [] }),
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: interpreter }) });
    const event = createWebsiteConversationEvent({ sourceEventId: 'knowledge-active-1', correlationId: 'knowledge-active-corr',
      userId: 'synthetic-user', channel: 'website_ui', eventType: 'text', workflowId: 'hotel-1', expectedStateVersion: 3,
      payload: { content: { type: 'text', body: 'What can I do nearby?' } } });
    const result = await new CanonicalMessageProcessor(control).process(event, async (_event, result) => result,
      { alreadyLocked: true });
    expect(interpreter.interpret).toHaveBeenCalledOnce();
    expect(result?.decision).toMatchObject({ action: 'answer_general_question', targetFlow: 'hotel' });
    expect(result?.interpretation?.responseText).toContain('Little Adam');
    expect(result?.interpretation?.responseText).toContain('wikipedia.org');
    expect(result?.memoryUpdate.shouldPersist).toBe(false);
    expect(activeSession).toMatchObject({ id: 'hotel-1', revision: 3, lifecycleStatus: 'active',
      flow: 'hotel', state: 'awaiting_preferences', fields: { location: 'Ella' },
      collectedFields: { location: 'Ella' } });
    expect(checkpoints.acceptInTransaction).toHaveBeenCalledOnce();
  });

  it('retains explicit country scope for a contextual follow-up without writing traveller memory', async () => {
    let revision = 0;
    let destinationContext: { current: string | null; comparisons: string[]; sourceEventId: string } | null = null;
    const interpreter = { interpret: vi.fn(async (_prompt: string, context: any) => {
      const followUp = context.message.text === 'What about wildlife?';
      return { role: 'question_or_faq' as const, intent: 'general_inquiry' as const, entities: {}, confidence: .98,
        responseText: 'A proposed answer.', taskTransition: 'none' as const,
        knowledgeRequest: { destinations: ['Sri Lanka'], topics: followUp ? ['wildlife'] : ['weather'],
          informationNeed: followUp ? context.message.text : context.message.text,
          contextAction: followUp ? 'reference' as const : 'none' as const } };
    }) };
    const checkpoints = { receive: vi.fn(async (event) => ({ eventId: event.eventId, status: 'received', inserted: true,
      claimId: '00000000-0000-4000-8000-000000000005' })), accept: vi.fn(async () => true),
      acceptInTransaction: vi.fn(async () => true), recover: vi.fn(async () => null) };
    const continuation = { load: async () => ({ revision, destinationContext }),
      commitDestinationInTransaction: async (_event: unknown, _expected: number, next: typeof destinationContext) => {
        destinationContext = next;
        revision += 1;
        return { revision, destinationContext };
      } };
    const control = new ConversationControlPlane({
      stateLoader: { loadWithPaused: async () => ({ activeSession: null, pausedSessions: [] }) } as any,
      checkpoints: checkpoints as any, continuation: continuation as any,
      contextBuilder: new ContextBuilder({ findRecentByTraveller: async () => [] }),
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: interpreter }),
    });
    const process = (sourceEventId: string, text: string) => {
      const event = createWebsiteConversationEvent({ sourceEventId, correlationId: `${sourceEventId}-corr`,
        userId: 'synthetic-user', channel: 'website_ui', eventType: 'text',
        payload: { content: { type: 'text', body: text } } });
      return new CanonicalMessageProcessor(control).process(event, async (_event, result) => result, { alreadyLocked: true });
    };

    const first = await process('country-scope-1', 'What are the seasons in Sri Lanka?');
    const second = await process('country-scope-2', 'What about wildlife?');
    expect(first?.interpretation?.responseText).toContain('southwest monsoon');
    expect(second?.interpretation?.responseText).toContain('national-park entry requires a permit');
    expect(second?.interpretation?.responseText).toContain('dwc.gov.lk');
    expect(second?.memoryUpdate.shouldPersist).toBe(false);
    expect(destinationContext?.current).toBe('Sri Lanka');
    expect(checkpoints.acceptInTransaction).toHaveBeenCalledTimes(2);
  });

  it('carries month and wildlife follow-ups through five canonical turns without creating workflow or traveller memory', async () => {
    const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    const prompts: Record<string, unknown>[] = [];
    let revision = 0;
    let destinationContext: { current: string | null; comparisons: string[]; sourceEventId: string } | null = null;
    const turns = [
      'I want to visit Sri Lanka in August and see wildlife.',
      'What about elephants?',
      'Which places might suit that interest?',
      'What if I go in September instead?',
      'Which of those places is best for elephants?',
    ];
    const answers: string[] = [];
    const interpreter = { interpret: vi.fn(async (_prompt: string, context: any) => {
      const priorTurns = context.conversationHistory.filter((turn: { role: string }) => turn.role === 'user')
        .map((turn: { content: string }) => turn.content).join(' ');
      const month = context.message.text.includes('September') ? 'September' :
        /September/i.test(priorTurns) ? 'September' : /August/i.test(priorTurns) ? 'August' : undefined;
      const need = `${context.message.text}${month ? `; travel month ${month}` : ''}; interest wildlife and elephants`;
      return { role: 'question_or_faq' as const, intent: 'general_inquiry' as const, entities: {}, confidence: .98,
        responseText: 'A model-proposed answer that will be replaced by grounded evidence.', taskTransition: 'none' as const,
        knowledgeRequest: { destinations: ['Sri Lanka'], topics: ['wildlife'], informationNeed: need,
          contextAction: history.length ? 'reference' as const : 'none' as const } };
    }) };
    groundedGenerator.generateUIContent.mockImplementation(async (prompt: any) => {
      prompts.push(prompt);
      const evidenceIds = prompt.evidence.map((entry: { id: string }) => entry.id);
      const selectedIds = [evidenceIds.find((id: string) => id.startsWith('wildlife-yala') || id.includes('udawalawe')),
        evidenceIds.find((id: string) => id === 'sri-lanka-monsoon-planning')].filter(Boolean);
      const answer = prompt.evidence.filter((entry: { id: string }) => selectedIds.includes(entry.id))
        .map((entry: { summary: string }) => entry.summary).join(' ');
      return JSON.stringify({ answer, evidenceIds: selectedIds });
    });
    const checkpoints = { receive: vi.fn(async (event) => ({ eventId: event.eventId, status: 'received', inserted: true,
      claimId: '00000000-0000-4000-8000-000000000006' })), accept: vi.fn(async () => true),
      acceptInTransaction: vi.fn(async () => true), recover: vi.fn(async () => null) };
    const control = new ConversationControlPlane({
      stateLoader: { loadWithPaused: async () => ({ activeSession: null, pausedSessions: [] }) } as any,
      checkpoints: checkpoints as any,
      continuation: { load: async () => ({ revision, destinationContext }),
        commitDestinationInTransaction: async (_event: unknown, _expected: number, next: typeof destinationContext) => {
          destinationContext = next;
          revision += 1;
          return { revision, destinationContext };
        } } as any,
      contextBuilder: new ContextBuilder({ findRecentByTraveller: async () => history }),
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: interpreter }),
    });
    let lastResponse = '';
    for (const [index, text] of turns.entries()) {
      const event = createWebsiteConversationEvent({ sourceEventId: `wildlife-continuity-${index + 1}`,
        correlationId: `wildlife-continuity-corr-${index + 1}`, userId: 'synthetic-user',
        channel: 'website_ui', eventType: 'text', payload: { content: { type: 'text', body: text } } });
      const result = await new CanonicalMessageProcessor(control).process(event, async (_event, proposal) => proposal,
        { alreadyLocked: true });
      expect(result?.decision.action).toBe('answer_general_question');
      expect(result?.memoryUpdate.shouldPersist).toBe(false);
      expect(result?.interpretation?.responseText).toContain('Sources:');
      expect(result?.interpretation?.responseText).not.toMatch(/best time for sightings|guaranteed sightings|current park conditions/i);
      lastResponse = result?.interpretation?.responseText ?? '';
      answers.push(lastResponse);
      history.push({ role: 'user', content: text }, { role: 'assistant', content: lastResponse });
    }
    expect(interpreter.interpret).toHaveBeenCalledTimes(5);
    expect(checkpoints.acceptInTransaction).toHaveBeenCalledTimes(5);
    expect(destinationContext?.current).toBe('Sri Lanka');
    expect(history.some((turn) => turn.content.includes('August'))).toBe(true);
    expect(history.some((turn) => turn.content.includes('September'))).toBe(true);
    expect(prompts).toHaveLength(5);
    expect(JSON.stringify(prompts[1])).toContain('August');
    expect(JSON.stringify(prompts[2])).toContain('elephants');
    expect(JSON.stringify(prompts[3])).toContain('September');
    expect(JSON.stringify(prompts[4])).toContain('September');
    expect(JSON.stringify(prompts[4])).toContain('wildlife');
    expect(JSON.stringify(prompts[4])).toContain('Yala National Park');
    expect(lastResponse).toContain('Yala National Park');
    expect(lastResponse).toContain('southwest monsoon');
    expect(lastResponse).toContain('month-specific wildlife-sighting likelihood');
    expect(lastResponse).toContain('Sources:');
    expect(answers).toHaveLength(5);
    expect(answers.every((answer) => answer.includes('Sources:'))).toBe(true);
    expect(answers[0]).toContain('Yala National Park');
    expect(answers[0]).toContain('southwest monsoon');
    expect(answers[3]).toContain('September');
    expect(answers[4]).toContain('month-specific wildlife-sighting likelihood');
    groundedGenerator.generateUIContent.mockReset().mockResolvedValue('Unsupported additional claim');
  });

  it.each([
    ['restaurant', 'search_restaurants'], ['excursion', 'search_excursions'],
    ['logistics', 'search_transport'], ['itinerary', 'plan_itinerary'],
  ])('grounds an authorized information follow-up during an active %s workflow', async (flow, schema) => {
    const interpreter = { interpret: vi.fn(async () => ({ role: 'question_or_faq' as const,
      intent: 'general_inquiry' as const, entities: {}, confidence: 0.98,
      responseText: 'A proposed answer.', taskTransition: 'none' as const,
      knowledgeRequest: { destinations: ['Ella'], topics: ['hiking'], informationNeed: 'What can I do nearby?', contextAction: 'reference' as const } })) };
    const activeSession = { id: `${flow}-1`, revision: 3, lifecycleStatus: 'active', flow,
      state: 'awaiting_preferences', stage: 'awaiting_preferences', schema,
      fields: {}, collectedFields: {}, requiredFields: [], missingFields: [],
      updatedAt: '2026-11-27T00:00:00.000Z' };
    const loader = { loadWithPaused: async () => ({ activeSession, pausedSessions: [] }) };
    const checkpoints = { receive: vi.fn(async (event) => ({ eventId: event.eventId, status: 'received', inserted: true, claimId: '00000000-0000-4000-8000-000000000003' })), accept: vi.fn(async () => true), acceptInTransaction: vi.fn(async () => true), recover: vi.fn(async () => null) };
    const control = new ConversationControlPlane({ stateLoader: loader as any,
      checkpoints: checkpoints as any, continuation: { load: async () => ({ revision: 2,
        destinationContext: { current: 'Ella', comparisons: [], sourceEventId: 'prior-event' } }),
        commitDestinationInTransaction: async () => ({ revision: 3,
          destinationContext: { current: 'Ella', comparisons: [], sourceEventId: 'prior-event' } }) } as any,
      contextBuilder: new ContextBuilder({ findRecentByTraveller: async () => [] }),
      interpretingOrchestrator: new Orchestrator({ llmInterpreter: interpreter }) });
    const event = createWebsiteConversationEvent({ sourceEventId: `knowledge-${flow}`, correlationId: `knowledge-${flow}-corr`,
      userId: 'synthetic-user', channel: 'website_ui', eventType: 'text', workflowId: `${flow}-1`, expectedStateVersion: 3,
      payload: { content: { type: 'text', body: 'What can I do nearby?' } } });
    const result = await new CanonicalMessageProcessor(control).process(event, async (_event, result) => result,
      { alreadyLocked: true });
    expect(result?.decision).toMatchObject({ action: 'answer_general_question', targetFlow: flow });
    expect(result?.interpretation?.responseText).toContain('Little Adam');
    expect(result?.interpretation?.responseText).toContain('wikipedia.org');
    expect(result?.memoryUpdate.shouldPersist).toBe(false);
    expect(activeSession).toMatchObject({ id: `${flow}-1`, revision: 3, lifecycleStatus: 'active',
      flow, state: 'awaiting_preferences' });
    expect(checkpoints.acceptInTransaction).toHaveBeenCalledOnce();
  });
});
