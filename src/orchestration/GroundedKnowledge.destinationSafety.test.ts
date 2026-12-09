import { describe, expect, it, vi } from 'vitest';
import type { OrchestrationResult } from './Orchestrator.js';
import { groundKnowledgeResponse } from './GroundedKnowledge.js';

describe('destination context safety', () => {
  it('does not retrieve a destination from an older user message after a correction', async () => {
    const retrieve = vi.fn();
    const result = await groundKnowledgeResponse({
      context: { message: { text: 'What can I do there?', messageId: 'new', from: 'synthetic', inputType: 'text' },
        conversationHistory: [{ role: 'user', content: 'Tell me about Sigiriya' },
          { role: 'user', content: 'Actually I am going to Galle instead' }],
        metadata: { correlationId: 'destination-safety' } },
      interpretation: { role: 'question_or_faq', intent: 'general_inquiry', confidence: .95, entities: {},
        knowledgeRequest: { destinations: ['Sigiriya'], topics: [], informationNeed: 'What can I do there?' } },
      decision: { action: 'answer_general_question', intent: 'general_inquiry', targetFlow: 'none',
        entities: {}, missingFields: [], confidence: .95, reason: 'Answer question' },
    } as OrchestrationResult, { knowledge: { retrieve } });
    expect(retrieve).not.toHaveBeenCalled();
    expect(result.interpretation?.responseText).toBe('Which destination would you like to explore?');
    expect(result.interpretation?.followUpQuestion?.expectedAnswerType).toBe('location');
  });

  it('does not treat a place name embedded inside another word as explicit', async () => {
    const retrieve = vi.fn();
    const result = await groundKnowledgeResponse({
      context: { message: { text: 'Tell me about a galleon', messageId: 'word', from: 'synthetic', inputType: 'text' },
        metadata: { correlationId: 'destination-word' } },
      interpretation: { role: 'question_or_faq', intent: 'general_inquiry', confidence: .95, entities: {},
        knowledgeRequest: { destinations: ['Galle'], topics: [], informationNeed: 'Tell me more' } },
      decision: { action: 'answer_general_question', intent: 'general_inquiry', targetFlow: 'none',
        entities: {}, missingFields: [], confidence: .95, reason: 'Answer question' },
    } as OrchestrationResult, { knowledge: { retrieve } });
    expect(retrieve).not.toHaveBeenCalled();
    expect(result.interpretation?.responseText).toBe('Which destination would you like to explore?');
  });
});
