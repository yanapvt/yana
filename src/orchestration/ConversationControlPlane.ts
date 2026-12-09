import type { CanonicalConversationEvent, InboundMessage, StoredProfile, StoredServiceRequest } from '../types/index.js';
import { ActiveConversationStateLoader } from './ActiveConversationStateLoader.js';
import {
  Orchestrator,
  type OrchestrationResult,
} from './Orchestrator.js';
import { LLMDecisionInterpreter } from './LLMDecisionInterpreter.js';
import { ContextBuilder } from './ContextBuilder.js';
import { LLMServiceError } from '../services/LLMService.js';
import type { OrchestrationFlow, OrchestrationSessionSnapshot } from './Orchestrator.js';
import { missingFields, validateCriteria, workflow } from './WorkflowDefinitions.js';
import { PostgresTravellerMemoryRepository } from '../storage/travellerMemoryRepository.js';
import { validateCanonicalConversationEvent } from './CanonicalConversationEvent.js';
import { JourneyEventCheckpointService } from '../services/JourneyEventCheckpointService.js';
import { ConversationContinuationService } from '../services/ConversationContinuationService.js';
import type { JourneyEventCheckpoint } from '../storage/JourneyEventCheckpointRepository.js';
import { getItineraryWorkspaceService } from '../services/ItineraryWorkspaceService.js';
import { getHotelSearchSessionService } from '../services/hotelSearchSessionService.js';
import { getRestaurantSearchSessionService } from '../services/restaurantSearchSessionService.js';
import { getExcursionSearchSessionService } from '../services/excursionSearchSessionService.js';
import { getLogisticsSearchSessionService } from '../services/logisticsSearchSessionService.js';
import { getItinerarySessionService } from '../services/itinerarySessionService.js';
import type { ItinerarySessionService } from '../services/itinerarySessionService.js';
import { ItineraryEditService, itineraryEditSchema } from '../services/ItineraryEditService.js';
import { getProfileGate } from '../services/profileGate.js';
import { getProfileService } from '../services/profileService.js';
import { groundKnowledgeResponse } from './GroundedKnowledge.js';
import { semanticDecision } from './SemanticUI.js';
import { pool } from '../db/connection.js';
import type { PoolClient } from 'pg';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getItineraryPlannerService } from '../services/ItineraryPlannerService.js';
import type { ItineraryCriteria } from '../services/itineraryRequestMapper.js';
import { validatedWorkflowPatch } from './MemoryUpdater.js';
import { DecisionEngine, type StructuredMutationDecision, type WorkflowMutationClaim, type WorkflowMutationPermit } from './DecisionEngine.js';
import { PersistenceError } from '../storage/Persistence.js';
import type { BasicProfileForm, HotelRequestForm, ServiceRequestForm } from '../types/forms.js';
import { getUiActionIdentityService, type UiResultOperation, type UiActionWorkflow,
  type UiActionIdentityService, type PendingSwitchChoice, type UiSwitchWorkflow } from '../services/UiActionIdentityService.js';
import { getFormTokenService } from '../services/formTokenService.js';

export interface ConversationControlInput {
  event?: CanonicalConversationEvent;
  inboundMessage: InboundMessage;
  text: string;
  correlationId: string;
  profileComplete: boolean;
  profile?: StoredProfile | null;
  recentServiceRequests?: StoredServiceRequest[];
  /** Validated application event data for semantic interpretation. */
  metadata?: Record<string, unknown>;
}

export interface ConversationControlPlaneDependencies {
  checkpoints?: JourneyEventCheckpointService;
  continuation?: ConversationContinuationService;
  contextBuilder?: ContextBuilder;
  stateLoader?: ActiveConversationStateLoader;
  orchestrator?: Orchestrator;
  interpretingOrchestrator?: Orchestrator;
  workflowSessions?: WorkflowSessionLifecycle;
  uiActionIdentity?: UiActionIdentityService;
}

export interface AuthorizedUiResultAction {
  operation: UiResultOperation;
  position: number;
  resultId: string;
  workflow: UiActionWorkflow;
  workflowId: string;
  workflowRevision: number;
}

export interface AuthorizedPendingSwitchAction {
  choice: PendingSwitchChoice;
  workflow: UiSwitchWorkflow;
  workflowId: string;
  workflowRevision: number;
}

type WorkflowSessionLifecycle = Record<Exclude<OrchestrationFlow, 'none' | 'profile'>, {
  pause(userId: string): Promise<void>;
  getAuthoritative?(userId: string): Promise<{ id: string; revision?: number; itinerary?: { days: unknown[] } } | null>;
  pauseInTransaction?(userId: string, id: string, revision: number, transaction: PoolClient, permit?: WorkflowMutationPermit): Promise<void>;
  resumeInTransaction?(userId: string, id: string, revision: number, transaction: PoolClient, permit?: WorkflowMutationPermit): Promise<void>;
  createDraftInTransaction?(userId: string, fields: Record<string, unknown>, options: { originalMessage?: string; hotelFormResponseId?: string; restaurantFormResponseId?: string; excursionFormResponseId?: string; logisticsFormResponseId?: string; itineraryFormResponseId?: string }, transaction: PoolClient, expected: { id: string; revision: number } | null, permit?: WorkflowMutationPermit): Promise<void>;
  resume(userId: string): Promise<void>;
  getAuthoritativeInTransaction?(userId: string, transaction: PoolClient): Promise<{ id: string; revision?: number; lifecycleStatus?: 'active' | 'paused' } | null>;
  applyCriteriaPatch?(userId: string, expectedRevision: number, fields: Record<string, unknown>): Promise<unknown>;
  applyCriteriaPatchInTransaction?(userId: string, expectedRevision: number, fields: Record<string, unknown>, transaction: PoolClient, permit?: WorkflowMutationPermit): Promise<{ status: string }>;
  submitBookingForm?(userId: string, form: never, transaction?: PoolClient): Promise<void>;
  clearDestinationInTransaction?(userId: string, expectedRevision: number, transaction: PoolClient, permit?: WorkflowMutationPermit): Promise<void>;
  invalidateAfterTransaction?(userId: string): Promise<void>;
  saveAwaitingPreferences(userId: string, fields: Record<string, unknown>, options: { originalMessage?: string }): Promise<unknown>;
}>;

function productionWorkflowSessions(): WorkflowSessionLifecycle {
  return {
    hotel: getHotelSearchSessionService(), restaurant: getRestaurantSearchSessionService(),
    excursion: getExcursionSearchSessionService(), logistics: getLogisticsSearchSessionService(),
    itinerary: getItinerarySessionService(),
  } as WorkflowSessionLifecycle;
}

/**
 * Live control-plane boundary for normalized inbound messages. It owns active
 * workflow resolution and bounded planning. Execution remains delegated to the
 * existing vertical executors while they are migrated behind this boundary.
 */
export class ConversationControlPlane {
  private readonly structuredMutationDecisions = new WeakMap<CanonicalConversationEvent, { decision: StructuredMutationDecision; binding: string }>();
  private readonly structuredDecisionEngine = new DecisionEngine();
  private readonly contextBuilder: ContextBuilder;
  private readonly stateLoader: ActiveConversationStateLoader;
  private readonly orchestrator: Orchestrator;
  private readonly interpretingOrchestrator: Orchestrator;
  private readonly checkpoints: JourneyEventCheckpointService;
  private readonly continuation: ConversationContinuationService;
  private readonly workflowSessions: WorkflowSessionLifecycle;
  private readonly uiActionIdentity: UiActionIdentityService;

  constructor(dependencies: ConversationControlPlaneDependencies = {}) {
    this.checkpoints = dependencies.checkpoints ?? new JourneyEventCheckpointService();
    this.continuation = dependencies.continuation ?? new ConversationContinuationService();
    this.contextBuilder = dependencies.contextBuilder ?? new ContextBuilder(undefined, new PostgresTravellerMemoryRepository());
    this.stateLoader = dependencies.stateLoader ?? new ActiveConversationStateLoader();
    this.orchestrator = dependencies.orchestrator ?? new Orchestrator();
    this.interpretingOrchestrator = dependencies.interpretingOrchestrator ?? new Orchestrator({
      llmInterpreter: new LLMDecisionInterpreter(),
    });
    this.workflowSessions = dependencies.workflowSessions ?? productionWorkflowSessions();
    this.uiActionIdentity = dependencies.uiActionIdentity ?? getUiActionIdentityService();
  }

  /** Shared ingress for every channel. It validates the event and binds server
   * workflow identity without invoking a model or executing a workflow. */
  async acceptEvent(input: CanonicalConversationEvent): Promise<CanonicalConversationEvent> {
    const event = validateCanonicalConversationEvent(input);
    let activeSession: OrchestrationSessionSnapshot | null;
    let pausedSessions: OrchestrationSessionSnapshot[];
    try {
      ({ activeSession, pausedSessions } = await this.stateLoader.loadWithPaused(event.userId));
    } catch (error) {
      logLifecycleFailure('event_authoritative_state_load', event, error);
      throw error;
    }
    const matching = event.workflowId
      ? [activeSession, ...pausedSessions].find((session) => session?.id === event.workflowId)
      : event.channel.startsWith('whatsapp_') || event.channel === 'website_ui' && event.eventType === 'text'
        ? activeSession : null;
    if (event.workflowId && !matching) {
      throw new LLMServiceError('The workflow reference is no longer available', 'STALE_WORKFLOW', false);
    }
    if (event.channel.startsWith('website_') && event.eventType !== 'text' && matching &&
        event.expectedStateVersion !== matching.revision) {
      throw new LLMServiceError('The workflow version has changed', 'STALE_WORKFLOW', false);
    }
    const accepted = validateCanonicalConversationEvent({
      ...event,
      metadata: { ...event.metadata, lifecycleReceipt: true },
      sessionId: event.conversationId.replace(/^conversation:/, 'session:'),
      workflowId: matching?.id ?? null,
      expectedStateVersion: event.expectedStateVersion ?? matching?.revision ?? null,
      stateVersion: matching?.revision ?? null,
      contextId: matching?.id ? `task:${matching.id}` : null,
    });
    const receipt = await this.checkpoints.receive(accepted);
    const received = receipt.eventId === accepted.eventId ? accepted : { ...accepted, eventId: receipt.eventId };
    let claimId = receipt.claimId;
    if (!receipt.inserted) {
      if (receipt.status !== 'retryable' && receipt.status !== 'received') {
        throw new LLMServiceError('This interaction was already received', 'DUPLICATE_EVENT', false);
      }
      claimId = await this.checkpoints.claimRetry(received) ?? undefined;
    }
    if (!claimId) throw new LLMServiceError('This interaction is already being processed', 'DUPLICATE_EVENT', false);
    return { ...received, metadata: { ...received.metadata, processingClaimId: claimId } };
  }

  /**
   * Validate the one website action whose meaning is completely explicit and
   * presentation-only. The route has already verified its server-issued,
   * revision-bound form/CSRF token; this second check binds the event to the
   * current authoritative itinerary before the processor may skip LLM work.
   */
  async authorizeDeterministicUiAction(event: CanonicalConversationEvent): Promise<boolean> {
    if (event.channel !== 'website_ui' || event.eventType !== 'ui_selection' ||
        event.payload.action !== 'select_day') return false;
    const day = event.payload.selectedDay;
    const expectedRevision = event.expectedStateVersion;
    if (!event.workflowId || expectedRevision === null || event.stateVersion !== expectedRevision ||
        !Number.isInteger(day) || Number(day) < 1) {
      throw new LLMServiceError('The itinerary selection is stale or invalid', 'STALE_WORKFLOW', false);
    }
    const itineraryService = this.workflowSessions.itinerary;
    if (!itineraryService.getAuthoritative) throw new LLMServiceError('The itinerary cannot be verified', 'CONTEXT_UNAVAILABLE', true);
    const current = await itineraryService.getAuthoritative(event.userId);
    if (!current?.itinerary || current.id !== event.workflowId || current.revision !== expectedRevision ||
        Number(day) > current.itinerary.days.length) {
      throw new LLMServiceError('The itinerary selection is stale or unavailable', 'STALE_WORKFLOW', false);
    }
    return true;
  }

  /** Issue Meta result-card capabilities only for a result in the currently
   * authoritative active workflow and displayed batch. */
  async issueResultActionIdentities(userId: string, resultId: string): Promise<{
    request: string; details: string;
  } | null> {
    const current = await this.stateLoader.load(userId);
    if (!current?.id || current.revision === undefined || !current.verifiedResults?.items.length) return null;
    if (!current.verifiedResults.items.some(item => item.resultId === resultId)) return null;
    const workflow = current.flow;
    if (!['hotel', 'restaurant', 'excursion', 'logistics'].includes(workflow)) return null;
    const conversationId = `conversation:${createHash('sha256').update(userId.trim()).digest('hex')}`;
    const binding = { userId, conversationId, workflow: workflow as UiActionWorkflow, workflowId: current.id,
      workflowRevision: current.revision, resultId };
    const request = this.uiActionIdentity.issue({ ...binding, operation: 'request' });
    const details = this.uiActionIdentity.issue({ ...binding, operation: 'details' });
    return request && details ? { request, details } : null;
  }

  /** Issue Meta confirm/decline buttons only for the exact persisted pending
   * switch and its still-current source workflow revision. */
  async issuePendingSwitchActionIdentities(event: CanonicalConversationEvent): Promise<{
    confirm: string; decline: string;
  } | null> {
    if (event.channel !== 'whatsapp_meta') return null;
    const continuation = await this.continuation.load(event);
    const pending = continuation?.pendingQuestion;
    const transition = pending?.proposedTransition;
    const source = transition?.source;
    const active = await this.stateLoader.load(event.userId);
    if (!pending || pending.expectedAnswerType !== 'service' || !transition ||
        transition.action !== 'workflow_transition' || transition.operation !== 'switch' || !source ||
        !active?.id || source.id !== active.id || source.workflow !== active.flow ||
        source.expectedRevision !== active.revision || source.expectedLifecycleStatus !== (active.lifecycleStatus ?? 'active') ||
        !['hotel', 'restaurant', 'excursion', 'logistics', 'itinerary'].includes(source.workflow)) return null;
    const binding = { userId: event.userId, conversationId: event.conversationId,
      workflow: source.workflow as UiSwitchWorkflow, workflowId: source.id,
      workflowRevision: source.expectedRevision, pendingQuestion: pending.text,
      proposedTransition: transition };
    const confirm = this.uiActionIdentity.issuePendingSwitch({ ...binding, choice: 'confirm' });
    const decline = this.uiActionIdentity.issuePendingSwitch({ ...binding, choice: 'decline' });
    return confirm && decline ? { confirm, decline } : null;
  }

  /** Validate a Meta confirmation against the live pending question and source
   * workflow. The resulting text still goes through semantic interpretation
   * and CORE; this identity is not execution authorization. */
  async resolveBoundPendingSwitchAction(event: CanonicalConversationEvent): Promise<AuthorizedPendingSwitchAction | null> {
    if (event.channel !== 'whatsapp_meta' || event.eventType !== 'interactive') return null;
    const content = event.payload.content as { type?: string; selectedId?: string } | undefined;
    const token = content?.selectedId;
    if (content?.type !== 'interactive' || typeof token !== 'string' || !token.startsWith('yana2.')) return null;
    const claims = this.uiActionIdentity.verifyPendingSwitch(token, event.userId, event.conversationId);
    if (!claims) throw new LLMServiceError('That confirmation has expired. Please use the latest question.', 'STALE_WORKFLOW', false);
    const continuation = await this.continuation.load(event);
    const pending = continuation?.pendingQuestion;
    const transition = pending?.proposedTransition;
    const source = transition?.source;
    const active = await this.stateLoader.load(event.userId);
    if (!pending || pending.expectedAnswerType !== 'service' || !transition || !source ||
        transition.action !== 'workflow_transition' || transition.operation !== 'switch' ||
        claims.workflow !== source.workflow || claims.workflowIdHash !== this.uiActionIdentity.hashIdentity(source.id) ||
        claims.workflowRevision !== source.expectedRevision || claims.pendingQuestionHash !== this.uiActionIdentity.hashIdentity(pending.text) ||
        claims.transitionHash !== this.uiActionIdentity.hashStructuredIdentity(transition) ||
        !active?.id || active.id !== source.id || active.flow !== source.workflow ||
        active.revision !== source.expectedRevision || (active.lifecycleStatus ?? 'active') !== source.expectedLifecycleStatus) {
      throw new LLMServiceError('That confirmation no longer matches the current request. Please review the latest question.',
        'STALE_WORKFLOW', false);
    }
    return { choice: claims.choice, workflow: claims.workflow, workflowId: source.id,
      workflowRevision: source.expectedRevision };
  }

  /** Issue an opaque short-lived link for asking YANA about one web result.
   * The link is bound to the active workflow, result and revision. */
  async issueWebsiteResultActionToken(userId: string, resultId: string, resultPlaceId: string): Promise<string | null> {
    const current = await this.stateLoader.load(userId);
    if (!current?.id || current.revision === undefined || !current.verifiedResults?.items.length ||
        !['hotel', 'restaurant', 'excursion', 'logistics'].includes(current.flow)) return null;
    const item = current.verifiedResults.items.find(candidate => candidate.resultId === resultId &&
      (candidate.placeId ?? candidate.resultId) === resultPlaceId);
    if (!item) return null;
    const flow = current.flow as UiActionWorkflow;
    const tokens = getFormTokenService();
    const conversationId = `conversation:${createHash('sha256').update(userId).digest('hex')}`;
    return tokens.createWebsiteResultActionToken(userId, flow, { conversationId, workflowId: current.id,
      workflowRevision: current.revision, resultId, resultPlaceId, action: 'ask_about_result', ttlMinutes: 30 });
  }

  /** Revalidate a website result link against live workflow state after the
   * canonical event has acquired the per-user processing lock. */
  async validateWebsiteResultAction(event: CanonicalConversationEvent): Promise<{
    resultId: string; name: string; workflow: UiActionWorkflow; workflowId: string; revision: number;
  } | null> {
    if (event.channel !== 'website_ui' || event.eventType !== 'text' || event.payload.action !== 'ask_about_result') return null;
    const resultId = event.payload.resultId;
    const resultPlaceId = event.payload.resultPlaceId;
    const expectedRevision = event.expectedStateVersion;
    if (typeof resultId !== 'string' || typeof resultPlaceId !== 'string' || !event.workflowId || expectedRevision === null) {
      throw new LLMServiceError('That result link is incomplete or expired. Open the latest result again.', 'STALE_WORKFLOW', false);
    }
    const current = await this.stateLoader.load(event.userId);
    const item = current?.verifiedResults?.items.find(candidate => candidate.resultId === resultId &&
      (candidate.placeId ?? candidate.resultId) === resultPlaceId);
    if (!current?.id || current.id !== event.workflowId || current.revision !== expectedRevision || !item ||
        !['hotel', 'restaurant', 'excursion', 'logistics'].includes(current.flow)) {
      throw new LLMServiceError('That result list has changed. Open the latest result and try again.', 'STALE_WORKFLOW', false);
    }
    return { resultId, name: item.name, workflow: current.flow as UiActionWorkflow, workflowId: current.id, revision: current.revision };
  }

  async validateWebsiteResultQuestion(event: CanonicalConversationEvent): Promise<{
    resultId: string; name: string; workflow: UiActionWorkflow; workflowId: string; revision: number;
  } | null> {
    if (event.channel !== 'website_ui' || event.eventType !== 'text' || event.payload.action !== 'ask_about_result') return null;
    return this.validateWebsiteResultAction(event);
  }

  /** Verify a signed result action against current PostgreSQL-backed workflow
   * identity, revision and the exact displayed result before it reaches CORE. */
  async resolveBoundResultAction(event: CanonicalConversationEvent): Promise<AuthorizedUiResultAction | null> {
    if (event.channel !== 'whatsapp_meta' || event.eventType !== 'interactive') return null;
    const content = event.payload.content as { type?: string; interactionType?: string; selectedId?: string } | undefined;
    const token = content?.selectedId;
    if (content?.type !== 'interactive' || typeof token !== 'string') return null;
    if (!token.startsWith('yana1.')) {
      // Older Meta carousels emitted client-controlled `book N` / `details N`
      // IDs. Do not let a still-visible legacy card turn its ordinal into an
      // authorized result action. Typed text remains on the central semantic
      // path and must independently pass CORE validation.
      if (content.interactionType === 'button_reply' && /^(?:book|details)\s+\d+$/i.test(token.trim())) {
        throw new LLMServiceError('That result action is no longer valid. Please open the latest results.',
          'STALE_WORKFLOW', false);
      }
      return null;
    }
    const claims = this.uiActionIdentity.verify(token, event.userId, event.conversationId);
    if (!claims) throw new LLMServiceError('That result action has expired or is invalid. Please use the latest results.', 'STALE_WORKFLOW', false);
    const current = await this.stateLoader.load(event.userId);
    const item = current?.verifiedResults?.items.find(candidate =>
      this.uiActionIdentity.hashIdentity(candidate.resultId) === claims.resultIdHash);
    if (!current?.id || current.flow !== claims.workflow || current.id === '' ||
        this.uiActionIdentity.hashIdentity(current.id) !== claims.workflowIdHash ||
        current.revision !== claims.workflowRevision || !item ||
        !['hotel', 'restaurant', 'excursion', 'logistics'].includes(current.flow)) {
      throw new LLMServiceError('That result list has changed. Please use the latest results.', 'STALE_WORKFLOW', false);
    }
    return { operation: claims.operation, position: item.position, resultId: item.resultId,
      workflow: claims.workflow, workflowId: current.id, workflowRevision: current.revision };
  }

  recoverLastAcceptedEvent(userId: string): Promise<JourneyEventCheckpoint | null> {
    return this.checkpoints.recover(userId);
  }

  async recordInterpretationFailure(event: CanonicalConversationEvent, error: unknown): Promise<void> {
    await this.checkpoints.markOutcome(event,
      error instanceof PersistenceError && error.status === 'conflict' ? 'rejected' : 'retryable');
  }

  async recordRejectedEvent(event: CanonicalConversationEvent): Promise<void> {
    await this.checkpoints.markOutcome(event, 'rejected');
  }

  /** Pause other durable workflows without clearing their validated fields. */
  async pauseCompetingWorkflows(
    userId: string,
    activeFlow: 'hotel' | 'restaurant' | 'excursion' | 'logistics' | 'itinerary'
  ): Promise<void> {
    void userId;
    void activeFlow;
    throw new LLMServiceError('Workflow lifecycle changes require canonical CORE authorization', 'INVALID_WORKFLOW_OUTPUT', false);
  }

  private lifecyclePermit(event: CanonicalConversationEvent, decision: StructuredMutationDecision, claim: WorkflowMutationClaim): WorkflowMutationPermit {
    return this.structuredDecisionEngine.issueWorkflowMutationPermit(decision, claim);
  }

  /** Kept as a compatibility surface, but event-less calls cannot authorize lifecycle writes. */
  async transitionToDraftForEventlessCompatibility(userId: string, result: OrchestrationResult,
    originalMessage: string, boundary: { event: undefined }): Promise<OrchestrationSessionSnapshot> {
    void userId;
    void result;
    void originalMessage;
    void boundary;
    throw new LLMServiceError('Event-less workflow transitions are not authorized', 'INVALID_WORKFLOW_OUTPUT', false);
  }

  async plan(input: ConversationControlInput): Promise<OrchestrationResult> {
    return this.runPlan(input, this.orchestrator);
  }

  async interpret(input: ConversationControlInput): Promise<OrchestrationResult> {
    return this.runPlan(input, this.interpretingOrchestrator);
  }

  /**
   * The channel-neutral semantic boundary.  Adapters may validate transport
   * signatures and normalize their payloads, but they must not decide what a
   * button, form, card, or message means before this method runs.  CORE still
   * owns all subsequent validation and mutation.
   */
  async interpretCanonicalEvent(event: CanonicalConversationEvent, transcript?: string): Promise<OrchestrationResult | undefined> {
    // Audio is interpreted after transcription by ConversationMessageService;
    // the provider URL is deliberately never sent to the model as text.
    if ((event.eventType === 'audio' && !transcript) || event.eventType === 'media') return undefined;
    const text = transcript ?? semanticTextForEvent(event);
    const inboundMessage: InboundMessage = {
      messageId: event.sourceEventId,
      from: event.userId,
      to: `channel:${event.channel}`,
      timestamp: event.occurredAt,
      type: event.eventType === 'interactive' ? 'interactive' : 'text',
      inputType: event.eventType === 'interactive' ? 'interactive' : event.eventType === 'audio' ? 'voice' : 'text',
      content: event.eventType === 'interactive'
        ? event.payload.content as InboundMessage['content']
        : { type: 'text', body: text },
      metadata: { provider: event.channel },
    };
    const [profileGate, profile] = await Promise.all([
      getProfileGate().check(event.userId),
      getProfileService().getProfile(event.userId),
    ]);
    const result = await this.interpret({
      event,
      inboundMessage,
      text,
      correlationId: event.correlationId,
      profileComplete: profileGate.complete,
      profile,
      metadata: buildSemanticEventMetadata(event),
    });
    if (result.analysis.command === 'reset') return this.commitCanonicalReset(event, result);
    // The editor's authenticated structured action is committed by the
    // control plane together with its event, not by the generic semantic path.
    if (event.channel === 'website_ui' && event.eventType === 'ui_action' && event.payload.action === 'update_draft') {
      const decision = this.structuredDecisionEngine.decideStructuredEditor(event, result);
      this.structuredMutationDecisions.set(event, { decision, binding: this.editorBinding(event) });
      if (decision.outcome !== 'authorized') await this.checkpoints.markOutcome(event,
        decision.outcome === 'clarification' ? 'clarification' : 'rejected');
      return result;
    }
    if (event.channel === 'website_form' && event.eventType === 'form_submission') {
      const decision = this.structuredDecisionEngine.decideStructuredForm(event, result);
      this.structuredMutationDecisions.set(event, { decision, binding: this.editorBinding(event) });
      if (decision.outcome !== 'authorized') await this.checkpoints.markOutcome(event,
        decision.outcome === 'clarification' ? 'clarification' : 'rejected');
      return result;
    }
    if (event.channel === 'website_ui' && event.eventType === 'ui_action' &&
        event.payload.action === 'edit_itinerary' && event.payload.command) {
      const decision = this.structuredDecisionEngine.decideItineraryEdit(event, result);
      this.structuredMutationDecisions.set(event, { decision, binding: this.editorBinding(event) });
      if (decision.outcome !== 'authorized') await this.checkpoints.markOutcome(event,
        decision.outcome === 'clarification' ? 'clarification' : 'rejected');
      return result;
    }
    if (event.channel === 'whatsapp_meta' && event.eventType === 'interactive' &&
        event.metadata.interactionType === 'flow_reply') {
      const decision = this.structuredDecisionEngine.decideStructuredForm(event, result);
      this.structuredMutationDecisions.set(event, { decision, binding: this.editorBinding(event) });
      if (decision.outcome !== 'authorized') await this.checkpoints.markOutcome(event,
        decision.outcome === 'clarification' ? 'clarification' : 'rejected');
      return result;
    }
    if (result.decision.action === 'pause_flow') {
      const decision = this.structuredDecisionEngine.decideWorkflowLifecycle(result);
      this.structuredMutationDecisions.set(event, { decision, binding: this.editorBinding(event) });
      if (decision.outcome !== 'authorized' || decision.proposal.action !== 'workflow_transition' || decision.proposal.operation !== 'pause') {
        return this.clarifyUnauthorizedWorkflowTransition(event, result, decision);
      }
      this.requireStructuredOperation(event, 'workflow_transition', proposal => proposal.operation === 'pause');
      const active = result.context.activeSession;
      const sourceWriter = active?.flow && active.flow !== 'none' && active.flow !== 'profile'
        ? this.workflowSessions[active.flow] : undefined;
      if (!active?.id || active.revision === undefined || !sourceWriter?.pauseInTransaction ||
          !sourceWriter.invalidateAfterTransaction || result.context.conversationRevision === undefined ||
          event.workflowId !== active.id || event.stateVersion !== active.revision) {
        throw new LLMServiceError('The workflow pause is stale or unavailable', 'STALE_WORKFLOW', false);
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const claim = await client.query(`SELECT 1 FROM journey_inbound_events WHERE event_id=$1 AND user_key=$2
          AND processing_status='received' AND processing_claim_id=$3::uuid AND processing_lease_until>clock_timestamp() FOR UPDATE`,
        [event.eventId, event.userId, event.metadata.processingClaimId ?? null]);
        if (claim.rowCount !== 1) throw new PersistenceError('conflict');
        const phone = event.userId.startsWith('whatsapp:') ? event.userId.slice('whatsapp:'.length) : event.userId;
        const user = await client.query('SELECT user_id FROM users WHERE phone_number=$1 FOR UPDATE', [phone]);
        if (user.rowCount !== 1) throw new PersistenceError('conflict');
        await client.query('SELECT user_id FROM user_preferences WHERE user_id=$1 FOR UPDATE', [user.rows[0].user_id]);
        for (const [candidateFlow, writer] of Object.entries(this.workflowSessions)) {
          if (!writer.getAuthoritativeInTransaction) throw new LLMServiceError('Workflow state cannot be verified transactionally', 'CONTEXT_UNAVAILABLE', true);
          const persisted = await writer.getAuthoritativeInTransaction(event.userId, client);
          const expected = [result.context.activeSession, ...(result.context.pausedSessions ?? [])].find(item => item?.flow === candidateFlow);
          if (expected ? !persisted || persisted.id !== expected.id || (persisted.revision ?? 0) !== (expected.revision ?? 0) ||
              (persisted.lifecycleStatus ?? 'active') !== (expected.lifecycleStatus ?? 'active') : persisted != null) throw new PersistenceError('conflict');
        }
        await sourceWriter.pauseInTransaction(event.userId, active.id, active.revision, client,
          this.lifecyclePermit(event, decision, { userId: event.userId, workflow: active.flow as Exclude<OrchestrationFlow, 'none' | 'profile'>,
            operation: 'pause', workflowId: active.id, expectedRevision: active.revision, expectedLifecycleStatus: 'active' }));
        if (!await this.checkpoints.acceptInTransaction(event, client)) throw new LLMServiceError('This interaction was already accepted', 'DUPLICATE_EVENT', false);
        const revision = await client.query(`UPDATE journey_event_checkpoints SET conversation_revision=conversation_revision+1,
          conversation_state_event_id=$3 WHERE user_key=$1 AND conversation_id=$2 AND event_id=$3 AND conversation_revision=$4`,
        [event.userId, event.conversationId, event.eventId, result.context.conversationRevision]);
        if (revision.rowCount !== 1) throw new PersistenceError('conflict');
        await client.query('COMMIT');
      } catch (error) {
        logLifecycleFailure('pause', event, error);
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally { client.release(); }
      await this.checkpoints.recover(event.userId).catch(() => undefined);
      await sourceWriter.invalidateAfterTransaction(event.userId).catch(() => undefined);
      return { ...result, atomicWorkflowCommitted: true };
    }
    if (result.decision.action === 'ask_clarifying_question') return result;
    const previousWorkflow = result.context.activeSession;
    if (result.decision.action === 'switch_flow' && !result.interpretation) {
      throw new LLMServiceError('The workflow transition has no semantic authorization', 'INVALID_WORKFLOW_OUTPUT', false);
    }
    const explicitEmptyItineraryDraft = result.decision.targetFlow === 'itinerary' &&
      result.interpretation?.intent === 'itinerary_plan' &&
      result.interpretation?.structuredOperation?.action === 'workflow_transition' &&
      result.interpretation.structuredOperation.operation === 'create' &&
      result.interpretation.structuredOperation.source === null &&
      result.interpretation.structuredOperation.target?.workflow === 'itinerary' &&
      result.interpretation.structuredOperation.target.id === null &&
      result.interpretation.structuredOperation.target.expectedLifecycleStatus === 'absent' &&
      result.interpretation.structuredOperation.criteria != null &&
      Object.keys(result.interpretation.structuredOperation.criteria).length === 0 &&
      result.interpretation.proposedAction?.name === 'none' &&
      !result.interpretation.clarificationRequired &&
      result.interpretation.taskTransition === 'continue';
    const explicitSemanticCreateDraft = result.interpretation?.structuredOperation?.action === 'workflow_transition' &&
      result.interpretation.structuredOperation.operation === 'create' &&
      result.interpretation.structuredOperation.source === null &&
      result.interpretation.structuredOperation.target?.workflow === result.decision.targetFlow &&
      result.interpretation.structuredOperation.target?.id === null &&
      result.interpretation.structuredOperation.target?.expectedLifecycleStatus === 'absent' &&
      !result.interpretation.clarificationRequired &&
      ['continue', 'none'].includes(result.interpretation.taskTransition ?? '') &&
      result.interpretation.proposedAction?.name === 'none';
    const initialDraft = !previousWorkflow && Boolean(result.interpretation) && result.decision.action === 'continue_flow' &&
      result.decision.targetFlow !== 'none' && result.decision.targetFlow !== 'profile' &&
      (Object.keys(result.decision.entities).length > 0 || explicitEmptyItineraryDraft || explicitSemanticCreateDraft) && (
        ['Save a location answer before starting discovery.', 'Save a preference before starting discovery.',
          'Create or update a discovery draft without executing a provider search.',
          'Create an itinerary draft to collect planning details without searching providers.',
          'Create the explicitly proposed workflow draft to collect missing details without searching providers.'].includes(result.decision.reason) ||
        (result.decision.missingFields.length > 0 && (result.interpretation?.proposedAction?.name === 'search' ||
          (!result.interpretation?.proposedAction && ['ask_missing', 'execute_tool'].includes(result.interpretation?.suggestedAction ?? '')))) ||
          Boolean(result.decision.sessionPatch && result.interpretation?.proposedAction && result.interpretation.proposedAction.name !== 'none') ||
          explicitEmptyItineraryDraft || explicitSemanticCreateDraft);
    if (result.decision.action === 'switch_flow' || initialDraft) {
      const flow = result.decision.targetFlow;
      if (flow === 'none' || flow === 'profile' || result.context.conversationRevision === undefined) throw new LLMServiceError('The workflow transition is unavailable', 'CONTEXT_UNAVAILABLE', true);
      const lifecycleDecision = this.structuredDecisionEngine.decideWorkflowLifecycle(result);
      this.structuredMutationDecisions.set(event, { decision: lifecycleDecision, binding: this.editorBinding(event) });
      const expectedOperation = result.decision.transitionMode === 'resume' ? 'resume'
        : result.decision.action === 'switch_flow' && result.context.activeSession ? 'switch' : 'create';
      if (lifecycleDecision.outcome !== 'authorized' || lifecycleDecision.proposal.action !== 'workflow_transition' ||
          lifecycleDecision.proposal.operation !== expectedOperation) {
        return this.clarifyUnauthorizedWorkflowTransition(event, result, lifecycleDecision);
      }
      const lifecycleGrant = this.requireStructuredOperation(event, 'workflow_transition', proposal => proposal.operation === expectedOperation);
      const candidates = [previousWorkflow, ...(result.context.pausedSessions ?? [])].filter((item): item is OrchestrationSessionSnapshot => Boolean(item));
      const targetWorkflow = candidates.find(session => session.flow === flow);
      const targetWriter = this.workflowSessions[flow];
      const resume = result.decision.transitionMode === 'resume';
      if (previousWorkflow && (event.workflowId !== previousWorkflow.id || event.stateVersion !== previousWorkflow.revision)) throw new PersistenceError('conflict');
      if (resume && (!targetWorkflow?.id || targetWorkflow.id !== result.decision.sessionPatch?.id || targetWorkflow.revision !== result.decision.sessionPatch?.revision)) throw new PersistenceError('conflict');
      const toPause = candidates.filter(session => session.flow !== flow && session.lifecycleStatus !== 'paused');
      if (Object.values(this.workflowSessions).some(writer => !writer.getAuthoritativeInTransaction) ||
          !targetWriter.invalidateAfterTransaction || (resume ? !targetWriter.resumeInTransaction : !targetWriter.createDraftInTransaction) ||
          toPause.some(session => !session.id || session.revision === undefined || !this.workflowSessions[session.flow as keyof WorkflowSessionLifecycle]?.pauseInTransaction || !this.workflowSessions[session.flow as keyof WorkflowSessionLifecycle]?.invalidateAfterTransaction)) throw new LLMServiceError('The workflow transition is unavailable', 'CONTEXT_UNAVAILABLE', true);
      const fields = validateCriteria(flow, result.decision.sessionPatch?.collectedFields ?? result.decision.entities, false);
      const expectedTarget = targetWorkflow?.id ? { id: targetWorkflow.id, revision: targetWorkflow.revision ?? 0 } : null;
      const update = result.interpretation?.destinationUpdate;
      let destination: NonNullable<typeof result.context.destinationContext> | undefined;
      if (update) {
        const explicit = (name: string) => { const escaped = name.normalize('NFKC').toLocaleLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').test(text.normalize('NFKC').toLocaleLowerCase()); };
        const prior = result.context.destinationContext;
        if (update.action === 'set' && update.destinations.length === 1 && explicit(update.destinations[0])) destination = { current: update.destinations[0], comparisons: [], sourceEventId: event.eventId };
        else if (update.action === 'clear' && update.destinations.length === 0 &&
          /\b(?:clear|remove|forget|unset)\b.{0,40}\b(?:destination|location|place|town)\b/i.test(text)) destination = { current: null, comparisons: [], sourceEventId: event.eventId };
        else if (update.action === 'compare' && update.destinations.length === 2 && update.destinations.every(name => explicit(name) || Boolean(prior?.current && name.toLocaleLowerCase() === prior.current.toLocaleLowerCase()))) destination = { current: prior?.current ?? null, comparisons: update.destinations, sourceEventId: prior?.sourceEventId ?? event.eventId };
        else throw new LLMServiceError('The destination change could not be validated', 'INVALID_WORKFLOW_OUTPUT', false);
      }
      const clearResumedDestination = resume && update?.action === 'clear' && flow !== 'itinerary';
      if (clearResumedDestination && (!targetWriter.clearDestinationInTransaction ||
          result.decision.entities.location !== undefined || result.decision.entities.destination !== undefined)) {
        throw new LLMServiceError('The destination clear cannot be applied safely', 'INVALID_WORKFLOW_OUTPUT', false);
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const claim = await client.query(`SELECT 1 FROM journey_inbound_events WHERE event_id=$1 AND user_key=$2
          AND processing_status='received' AND processing_claim_id=$3::uuid AND processing_lease_until>clock_timestamp() FOR UPDATE`,
        [event.eventId, event.userId, event.metadata.processingClaimId ?? null]);
        if (claim.rowCount !== 1) throw new PersistenceError('conflict');
        const phone = event.userId.startsWith('whatsapp:') ? event.userId.slice('whatsapp:'.length) : event.userId;
        const user = await client.query('SELECT user_id FROM users WHERE phone_number=$1 FOR UPDATE', [phone]);
        if (user.rowCount !== 1) throw new PersistenceError('conflict');
        await client.query('SELECT user_id FROM user_preferences WHERE user_id=$1 FOR UPDATE', [user.rows[0].user_id]);
        for (const [candidateFlow, writer] of Object.entries(this.workflowSessions)) {
          const persisted = await writer.getAuthoritativeInTransaction!(event.userId, client);
          const expected = candidates.find(session => session.flow === candidateFlow);
          if (expected ? !persisted || persisted.id !== expected.id || (persisted.revision ?? 0) !== (expected.revision ?? 0) ||
            (persisted.lifecycleStatus ?? 'active') !== (expected.lifecycleStatus ?? 'active') : persisted != null) throw new PersistenceError('conflict');
        }
        for (const source of toPause) await this.workflowSessions[source.flow as keyof WorkflowSessionLifecycle].pauseInTransaction!(event.userId, source.id!, source.revision!, client,
          this.lifecyclePermit(event, lifecycleGrant, { userId: event.userId, workflow: source.flow as Exclude<OrchestrationFlow, 'none' | 'profile'>,
            operation: 'pause', workflowId: source.id!, expectedRevision: source.revision!, expectedLifecycleStatus: 'active' }));
        if (resume) {
          let revision = targetWorkflow!.revision ?? 0;
          if (targetWorkflow!.lifecycleStatus === 'paused') { await targetWriter.resumeInTransaction!(event.userId, targetWorkflow!.id!, revision, client,
            this.lifecyclePermit(event, lifecycleGrant, { userId: event.userId, workflow: flow,
              operation: 'resume', workflowId: targetWorkflow!.id!, expectedRevision: revision, expectedLifecycleStatus: 'paused' })); revision++; }
          if (Object.keys(result.decision.entities).length) {
            if (!targetWriter.applyCriteriaPatchInTransaction) throw new LLMServiceError('Workflow updates are unavailable', 'CONTEXT_UNAVAILABLE', true);
            const patchPermit = this.lifecyclePermit(event, lifecycleGrant, { userId: event.userId, workflow: flow,
              operation: 'update', workflowId: targetWorkflow!.id!, expectedRevision: revision,
              expectedLifecycleStatus: 'active' });
            const outcome = await targetWriter.applyCriteriaPatchInTransaction(event.userId, revision, result.decision.entities, client, patchPermit);
            if (outcome.status !== 'durable') throw new PersistenceError();
          }
          if (clearResumedDestination) {
            const current = await targetWriter.getAuthoritativeInTransaction!(event.userId, client);
            if (!current || current.id !== targetWorkflow!.id || current.revision === undefined) throw new PersistenceError('conflict');
            await targetWriter.clearDestinationInTransaction!(event.userId, current.revision, client,
              this.lifecyclePermit(event, lifecycleGrant, { userId: event.userId, workflow: flow, operation: 'update',
                workflowId: targetWorkflow!.id!, expectedRevision: current.revision, expectedLifecycleStatus: 'active' }));
          }
        } else await targetWriter.createDraftInTransaction!(event.userId, fields, { originalMessage: text }, client, expectedTarget,
          this.lifecyclePermit(event, lifecycleGrant, { userId: event.userId, workflow: flow, operation: 'create',
            workflowId: expectedTarget?.id ?? null, expectedRevision: expectedTarget?.revision ?? null,
            expectedLifecycleStatus: expectedTarget ? (targetWorkflow!.lifecycleStatus ?? 'active') : 'absent' }));
        if (!await this.checkpoints.acceptInTransaction(event, client)) throw new LLMServiceError('This interaction was already accepted', 'DUPLICATE_EVENT', false);
        if (destination) await this.continuation.commitDestinationInTransaction(event, result.context.conversationRevision, destination, client);
        else {
          const checkpoint = await client.query(`UPDATE journey_event_checkpoints
          SET conversation_revision=conversation_revision+1, conversation_state_event_id=$3
          WHERE user_key=$1 AND conversation_id=$2 AND event_id=$3 AND conversation_revision=$4`,
          [event.userId, event.conversationId, event.eventId, result.context.conversationRevision]);
          if (checkpoint.rowCount !== 1) throw new PersistenceError('conflict');
        }
        await client.query('COMMIT');
      } catch (error) {
        logLifecycleFailure('switch_or_resume', event, error);
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally { client.release(); }
      await this.checkpoints.recover(event.userId).catch(() => undefined);
      for (const source of toPause) await this.workflowSessions[source.flow as keyof WorkflowSessionLifecycle].invalidateAfterTransaction!(event.userId).catch(() => undefined);
      await targetWriter.invalidateAfterTransaction(event.userId).catch(() => undefined);
      return { ...result, atomicWorkflowCommitted: true };
    }
    // A checkpoint update and a workflow mutation currently use separate
    // durable writes. Until they can be committed together, do not run one
    // and silently drop the other or execute a search on partially saved state.
    const coupledMutation = result.interpretation?.destinationUpdate &&
      (result.decision.action === 'execute_search' ||
        (result.decision.action === 'continue_flow' && Object.keys(result.decision.entities).length > 0));
    const workflowOnlyCandidate = result.decision.action === 'continue_flow' &&
      ['hotel', 'logistics', 'excursion', 'restaurant', 'itinerary'].includes(result.decision.targetFlow) &&
      Boolean(validatedWorkflowPatch(result.context, result.memoryUpdate));
    const workflowOnlyDecision = workflowOnlyCandidate ? this.structuredDecisionEngine.decideWorkflowCriteriaUpdate(result) : undefined;
    let workflowOnlyGrant: StructuredMutationDecision | undefined;
    if (workflowOnlyCandidate && workflowOnlyDecision) {
      this.structuredMutationDecisions.set(event, { decision: workflowOnlyDecision, binding: this.editorBinding(event) });
      if (workflowOnlyDecision.outcome !== 'authorized' || workflowOnlyDecision.proposal.action !== 'workflow_transition' ||
          workflowOnlyDecision.proposal.operation !== 'update') {
        return this.clarifyUnauthorizedWorkflowTransition(event, result, workflowOnlyDecision);
      }
      workflowOnlyGrant = this.requireStructuredOperation(event, 'workflow_transition', proposal => proposal.operation === 'update');
    }
    const workflowOnlyMutation = workflowOnlyCandidate && workflowOnlyDecision?.outcome === 'authorized';
    if (coupledMutation || workflowOnlyMutation) {
      const update = result.interpretation?.destinationUpdate;
      const active = result.context.activeSession;
      const flow = result.decision.targetFlow;
      const writer = ['hotel', 'logistics', 'excursion', 'restaurant', 'itinerary'].includes(flow)
        ? this.workflowSessions[flow as Exclude<typeof flow, 'none' | 'profile'>] : undefined;
      const name = update?.action === 'set' && update.destinations.length === 1 ? update.destinations[0] : undefined;
      const escaped = name?.normalize('NFKC').toLocaleLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const explicit = escaped && new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u')
        .test(text.normalize('NFKC').toLocaleLowerCase());
      const patch = active && writer && result.decision.action === 'continue_flow' && (workflowOnlyMutation || explicit) &&
        result.context.conversationRevision !== undefined && event.workflowId === active.id &&
        event.stateVersion === active.revision && active.flow === flow &&
        !result.interpretation?.clarificationRequired &&
        (!result.interpretation?.taskTransition || ['none', 'continue'].includes(result.interpretation.taskTransition)) &&
        // The CORE criteria-update grant has already checked the proposed
        // action. It permits a generic `search` proposal only when this turn
        // answers the persisted pending question and contains no explicit
        // operational request. Do not reject that same authorized answer here.
        (workflowOnlyMutation || !result.interpretation?.proposedAction ||
          result.interpretation.proposedAction.name === 'none')
        ? validatedWorkflowPatch(result.context, result.memoryUpdate) : null;
      if (patch && writer?.applyCriteriaPatchInTransaction && writer.invalidateAfterTransaction && (workflowOnlyMutation || name) && active) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          if (workflowOnlyMutation) {
            const persisted = await writer.getAuthoritativeInTransaction?.(event.userId, client);
            if (!persisted || persisted.id !== active.id || persisted.revision !== active.revision ||
                event.workflowId !== active.id || event.stateVersion !== active.revision) throw new PersistenceError('conflict');
          }
          if (!await this.checkpoints.acceptInTransaction(event, client)) {
            throw new LLMServiceError('This interaction was already accepted', 'DUPLICATE_EVENT', false);
          }
          if (!workflowOnlyGrant) throw new PersistenceError('conflict');
          const outcome = await writer.applyCriteriaPatchInTransaction(event.userId, active.revision ?? 0, patch, client,
            this.lifecyclePermit(event, workflowOnlyGrant, { userId: event.userId,
              workflow: flow as Exclude<OrchestrationFlow, 'none' | 'profile'>, operation: 'update',
              workflowId: active.id!, expectedRevision: active.revision ?? 0, expectedLifecycleStatus: 'active' }));
          if (outcome.status !== 'durable') throw new Error('Workflow transaction was not staged');
          if (name) {
            await this.continuation.commitDestinationInTransaction(event, result.context.conversationRevision!,
              { current: name, comparisons: [], sourceEventId: event.eventId }, client);
          } else {
            const checkpoint = await client.query(`UPDATE journey_event_checkpoints
              SET conversation_revision=conversation_revision+1, conversation_state_event_id=$3
              WHERE user_key=$1 AND conversation_id=$2 AND event_id=$3 AND conversation_revision=$4`,
            [event.userId, event.conversationId, event.eventId, result.context.conversationRevision]);
            if (checkpoint.rowCount !== 1) throw new PersistenceError('conflict');
          }
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally { client.release(); }
        // Cache failure after commit cannot reverse the authoritative write.
        await this.checkpoints.recover(event.userId).catch(() => undefined);
        await writer.invalidateAfterTransaction(event.userId).catch(() => undefined);
        await this.continuation.load(event).catch(() => undefined);
        const refreshed = await this.stateLoader.loadWithPaused(event.userId).catch(() => null);
        const candidate = refreshed?.activeSession ?? undefined;
        const current = candidate?.id === active.id ? candidate : undefined;
        const committed: OrchestrationResult = { ...result, atomicWorkflowCommitted: true,
          context: { ...result.context, activeSession: current },
          decision: { ...result.decision, sessionPatch: current,
            missingFields: current?.missingFields ?? result.decision.missingFields } };
        // Never expose the pre-commit revision in a structured UI contract.
        return { ...committed, ui: current ? semanticDecision(committed) : undefined };
      }
      const clarification = workflowOnlyMutation ? 'Could you clarify the change to your current request?'
        : 'Would you like to update the destination or the current request first?';
      const safe: OrchestrationResult = { ...result,
        decision: { ...result.decision, action: 'ask_clarifying_question', entities: {},
          sessionPatch: undefined, reason: 'The combined transition cannot be committed atomically.' },
        interpretation: { ...result.interpretation!, responseText: clarification,
          followUpQuestion: { text: clarification }, proposedAction: { name: 'none', arguments: {} } },
        memoryUpdate: { shouldPersist: false, reason: 'No state was changed.' } };
      return { ...safe, ui: semanticDecision(safe) };
    }
    const generalAnswer = result.decision.action === 'answer_general_question' &&
      result.decision.intent === 'general_inquiry';
    // An active task may continue conversationally without a criteria patch.
    // A separate workflow patch needs its own persistence transition and must
    // not be made implicitly by this temporary-context operation.
    const unchangedContinuation = result.decision.action === 'continue_flow' &&
      Boolean(result.context.activeSession?.id && event.workflowId === result.context.activeSession.id &&
        result.decision.targetFlow === result.context.activeSession.flow) &&
      Object.keys(result.decision.entities).length === 0;
    const activeConversationalAnswer = result.decision.action === 'answer_general_question' &&
      Boolean(result.context.activeSession?.id && event.workflowId === result.context.activeSession.id &&
        result.decision.targetFlow === result.context.activeSession.flow) &&
      Object.keys(result.decision.entities).length === 0;
    if ((!generalAnswer && !unchangedContinuation && !activeConversationalAnswer) || result.interpretation?.clarificationRequired ||
        (result.interpretation?.taskTransition && !['none', 'continue'].includes(result.interpretation.taskTransition)) ||
        (result.interpretation?.proposedAction && result.interpretation.proposedAction.name !== 'none')) {
      if (!await this.checkpoints.accept(event)) {
        throw new LLMServiceError('This interaction was already accepted', 'DUPLICATE_EVENT', false);
      }
      return result;
    }
    let accepted = false;
    const accept = async () => {
      if (accepted) return;
      if (!await this.checkpoints.accept(event)) {
        throw new LLMServiceError('This interaction was already accepted', 'DUPLICATE_EVENT', false);
      }
      accepted = true;
    };
    const commitDestination = async (revision: number, context: NonNullable<typeof result.context.destinationContext>) => {
      const client = await pool.connect();
      let saved;
      try {
        await client.query('BEGIN');
        if (!await this.checkpoints.acceptInTransaction(event, client)) {
          throw new LLMServiceError('This interaction was already accepted', 'DUPLICATE_EVENT', false);
        }
        saved = await this.continuation.commitDestinationInTransaction(event, revision, context, client);
        await client.query('COMMIT');
        accepted = true;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally { client.release(); }
      await this.checkpoints.recover(event.userId).catch(() => undefined);
      await this.continuation.load(event).catch(() => undefined);
      return saved;
    };
    const explicit = (name: string) => {
      const escaped = name.normalize('NFKC').toLocaleLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u')
        .test(text.normalize('NFKC').toLocaleLowerCase());
    };
    let prior = result.context.destinationContext ?? null;
    const same = (left: string, right: string) => left.toLocaleLowerCase() === right.toLocaleLowerCase();
    const update = result.interpretation?.destinationUpdate;
    let updateCommitted = false;
    if (update) {
      let proposed: NonNullable<typeof prior> | undefined;
      if (update.action === 'set' && update.destinations.length === 1 && explicit(update.destinations[0])) {
        proposed = { current: update.destinations[0], comparisons: [], sourceEventId: event.eventId };
      } else if (update.action === 'compare' && update.destinations.length === 2 &&
          update.destinations.every((name) => explicit(name) || Boolean(prior?.current && same(name, prior.current)))) {
        proposed = { current: prior?.current ?? null, comparisons: update.destinations,
          sourceEventId: prior?.sourceEventId ?? event.eventId };
      } else if (update.action === 'clear' && update.destinations.length === 0) {
        proposed = { current: null, comparisons: [], sourceEventId: event.eventId };
      }
      if (proposed && result.context.conversationRevision !== undefined) {
        const saved = await commitDestination(result.context.conversationRevision, proposed);
        prior = saved.destinationContext ?? proposed;
        result.context.destinationContext = prior;
        result.context.conversationRevision = saved.revision;
        updateCommitted = true;
      }
    }
    const request = result.interpretation?.knowledgeRequest;
    // An informational answer may be grounded while a workflow is active,
    // provided the earlier CORE checks proved it is an unchanged, non-action
    // answer for that same workflow. This keeps knowledge useful during a task
    // without letting retrieval mutate criteria or authorize execution.
    if (!request || (!generalAnswer && !activeConversationalAnswer)) { await accept(); return result; }
    const mode = request.contextAction;
    let authorized: string[] = [];
    let next: NonNullable<typeof prior> | undefined;
    if (update) {
      const allowed = updateCommitted ? (update.action === 'compare' ? prior?.comparisons ?? [] :
        prior?.current ? [prior.current] : []) : [];
      if (request.destinations.every((name) => allowed.some((value) => same(name, value)))) authorized = request.destinations;
    } else if (request.destinations.length === 1 && same(request.destinations[0], 'Sri Lanka') &&
        explicit(request.destinations[0]) && mode !== 'compare' && mode !== 'reference') {
      // An explicit country-wide question establishes a bounded conversation
      // scope for follow-ups. This is not a traveller profile or preference.
      next = { current: 'Sri Lanka', comparisons: [], sourceEventId: event.eventId };
      authorized = request.destinations;
    } else if (request.destinations.length === 1 && explicit(request.destinations[0]) &&
        (mode === 'set' || (!prior && mode !== 'compare' && mode !== 'none'))) {
      next = { current: request.destinations[0], comparisons: [], sourceEventId: event.eventId };
      authorized = request.destinations;
    } else if (mode === 'compare' && request.destinations.length === 2 &&
        request.destinations.every((name) => explicit(name) || Boolean(prior?.current && same(name, prior.current)))) {
      next = { current: prior?.current ?? null, comparisons: request.destinations,
        sourceEventId: prior?.sourceEventId ?? event.eventId };
      authorized = request.destinations;
    } else if (prior?.current && prior.comparisons.length < 2 && request.destinations.length === 1 &&
        same(request.destinations[0], prior.current) && mode !== 'compare') {
      authorized = [prior.current];
      // Models sometimes label a contextual follow-up as "set" even when the
      // destination is not repeated in the current message. Reuse is safe only
      // for an exact match to the authoritative current destination, and the
      // accepted event/revision is still revalidated before retrieval.
      next = prior;
    }
    if (next) {
      if (result.context.conversationRevision === undefined) authorized = [];
      else {
        const saved = await commitDestination(result.context.conversationRevision, next);
        result.context.destinationContext = saved.destinationContext ?? next;
        result.context.conversationRevision = saved.revision;
      }
    }
    await accept();
    return groundKnowledgeResponse(result, { authorizedDestinations: authorized,
      allowAuthorizedActiveConversation: activeConversationalAnswer });
  }


  async recordContinuation(event: CanonicalConversationEvent, result: OrchestrationResult | undefined,
    reply: string, modelFailure = false, failureOutcome: 'retryable' | 'rejected' = 'retryable'): Promise<void> {
    const state = await this.stateLoader.loadWithPaused(event.userId);
    await this.continuation.record(event, result, { ...state, reply }, modelFailure, failureOutcome);
  }

  async recordOutboundQuestion(event: CanonicalConversationEvent,
    status: 'provider_accepted' | 'sent' | 'delivered' | 'failed', providerMessageId?: string): Promise<void> {
    await this.continuation.recordOutbound(event, status, providerMessageId);
  }

  async recordProviderMessageStatus(providerMessageId: string,
    status: 'sent' | 'delivered' | 'failed'): Promise<void> {
    await this.continuation.recordProviderStatus(providerMessageId, status);
  }

  async resetContinuation(event: CanonicalConversationEvent): Promise<void> {
    await this.continuation.reset(event);
  }

  /** A reset is one authoritative transition: pause active requests without
   * deleting their saved criteria, accept the event, and clear temporary
   * conversation context under the same PostgreSQL transaction. */
  private async commitCanonicalReset(event: CanonicalConversationEvent,
    result: OrchestrationResult): Promise<OrchestrationResult> {
    const candidates = [result.context.activeSession, ...(result.context.pausedSessions ?? [])]
      .filter((item): item is OrchestrationSessionSnapshot => Boolean(item));
    const toPause = candidates.filter((item) => item.lifecycleStatus !== 'paused');
    const workflowEntries = Object.entries(this.workflowSessions) as Array<[
      keyof WorkflowSessionLifecycle, WorkflowSessionLifecycle[keyof WorkflowSessionLifecycle]
    ]>;
    const missingAuthoritativeReaders = workflowEntries.filter(([, writer]) => !writer.getAuthoritativeInTransaction)
      .map(([flow]) => flow);
    const missingPauseWriters = toPause.filter((item) => !item.id || item.revision === undefined ||
      !this.workflowSessions[item.flow as keyof WorkflowSessionLifecycle]?.pauseInTransaction ||
      !this.workflowSessions[item.flow as keyof WorkflowSessionLifecycle]?.invalidateAfterTransaction)
      .map((item) => item.flow);
    if (missingAuthoritativeReaders.length || missingPauseWriters.length) {
      console.error('conversation_reset_persistence_unavailable', {
        correlationId: event.correlationId, eventId: event.eventId,
        missingAuthoritativeReaders, missingPauseWriters, redacted: true,
      });
      throw new LLMServiceError('The reset cannot safely preserve the current requests', 'CONTEXT_UNAVAILABLE', true);
    }
    const pauseDecisions = toPause.map((source) => {
      const decision = this.structuredDecisionEngine.decideResetPause(result, source);
      if (decision.outcome !== 'authorized' || decision.proposal.action !== 'workflow_transition' ||
          decision.proposal.operation !== 'pause') {
        throw new LLMServiceError('The reset is not authorized for the current request', 'INVALID_WORKFLOW_OUTPUT', false);
      }
      return { source, decision };
    });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const claim = await client.query(`SELECT 1 FROM journey_inbound_events WHERE event_id=$1 AND user_key=$2
        AND processing_status='received' AND processing_claim_id=$3::uuid
        AND processing_lease_until>clock_timestamp() FOR UPDATE`,
      [event.eventId, event.userId, event.metadata.processingClaimId ?? null]);
      if (claim.rowCount !== 1) throw new PersistenceError('conflict');
      const phone = event.userId.startsWith('whatsapp:') ? event.userId.slice('whatsapp:'.length) : event.userId;
      const user = await client.query('SELECT user_id FROM users WHERE phone_number=$1 FOR UPDATE', [phone]);
      // A traveller may start in Explore and issue Reset before completing a
      // profile, so a conversation-only identity need not yet have a users row.
      // Existing workflows still require the durable owner row and are fenced
      // below by authoritative reads before any lifecycle write.
      if (user.rowCount === 1) {
        await client.query('SELECT user_id FROM user_preferences WHERE user_id=$1 FOR UPDATE', [user.rows[0].user_id]);
      } else if (candidates.length) {
        throw new PersistenceError('conflict');
      }
      for (const [candidateFlow, writer] of workflowEntries) {
        const persisted = await writer.getAuthoritativeInTransaction!(event.userId, client);
        const expected = candidates.find((item) => item.flow === candidateFlow);
        if (expected ? !persisted || persisted.id !== expected.id || (persisted.revision ?? 0) !== (expected.revision ?? 0) ||
            (persisted.lifecycleStatus ?? 'active') !== (expected.lifecycleStatus ?? 'active') : persisted != null) {
          throw new PersistenceError('conflict');
        }
      }
      for (const { source, decision } of pauseDecisions) {
        const flow = source.flow as Exclude<OrchestrationFlow, 'none' | 'profile'>;
        await this.workflowSessions[flow].pauseInTransaction!(event.userId, source.id!, source.revision!, client,
          this.lifecyclePermit(event, decision, { userId: event.userId, workflow: flow, operation: 'pause',
            workflowId: source.id!, expectedRevision: source.revision!, expectedLifecycleStatus: 'active' }));
      }
      if (!await this.checkpoints.acceptInTransaction(event, client)) {
        throw new LLMServiceError('This interaction was already accepted', 'DUPLICATE_EVENT', false);
      }
      await this.continuation.resetInTransaction(event, result.context.conversationRevision ?? 0, client);
      await client.query('COMMIT');
    } catch (error) {
      logLifecycleFailure('reset', event, error);
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
    await this.checkpoints.recover(event.userId).catch(() => undefined);
    await Promise.all(toPause.map((item) => this.workflowSessions[
      item.flow as keyof WorkflowSessionLifecycle].invalidateAfterTransaction!(event.userId).catch(() => undefined)));
    await this.continuation.load(event).catch(() => undefined);
    return { ...result, atomicWorkflowCommitted: toPause.length > 0, conversationResetCommitted: true };
  }

  /** Generate outside the transaction, then commit the itinerary and event together. */
  async commitItineraryForm(event: CanonicalConversationEvent, form: ServiceRequestForm,
    submitted: Record<string, unknown>, idempotencyKey: string) {
    const formGrant = this.requireStructuredOperation(event, 'submit_form', proposal => proposal.formType === 'itinerary');
    if (event.channel !== 'website_form' || event.eventType !== 'form_submission' || event.payload.formType !== 'itinerary') throw new LLMServiceError('Invalid itinerary form event', 'INVALID_WORKFLOW_OUTPUT', false);
    if (!isDeepStrictEqual(event.payload.fields, form)) throw new LLMServiceError('Form data does not match its event', 'INVALID_WORKFLOW_OUTPUT', false);
    const states = await this.stateLoader.loadWithPaused(event.userId);
    const candidates = [states.activeSession, ...states.pausedSessions].filter((s): s is OrchestrationSessionSnapshot => Boolean(s));
    const target = candidates.find(s => s.flow === 'itinerary');
    if ((target?.id ?? null) !== event.workflowId || (target ? (target.revision ?? 0) !== event.expectedStateVersion : event.expectedStateVersion !== null && event.expectedStateVersion !== 0)) throw new PersistenceError('conflict');
    const fields = validateCriteria('itinerary', { ...(target?.collectedFields ?? {}), ...submitted }, false);
    const itinerary = await getItineraryPlannerService().plan(fields as ItineraryCriteria);
    const shareToken = randomBytes(24).toString('base64url');
    const continuation = await this.continuation.load(event);
    const writer = this.workflowSessions.itinerary;
    const sessions = writer as unknown as ItinerarySessionService;
    const toPause = candidates.filter(s => s.flow !== 'itinerary' && s.lifecycleStatus !== 'paused');
    if (!writer.createDraftInTransaction || !writer.invalidateAfterTransaction || typeof sessions.saveItinerary !== 'function' || typeof sessions.attachWorkspace !== 'function' ||
        Object.values(this.workflowSessions).some(w => !w.getAuthoritativeInTransaction) ||
        toPause.some(s => !s.id || s.revision === undefined || !this.workflowSessions[s.flow as keyof WorkflowSessionLifecycle]?.pauseInTransaction)) throw new PersistenceError();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const request = await getProfileService().saveServiceRequest(event.userId, 'itinerary', form, idempotencyKey, client);
      for (const [flow, candidateWriter] of Object.entries(this.workflowSessions)) {
        const persisted = await candidateWriter.getAuthoritativeInTransaction!(event.userId, client);
        const expected = candidates.find(s => s.flow === flow);
        if (expected ? !persisted || persisted.id !== expected.id || (persisted.revision ?? 0) !== (expected.revision ?? 0) || (persisted.lifecycleStatus ?? 'active') !== (expected.lifecycleStatus ?? 'active') : persisted != null) throw new PersistenceError('conflict');
      }
      for (const source of toPause) await this.workflowSessions[source.flow as keyof WorkflowSessionLifecycle].pauseInTransaction!(event.userId, source.id!, source.revision!, client,
        this.lifecyclePermit(event, formGrant, { userId: event.userId, workflow: source.flow as Exclude<OrchestrationFlow, 'none' | 'profile'>,
          operation: 'pause', workflowId: source.id!, expectedRevision: source.revision!, expectedLifecycleStatus: 'active' }));
      const expectedTarget = target?.id ? { id: target.id, revision: target.revision ?? 0 } : null;
      await writer.createDraftInTransaction(event.userId, fields, { itineraryFormResponseId: request.id }, client, expectedTarget,
        this.lifecyclePermit(event, formGrant, { userId: event.userId, workflow: 'itinerary', operation: 'create',
          workflowId: expectedTarget?.id ?? null, expectedRevision: expectedTarget?.revision ?? null,
          expectedLifecycleStatus: expectedTarget ? (target!.lifecycleStatus ?? 'active') : 'absent' }));
      const result = await sessions.saveItinerary(event.userId, fields as ItineraryCriteria, itinerary, client);
      if (result.status !== 'durable') throw new PersistenceError();
      await sessions.attachWorkspace(event.userId, shareToken, client);
      if (!await this.checkpoints.acceptInTransaction(event, client)) throw new PersistenceError('conflict');
      const checkpoint = await client.query(`UPDATE journey_event_checkpoints SET conversation_revision=conversation_revision+1, conversation_state_event_id=$3 WHERE user_key=$1 AND conversation_id=$2 AND event_id=$3 AND conversation_revision=$4`, [event.userId, event.conversationId, event.eventId, continuation?.revision ?? 0]);
      if (checkpoint.rowCount !== 1) throw new PersistenceError('conflict');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      await this.checkpoints.markOutcome(event, error instanceof PersistenceError && error.status === 'conflict' ? 'rejected' : 'retryable').catch(() => undefined);
      throw error;
    } finally { client.release(); }
    await this.checkpoints.recover(event.userId).catch(() => undefined);
    await Promise.all([writer, ...toPause.map(s => this.workflowSessions[s.flow as keyof WorkflowSessionLifecycle])].map(w => w.invalidateAfterTransaction?.(event.userId).catch(() => undefined)));
    await getItineraryWorkspaceService().getWorkspace(shareToken).catch(() => null);
    await this.continuation.load(event).catch(() => undefined);
    return { itinerary, shareToken, criteria: fields };
  }

  /** Commit an authenticated itinerary edit and its event in one transaction. */
  async commitItineraryEdit(event: CanonicalConversationEvent): Promise<{ revision: number }> {
    this.requireStructuredOperation(event, 'edit_itinerary');
    if (event.channel !== 'website_ui' || event.eventType !== 'ui_action' || event.payload.action !== 'edit_itinerary') {
      throw new LLMServiceError('Invalid itinerary edit event', 'INVALID_WORKFLOW_OUTPUT', false);
    }
    const command = itineraryEditSchema.parse(event.payload.command);
    if (event.workflowId !== command.tripId || event.expectedStateVersion !== command.expectedRevision) throw new PersistenceError('conflict');
    const writer = this.workflowSessions.itinerary;
    if (!writer.getAuthoritativeInTransaction || !writer.invalidateAfterTransaction) throw new PersistenceError();
    const continuation = await this.continuation.load(event);
    const client = await pool.connect();
    let revision = command.expectedRevision;
    try {
      await client.query('BEGIN');
      const changed = await new ItineraryEditService(writer as unknown as ItinerarySessionService).apply(event.userId, command, client);
      revision = changed.revision ?? command.expectedRevision;
      if (!await this.checkpoints.acceptInTransaction(event, client)) throw new PersistenceError('conflict');
      const checkpoint = await client.query(`UPDATE journey_event_checkpoints
        SET conversation_revision=conversation_revision+1, conversation_state_event_id=$3
        WHERE user_key=$1 AND conversation_id=$2 AND event_id=$3 AND conversation_revision=$4`,
      [event.userId, event.conversationId, event.eventId, continuation?.revision ?? 0]);
      if (checkpoint.rowCount !== 1) throw new PersistenceError('conflict');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      await this.checkpoints.markOutcome(event, error instanceof PersistenceError && error.status === 'conflict' ? 'rejected' : 'retryable').catch(() => undefined);
      throw error;
    } finally { client.release(); }
    await this.checkpoints.recover(event.userId).catch(() => undefined);
    await writer.invalidateAfterTransaction(event.userId).catch(() => undefined);
    await this.continuation.load(event).catch(() => undefined);
    return { revision };
  }

  /** Commit an explicitly submitted profile and its canonical event together. */
  async commitProfileForm(event: CanonicalConversationEvent, form: BasicProfileForm, expectedRevision?: number): Promise<void> {
    this.requireStructuredOperation(event, 'submit_form', proposal => proposal.formType === 'profile');
    if (event.channel !== 'website_form' || event.eventType !== 'form_submission' || event.payload.formType !== 'profile' ||
        event.expectedStateVersion !== (expectedRevision ?? null)) throw new LLMServiceError('Invalid profile form event', 'INVALID_WORKFLOW_OUTPUT', false);
    if (!isDeepStrictEqual(event.payload.fields, form)) throw new LLMServiceError('Form data does not match its event', 'INVALID_WORKFLOW_OUTPUT', false);
    const continuation = await this.continuation.load(event);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await getProfileService().saveProfile(event.userId, form, expectedRevision, client);
      if (!await this.checkpoints.acceptInTransaction(event, client)) throw new PersistenceError('conflict');
      const checkpoint = await client.query(`UPDATE journey_event_checkpoints
        SET conversation_revision=conversation_revision+1, conversation_state_event_id=$3
        WHERE user_key=$1 AND conversation_id=$2 AND event_id=$3 AND conversation_revision=$4`,
      [event.userId, event.conversationId, event.eventId, continuation?.revision ?? 0]);
      if (checkpoint.rowCount !== 1) throw new PersistenceError('conflict');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      await this.checkpoints.markOutcome(event, error instanceof PersistenceError && error.status === 'conflict' ? 'rejected' : 'retryable').catch(() => undefined);
      throw error;
    } finally { client.release(); }
    await this.checkpoints.recover(event.userId).catch(() => undefined);
    await this.continuation.load(event).catch(() => undefined);
  }

  /** Commit a selected-option booking request and its event together. */
  async commitBookingForm(event: CanonicalConversationEvent, flow: 'excursion' | 'logistics',
    form: ServiceRequestForm, idempotencyKey: string): Promise<void> {
    const expectedType = `${flow}_booking`;
    this.requireStructuredOperation(event, 'submit_form', proposal => proposal.formType === expectedType);
    const type = `${flow}_booking` as const;
    if (event.channel !== 'website_form' || event.eventType !== 'form_submission' ||
        event.payload.formType !== type || !event.workflowId || event.expectedStateVersion === null) {
      throw new LLMServiceError('Invalid booking form event', 'INVALID_WORKFLOW_OUTPUT', false);
    }
    if (!isDeepStrictEqual(event.payload.fields, form)) throw new LLMServiceError('Form data does not match its event', 'INVALID_WORKFLOW_OUTPUT', false);
    const writer = this.workflowSessions[flow];
    if (!writer.getAuthoritativeInTransaction || !writer.submitBookingForm || !writer.invalidateAfterTransaction) {
      throw new LLMServiceError('Booking form transition is unavailable', 'CONTEXT_UNAVAILABLE', true);
    }
    const continuation = await this.continuation.load(event);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await getProfileService().saveServiceRequest(event.userId, type, form, idempotencyKey, client);
      const current = await writer.getAuthoritativeInTransaction(event.userId, client);
      if (!current || current.id !== event.workflowId || (current.revision ?? 0) !== event.expectedStateVersion) throw new PersistenceError('conflict');
      await writer.submitBookingForm(event.userId, form as never, client);
      if (!await this.checkpoints.acceptInTransaction(event, client)) throw new PersistenceError('conflict');
      const checkpoint = await client.query(`UPDATE journey_event_checkpoints
        SET conversation_revision=conversation_revision+1, conversation_state_event_id=$3
        WHERE user_key=$1 AND conversation_id=$2 AND event_id=$3 AND conversation_revision=$4`,
      [event.userId, event.conversationId, event.eventId, continuation?.revision ?? 0]);
      if (checkpoint.rowCount !== 1) throw new PersistenceError('conflict');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      await this.checkpoints.markOutcome(event, error instanceof PersistenceError && error.status === 'conflict' ? 'rejected' : 'retryable').catch(() => undefined);
      throw error;
    } finally { client.release(); }
    await this.checkpoints.recover(event.userId).catch(() => undefined);
    await writer.invalidateAfterTransaction(event.userId).catch(() => undefined);
    await this.continuation.load(event).catch(() => undefined);
  }

  /** Commit a validated hotel form and its canonical business event together. */
  async commitHotelForm(event: CanonicalConversationEvent, form: HotelRequestForm,
    submitted: Record<string, unknown>, idempotencyKey: string): Promise<Record<string, unknown>> {
    return this.commitSearchForm(event, 'hotel', form, submitted, idempotencyKey);
  }

  /** Apply a structured search form using the existing authoritative lifecycle. */
  async commitSearchForm(event: CanonicalConversationEvent, flow: 'hotel' | 'restaurant' | 'excursion' | 'logistics',
    form: ServiceRequestForm, submitted: Record<string, unknown>, idempotencyKey: string): Promise<Record<string, unknown>> {
    const websiteForm = event.channel === 'website_form' && event.eventType === 'form_submission' && event.payload.formType === flow;
    const restaurantReply = flow === 'restaurant' && event.channel === 'whatsapp_meta' && event.eventType === 'interactive' && event.metadata.interactionType === 'flow_reply';
    if (!websiteForm && !restaurantReply) throw new LLMServiceError('Invalid form event', 'INVALID_WORKFLOW_OUTPUT', false);
    const formGrant = websiteForm || restaurantReply
      ? this.requireStructuredOperation(event, 'submit_form', proposal => proposal.formType === flow)
      : undefined;
    if (websiteForm && !isDeepStrictEqual(event.payload.fields, form)) throw new LLMServiceError('Form data does not match its event', 'INVALID_WORKFLOW_OUTPUT', false);
    const states = await this.stateLoader.loadWithPaused(event.userId);
    const candidates = [states.activeSession, ...states.pausedSessions].filter((s): s is OrchestrationSessionSnapshot => Boolean(s));
    const target = candidates.find(s => s.flow === flow);
    if ((target?.id ?? null) !== event.workflowId ||
        (target ? (target.revision ?? 0) !== event.expectedStateVersion
          : event.expectedStateVersion !== null && event.expectedStateVersion !== 0)) throw new PersistenceError('conflict');
    const fields = validateCriteria(flow, { ...(target?.collectedFields ?? {}), ...submitted }, false);
    const continuation = await this.continuation.load(event);
    const writer = this.workflowSessions[flow];
    const toPause = candidates.filter(s => s.flow !== flow && s.lifecycleStatus !== 'paused');
    if (!writer.createDraftInTransaction || !writer.invalidateAfterTransaction ||
        Object.values(this.workflowSessions).some(w => !w.getAuthoritativeInTransaction) ||
        toPause.some(s => !s.id || s.revision === undefined || !this.workflowSessions[s.flow as keyof WorkflowSessionLifecycle]?.pauseInTransaction)) {
      throw new LLMServiceError('Form transition is unavailable', 'CONTEXT_UNAVAILABLE', true);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const request = await getProfileService().saveServiceRequest(event.userId, flow, form, idempotencyKey, client);
      for (const [candidateFlow, candidateWriter] of Object.entries(this.workflowSessions)) {
        const persisted = await candidateWriter.getAuthoritativeInTransaction!(event.userId, client);
        const expected = candidates.find(s => s.flow === candidateFlow);
        if (expected ? !persisted || persisted.id !== expected.id || (persisted.revision ?? 0) !== (expected.revision ?? 0) ||
          (persisted.lifecycleStatus ?? 'active') !== (expected.lifecycleStatus ?? 'active') : persisted != null) throw new PersistenceError('conflict');
      }
      for (const source of toPause) await this.workflowSessions[source.flow as keyof WorkflowSessionLifecycle].pauseInTransaction!(event.userId, source.id!, source.revision!, client,
        formGrant && this.lifecyclePermit(event, formGrant, { userId: event.userId, workflow: source.flow as Exclude<OrchestrationFlow, 'none' | 'profile'>,
          operation: 'pause', workflowId: source.id!, expectedRevision: source.revision!, expectedLifecycleStatus: 'active' }));
      const options = { [`${flow}FormResponseId`]: request.id };
      const expectedTarget = target?.id ? { id: target.id, revision: target.revision ?? 0 } : null;
      await writer.createDraftInTransaction(event.userId, fields, options, client, expectedTarget,
        formGrant && this.lifecyclePermit(event, formGrant, { userId: event.userId, workflow: flow, operation: 'create',
          workflowId: expectedTarget?.id ?? null, expectedRevision: expectedTarget?.revision ?? null,
          expectedLifecycleStatus: expectedTarget ? (target!.lifecycleStatus ?? 'active') : 'absent' }));
      if (!await this.checkpoints.acceptInTransaction(event, client)) throw new PersistenceError('conflict');
      const checkpoint = await client.query(`UPDATE journey_event_checkpoints
        SET conversation_revision=conversation_revision+1, conversation_state_event_id=$3
        WHERE user_key=$1 AND conversation_id=$2 AND event_id=$3 AND conversation_revision=$4`,
      [event.userId, event.conversationId, event.eventId, continuation?.revision ?? 0]);
      if (checkpoint.rowCount !== 1) throw new PersistenceError('conflict');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      await this.checkpoints.markOutcome(event, error instanceof PersistenceError && error.status === 'conflict' ? 'rejected' : 'retryable').catch(() => undefined);
      throw error;
    } finally { client.release(); }
    await this.checkpoints.recover(event.userId).catch(() => undefined);
    await Promise.all([writer, ...toPause.map(s => this.workflowSessions[s.flow as keyof WorkflowSessionLifecycle])]
      .map(writer => writer.invalidateAfterTransaction?.(event.userId).catch(() => undefined)));
    await this.continuation.load(event).catch(() => undefined);
    return fields;
  }

  /** Commit an authenticated editor action and its event in one transaction. */
  async applyWebsiteDraftPatch(event: CanonicalConversationEvent,
    flow: 'hotel' | 'restaurant' | 'excursion' | 'logistics'): Promise<void> {
    const editorGrant = this.requireStructuredOperation(event, 'update_draft', proposal => proposal.workflow === flow);
    const fields = event.payload.fields;
    if (event.channel !== 'website_ui' || event.eventType !== 'ui_action' ||
        event.payload.action !== 'update_draft' || event.payload.schemaId !== workflow(flow)?.schema ||
        !event.workflowId || event.expectedStateVersion === null ||
        !fields || typeof fields !== 'object' || Array.isArray(fields)) {
      throw new LLMServiceError('Invalid editor action', 'INVALID_WORKFLOW_OUTPUT', false);
    }
    const patch = validateCriteria(flow, fields as Record<string, unknown>);
    if (!Object.keys(patch).length) throw new LLMServiceError('Empty editor action', 'INVALID_WORKFLOW_OUTPUT', false);
    const writer = this.workflowSessions[flow];
    if (!writer.getAuthoritativeInTransaction || !writer.applyCriteriaPatchInTransaction || !writer.invalidateAfterTransaction) {
      throw new LLMServiceError('Workflow updates are unavailable', 'CONTEXT_UNAVAILABLE', true);
    }
    const continuation = await this.continuation.load(event);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (!await this.checkpoints.acceptInTransaction(event, client)) throw new PersistenceError('conflict');
      const current = await writer.getAuthoritativeInTransaction(event.userId, client);
      if (!current || current.id !== event.workflowId || (current.revision ?? 0) !== event.expectedStateVersion) {
        throw new PersistenceError('conflict');
      }
      const outcome = await writer.applyCriteriaPatchInTransaction(event.userId, event.expectedStateVersion, patch, client,
        this.lifecyclePermit(event, editorGrant, { userId: event.userId, workflow: flow, operation: 'update',
          workflowId: event.workflowId, expectedRevision: event.expectedStateVersion, expectedLifecycleStatus: 'active' }));
      if (outcome.status !== 'durable') throw new PersistenceError();
      const checkpoint = await client.query(`UPDATE journey_event_checkpoints
        SET conversation_revision=conversation_revision+1, conversation_state_event_id=$3
        WHERE user_key=$1 AND conversation_id=$2 AND event_id=$3 AND conversation_revision=$4`,
      [event.userId, event.conversationId, event.eventId, continuation?.revision ?? 0]);
      if (checkpoint.rowCount !== 1) throw new PersistenceError('conflict');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      await this.checkpoints.markOutcome(event, error instanceof PersistenceError && error.status === 'conflict'
        ? 'rejected' : 'retryable').catch(() => undefined);
      throw error;
    } finally { client.release(); }
    await this.checkpoints.recover(event.userId).catch(() => undefined);
    await writer.invalidateAfterTransaction(event.userId).catch(() => undefined);
    await this.continuation.load(event).catch(() => undefined);
  }

  private editorBinding(event: CanonicalConversationEvent): string {
    return JSON.stringify([event.eventId, event.userId, event.conversationId, event.workflowId,
      event.expectedStateVersion, event.stateVersion, event.payload, event.metadata.processingClaimId]);
  }

  private async clarifyUnauthorizedWorkflowTransition(event: CanonicalConversationEvent, result: OrchestrationResult,
    authorization: StructuredMutationDecision): Promise<OrchestrationResult> {
    // The canonical processor persists the final clarification continuation
    // after response selection. Finalizing the receipt here would make that
    // transaction unable to update the prior accepted continuation.
    const activeFlow = result.context.activeSession?.flow;
    const targetFlow = result.decision.targetFlow;
    const targetName = targetFlow === 'logistics' ? 'transport' : targetFlow;
    const pauseRequested = result.decision.action === 'pause_flow';
    console.warn('conversation_workflow_transition_clarified', {
      correlationId: event.correlationId, eventId: event.eventId,
      requestedOperation: pauseRequested ? 'pause' : result.decision.action === 'switch_flow' ? 'switch' : 'create_or_resume',
      authorizationOutcome: authorization.outcome,
      authorizationReason: authorization.outcome === 'authorized' ? undefined : authorization.reason,
      activeFlow: activeFlow ?? 'none', targetFlow: targetFlow ?? 'none', redacted: true,
    });
    const responseText = authorization.outcome === 'clarification'
      ? authorization.reason
      : pauseRequested
        ? `I could not safely pause your ${activeFlow ?? targetName} request. Would you like to try again?`
      : activeFlow && targetFlow !== activeFlow
        ? `I have kept your ${activeFlow} request unchanged. Would you like me to switch to ${targetName}?`
        : 'I could not safely change that request. Would you like to continue with the current task?';
    const safe: OrchestrationResult = {
      ...result,
      decision: { ...result.decision, action: 'ask_clarifying_question', targetFlow: activeFlow ?? targetFlow,
        entities: {}, sessionPatch: undefined,
        reason: pauseRequested
          ? `Confirm whether to pause ${activeFlow ?? targetName}.`
          : activeFlow && targetFlow !== activeFlow
          ? `Confirm whether to switch from ${activeFlow} to ${targetName}.`
          : `Confirm whether to start ${targetName}.` },
      interpretation: { ...result.interpretation!, responseText, question: responseText,
        followUpQuestion: { text: responseText, expectedAnswerType: 'service' },
        clarificationRequired: true, taskTransition: 'none', proposedAction: { name: 'none', arguments: {} },
        structuredOperation: undefined },
      memoryUpdate: { shouldPersist: false, reason: 'No workflow state changed.' },
    };
    return { ...safe, ui: semanticDecision(safe) };
  }

  private requireStructuredOperation<A extends NonNullable<import('../types/core.js').LLMDecisionOutput['structuredOperation']>['action']>(
    event: CanonicalConversationEvent,
    action: A,
    matches: (proposal: Extract<NonNullable<import('../types/core.js').LLMDecisionOutput['structuredOperation']>, { action: A }>) => boolean = () => true
  ): StructuredMutationDecision {
    const grant = this.structuredMutationDecisions.get(event);
    this.structuredMutationDecisions.delete(event);
    if (!grant || grant.binding !== this.editorBinding(event) || grant.decision.outcome !== 'authorized' ||
        grant.decision.proposal.action !== action || !matches(grant.decision.proposal as Extract<NonNullable<import('../types/core.js').LLMDecisionOutput['structuredOperation']>, { action: A }>)) {
      if (typeof event.metadata.processingClaimId === 'string') {
        void this.checkpoints.markOutcome(event, grant?.decision.outcome === 'clarification' ? 'clarification' : 'rejected').catch(() => undefined);
      }
      const reason = grant?.decision.outcome === 'clarification' ? grant.decision.reason : 'This structured operation was not authorized.';
      const clarification = grant?.decision.outcome === 'clarification';
      throw new LLMServiceError(reason,
        clarification ? 'STRUCTURED_ACTION_CLARIFICATION' : 'INVALID_WORKFLOW_OUTPUT', false);
    }
    return grant.decision;
  }

  /** Deterministic CORE reconciliation for a validated form submission. */
  async reconcileFormSubmission(
    userId: string,
    flow: Exclude<OrchestrationFlow, 'none' | 'profile'>,
    submittedFields: Record<string, unknown>,
    expectedWorkflow?: { id?: string; revision?: number },
    event?: CanonicalConversationEvent
  ): Promise<Pick<OrchestrationSessionSnapshot, 'collectedFields' | 'missingFields'>> {
    const formEvent = event && (event.channel === 'website_form' && event.eventType === 'form_submission'
      || event.channel === 'whatsapp_meta' && event.eventType === 'interactive'
        && event.metadata.interactionType === 'flow_reply');
    if (event && (event.userId !== userId || !formEvent
      || event.workflowId !== (expectedWorkflow?.id ?? null)
      || event.expectedStateVersion !== (expectedWorkflow?.revision ?? null))) {
      throw new LLMServiceError('Form event identity does not match', 'INVALID_WORKFLOW_OUTPUT', false);
    }
    const { activeSession, pausedSessions } = await this.stateLoader.loadWithPaused(userId);
    const targetSession = activeSession?.flow === flow
      ? activeSession
      : pausedSessions.find((session) => session.flow === flow) ?? null;
    if (
      expectedWorkflow?.id !== undefined
      && (targetSession?.id !== expectedWorkflow.id
        || targetSession.revision !== expectedWorkflow.revision)
    ) {
      throw new LLMServiceError('The form no longer matches its workflow version', 'STALE_WORKFLOW', false);
    }
    const collectedFields = validateCriteria(flow, {
      ...(targetSession?.collectedFields ?? {}),
      ...submittedFields,
    }, false);
    const required = workflow(flow)?.requestRequired ?? workflow(flow)?.required ?? [];
    const genuinelyMissing = missingFields(flow, collectedFields, required);
    console.log('conversation_control_form_reconciled', {
      correlationId: event?.correlationId,
      flow,
      workflowRevision: targetSession?.revision ?? 0,
      resumedFromPaused: Boolean(targetSession && targetSession !== activeSession),
      submittedFieldCount: Object.keys(submittedFields).length,
      missingFieldCount: genuinelyMissing.length,
      redacted: true,
    });
    return { collectedFields, missingFields: genuinelyMissing };
  }

  private async runPlan(
    input: ConversationControlInput,
    orchestrator: Orchestrator
  ): Promise<OrchestrationResult> {
    if (input.profileComplete && input.profile === null) throw new LLMServiceError('Saved profile context is unavailable', 'CONTEXT_UNAVAILABLE', true);
    const { activeSession, pausedSessions } = await this.stateLoader.loadWithPaused(input.inboundMessage.from);
    const history = await this.contextBuilder.loadHistory(input.inboundMessage.from);
    const continuation = input.event ? await this.continuation.load(input.event) : undefined;
    const memory = await this.contextBuilder.loadMemories(input.inboundMessage.from, [
      'trip:current', activeSession?.id ? `task:${activeSession.id}` : '',
    ].filter(Boolean));
    const itineraryWorkflow = [activeSession, ...pausedSessions].find((session) => session?.flow === 'itinerary');
    const uiWorkspace = itineraryWorkflow
      ? await getItineraryWorkspaceService().getCurrentSelection(input.inboundMessage.from).catch(() => null)
      : null;
    if (orchestrator === this.interpretingOrchestrator && history.historyStatus === 'unavailable') {
      throw new LLMServiceError('Conversation context is temporarily unavailable', 'CONTEXT_UNAVAILABLE', true);
    }
    return orchestrator.plan({
      ...history,
      ...memory,
      continuation,
      inboundMessage: input.inboundMessage,
      text: input.text,
      profileComplete: input.profileComplete,
      profile: input.profile,
      activeSession,
      pausedSessions,
      uiWorkspace: uiWorkspace && uiWorkspace.workflowId === itineraryWorkflow?.id ? uiWorkspace : undefined,
      recentServiceRequests: input.recentServiceRequests,
      metadata: {
        ...input.metadata,
        correlationId: input.correlationId,
        ...(input.event ? {
          eventId: input.event.eventId,
          channel: input.event.channel,
          eventType: input.event.eventType,
          sessionId: input.event.sessionId,
          conversationId: input.event.conversationId,
          workflowId: input.event.workflowId,
        } : {}),
      },
    });
  }
}

function logLifecycleFailure(operation: string, event: CanonicalConversationEvent, error: unknown): void {
  const detail = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown } : {};
  const errorType = typeof detail.name === 'string' && /^[A-Za-z][A-Za-z0-9]{0,79}$/.test(detail.name)
    ? detail.name : error instanceof Error ? error.name : 'UnknownError';
  const storageCode = typeof detail.code === 'string' && /^[A-Z0-9]{5}$/.test(detail.code)
    ? detail.code : undefined;
  console.error('conversation_workflow_transition_failed', {
    operation, correlationId: event.correlationId, eventId: event.eventId,
    errorType, storageCode, redacted: true,
  });
}

/**
 * Project only bounded, non-secret event metadata into the model context.
 * Audio bytes/URLs remain server-side for transcription; including them here
 * duplicates binary media as text and can exceed provider token limits.
 */
export function buildSemanticEventMetadata(event: CanonicalConversationEvent): Record<string, unknown> {
  const content = event.payload.content as { type?: string; contentType?: string } | undefined;
  const uiEvent = event.eventType === 'audio'
    ? { action: 'transcribed_audio', contentType: content?.contentType ?? null }
    : event.channel === 'website_form' && event.eventType === 'form_submission'
      ? { action: 'submit_form', formType: event.payload.formType, workflowId: event.workflowId,
        expectedRevision: event.expectedStateVersion,
        payloadDigest: createHash('sha256').update(JSON.stringify(event.payload.fields)).digest('hex') }
      : event.channel === 'whatsapp_meta' && event.eventType === 'interactive' &&
        event.metadata.interactionType === 'flow_reply'
        ? { action: 'submit_form', formType: 'restaurant', workflowId: event.workflowId,
          expectedRevision: event.expectedStateVersion,
          payloadDigest: createHash('sha256').update(JSON.stringify(
            (event.payload.content as { responseData?: Record<string, unknown> }).responseData ?? {})).digest('hex') }
        : event.payload;

  return { channel: event.channel, eventType: event.eventType, uiEvent };
}

function semanticTextForEvent(event: CanonicalConversationEvent): string {
  const content = event.payload.content as { type?: string; body?: unknown; selectedTitle?: unknown; selectedId?: unknown } | undefined;
  if (content?.type === 'text' && typeof content.body === 'string') return content.body;
  if (content?.type === 'interactive') {
    return [content.selectedTitle, content.selectedId].filter((value): value is string => typeof value === 'string' && value.trim().length > 0).join(' — ');
  }
  if (event.eventType === 'form_submission') {
    return `Submitted ${String(event.payload.formType ?? 'workflow')} form: ${JSON.stringify(event.payload.fields ?? {})}`;
  }
  return `UI action ${String(event.payload.action ?? 'unknown')}: ${JSON.stringify(event.payload)}`;
}

let conversationControlPlane: ConversationControlPlane | null = null;

export function getConversationControlPlane(): ConversationControlPlane {
  if (!conversationControlPlane) {
    conversationControlPlane = new ConversationControlPlane();
  }
  return conversationControlPlane;
}

export function initConversationControlPlane(
  controlPlane = new ConversationControlPlane()
): ConversationControlPlane {
  conversationControlPlane = controlPlane;
  return controlPlane;
}
