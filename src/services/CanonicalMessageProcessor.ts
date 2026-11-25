import type { CanonicalConversationEvent } from '../types/core.js';
import { validateCanonicalConversationEvent } from '../orchestration/CanonicalConversationEvent.js';
import { getConversationControlPlane, type ConversationControlPlane } from '../orchestration/ConversationControlPlane.js';
import { withWorkflowLock } from './WorkflowLockService.js';
import type { OrchestrationResult } from '../orchestration/Orchestrator.js';
import { LLMServiceError } from './LLMService.js';

export type SemanticFailureCategory =
  | 'transient_provider_failure'
  | 'invalid_model_proposal'
  | 'configuration_error';

export interface SemanticInterpretationFailure {
  category: SemanticFailureCategory;
  code: string;
  retryable: boolean;
}

/** Only recognised model/provider failures may permit an independently
 * authorised deterministic action to continue. Configuration and programming
 * faults deliberately escape this boundary. */
function classifySemanticFailure(error: unknown): SemanticInterpretationFailure | undefined {
  if (!(error instanceof LLMServiceError)) return undefined;
  if (error.retryable || ['PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE', 'PROVIDER_RATE_LIMITED', 'CONTEXT_UNAVAILABLE', 'EMPTY_RESPONSE'].includes(error.code)) {
    return { category: 'transient_provider_failure', code: error.code, retryable: true };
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
    const event = validateCanonicalConversationEvent(input);
    const run = async (): Promise<T> => {
      const controlPlane = this.resolveControlPlane();
      const accepted = await controlPlane.acceptEvent(event);
      if (accepted.userId !== event.userId || accepted.idempotencyKey !== event.idempotencyKey) {
        throw new Error('Accepted event does not match the inbound interaction');
      }
      // Every normalized non-media event is semantically interpreted here.
      // Individual channels retain only authentication/normalization and
      // delivery responsibilities. Audio is deferred until its transcript is
      // available, avoiding an LLM call over an opaque provider reference.
      let semanticPlan: OrchestrationResult | undefined;
      let semanticFailure: SemanticInterpretationFailure | undefined;
      try {
        semanticPlan = await controlPlane.interpretCanonicalEvent(accepted);
      } catch (error) {
        semanticFailure = classifySemanticFailure(error) ?? {
          category: 'configuration_error',
          code: 'UNEXPECTED_SEMANTIC_FAILURE',
          retryable: false,
        };
        // Do not disguise configuration faults, programming errors or CORE
        // validation errors as a normal model failure. Those remain visible to
        // the caller/operator rather than falling through to legacy routing.
        if (semanticFailure.category === 'configuration_error' &&
            !isIndependentlyAuthorisedDeterministicCommit(accepted)) throw error;
        // A valid, authenticated, revision-checked form/UI mutation remains a
        // CORE operation. The callback receives an explicit failure category,
        // never an untrusted partial model proposal.
        const log = semanticFailure.category === 'configuration_error' ? console.error : console.warn;
        log('canonical_semantic_interpretation_failed', {
          eventId: accepted.eventId, correlationId: accepted.correlationId,
          eventType: accepted.eventType, category: semanticFailure.category,
          code: semanticFailure.code, retryable: semanticFailure.retryable,
        });
      }
      return handle(accepted, semanticPlan, semanticFailure);
    };
    return options.alreadyLocked ? run() : withWorkflowLock(event.userId, run);
  }
}

let processor: CanonicalMessageProcessor | null = null;

export function getCanonicalMessageProcessor(): CanonicalMessageProcessor {
  return processor ??= new CanonicalMessageProcessor();
}
