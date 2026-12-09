import { describe, expect, it, vi } from 'vitest';
import { groundKnowledgeResponse } from './GroundedKnowledge.js';
import type { OrchestrationResult } from './Orchestrator.js';
import { validateAndMapDecision } from './LLMDecisionInterpreter.js';

function plan(text: string): OrchestrationResult {
  return {
    context: { userId: 'synthetic', message: { messageId: 'm1', from: 'synthetic', inputType: 'text', text },
      profileComplete: true, metadata: { correlationId: 'c1' } },
    analysis: { role: 'question_or_faq', intent: 'general_inquiry', targetFlow: 'none', entities: {},
      confidence: 1, rawText: text, shouldUseLLM: true },
    interpretation: { role: 'question_or_faq', intent: 'general_inquiry', entities: {}, confidence: 0.9,
      taskTransition: 'none', responseText: 'An unsupported claim',
      knowledgeRequest: { destinations: ['Sigiriya'], topics: [], informationNeed: 'Why is it important?' } },
    decision: { action: 'answer_general_question', intent: 'general_inquiry', targetFlow: 'none', confidence: 0.9,
      entities: {}, missingFields: [], reason: 'Informational question' },
    memoryUpdate: { shouldPersist: false, reason: 'No memory' },
  };
}

describe('post-decision knowledge grounding', () => {
  it('maps a destination correction without requiring a knowledge request', () => {
    const mapped = validateAndMapDecision({ intent: 'general_inquiry', parameters: {}, missingFields: [],
      suggestedAction: 'none', confidence: 0.95, responseText: 'Ella instead.',
      destinationUpdate: { action: 'set', destinations: ['Ella'] } });
    expect(mapped.destinationUpdate).toEqual({ action: 'set', destinations: ['Ella'] });
    expect(mapped.knowledgeRequest).toBeUndefined();
  });
  it('retains a validated model retrieval proposal through semantic mapping', () => {
    const mapped = validateAndMapDecision({ intent: 'general_inquiry', parameters: {}, missingFields: [],
      suggestedAction: 'none', confidence: 0.9, responseText: 'Let me check.',
      knowledgeRequest: { destinations: ['Sigiriya'], topics: ['history'], informationNeed: 'Why is it important?' } });
    expect(mapped.knowledgeRequest).toEqual({ destinations: ['Sigiriya'], topics: ['history'],
      informationNeed: 'Why is it important?' });
  });
  it('uses a reviewed source and rejects added model claims', async () => {
    const generate = vi.fn().mockResolvedValue('Sigiriya is open today and tickets cost $10.');
    const result = await groundKnowledgeResponse(plan('Tell me about Sigiriya'), { generate });
    expect(generate).toHaveBeenCalledOnce();
    expect(result.interpretation?.responseText).toContain("I couldn't safely verify a generated answer");
    expect(result.interpretation?.responseText).toContain('ancient urban planning');
    expect(result.interpretation?.responseText).toContain('https://whc.unesco.org/en/list/202/');
    expect(result.interpretation?.responseText).not.toContain('tickets');
    expect(result.ui?.text).toBe(result.interpretation?.responseText);
    expect(result.memoryUpdate.shouldPersist).toBe(false);
  });

  it('delivers a natural LLM-authored answer with validated source attribution', async () => {
    const authored = 'Sigiriya is a World Heritage site known for its ancient urban planning, gardens and rock citadel.';
    const generate = vi.fn().mockResolvedValue(JSON.stringify({ answer: authored, evidenceIds: ['heritage-sigiriya'] }));
    const result = await groundKnowledgeResponse(plan('Tell me about Sigiriya'), { generate });
    expect(generate).toHaveBeenCalledOnce();
    expect(JSON.stringify(generate.mock.calls[0][0])).toContain('ancient urban planning');
    expect(result.interpretation?.responseText).toContain(authored);
    expect(result.interpretation?.responseText).toContain('UNESCO World Heritage Centre');
    expect(result.interpretation?.responseText).not.toContain("couldn't safely verify");
  });

  it('combines two cited records in a single comparison answer', async () => {
    const authored = 'Yala National Park is home to Sri Lankan elephants and leopards. Wilpattu National Park is known for natural sand-rimmed basins called willus.';
    const input = plan('Compare Yala and Wilpattu wildlife.');
    input.interpretation!.knowledgeRequest!.destinations = ['Yala', 'Wilpattu'];
    input.interpretation!.knowledgeRequest!.topics = ['wildlife'];
    const generate = vi.fn().mockResolvedValue(JSON.stringify({ answer: authored,
      evidenceIds: ['wildlife-yala-national-park', 'wildlife-wilpattu-willus'] }));
    const result = await groundKnowledgeResponse(input, { generate });
    expect(result.interpretation?.responseText).toContain(authored);
    expect(result.interpretation?.responseText).toContain('Yala National Park');
    expect(result.interpretation?.responseText).toContain('Wilpattu National Park');
    expect(result.interpretation?.responseText).toContain('https://en.wikipedia.org/wiki/Yala_National_Park');
    expect(result.interpretation?.responseText).toContain('https://en.wikipedia.org/wiki/Wilpattu_National_Park');
  });

  it('rejects unknown citation IDs and labels the reviewed-note fallback', async () => {
    const result = await groundKnowledgeResponse(plan('Tell me about Sigiriya'), { generate: async () => JSON.stringify({
      answer: 'Sigiriya is a historic site with beautiful gardens.', evidenceIds: ['not-retrieved-this-turn'],
    }) });
    expect(result.interpretation?.responseText).toContain("I couldn't safely verify a generated answer");
    expect(result.interpretation?.responseText).not.toContain('not-retrieved-this-turn');
    expect(result.interpretation?.responseText).toContain('https://whc.unesco.org/en/list/202/');
  });

  it('uses a transparent fallback when answer generation fails', async () => {
    const result = await groundKnowledgeResponse(plan('Tell me about Sigiriya'), {
      generate: async () => { throw new Error('synthetic model failure'); },
    });
    expect(result.interpretation?.responseText).toContain("I couldn't safely verify a generated answer");
    expect(result.interpretation?.responseText).toContain('reviewed notes');
    expect(result.interpretation?.responseText).toContain('Source:');
  });

  it('does not present general heritage retrieval as evidence of visitor rankings', async () => {
    const input = plan('Hey what are the most visited sites in Sri Lanka?');
    input.interpretation!.knowledgeRequest = { destinations: ['Sri Lanka'], topics: ['heritage', 'attractions'],
      informationNeed: 'What are the most visited sites in Sri Lanka?', contextAction: 'set' };
    const response = await groundKnowledgeResponse(input, { generate: async () => JSON.stringify({
      answer: 'Sigiriya is the most visited site in Sri Lanka.', evidenceIds: ['heritage-sigiriya'],
    }) });
    expect(response.interpretation?.responseText).toContain('I don\'t have reviewed visitor-count or ranking data');
    expect(response.interpretation?.responseText).toContain('reviewed heritage places, without ranking them');
    expect(response.interpretation?.responseText).toMatch(/Cultural Triangle|Dambulla|Sigiriya/);
    expect(response.interpretation?.responseText).not.toContain('visitor guidelines');
    expect(response.interpretation?.responseText).toContain('https://en.wikipedia.org/wiki/Cultural_triangle');
  });

  it('requires an explicit qualification before accepting a generated ranking answer', async () => {
    const input = plan('What are the most popular destinations in Sri Lanka?');
    input.interpretation!.knowledgeRequest!.destinations = ['Sri Lanka'];
    input.interpretation!.knowledgeRequest!.informationNeed = 'What are the most popular destinations?';
    const response = await groundKnowledgeResponse(input, { generate: async () => JSON.stringify({
      answer: 'Sigiriya is a popular destination with ancient gardens.', evidenceIds: ['heritage-sigiriya'],
    }) });
    expect(response.interpretation?.responseText).toContain('I don\'t have reviewed visitor-count or ranking data');
    expect(response.interpretation?.responseText).not.toContain('Sigiriya is a popular destination');
  });

  it('uses the destination authorized by the control plane for a follow-up', async () => {
    const input = plan('Why is it important?');
    input.context.conversationHistory = [{ role: 'user', content: 'Tell me about Sigiriya' }];
    const result = await groundKnowledgeResponse(input, { generate: async () => '', authorizedDestinations: ['Sigiriya'] });
    expect(result.interpretation?.responseText).toContain('Sigiriya');
  });

  it('does not use destinations invented by the model or prior assistant', async () => {
    const input = plan('Tell me about somewhere else');
    input.context.conversationHistory = [{ role: 'assistant', content: 'Sigiriya is lovely.' }];
    const retrieve = vi.fn();
    const result = await groundKnowledgeResponse(input, { knowledge: { retrieve } });
    expect(retrieve).not.toHaveBeenCalled();
    expect(result.interpretation?.responseText).toBe('Which destination would you like to explore?');
    expect(result.interpretation?.followUpQuestion?.expectedAnswerType).toBe('location');
  });

  it('does not retrieve for execution or a service switch', async () => {
    const input = plan('Search for Sigiriya');
    input.decision.action = 'execute_search';
    const retrieve = vi.fn();
    expect(await groundKnowledgeResponse(input, { knowledge: { retrieve } })).toBe(input);
    input.decision.action = 'answer_general_question';
    input.interpretation!.taskTransition = 'switch';
    expect(await groundKnowledgeResponse(input, { knowledge: { retrieve } })).toBe(input);
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('answers honestly when a topic has no reviewed record', async () => {
    const input = plan('Tell me about wildlife in Sigiriya');
    input.interpretation!.knowledgeRequest!.topics = ['wildlife'];
    expect((await groundKnowledgeResponse(input)).interpretation?.responseText).toContain("don't have reviewed information");
  });

  it('preserves the distinction between reviewed and missing destinations in a comparison', async () => {
    const input = plan('Compare Sigiriya and Ella');
    input.interpretation!.knowledgeRequest!.destinations = ['Sigiriya', 'Ella'];
    const response = (await groundKnowledgeResponse(input, { generate: async () => '' })).interpretation?.responseText;
    expect(response).toContain('Sigiriya');
    expect(response).toContain('Little Adam');
  });

  it('does not invent a relative wildlife-sighting recommendation for a two-destination comparison', async () => {
    const input = plan('Is Yala better than Wilpattu for elephants?');
    input.interpretation!.knowledgeRequest!.destinations = ['Yala', 'Wilpattu'];
    input.interpretation!.knowledgeRequest!.topics = ['wildlife'];
    input.interpretation!.knowledgeRequest!.informationNeed = 'Is Yala better than Wilpattu for elephants?';
    const response = (await groundKnowledgeResponse(input, { generate: async () => '' })).interpretation?.responseText;
    expect(response).toContain('Yala National Park');
    expect(response).toContain('Wilpattu’s natural lakes');
    expect(response).toContain('do not establish relative wildlife-sighting chances');
  });

  it('accepts a grounded answer that explicitly says wildlife sightings are not guaranteed', async () => {
    const input = plan('Are elephant sightings guaranteed in Yala?');
    input.interpretation!.knowledgeRequest = { destinations: ['Yala'], topics: ['wildlife'],
      informationNeed: 'Are elephant sightings guaranteed in Yala?' };
    const authored = 'Yala is home to Sri Lankan elephants and leopards, but the reference does not guarantee wildlife sightings.';
    const result = await groundKnowledgeResponse(input, { generate: async () => JSON.stringify({
      answer: authored, evidenceIds: ['wildlife-yala-national-park'],
    }) });
    expect(result.interpretation?.responseText).toContain(authored);
    expect(result.interpretation?.responseText).not.toContain("couldn't safely verify");
  });

  it('rejects an unsupported claim that wildlife sightings are guaranteed', async () => {
    const input = plan('Can I definitely see elephants in Yala?');
    input.interpretation!.knowledgeRequest = { destinations: ['Yala'], topics: ['wildlife'],
      informationNeed: 'Can I definitely see elephants in Yala?' };
    const result = await groundKnowledgeResponse(input, { generate: async () => JSON.stringify({
      answer: 'Yala guarantees sightings of elephants.', evidenceIds: ['wildlife-yala-national-park'],
    }) });
    expect(result.interpretation?.responseText).toContain("couldn't safely verify");
    expect(result.interpretation?.responseText).not.toContain('guarantees sightings');
  });

  it('accepts a contextual wildlife answer supported by multiple country-level records', async () => {
    const input = plan('Which places might suit that interest?');
    input.interpretation!.knowledgeRequest = { destinations: ['Sri Lanka'], topics: ['wildlife', 'elephant'],
      informationNeed: 'Which places might suit elephants and wildlife in Sri Lanka? Context: August trip.' };
    const authored = 'Yala protects habitats and is home to elephants and leopards. Udawalawe is an important habitat for elephants.';
    const generate = vi.fn(async () => JSON.stringify({
      answer: authored, evidenceIds: ['wildlife-yala-national-park', 'udawalawe-elephant-habitat'],
    }));
    const result = await groundKnowledgeResponse(input, { authorizedDestinations: ['Sri Lanka'], generate });
    expect(generate.mock.calls[0][0].evidence.map((item: { id: string }) => item.id))
      .toContain('udawalawe-elephant-habitat');
    expect(result.interpretation?.responseText).toContain(authored);
    expect(result.interpretation?.responseText).not.toContain("couldn't safely verify");
  });
});
