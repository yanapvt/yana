import { createHash } from 'node:crypto';
import type { CanonicalConversationEvent, PendingWorkflowSwitch } from '../types/core.js';
import type { OrchestrationResult, OrchestrationSessionSnapshot } from '../orchestration/Orchestrator.js';
import { fieldQuestionPurpose, fieldQuestionPurposes } from '../orchestration/ConversationAnalyzer.js';
import { PersistenceError } from '../storage/Persistence.js';
import { PostgresConversationContinuationRepository,
  type ConversationContinuation, type ConversationContinuationRepository } from '../storage/JourneyEventCheckpointRepository.js';
import { getStateStore, type StateStore } from './StateStore.js';
import { MessageRepository } from '../db/repositories/MessageRepository.js';
import type { PoolClient } from 'pg';

const TTL_SECONDS = 24 * 60 * 60;
const topics: Record<string, string> = {
  hotel_search: 'hotel', restaurant_search: 'restaurant', excursion_search: 'excursion',
  logistics_request: 'logistics', itinerary_plan: 'itinerary',
};
interface ObservedOutcome {
  reply: string;
  activeSession: OrchestrationSessionSnapshot | null;
  pausedSessions: OrchestrationSessionSnapshot[];
}

/** The accepted-event checkpoint is the durable source; Redis is only a projection. */
export class ConversationContinuationService {
  constructor(
    private readonly repository: ConversationContinuationRepository = new PostgresConversationContinuationRepository(),
    private readonly store: Pick<StateStore, 'setJson'> = getStateStore()
  ) {}

  async load(event: CanonicalConversationEvent): Promise<ConversationContinuation | null> {
    try {
      const state = await this.repository.find(event.userId, event.conversationId);
      if (state) await this.cache(event, state);
      return state;
    } catch { throw new PersistenceError(); }
  }

  /** Save an outcome against the last accepted checkpoint without advancing it. */
  async recordUnaccepted(event: CanonicalConversationEvent, expectedAcceptedEventId: string | null,
    expectedRevision: number,
    state: Pick<ConversationContinuation, 'topic' | 'pendingQuestion' | 'outboundQuestion'>,
    outcome: 'clarification' | 'rejected' | 'retryable'): Promise<ConversationContinuation> {
    if (!this.repository.saveUnaccepted) throw new PersistenceError();
    let saved: ConversationContinuation | null;
    try { saved = await this.repository.saveUnaccepted(event.userId, event.conversationId, event.eventId,
      expectedAcceptedEventId, expectedRevision, state, outcome,
      typeof event.metadata.processingClaimId === 'string' ? event.metadata.processingClaimId : undefined); }
    catch (error) {
      const diagnostic = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown } : {};
      console.error('conversation_continuation_persistence_failed', {
        stage: 'save_unaccepted_outcome', correlationId: event.correlationId, eventId: event.eventId, outcome,
        errorType: typeof diagnostic.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,79}$/.test(diagnostic.name)
          ? diagnostic.name : error instanceof Error ? error.name : 'UnknownError',
        storageCode: typeof diagnostic.code === 'string' && /^[A-Z0-9]{5}$/.test(diagnostic.code)
          ? diagnostic.code : undefined,
      });
      if (error instanceof PersistenceError) throw error;
      throw new PersistenceError();
    }
    if (!saved) throw new PersistenceError('conflict');
    await this.cache(event, saved);
    return saved;
  }

  async commitDestination(event: CanonicalConversationEvent, expectedRevision: number,
    context: NonNullable<ConversationContinuation['destinationContext']>): Promise<ConversationContinuation> {
    if (!this.repository.commitDestination) throw new PersistenceError();
    let state: ConversationContinuation | null;
    try { state = await this.repository.commitDestination(event.userId, event.conversationId,
      event.eventId, expectedRevision, context); } catch { throw new PersistenceError(); }
    if (!state) throw new PersistenceError();
    await this.cache(event, state);
    return state;
  }

  async commitDestinationInTransaction(event: CanonicalConversationEvent, expectedRevision: number,
    context: NonNullable<ConversationContinuation['destinationContext']>, transaction: PoolClient): Promise<ConversationContinuation> {
    if (!(this.repository instanceof PostgresConversationContinuationRepository)) throw new PersistenceError();
    const state = await this.repository.commitDestination(event.userId, event.conversationId,
      event.eventId, expectedRevision, context, transaction);
    if (!state) throw new PersistenceError('conflict');
    return state;
  }

  async resetInTransaction(event: CanonicalConversationEvent, expectedRevision: number,
    transaction: PoolClient): Promise<ConversationContinuation> {
    if (!(this.repository instanceof PostgresConversationContinuationRepository) || !this.repository.resetInTransaction) {
      throw new PersistenceError();
    }
    const state = await this.repository.resetInTransaction(event.userId, event.conversationId,
      event.eventId, expectedRevision, transaction);
    if (!state) throw new PersistenceError('conflict');
    return state;
  }

  async record(event: CanonicalConversationEvent, result: OrchestrationResult | undefined,
    observed: ObservedOutcome, modelFailure = false, failureOutcome: 'retryable' | 'rejected' = 'retryable'): Promise<void> {
    const previous = await this.load(event);
    if (modelFailure && event.metadata.lifecycleReceipt === true) {
      await this.recordUnaccepted(event, previous?.acceptedEventId ?? null, previous?.revision ?? 0,
        { topic: previous?.topic ?? null,
        pendingQuestion: previous?.pendingQuestion ?? null,
        outboundQuestion: previous?.outboundQuestion ?? null }, failureOutcome);
      return;
    }
    if (modelFailure) {
      await this.write(event, { topic: previous?.topic ?? null,
        pendingQuestion: previous?.pendingQuestion ?? null,
        outboundQuestion: previous?.outboundQuestion ?? null }, false);
      return;
    }
    const action = result?.decision.action;
    const validatedTransition = action === 'switch_flow' || action === 'continue_flow' ||
      action === 'execute_search' || action === 'send_form';
    const active = observed.activeSession;
    const proposedFollowUp = result?.interpretation?.followUpQuestion;
    // Models sometimes include a clear field question in the customer reply but
    // omit its optional structured follow-up metadata. Recover only one
    // unambiguous, field-shaped question from the delivered text; ordinary
    // conversational questions remain conversational and do not create state.
    const inferredFollowUps = !proposedFollowUp && result &&
      (action === 'ask_clarifying_question' || action === 'answer_general_question')
      ? fieldQuestionPurposes(observed.reply) : [];
    const inferredFollowUp = inferredFollowUps.length === 1 && !inferredFollowUps[0].ambiguous
      ? inferredFollowUps[0] : undefined;
    const followUp = proposedFollowUp ?? (inferredFollowUp
      ? { text: inferredFollowUp.text, expectedAnswerType: inferredFollowUp.expectedAnswerType } : undefined);
    const deliveredQuestion = Boolean(followUp && observed.reply.includes(followUp.text));
    const deliveredPurposes = deliveredQuestion
      ? fieldQuestionPurposes(observed.reply).length
        ? fieldQuestionPurposes(observed.reply)
        : /^(?:which|what|where|when|how)\b/i.test(observed.reply.trim())
          ? fieldQuestionPurposes(undefined, { text: observed.reply.trim() }) : []
      : [];
    const deliveredPurpose = deliveredPurposes.find((question) =>
      followUp!.text.includes(question.text) || question.text.includes(followUp!.text));
    const previousQueue = previous?.pendingQuestion?.remaining ?? [];
    const queuedIndex = deliveredQuestion ? previousQueue.findIndex((question) =>
      question.text === followUp?.text) : -1;
    const queuedQuestion = queuedIndex >= 0 ? previousQueue[queuedIndex] : undefined;
    const proposedServiceSwitch = action === 'ask_clarifying_question' &&
      result?.interpretation?.taskTransition === 'switch' && followUp?.expectedAnswerType === 'service' &&
      Boolean(active && active.flow === previous?.topic && topics[result!.interpretation!.intent] &&
        topics[result!.interpretation!.intent] !== active.flow);
    const serviceChoice = action === 'ask_clarifying_question' &&
      (result?.decision.reason.startsWith('Confirm whether to switch') ||
        result?.decision.reason === 'Clarify which service owns the proposed field question.' ||
        proposedServiceSwitch);
    const verifiedAnswerType = serviceChoice ? 'service' : deliveredPurpose && !deliveredPurpose.ambiguous
      ? deliveredPurpose.expectedAnswerType : queuedQuestion?.expectedAnswerType ?? followUp?.expectedAnswerType ??
        (serviceChoice ? 'service' : undefined);
    const exploreTopic = Boolean(result && deliveredQuestion &&
      (action === 'ask_clarifying_question' || action === 'answer_general_question') &&
      result.decision.intent === 'general_inquiry' &&
      (result.interpretation?.followUpQuestion?.text === followUp?.text || inferredFollowUp));
    const conversationalTopic = exploreTopic ? 'explore' : result && deliveredQuestion &&
      (action === 'ask_clarifying_question' || action === 'answer_general_question') &&
      result.decision.targetFlow === topics[result.decision.intent] &&
      result.interpretation?.intent === result.decision.intent &&
      result.interpretation.responseText?.includes(followUp!.text)
      ? topics[result.decision.intent] : undefined;
    let topic = previous?.topic ?? null;
    if (action === 'pause_flow') topic = null;
    else if (exploreTopic) topic = 'explore';
    else if (active) topic = active.flow;
    else if (conversationalTopic) topic = conversationalTopic;
    const purpose = deliveredPurpose ?? fieldQuestionPurpose(followUp?.text);
    const questionTopic = exploreTopic ? 'explore' : purpose && purpose.flow !== 'none' ? purpose.flow
      : result?.decision.action === 'continue_flow' && result.decision.targetFlow !== 'none'
        ? result.decision.targetFlow
      : result?.interpretation?.intent ? topics[result.interpretation.intent] : undefined;
    const questionBelongsToTopic = !questionTopic || questionTopic === topic || exploreTopic ||
      (action === 'ask_clarifying_question' &&
        (result?.decision.reason.startsWith('Confirm whether to switch') ||
          result?.decision.reason === 'Clarify which service owns the proposed field question.' ||
          proposedServiceSwitch) &&
        verifiedAnswerType === 'service');
    const answeredExploreQuestion = previous?.topic === 'explore' &&
      !previous.pendingQuestion?.workflowId && result?.analysis.role === 'answer_to_current_question' &&
      action === 'answer_general_question' && result.decision.intent === 'general_inquiry';
    const declinedServiceSwitch = previous?.pendingQuestion?.expectedAnswerType === 'service' &&
      /^(?:no|no thanks|no thank you|keep (?:the )?current request|continue (?:the )?current request)[.! ]*$/i
        .test(result?.context.message.text.trim() ?? '') &&
      (action === 'answer_general_question' || action === 'answer_smalltalk') &&
      Boolean(active && active.flow === previous.topic);
    const answered = result?.analysis.role === 'answer_to_current_question' &&
      validatedTransition && result.decision.targetFlow === previous?.topic &&
      active?.flow === previous.topic;
    const closed = action === 'pause_flow' || Boolean(answeredExploreQuestion || declinedServiceSwitch || answered) ||
      (validatedTransition && topic !== previous?.topic);
    const remaining = deliveredPurpose && deliveredPurposes.length > 1
      ? deliveredPurposes.slice(deliveredPurposes.indexOf(deliveredPurpose) + 1)
      : queuedIndex >= 0 ? previousQueue.slice(queuedIndex + 1)
        : previous?.pendingQuestion?.text === followUp?.text ? previousQueue : [];
    const pendingQuestion = followUp && deliveredQuestion && action !== 'pause_flow' &&
      questionBelongsToTopic
      ? result?.decision.reason === 'The reply does not match the pending answer type.' && previous?.pendingQuestion
        ? previous.pendingQuestion
        : { text: deliveredPurpose?.text ?? followUp.text,
          ...(verifiedAnswerType ? { expectedAnswerType: verifiedAnswerType } : {}),
          ...(serviceChoice && result?.interpretation?.structuredOperation?.action === 'workflow_transition' &&
            result.interpretation.structuredOperation.operation === 'switch' && active?.id &&
            result.interpretation.structuredOperation.source?.workflow === active.flow &&
            result.interpretation.structuredOperation.source?.id === active.id &&
            result.interpretation.structuredOperation.source?.expectedRevision === active.revision &&
            result.interpretation.structuredOperation.source?.expectedLifecycleStatus === (active.lifecycleStatus ?? 'active') &&
            result.interpretation.structuredOperation.target != null &&
            result.interpretation.structuredOperation.target.workflow === topics[result.interpretation.intent] &&
            result.interpretation.structuredOperation.target.workflow !== active.flow
              ? { proposedTransition: result.interpretation.structuredOperation as PendingWorkflowSwitch } : {}),
          ...(remaining.length ? { remaining: remaining.map((question) => ({
            text: question.text, ...(question.expectedAnswerType
              ? { expectedAnswerType: question.expectedAnswerType } : {}),
          })) } : {}),
          ...(active?.flow === topic && active.id ? { workflowId: active.id } : {}) }
      : closed ? null : previous?.pendingQuestion ?? null;
    const outboundQuestion = event.channel.startsWith('whatsapp_') &&
      event.metadata.outboundDeliveryManaged === true && pendingQuestion &&
      (JSON.stringify(pendingQuestion) !== JSON.stringify(previous?.pendingQuestion) ||
        result?.decision.reason === 'The reply does not match the pending answer type.')
      ? { eventId: event.eventId, question: pendingQuestion, priorQuestion: previous?.pendingQuestion ?? null,
          status: 'attempted' as const } : null;
    const nextState = { topic,
      pendingQuestion: outboundQuestion ? closed ? null : previous?.pendingQuestion ?? null : pendingQuestion,
      outboundQuestion };
    if (action === 'ask_clarifying_question' && event.metadata.lifecycleReceipt === true) {
      await this.recordUnaccepted(event, previous?.acceptedEventId ?? null, previous?.revision ?? 0,
        nextState, 'clarification');
    } else await this.write(event, nextState, false);
  }

  async reset(event: CanonicalConversationEvent): Promise<void> {
    await this.write(event, { topic: null, pendingQuestion: null, outboundQuestion: null }, true);
  }

  /** A provider HTTP acceptance is enough to make a question answerable. A
   * later failure callback removes it; delivered is a stronger observation. */
  async recordOutbound(event: CanonicalConversationEvent,
    status: NonNullable<ConversationContinuation['outboundQuestion']>['status'],
    providerMessageId?: string): Promise<void> {
    const saved = await this.repository.updateOutbound(event.userId, event.conversationId,
      event.eventId, status, providerMessageId);
    if (saved) await this.cache(event, saved);
    await new MessageRepository().markAssistantDelivery(event.userId, event.sourceEventId,
      status === 'attempted' ? 'failed' : status, providerMessageId).catch(() => undefined);
  }

  async recordProviderStatus(providerMessageId: string, status: 'sent' | 'delivered' | 'failed'): Promise<void> {
    const updated = await this.repository.updateOutboundByProviderId(providerMessageId, status);
    await new MessageRepository().markAssistantDeliveryByProviderId(providerMessageId, status).catch(() => undefined);
    if (updated) {
      const key = `journey:conversation:${createHash('sha256').update(updated.userId).digest('hex')}`;
      await this.store.setJson(key, updated.state, TTL_SECONDS).catch(() => undefined);
    }
  }

  private async write(event: CanonicalConversationEvent,
    state: Pick<ConversationContinuation, 'topic' | 'pendingQuestion' | 'outboundQuestion'>,
    reset: boolean): Promise<void> {
    let saved: ConversationContinuation | null;
    try { saved = await this.repository.save(event.userId, event.conversationId, event.eventId, state, reset); }
    catch { throw new PersistenceError(); }
    if (!saved) throw new PersistenceError();
    await this.cache(event, saved);
  }

  private async cache(event: CanonicalConversationEvent, state: ConversationContinuation): Promise<void> {
    const key = `journey:conversation:${createHash('sha256').update(event.userId).digest('hex')}`;
    await this.store.setJson(key, state, TTL_SECONDS).catch(() => undefined);
  }
}
