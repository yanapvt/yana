import type { CanonicalConversationEvent } from '../types/core.js';
import { createHash } from 'node:crypto';
import { validateCanonicalConversationEvent } from '../orchestration/CanonicalConversationEvent.js';
import { getConversationControlPlane, type ConversationControlPlane } from '../orchestration/ConversationControlPlane.js';
import { withWorkflowLock } from './WorkflowLockService.js';
import type { OrchestrationResult } from '../orchestration/Orchestrator.js';
import { LLMServiceError } from './LLMService.js';
import { isReminderPreferenceMessage } from './UnfinishedWorkflowReminderService.js';
import { chooseInteractionPresentation } from '../orchestration/InteractionPresentationPolicy.js';

export type SemanticFailureCategory =
  | 'transient_provider_failure'
  | 'invalid_model_proposal'
  | 'configuration_error';

export interface SemanticInterpretationFailure {
  category: SemanticFailureCategory;
  code: string;
  retryable: boolean;
  retryAfterMs?: number;
}

/** Only recognised model/provider failures may permit an independently
 * authorised deterministic action to continue. Configuration and programming
 * faults deliberately escape this boundary. */
function classifySemanticFailure(error: unknown): SemanticInterpretationFailure | undefined {
  if (!(error instanceof LLMServiceError)) return undefined;
  if (error.retryable || ['PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE', 'PROVIDER_RATE_LIMITED', 'CONTEXT_UNAVAILABLE', 'EMPTY_RESPONSE'].includes(error.code)) {
    return { category: 'transient_provider_failure', code: error.code, retryable: true,
      ...(error.code === 'PROVIDER_RATE_LIMITED' && typeof error.providerDetails?.retryAfterMs === 'number'
        ? { retryAfterMs: Math.min(60_000, Math.max(0, error.providerDetails.retryAfterMs)) } : {}) };
  }
  if (['PARSE_ERROR', 'INVALID_WORKFLOW_OUTPUT', 'INVALID_TOOL_CALL', 'PROVIDER_TOOL_USE_FAILED', 'PROVIDER_BAD_REQUEST'].includes(error.code)) {
    return { category: 'invalid_model_proposal', code: error.code, retryable: false };
  }
  if (['MISSING_API_KEY', 'PROVIDER_AUTH_FAILED', 'PROVIDER_NOT_IMPLEMENTED'].includes(error.code)) {
    return { category: 'configuration_error', code: error.code, retryable: false };
  }
  return undefined;
}

function isIndependentlyAuthorisedDeterministicCommit(event: CanonicalConversationEvent): boolean {
  if (event.channel === 'website_form' && event.eventType === 'form_submission') return true;
  if (event.channel === 'whatsapp_meta' && event.eventType === 'interactive' &&
      event.metadata.interactionType === 'flow_reply') return true;
  return event.channel === 'website_ui' &&
    (event.eventType === 'ui_action' || event.eventType === 'ui_selection') &&
    Boolean(event.workflowId) && event.expectedStateVersion !== null;
}

/** Opt-in diagnostics for isolated development only. Never record exception
 * messages or full paths: provider errors and stack messages can contain user
 * content, URLs and credentials. */
function logDevelopmentSemanticFailure(event: CanonicalConversationEvent, error: unknown): void {
  if (!['development', 'test'].includes(process.env.NODE_ENV ?? '') ||
      process.env.YANA_DEVELOPMENT_SEMANTIC_DIAGNOSTICS !== 'true') return;
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,79}$/.test(error.name)
    ? error.name : 'UnknownError';
  const frames = error instanceof Error ? (error.stack ?? '').split('\n').slice(1, 9)
    .map((line) => line.match(/(?:^|[\\/])([A-Za-z0-9_.-]+\.(?:[cm]?js|ts)):(\d+):(\d+)\)?$/))
    .filter((match): match is RegExpMatchArray => Boolean(match))
    .map((match) => `${match[1]}:${match[2]}:${match[3]}`) : [];
  console.error('development_semantic_failure', {
    stage: 'interpretCanonicalEvent', correlationId: event.correlationId,
    eventId: event.eventId, errorType: name, frames,
  });
}

/** Shared application ingress. Channel adapters validate their own credentials and
 * map provider data before calling this boundary. The accepted event contains
 * the server-resolved session, workflow and revision used by the handler. */
export class CanonicalMessageProcessor {
  private readonly controlPlaneProvider: ConversationControlPlane | (() => ConversationControlPlane);

  constructor(controlPlane?: ConversationControlPlane) {
    // The default keeps the pre-existing production singleton semantics: the
    // current application control plane is resolved for each turn. Explicitly
    // constructed processors retain one injected authoritative instance.
    this.controlPlaneProvider = controlPlane ?? getConversationControlPlane;
  }

  private resolveControlPlane(): ConversationControlPlane {
    return typeof this.controlPlaneProvider === 'function'
      ? this.controlPlaneProvider()
      : this.controlPlaneProvider;
  }

  /** Exposes identity only so composed application services can reject a
   * processor/control-plane mismatch before accepting an event. */
  getControlPlane(): ConversationControlPlane {
    return this.resolveControlPlane();
  }

  async process<T>(
    input: CanonicalConversationEvent,
    handle: (accepted: CanonicalConversationEvent, semanticPlan?: OrchestrationResult,
      semanticFailure?: SemanticInterpretationFailure) => Promise<T>,
    options: { alreadyLocked?: boolean } = {}
  ): Promise<T> {
    const validatedInput = validateCanonicalConversationEvent(input);
    const event = bindSignedUiActionIdempotency(validatedInput);
    const run = async (): Promise<T> => {
      const controlPlane = this.resolveControlPlane();
      const accepted = await controlPlane.acceptEvent(event);
      if (accepted.userId !== event.userId || accepted.idempotencyKey !== event.idempotencyKey) {
        throw new Error('Accepted event does not match the inbound interaction');
      }
      let boundAction: Awaited<ReturnType<ConversationControlPlane['resolveBoundResultAction']>> = null;
      let boundPendingSwitch: Awaited<ReturnType<ConversationControlPlane['resolveBoundPendingSwitchAction']>> = null;
      let processingEvent = accepted;
      if (accepted.channel === 'website_ui' && accepted.eventType === 'text' &&
          accepted.payload.action === 'ask_about_result') {
        try {
          if (typeof controlPlane.validateWebsiteResultQuestion !== 'function') {
            throw new LLMServiceError('This result action cannot be verified. Open the latest result again.', 'STALE_WORKFLOW', false);
          }
          const selected = await controlPlane.validateWebsiteResultQuestion(accepted);
          if (!selected) {
            throw new LLMServiceError('This result action cannot be verified. Open the latest result again.', 'STALE_WORKFLOW', false);
          }
          // Resolve the display label from authoritative result state, never
          // from a client-supplied name. The LLM still interprets and answers
          // the request through the central path.
          processingEvent = validateCanonicalConversationEvent({
            ...accepted,
            payload: { ...accepted.payload, content: { type: 'text', body: `Tell me more about ${selected.name}.` } },
          });
        } catch (error) {
          await controlPlane.recordRejectedEvent(accepted).catch(() => undefined);
          throw error;
        }
      }
      if (typeof controlPlane.resolveBoundPendingSwitchAction === 'function') {
        try {
          boundPendingSwitch = await controlPlane.resolveBoundPendingSwitchAction(accepted);
        } catch (error) {
          await controlPlane.recordRejectedEvent(accepted).catch(() => undefined);
          throw error;
        }
        if (boundPendingSwitch) {
          const content = accepted.payload.content as { type: 'interactive'; interactionType: string;
            selectedId: string; selectedTitle?: string };
          const command = boundPendingSwitch.choice === 'confirm' ? 'Yes' : 'No';
          processingEvent = validateCanonicalConversationEvent({
            ...accepted,
            payload: { ...accepted.payload, content: { ...content, selectedId: command, selectedTitle: command } },
            metadata: { ...accepted.metadata, authorizedUiAction: command,
              authorizedPendingSwitchWorkflowId: boundPendingSwitch.workflowId,
              authorizedPendingSwitchWorkflowRevision: boundPendingSwitch.workflowRevision,
              authorizedPendingSwitchChoice: boundPendingSwitch.choice },
          });
        }
      }
      if (typeof controlPlane.resolveBoundResultAction === 'function') {
        try {
          boundAction = await controlPlane.resolveBoundResultAction(accepted);
        } catch (error) {
          await controlPlane.recordRejectedEvent(accepted).catch(() => undefined);
          throw error;
        }
        if (boundAction) {
          const content = accepted.payload.content as { type: 'interactive'; interactionType: string;
            selectedId: string; selectedTitle?: string; responseData?: Record<string, unknown> };
          const command = `${boundAction.operation === 'details' ? 'details' : 'book'} ${boundAction.position}`;
          processingEvent = validateCanonicalConversationEvent({
            ...accepted,
            payload: { ...accepted.payload, content: { ...content, selectedId: command, selectedTitle: '' } },
            metadata: { ...accepted.metadata, authorizedUiAction: command,
              authorizedUiWorkflowId: boundAction.workflowId,
              authorizedUiWorkflowRevision: boundAction.workflowRevision,
              authorizedUiResultId: boundAction.resultId },
          });
        }
      }
      // Every normalized non-media event is semantically interpreted here.
      // Individual channels retain only authentication/normalization and
      // delivery responsibilities. Audio is deferred until its transcript is
      // available, avoiding an LLM call over an opaque provider reference.
      let semanticPlan: OrchestrationResult | undefined;
      let semanticFailure: SemanticInterpretationFailure | undefined;
      const content = processingEvent.payload.content as { type?: unknown; body?: unknown } | undefined;
      const deterministicReminder = processingEvent.eventType === 'text' && content?.type === 'text' &&
        typeof content.body === 'string' && isReminderPreferenceMessage(content.body);
      let deterministicUiAction = false;
      try {
        deterministicUiAction = typeof controlPlane.authorizeDeterministicUiAction === 'function'
          ? await controlPlane.authorizeDeterministicUiAction(processingEvent) : false;
        if (deterministicUiAction) {
          // The exact UI action is already explicit, authenticated and bound
          // to the current persisted workflow. CORE/ControlPlane validation
          // above remains mandatory; only redundant semantic interpretation
          // is skipped.
        } else if (deterministicReminder) {
          // A traveller's exact opt-in or opt-out command is deterministic.
          // Keep it available even when the model provider is down.
        } else {
          semanticPlan = await controlPlane.interpretCanonicalEvent(processingEvent);
        }
      } catch (error) {
        logDevelopmentSemanticFailure(processingEvent, error);
        if (processingEvent.channel === 'website_ui' && processingEvent.eventType === 'ui_selection' &&
            processingEvent.payload.action === 'select_day' && deterministicUiAction !== true) {
          if (error instanceof LLMServiceError && ['STALE_WORKFLOW', 'INVALID_WORKFLOW_OUTPUT'].includes(error.code)) {
            await controlPlane.recordRejectedEvent(accepted).catch(() => undefined);
          } else if (typeof controlPlane.recordInterpretationFailure === 'function') {
            await controlPlane.recordInterpretationFailure(accepted, error).catch(() => undefined);
          }
          throw error;
        }
        if (processingEvent.channel === 'website_ui' && processingEvent.eventType === 'ui_action' && processingEvent.payload.action === 'update_draft') {
          await controlPlane.recordInterpretationFailure(accepted, error);
          throw error;
        }
        semanticFailure = classifySemanticFailure(error) ?? {
          category: 'configuration_error',
          code: 'UNEXPECTED_SEMANTIC_FAILURE',
          retryable: false,
        };
        // Do not disguise configuration faults, programming errors or CORE
        // validation errors as a normal model failure. Those remain visible to
        // the caller/operator rather than falling through to legacy routing.
        if (semanticFailure.category === 'configuration_error' &&
            !isIndependentlyAuthorisedDeterministicCommit(processingEvent)) {
          if (typeof controlPlane.recordInterpretationFailure === 'function') {
            await controlPlane.recordInterpretationFailure(accepted, error).catch(() => undefined);
          }
          throw error;
        }
        // A valid, authenticated, revision-checked form/UI mutation remains a
        // CORE operation. The callback receives an explicit failure category,
        // never an untrusted partial model proposal.
        const log = semanticFailure.category === 'configuration_error' ? console.error : console.warn;
        log('canonical_semantic_interpretation_failed', {
          eventId: accepted.eventId, correlationId: accepted.correlationId,
          eventType: processingEvent.eventType, category: semanticFailure.category,
          code: semanticFailure.code, retryable: semanticFailure.retryable,
          ...(semanticFailure.retryAfterMs === undefined ? {} : { retryAfterMs: semanticFailure.retryAfterMs }),
        });
      }
      if (boundAction && semanticPlan) {
        const analysis = semanticPlan.analysis;
        const expectedCommand = boundAction.operation === 'details' ? 'details' : 'book';
        const entities = analysis?.entities as { selection?: unknown; resultId?: unknown } | undefined;
        if (analysis?.command !== expectedCommand || entities?.selection !== boundAction.position ||
            entities?.resultId !== boundAction.resultId) {
          await controlPlane.recordRejectedEvent(accepted).catch(() => undefined);
          throw new LLMServiceError('That result action no longer matches the current selection. Please use the latest results.',
            'STALE_WORKFLOW', false);
        }
      }
      if (boundPendingSwitch && semanticPlan) {
        const action = semanticPlan.decision.action;
        const matches = boundPendingSwitch.choice === 'confirm'
          ? action === 'switch_flow' && semanticPlan.decision.targetFlow !== boundPendingSwitch.workflow
          : !['switch_flow', 'execute_search', 'send_form', 'pause_flow'].includes(action);
        if (!matches) {
          await controlPlane.recordRejectedEvent(accepted).catch(() => undefined);
          throw new LLMServiceError('That confirmation did not match the current request. Please use the latest options.',
            'STALE_WORKFLOW', false);
        }
      }
      console.info('canonical_interaction_path', {
        correlationId: accepted.correlationId,
        channel: processingEvent.channel,
        eventType: processingEvent.eventType,
        inputMode: processingEvent.eventType === 'interactive' || processingEvent.eventType === 'ui_action' || processingEvent.eventType === 'ui_selection'
          ? 'structured' : processingEvent.eventType,
        llmInterpretationInvoked: !deterministicUiAction && !deterministicReminder && processingEvent.eventType !== 'audio',
        interpretationDeferredUntilTranscription: processingEvent.eventType === 'audio',
        presentationType: chooseInteractionPresentation({
          event: processingEvent,
          ui: semanticPlan?.ui,
          hasResultCards: Boolean(semanticPlan?.context?.activeSession?.verifiedResults?.items.length),
        }),
        redacted: true,
      });
      try {
        return await handle(processingEvent, semanticPlan, semanticFailure);
      } catch (error) {
        // Business handlers own their PostgreSQL transactions. If one fails,
        // release this receipt's claim so the same idempotent event can be
        // retried immediately. This is intentionally a no-op after an atomic
        // acceptance has committed: markOutcome only transitions a matching
        // live `received` claim, never an accepted event.
        logSafeBusinessHandlerFailure(accepted, error);
        if (typeof controlPlane.recordInterpretationFailure === 'function') {
          await controlPlane.recordInterpretationFailure(accepted, error).catch(() => undefined);
        }
        throw error;
      }
    };
    return options.alreadyLocked ? run() : withWorkflowLock(event.userId, run);
  }
}

function logSafeBusinessHandlerFailure(event: CanonicalConversationEvent, error: unknown): void {
  if (process.env.NODE_ENV === 'production') return;
  const value = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown; stack?: unknown; cause?: unknown } : undefined;
  const cause = value?.cause && typeof value.cause === 'object' ? value.cause as { code?: unknown } : undefined;
  const candidateCode = typeof value?.code === 'string' ? value.code : cause?.code;
  const code = typeof candidateCode === 'string' && /^[A-Z0-9_-]{1,80}$/.test(candidateCode) ? candidateCode : undefined;
  const stackFrames = typeof value?.stack === 'string'
    ? value.stack.split('\n').slice(1, 7).flatMap((frame) => {
      const match = frame.trim().match(/([^\\/()\s]+:\d+:\d+)\)?$/);
      return match ? [match[1]] : [];
    }).slice(0, 5)
    : [];
  console.error('canonical_business_handler_failed', {
    stage: 'authorized_business_handler',
    correlationId: event.correlationId,
    eventId: event.eventId,
    eventType: event.eventType,
    errorType: error instanceof Error ? error.constructor.name.slice(0, 80) : 'UnknownError',
    ...(code ? { code } : {}),
    stackFrames,
  });
}

/** A signed result-card identity represents one user action, even if a
 * provider redelivers it under a new message ID. Reusing the existing
 * canonical event idempotency key keeps retries recoverable and prevents a
 * second transition without adding another action ledger. */
function bindSignedUiActionIdempotency(event: CanonicalConversationEvent): CanonicalConversationEvent {
  if (event.channel !== 'whatsapp_meta' || event.eventType !== 'interactive') return event;
  const content = event.payload.content as { type?: string; selectedId?: unknown } | undefined;
  if (content?.type !== 'interactive' || typeof content.selectedId !== 'string' ||
      !content.selectedId.startsWith('yana1.')) return event;
  const idempotencyKey = createHash('sha256')
    .update(`yana-result-action.v1\0${event.userId}\0${content.selectedId}`).digest('hex');
  return validateCanonicalConversationEvent({ ...event, idempotencyKey });
}

let processor: CanonicalMessageProcessor | null = null;

export function getCanonicalMessageProcessor(): CanonicalMessageProcessor {
  return processor ??= new CanonicalMessageProcessor();
}
