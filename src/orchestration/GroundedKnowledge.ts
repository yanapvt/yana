import { SriLankaKnowledgeService } from '../services/SriLankaKnowledgeService.js';
import { getLLMService } from '../services/LLMService.js';
import { semanticDecision } from './SemanticUI.js';
import type { OrchestrationResult } from './Orchestrator.js';

/** A bounded, post-decision read of stable reference material. It does not execute workflows. */
export async function groundKnowledgeResponse(
  result: OrchestrationResult,
  dependencies: {
    knowledge?: Pick<SriLankaKnowledgeService, 'retrieve'>;
    generate?: (prompt: Record<string, unknown>) => Promise<string>;
    authorizedDestinations?: string[];
    /** Set only by ControlPlane after validating an unchanged informational turn on the active workflow. */
    allowAuthorizedActiveConversation?: boolean;
  } = {},
): Promise<OrchestrationResult> {
  const interpretation = result.interpretation;
  const request = interpretation?.knowledgeRequest;
  const isActiveInformationalAnswer = dependencies.allowAuthorizedActiveConversation === true &&
    result.decision.action === 'answer_general_question';
  if (!request || result.decision.action !== 'answer_general_question' ||
      (result.decision.intent !== 'general_inquiry' && !isActiveInformationalAnswer) || interpretation.clarificationRequired ||
      (interpretation.taskTransition && interpretation.taskTransition !== 'none') ||
      (interpretation.proposedAction && interpretation.proposedAction.name !== 'none')) return result;

  // Conversation history is not authoritative current-destination state: it
  // can contain destinations the traveller has since corrected or rejected.
  // Until that state is persisted with a revision, accept only destinations
  // explicitly present in this turn. Do not borrow an unrelated task's fields.
  const currentText = result.context.message.text.normalize('NFKC').toLocaleLowerCase();
  const supported = request.destinations.every((destination) => {
    const escaped = destination.normalize('NFKC').toLocaleLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return dependencies.authorizedDestinations
      ? dependencies.authorizedDestinations.some((value) => value.toLocaleLowerCase() === destination.toLocaleLowerCase())
      : new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').test(currentText);
  });

  const knowledge = dependencies.knowledge ?? new SriLankaKnowledgeService();
  const asksForPopularityRanking = /\b(?:most visited|most popular|top (?:tourist )?(?:sites|places|attractions)|highest rated)\b/i
    .test(request.informationNeed);
  const asksAboutMonth = /\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\b/i
    .test(request.informationNeed);
  const needsSeasonalContext = asksAboutMonth &&
    request.topics.some((topic) => /wildlife|weather|season|climate/i.test(topic));
  const retrievalLimit = asksForPopularityRanking || needsSeasonalContext ? 5 : 3;
  const groups = supported ? request.destinations.map((destination) => ({ destination,
    items: knowledge.retrieve({ destination, tags: request.topics, informationNeed: request.informationNeed,
      limit: retrievalLimit }) })) : [];
  // Curated destination summaries do not contain visitor counts or popularity
  // rankings. Do not let a broadly matching visitor-guidance note masquerade as
  // evidence for a ranking question.
  if (asksForPopularityRanking) {
    for (const group of groups) group.items = group.items.filter((item) => item.category !== 'guidance');
  }
  const items = groups.flatMap((group) => group.items).slice(0, 5);
  let response: string;
  if (!supported) {
    response = 'Which destination would you like to explore?';
  } else if (!items.length) {
    response = "I don't have reviewed information for that question yet.";
  } else {
    // The post-CORE answer stage receives only this bounded evidence set and
    // relevant current question/history context.
    const evidence = items.map((item) => ({ id: item.id, title: item.title, destination: item.destination,
      summary: item.summary, source: { name: item.source.name, url: item.source.url,
        attribution: item.source.attribution, licence: item.source.licence } }));
    let generatedAnswer: { answer: string; evidenceIds: string[] } | undefined;
    try {
      const proposed = (await (dependencies.generate ?? ((prompt) => getLLMService().generateUIContent(prompt)))({
        instruction: 'Write the actual concise, natural customer-facing answer. Use only facts supported by supplied evidence and relevant conversation context. Return valid JSON only as {"answer":"...","evidenceIds":["id"]}. Cite the evidence IDs used. For a comparison include evidence for each named destination when available. If evidence does not support a ranking or date-specific conclusion, say so. Never invent current conditions, schedules, routes, prices, availability, bookings or wildlife-sighting guarantees.',
        informationNeed: request.informationNeed,
        topics: request.topics,
        relevantConversationHistory: result.context.conversationHistory?.slice(-8) ?? [],
        resolvedContext: { currentDestination: result.context.destinationContext?.current ?? null,
          comparisons: result.context.destinationContext?.comparisons ?? [] },
        liveDataBoundary: 'The supplied material is stable curated knowledge, not live weather, route, schedule, price, availability, booking or wildlife-sighting data.',
        evidence,
      })).trim();
      const parsed = JSON.parse(proposed) as { answer?: unknown; evidenceIds?: unknown };
      if (typeof parsed.answer === 'string' && Array.isArray(parsed.evidenceIds) &&
          parsed.evidenceIds.every((id): id is string => typeof id === 'string')) {
        const candidate = { answer: parsed.answer.trim(), evidenceIds: [...new Set(parsed.evidenceIds)] };
        if (isValidGroundedAnswer(candidate, evidence, groups, asksForPopularityRanking)) generatedAnswer = candidate;
      }
    } catch { /* Invalid output takes the explicitly labelled safe-evidence path. */ }

    const selected = generatedAnswer
      ? evidence.filter((item) => generatedAnswer!.evidenceIds.includes(item.id))
      : groups.flatMap((group) => group.items.slice(0, asksForPopularityRanking ? 3 : 1)
        .map((item) => evidence.find((entry) => entry.id === item.id)!).filter(Boolean));
    if (generatedAnswer) {
      response = `${generatedAnswer.answer}\n\nSources: ${selected.map((item) =>
        `${item.source.attribution} (${item.source.url})`).join('; ')}`;
    } else {
      const notes = selected.map((item) => {
        const group = groups.find(({ items: groupItems }) => groupItems.some((groupItem) => groupItem.id === item.id));
        const label = groups.length > 1 || item.destination !== group?.destination
          ? `**${item.destination} — ${item.title}:** ` : '';
        return `${label}${item.summary}\nSource: ${item.source.attribution} (${item.source.url})`;
      });
      response = asksForPopularityRanking
        ? `I don't have reviewed visitor-count or ranking data to say which places are most visited. Here are some reviewed heritage places, without ranking them:\n\n${notes.join('\n\n')}`
        : `I couldn't safely verify a generated answer, so here are the reviewed notes I can share:\n\n${notes.join('\n\n')}`;
    }
    const asksForRelativeJudgment = /\b(?:better|best|more likely|higher chance|odds|which should i choose)\b/i.test(request.informationNeed);
    if (asksForRelativeJudgment && items.length > 1) {
      response += '\n\nThese references do not establish relative wildlife-sighting chances; check current park guidance for details.';
    }
    if (asksAboutMonth && request.topics.some((topic) => /wildlife|weather|season|climate/i.test(topic))) {
      response += '\n\nThese references do not establish month-specific wildlife-sighting likelihood or current conditions; check the current local forecast and park guidance for your dates.';
    }
  }
  const grounded: OrchestrationResult = { ...result, interpretation: { ...interpretation,
    responseText: response, followUpQuestion: supported ? undefined :
      { text: response, expectedAnswerType: 'location' } } };
  return { ...grounded, ui: semanticDecision(grounded) };
}

function isValidGroundedAnswer(
  candidate: { answer: string; evidenceIds: string[] },
  evidence: Array<{ id: string; title: string; destination: string; summary: string }>,
  groups: Array<{ destination: string; items: Array<{ id: string }> }>,
  requiresRankingQualification = false,
): boolean {
  if (!candidate.answer || candidate.answer.length > 1600 || !candidate.evidenceIds.length ||
      candidate.evidenceIds.length > 5 || candidate.evidenceIds.some((id) => !evidence.some((item) => item.id === id))) return false;
  if (requiresRankingQualification &&
      !/\b(?:don't have|do not have|can't determine|cannot determine|not enough evidence|does not establish|do not establish|no reviewed|no reliable)\b/i.test(candidate.answer)) return false;
  const selected = evidence.filter((item) => candidate.evidenceIds.includes(item.id));
  if (groups.length > 1 && groups.some((group) =>
      !group.items.some((item) => candidate.evidenceIds.includes(item.id)))) return false;

  const evidenceText = selected.map((item) => `${item.title} ${item.destination} ${item.summary}`).join(' ').toLocaleLowerCase();
  const unsupportedLiveClaim = /\b(?:open|closed)\s+(?:today|now|tomorrow)|\b(?:current|live)\s+(?:price|availability|schedule|weather|conditions)|\b(?:booked|reserved|confirmed booking|available rooms?)\b|\b(?:guarantee(?:d|s)?|certain(?:ly)?)\b.{0,40}\b(?:sightings?|see (?:an? )?(?:elephant|leopard|wildlife))\b/i;
  const answerWithoutNegatedGuarantees = candidate.answer.replace(
    /\b(?:do not|does not|did not|cannot|can't|doesn't|won't|will not|never|no)\s+(?:\w+\s+){0,2}guarantee(?:d|s)?\b|\b(?:is|are|was|were)\s+not\s+guaranteed\b/gi,
    'not verified',
  );
  if (unsupportedLiveClaim.test(answerWithoutNegatedGuarantees)) return false;
  for (const number of candidate.answer.match(/\b\d+(?:[.,]\d+)?\b/g) ?? []) {
    if (!evidenceText.includes(number.toLocaleLowerCase())) return false;
  }
  if (/\b(?:is|are)\s+(?:the\s+)?(?:best|better|worse)|\b(?:more likely|higher chance|better odds)\b/i.test(candidate.answer) &&
      !/\b(?:cannot|can't|does not establish|do not establish|not enough evidence|can't determine)\b/i.test(candidate.answer)) return false;

  const sentences = candidate.answer.split(/[.!?]+/).map((sentence) => sentence.trim()).filter(Boolean);
  const stopWords = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'these', 'those', 'about',
    'into', 'near', 'your', 'you', 'are', 'is', 'can', 'could', 'would', 'should', 'not', 'but', 'also',
    'here', 'there', 'where', 'when', 'what', 'which', 'based', 'sources', 'source', 'reviewed', 'known']);
  return sentences.every((sentence) => {
    if (/\b(?:cannot|can't|does not establish|do not establish|not enough evidence|can't determine)\b/i.test(sentence)) return true;
    const terms = sentence.toLocaleLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [];
    const supportedTerms = new Set(terms.filter((term) => !stopWords.has(term) && evidenceText.includes(term)));
    return supportedTerms.size >= 2;
  });
}
