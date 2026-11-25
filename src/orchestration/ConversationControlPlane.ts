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
import { getProfileGate } from '../services/profileGate.js';
import { getProfileService } from '../services/profileService.js';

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
}

type WorkflowSessionLifecycle = Record<Exclude<OrchestrationFlow, 'none' | 'profile'>, {
  pause(userId: string): Promise<void>;
  resume(userId: string): Promise<void>;
  applyCriteriaPatch?(userId: string, expectedRevision: number, fields: Record<string, unknown>): Promise<unknown>;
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
  private readonly contextBuilder: ContextBuilder;
  private readonly stateLoader: ActiveConversationStateLoader;
  private readonly orchestrator: Orchestrator;
  private readonly interpretingOrchestrator: Orchestrator;
  private readonly checkpoints: JourneyEventCheckpointService;
  private readonly continuation: ConversationContinuationService;
  private readonly workflowSessions: WorkflowSessionLifecycle;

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
  }

  /** Shared ingress for every channel. It validates the event and binds server
   * workflow identity without invoking a model or executing a workflow. */
  async acceptEvent(input: CanonicalConversationEvent): Promise<CanonicalConversationEvent> {
    const event = validateCanonicalConversationEvent(input);
    const { activeSession, pausedSessions } = await this.stateLoader.loadWithPaused(event.userId);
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
      sessionId: event.conversationId.replace(/^conversation:/, 'session:'),
      workflowId: matching?.id ?? null,
      expectedStateVersion: event.expectedStateVersion ?? matching?.revision ?? null,
      stateVersion: matching?.revision ?? null,
      contextId: matching?.id ? `task:${matching.id}` : null,
    });
    if (await this.checkpoints.accept(accepted) === false) {
      throw new LLMServiceError('This interaction was already accepted', 'DUPLICATE_EVENT', false);
    }
    return accepted;
  }

  recoverLastAcceptedEvent(userId: string): Promise<JourneyEventCheckpoint | null> {
    return this.checkpoints.recover(userId);
  }

  /** Pause other durable workflows without clearing their validated fields. */
  async pauseCompetingWorkflows(
    userId: string,
    activeFlow: 'hotel' | 'restaurant' | 'excursion' | 'logistics' | 'itinerary'
  ): Promise<void> {
    await Promise.all([
      activeFlow !== 'hotel' ? this.workflowSessions.hotel.pause(userId) : Promise.resolve(),
      activeFlow !== 'restaurant' ? this.workflowSessions.restaurant.pause(userId) : Promise.resolve(),
      activeFlow !== 'excursion' ? this.workflowSessions.excursion.pause(userId) : Promise.resolve(),
      activeFlow !== 'logistics' ? this.workflowSessions.logistics.pause(userId) : Promise.resolve(),
      activeFlow !== 'itinerary' ? this.workflowSessions.itinerary.pause(userId) : Promise.resolve(),
    ]);
  }

  /** Apply a DecisionEngine-approved service switch as one lifecycle
   * transition. Providers are intentionally not invoked here. */
  async transitionToDraft(userId: string, result: OrchestrationResult,
    originalMessage: string): Promise<OrchestrationSessionSnapshot> {
    if (result.decision.action !== 'switch_flow' ||
        result.decision.targetFlow === 'none' || result.decision.targetFlow === 'profile') {
      throw new LLMServiceError('The proposed workflow transition is not authorised', 'INVALID_WORKFLOW_OUTPUT', false);
    }
    const flow = result.decision.targetFlow;
    const fields = validateCriteria(flow,
      result.decision.sessionPatch?.collectedFields ?? result.decision.entities, false);
    const previous = result.context.activeSession;
    const resume = result.decision.transitionMode === 'resume';
    if (resume) {
      const state = await this.stateLoader.loadWithPaused(userId);
      const saved = [state.activeSession, ...state.pausedSessions].find(session => session?.flow === flow);
      if (!saved || saved.id !== result.decision.sessionPatch?.id || saved.revision !== result.decision.sessionPatch?.revision) {
        throw new LLMServiceError('The workflow changed before resume', 'STALE_WORKFLOW', false);
      }
      // Apply only this turn's explicitly validated fields via the existing
      // revision-checked writer; never rewrite the saved workflow from another
      // service's location or preferences.
      if (Object.keys(result.decision.entities).length) {
        const mutate = this.workflowSessions[flow].applyCriteriaPatch;
        if (!mutate) throw new LLMServiceError('Workflow updates are unavailable', 'CONTEXT_UNAVAILABLE', true);
        await mutate.call(this.workflowSessions[flow], userId, saved.revision ?? 0, result.decision.entities);
      }
    }
    await this.pauseCompetingWorkflows(userId, flow);
    try {
      if (resume) await this.workflowSessions[flow].resume(userId);
      else await this.workflowSessions[flow].saveAwaitingPreferences(userId, fields, { originalMessage });
    } catch (error) {
      // A transition is recoverable: restore the previously active workflow
      // rather than leaving the traveller with every task paused.
      if (previous?.flow && previous.flow !== flow) {
        try { await this.resumeWorkflow(userId, previous.flow); }
        catch (compensationError) {
          console.error('workflow_transition_compensation_failed', {
            userId, fromFlow: previous.flow, toFlow: flow,
            persistenceError: error instanceof Error ? error.message : 'unknown',
            compensationError: compensationError instanceof Error ? compensationError.message : 'unknown',
          });
          throw new LLMServiceError(`Workflow transition to ${flow} failed and restoration of ${previous.flow} failed`, 'CONTEXT_UNAVAILABLE', true);
        }
      }
      throw error;
    }
    const { activeSession } = await this.stateLoader.loadWithPaused(userId);
    if (!activeSession || activeSession.flow !== flow) {
      throw new LLMServiceError('The workflow transition could not be persisted', 'CONTEXT_UNAVAILABLE', true);
    }
    return activeSession;
  }

  private async resumeWorkflow(userId: string, flow: OrchestrationFlow): Promise<void> {
    if (flow !== 'none' && flow !== 'profile') await this.workflowSessions[flow].resume(userId);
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
  async interpretCanonicalEvent(event: CanonicalConversationEvent): Promise<OrchestrationResult | undefined> {
    // Audio is interpreted after transcription by ConversationMessageService;
    // the provider URL is deliberately never sent to the model as text.
    if (event.eventType === 'audio' || event.eventType === 'media') return undefined;
    const text = semanticTextForEvent(event);
    const inboundMessage: InboundMessage = {
      messageId: event.sourceEventId,
      from: event.userId,
      to: `channel:${event.channel}`,
      timestamp: event.occurredAt,
      type: event.eventType === 'interactive' ? 'interactive' : 'text',
      inputType: event.eventType === 'interactive' ? 'interactive' : 'text',
      content: event.eventType === 'interactive'
        ? event.payload.content as InboundMessage['content']
        : { type: 'text', body: text },
      metadata: { provider: event.channel },
    };
    const [profileGate, profile] = await Promise.all([
      getProfileGate().check(event.userId),
      getProfileService().getProfile(event.userId),
    ]);
    return this.interpret({
      event,
      inboundMessage,
      text,
      correlationId: event.correlationId,
      profileComplete: profileGate.complete,
      profile,
      metadata: {
        channel: event.channel,
        eventType: event.eventType,
        // This is a bounded, validated application payload rather than a raw
        // provider webhook. Exact UI identifiers remain available to the LLM
        // for semantic interpretation; CORE validates them before use.
        uiEvent: event.payload,
      },
    });
  }

  async recordContinuation(event: CanonicalConversationEvent, result: OrchestrationResult | undefined,
    reply: string, modelFailure = false): Promise<void> {
    const state = await this.stateLoader.loadWithPaused(event.userId);
    await this.continuation.record(event, result, { ...state, reply }, modelFailure);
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
