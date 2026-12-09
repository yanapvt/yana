import type {
  ConversationAnalysis,
  LLMInterpretation,
  OrchestrationContext,
  OrchestrationDecision,
  OrchestrationFlow,
  OrchestrationIntent,
  OrchestrationSessionSnapshot,
} from './Orchestrator.js';
import { env } from '../config/environment.js';
import { isDeepStrictEqual } from 'node:util';
import type { CanonicalConversationEvent } from '../types/core.js';
import { createHash } from 'node:crypto';
import { expectedFieldForConversation, explicitFieldsInPendingAnswer,
  fieldQuestionPurpose, isExplicitServiceRequest } from './ConversationAnalyzer.js';
import { isInformationalRequest, requestsExplicitFieldChange, supportedWorkflowFields } from './MutationAuthority.js';
import { canonicalField, missingFields as computeMissing, requiredFieldsForAction, validateCriteria, workflow, type WorkflowActionStage } from './WorkflowDefinitions.js';

export interface DecisionEngineInput {
  context: OrchestrationContext;
  analysis: ConversationAnalysis;
  interpretation?: LLMInterpretation;
}

export type StructuredEditorDecision =
  | { outcome: 'authorized'; proposal: Extract<NonNullable<LLMInterpretation['structuredOperation']>, { action: 'update_draft' }> }
  | { outcome: 'rejected' | 'clarification' | 'invalid'; reason: string };

export type StructuredMutationDecision =
  | { outcome: 'authorized'; proposal: NonNullable<LLMInterpretation['structuredOperation']> }
  | { outcome: 'rejected' | 'clarification' | 'invalid'; reason: string };

export type WorkflowMutationClaim = {
  userId: string;
  workflow: Exclude<OrchestrationFlow, 'none' | 'profile'>;
  operation: 'pause' | 'resume' | 'create' | 'update';
  workflowId: string | null;
  expectedRevision: number | null;
  expectedLifecycleStatus: 'active' | 'paused' | 'absent';
};
export type WorkflowMutationPermit = object;
const lifecyclePermits = new WeakMap<object, WorkflowMutationClaim>();
const issuedClaims = new WeakMap<object, Set<string>>();
type MutationDecisionScope = { userId: string; workflows: Array<{ flow: string; id?: string; revision?: number;
  lifecycleStatus?: 'active' | 'paused' }> };

/** Service-side enforcement for a one-use capability issued only from an
 * authorized DecisionEngine result. */
export function consumeWorkflowMutationPermit(permit: WorkflowMutationPermit | undefined,
  expected: WorkflowMutationClaim): void {
  const claim = permit && lifecyclePermits.get(permit);
  if (!claim || !isDeepStrictEqual(claim, expected)) throw new Error('CORE workflow mutation authorization is missing, stale, or out of scope.');
  lifecyclePermits.delete(permit!);
}

export class DecisionEngine {
  private readonly authorizedMutationDecisions = new WeakMap<object, MutationDecisionScope>();

  /** A workflow service receives only the exact one-use claim needed for its
   * transaction write. Decision objects not issued by this engine are rejected. */
  issueWorkflowMutationPermit(decision: StructuredMutationDecision | StructuredEditorDecision, claim: WorkflowMutationClaim): WorkflowMutationPermit {
    const scope = this.authorizedMutationDecisions.get(decision);
    if (decision.outcome !== 'authorized' || !scope)
      throw new Error('CORE did not authorize this workflow mutation.');
    if (claim.userId !== scope.userId) throw new Error('CORE workflow authorization belongs to another user.');
    const claimKey = JSON.stringify(claim);
    const alreadyIssued = issuedClaims.get(decision) ?? new Set<string>();
    if (alreadyIssued.has(claimKey)) throw new Error('CORE workflow mutation grant has already been issued for this operation.');
    const proposal = decision.proposal;
    if (proposal.action === 'workflow_transition') {
      const source = proposal.source;
      const target = proposal.target;
      const ref = (value: { workflow: string; id: string | null; expectedRevision: number | null; expectedLifecycleStatus: string } | null) =>
        value && value.workflow === claim.workflow && value.id === claim.workflowId &&
        value.expectedRevision === claim.expectedRevision && value.expectedLifecycleStatus === claim.expectedLifecycleStatus;
      const transitionAllowed =
        proposal.operation === 'pause' && claim.operation === 'pause' && ref(source) ||
        proposal.operation === 'resume' && claim.operation === 'resume' && ref(target) ||
        proposal.operation === 'resume' && claim.operation === 'pause' && ref(source) ||
        proposal.operation === 'create' && claim.operation === 'create' && ref(target) ||
        proposal.operation === 'switch' && (claim.operation === 'pause' && ref(source) ||
          (claim.operation === 'create' || claim.operation === 'resume') && ref(target)) ||
        // A switch/resume can atomically pause other currently active tasks as
        // part of the same CORE-authorized lifecycle operation. Each pause is
        // still restricted to an exact active identity/revision in the
        // decision's snapshot; a paused or newly introduced task is excluded.
        ['switch', 'resume'].includes(proposal.operation) && claim.operation === 'pause' &&
          claim.expectedLifecycleStatus === 'active' && scope.workflows.some(item =>
            item.flow === claim.workflow && item.id === claim.workflowId && item.revision === claim.expectedRevision &&
            (item.lifecycleStatus ?? 'active') === 'active') ||
        proposal.operation === 'update' && claim.operation === 'update' && ref(target) ||
        proposal.operation === 'resume' && claim.operation === 'update' && target?.workflow === claim.workflow &&
          target.id === claim.workflowId && target.expectedRevision !== null && claim.expectedRevision === target.expectedRevision + 1 &&
          claim.expectedLifecycleStatus === 'active' ||
        proposal.operation === 'resume' && claim.operation === 'update' && target?.workflow === claim.workflow &&
          target.id === claim.workflowId && target.expectedRevision === claim.expectedRevision &&
          claim.expectedLifecycleStatus === 'paused';
      if (!transitionAllowed) throw new Error('CORE workflow authorization does not cover this operation.');
    } else if (proposal.action === 'submit_form') {
      const formFlow = proposal.formType.replace(/_booking$/, '') as Exclude<OrchestrationFlow, 'none' | 'profile'>;
      const formTargetMatches = claim.workflow === formFlow;
      const scopedFormTarget = scope.workflows.find(item => item.flow === formFlow);
      // Form URLs represent an absent workflow at revision 0, while the
      // lifecycle mutation claim represents absence as (workflowId: null,
      // expectedRevision: null). Normalize only that exact absent-state pair
      // so the proposal can authorize creation without weakening revision
      // checks for an existing workflow.
      const proposalExpectedRevision = claim.workflowId === null && claim.expectedLifecycleStatus === 'absent'
        ? 0 : claim.expectedRevision;
      const formCreate = claim.operation === 'create' && formTargetMatches &&
        proposal.workflowId === claim.workflowId && proposal.expectedRevision === proposalExpectedRevision;
      const formTargetScoped = claim.workflowId === null
        ? !scopedFormTarget && claim.expectedLifecycleStatus === 'absent'
        : Boolean(scopedFormTarget && scopedFormTarget.id === claim.workflowId &&
          scopedFormTarget.revision === claim.expectedRevision &&
          (scopedFormTarget.lifecycleStatus ?? 'active') === claim.expectedLifecycleStatus);
      const relatedPause = claim.operation === 'pause' && claim.expectedLifecycleStatus === 'active' &&
        scope.workflows.some(item => item.flow === claim.workflow && item.id === claim.workflowId &&
          item.revision === claim.expectedRevision && (item.lifecycleStatus ?? 'active') === 'active');
      if (!(formCreate && formTargetScoped) && !relatedPause) throw new Error('CORE form authorization does not cover this lifecycle operation.');
    } else if (proposal.action === 'update_draft') {
      if (claim.operation !== 'update' || claim.workflow !== proposal.workflow || claim.workflowId !== proposal.workflowId ||
          claim.expectedRevision !== proposal.expectedRevision || claim.expectedLifecycleStatus !== 'active')
        throw new Error('CORE editor authorization does not cover this workflow update.');
    } else throw new Error('CORE decision is not a workflow mutation authorization.');
    const permit = Object.freeze({});
    lifecyclePermits.set(permit, { ...claim });
    alreadyIssued.add(claimKey);
    issuedClaims.set(decision, alreadyIssued);
    return permit;
  }

  private authorizeMutation<T extends StructuredMutationDecision | StructuredEditorDecision>(decision: T,
    context: OrchestrationContext, actorUserId = context.userId): T {
    if (decision.outcome === 'authorized') this.authorizedMutationDecisions.set(decision, {
      userId: actorUserId,
      workflows: [context.activeSession, ...(context.pausedSessions ?? [])]
        .filter((item): item is OrchestrationSessionSnapshot => Boolean(item))
        .map(item => ({ flow: item.flow, id: item.id, revision: item.revision, lifecycleStatus: item.lifecycleStatus })),
    });
    return decision;
  }
  /** Issues a one-use CORE grant for a grounded criteria-only update. */
  decideWorkflowCriteriaUpdate(result: { context: OrchestrationContext; analysis: ConversationAnalysis; interpretation?: LLMInterpretation;
    decision: OrchestrationDecision }): StructuredMutationDecision {
    const model = result.interpretation;
    const active = result.context.activeSession;
    if (!model || !active || active.flow === 'none' || active.flow === 'profile' || !active.id || active.revision === undefined ||
        result.decision.action !== 'continue_flow' ||
        result.decision.targetFlow !== active.flow || !Number.isFinite(model.confidence)) {
      return { outcome: 'rejected', reason: 'A criteria update must target the current workflow.' };
    }
    if (model.clarificationRequired) {
      return { outcome: 'clarification', reason: model.question ?? 'Please clarify the requested change.' };
    }
    const reconciledPendingAnswer = Boolean(result.context.pendingQuestion &&
      result.analysis.role === 'answer_to_current_question');
    const pendingAnswerOnly = reconciledPendingAnswer && model.proposedAction?.name === 'search' &&
      !/\b(?:show|search|find|list|options|recommend|book|reserve)\b/i.test(result.context.message.text);
    if (model.confidence < env.llm.confidenceThreshold ||
        (model.proposedAction && model.proposedAction.name !== 'none' && !pendingAnswerOnly) ||
        (model.taskTransition && !['none', 'continue'].includes(model.taskTransition))) {
      return { outcome: 'rejected', reason: 'The criteria update conflicts with the validated action.' };
    }
    const expectedIntent: Record<string, OrchestrationIntent> = {
      hotel: 'hotel_search', restaurant: 'restaurant_search', excursion: 'excursion_search',
      logistics: 'logistics_request', itinerary: 'itinerary_plan',
    };
    if (result.decision.intent !== expectedIntent[active.flow] ||
        (model.intent !== expectedIntent[active.flow] && !reconciledPendingAnswer)) {
      return { outcome: 'rejected', reason: 'The update intent does not match the active workflow.' };
    }
    try {
      const rawRequested = result.decision.sessionPatch?.collectedFields ?? {
        ...active.collectedFields, ...result.decision.entities,
      };
      const requested = validateCriteria(active.flow, rawRequested);
      if (!isDeepStrictEqual(requested, rawRequested)) return { outcome: 'invalid', reason: 'The proposed criteria are invalid.' };
      const changed = Object.fromEntries(Object.entries(requested).filter(([field, value]) =>
        JSON.stringify(active.collectedFields[field]) !== JSON.stringify(value)));
      const grounded = supportedWorkflowFields(active.flow, changed, result.context.message.text, {
        existingFields: active.collectedFields,
        pendingField: expectedFieldForConversation(active.flow, result.context.pendingQuestion?.expectedAnswerType) ??
          active.awaitedField,
        confirmedLocation: active.pendingDecisions?.locationConfirmation,
      });
      if (!Object.keys(changed).length || Object.keys(grounded).length !== Object.keys(changed).length) {
        return { outcome: 'rejected', reason: 'The update fields are not grounded in the current turn.' };
      }
      const snapshot = { workflow: active.flow, id: active.id ?? '', expectedRevision: active.revision ?? 0,
        expectedLifecycleStatus: (active.lifecycleStatus ?? 'active') as 'active' | 'paused' };
      const proposal = { action: 'workflow_transition' as const, operation: 'update' as const,
        intent: model.intent, source: snapshot, target: snapshot, criteria: requested,
        ...(model.destinationUpdate ? { destinationUpdate: model.destinationUpdate } : {}) };
      return this.authorizeMutation({ outcome: 'authorized', proposal }, result.context);
    } catch {
      return { outcome: 'invalid', reason: 'The requested criteria are invalid.' };
    }
  }

  decideWorkflowLifecycle(result: { context: OrchestrationContext; interpretation?: LLMInterpretation;
    decision: OrchestrationDecision }): StructuredMutationDecision {
    const model = result.interpretation;
    if (!model || !Number.isFinite(model.confidence)) return { outcome: 'invalid', reason: 'A valid lifecycle proposal is required.' };
    if (model.clarificationRequired || result.decision.action === 'ask_clarifying_question') {
      return { outcome: 'clarification', reason: model.question ?? 'Please clarify the workflow change.' };
    }
    const proposal = model.structuredOperation;
    if (!proposal || proposal.action !== 'workflow_transition') return { outcome: 'invalid', reason: 'The lifecycle operation was not proposed.' };
    const active = result.context.activeSession;
    const sessions = [active, ...(result.context.pausedSessions ?? [])].filter((item): item is NonNullable<typeof item> => Boolean(item));
    const targetFlow = result.decision.targetFlow;
    const target = sessions.find(item => item.flow === targetFlow);
    const snapshot = (item: NonNullable<typeof active>) => ({ workflow: item.flow as 'hotel' | 'restaurant' | 'excursion' | 'logistics' | 'itinerary',
      id: item.id ?? '', expectedRevision: item.revision ?? 0,
      expectedLifecycleStatus: (item.lifecycleStatus ?? 'active') as 'active' | 'paused' });
    const operation = result.decision.action === 'pause_flow' ? 'pause'
      : result.decision.action === 'switch_flow' && result.decision.transitionMode === 'resume' ? 'resume'
      : result.decision.action === 'switch_flow' ? (active ? 'switch' : 'create')
      : result.decision.action === 'continue_flow' && active && targetFlow === active.flow &&
        Object.keys(result.decision.entities).length > 0 ? 'update'
      : result.decision.action === 'continue_flow' && !active && targetFlow !== 'none' && targetFlow !== 'profile' ? 'create'
      : undefined;
    if (operation === 'pause' && !pauseIntentMatches(result.context.message.text, result.context.pendingQuestion?.text)) {
      return { outcome: 'rejected', reason: 'The current turn does not authorize pausing the active request.' };
    }
    if (!operation || proposal.operation !== operation || proposal.intent !== model.intent ||
        result.decision.intent !== model.intent || model.confidence < env.llm.confidenceThreshold ||
        model.taskTransition !== ({ create: 'continue', switch: 'switch', pause: 'pause', resume: 'resume', update: 'continue' } as const)[operation] &&
          !(operation === 'create' && model.taskTransition === 'none')) {
      return { outcome: 'rejected', reason: 'The lifecycle proposal conflicts with the validated conversation decision.' };
    }
    const expectedSource = operation === 'create' ? null : active ? snapshot(active) : null;
    const expectedTarget = operation === 'pause' ? null : targetFlow === 'none' || targetFlow === 'profile' ? null : target
      ? { ...snapshot(target), expectedLifecycleStatus: (target.lifecycleStatus ?? 'active') as 'active' | 'paused' }
      : { workflow: targetFlow, id: null, expectedRevision: null, expectedLifecycleStatus: 'absent' as const };
    const expectedCriteria = operation === 'pause' ? {} : operation === 'resume'
      ? validateCriteria(targetFlow, result.decision.entities, false)
      : validateCriteria(targetFlow, result.decision.sessionPatch?.collectedFields ?? result.decision.entities, false);
    const scopeMismatches = [
      ...(!isDeepStrictEqual(proposal.source, expectedSource) ? ['source'] : []),
      ...(!isDeepStrictEqual(proposal.target, expectedTarget) ? ['target'] : []),
      ...(!isDeepStrictEqual(proposal.criteria, expectedCriteria) ? ['criteria'] : []),
      ...(!isDeepStrictEqual(proposal.destinationUpdate, model.destinationUpdate) ? ['destination'] : []),
      ...(targetFlow === 'none' || targetFlow === 'profile' ? ['target_flow'] : []),
    ];
    if (scopeMismatches.length || (operation === 'create' && active) || (operation === 'switch' && !active) ||
        (operation === 'resume' && (!target || target.id !== result.decision.sessionPatch?.id ||
          target.revision !== result.decision.sessionPatch?.revision)) ||
        (operation === 'update' && (!active || active.flow !== targetFlow || !result.decision.sessionPatch ||
          result.decision.sessionPatch.id !== active.id || result.decision.sessionPatch.revision !== active.revision ||
          (model.proposedAction && model.proposedAction.name !== 'none'))) ||
        (operation === 'pause' && (!active || targetFlow !== active.flow || Object.keys(proposal.criteria).length))) {
      return { outcome: 'rejected', reason: scopeMismatches.length
        ? `The lifecycle proposal does not match its validated ${scopeMismatches.join(', ')} scope.`
        : 'The lifecycle proposal does not match the current workflow identities, revisions, or criteria.' };
    }
    try {
      const checked = operation === 'pause' ? {} : validateCriteria(targetFlow, proposal.criteria);
      if (!isDeepStrictEqual(checked, proposal.criteria)) return { outcome: 'invalid', reason: 'The lifecycle criteria are invalid.' };
    } catch { return { outcome: 'invalid', reason: 'The lifecycle criteria are invalid.' }; }
    return this.authorizeMutation({ outcome: 'authorized', proposal }, result.context);
  }

  /** CORE authorization for the explicit reset command. Reset pauses and keeps
   * the active request; it never deletes saved workflow data. */
  decideResetPause(input: { context: OrchestrationContext; analysis: ConversationAnalysis },
    sourceCandidate: OrchestrationSessionSnapshot = input.context.activeSession!): StructuredMutationDecision {
    const active = sourceCandidate;
    const persistedSource = [input.context.activeSession, ...(input.context.pausedSessions ?? [])]
      .find((item) => item?.id === active?.id && item?.flow === active?.flow);
    if (input.analysis.command !== 'reset' || !/^(?:reset|restart|start over|start again)$/i.test(input.context.message.text.trim()) ||
        !active?.id || active.revision === undefined || active.flow === 'none' || active.flow === 'profile' ||
        active.lifecycleStatus === 'paused' || !persistedSource || persistedSource.revision !== active.revision ||
        persistedSource.lifecycleStatus === 'paused') {
      return { outcome: 'rejected', reason: 'The reset does not identify an active request to pause.' };
    }
    const intent: Record<Exclude<OrchestrationFlow, 'none' | 'profile'>, OrchestrationIntent> = {
      hotel: 'hotel_search', restaurant: 'restaurant_search', excursion: 'excursion_search',
      logistics: 'logistics_request', itinerary: 'itinerary_plan',
    };
    const source = { workflow: active.flow, id: active.id, expectedRevision: active.revision,
      expectedLifecycleStatus: 'active' as const };
    return this.authorizeMutation({ outcome: 'authorized', proposal: {
      action: 'workflow_transition', operation: 'pause', intent: intent[active.flow],
      source, target: null, criteria: {},
    } }, input.context);
  }

  decideStructuredEditor(event: CanonicalConversationEvent, result: { context: OrchestrationContext;
    interpretation?: LLMInterpretation; decision: OrchestrationDecision }): StructuredEditorDecision {
    const model = result.interpretation;
    if (!model || !result.decision || !Number.isFinite(model.confidence) ||
        result.context.userId && result.context.userId !== event.userId) return { outcome: 'invalid', reason: 'A valid semantic proposal is required.' };
    if (model.clarificationRequired || result.decision.action === 'ask_clarifying_question') return { outcome: 'clarification', reason: 'Please clarify the requested change.' };
    const proposal = model.structuredOperation;
    if (!proposal) return { outcome: 'invalid', reason: 'The structured operation was not proposed.' };
    const intent = { hotel: 'hotel_search', restaurant: 'restaurant_search', excursion: 'excursion_search', logistics: 'logistics_request' } as const;
    if (event.channel !== 'website_ui' || event.eventType !== 'ui_action' || event.payload.action !== 'update_draft' ||
        proposal.action !== 'update_draft' || !Object.hasOwn(intent, proposal.workflow) || model.intent !== intent[proposal.workflow]) return { outcome: 'rejected', reason: 'The proposed operation or intent does not match.' };
    if (!['continue_flow', 'answer_general_question'].includes(result.decision.action) || result.decision.targetFlow !== proposal.workflow) return { outcome: 'rejected', reason: `The conversational decision conflicts with this workflow (${result.decision.action}, ${result.decision.targetFlow}).` };
    if (model.confidence < env.llm.confidenceThreshold || (model.proposedAction && model.proposedAction.name !== 'none')) return { outcome: 'rejected', reason: 'The proposal is uncertain or requests another action.' };
    if (workflow(proposal.workflow)?.schema !== event.payload.schemaId || proposal.workflowId !== event.workflowId ||
        proposal.expectedRevision !== event.expectedStateVersion || event.stateVersion !== event.expectedStateVersion ||
        !isDeepStrictEqual(proposal.fields, event.payload.fields)) return { outcome: 'rejected', reason: 'The proposal does not match the current editor action.' };
    const task = [result.context.activeSession, ...(result.context.pausedSessions ?? [])]
      .find(item => item?.id === proposal.workflowId);
    if (!task || task.flow !== proposal.workflow || task.revision !== proposal.expectedRevision) return { outcome: 'rejected', reason: 'The workflow has changed.' };
    try {
      const fields = validateCriteria(proposal.workflow, proposal.fields);
      if (!Object.keys(fields).length || !isDeepStrictEqual(fields, proposal.fields)) return { outcome: 'invalid', reason: 'The proposed fields are invalid.' };
    } catch { return { outcome: 'invalid', reason: 'The proposed fields are invalid.' }; }
    return this.authorizeMutation({ outcome: 'authorized', proposal }, result.context, event.userId);
  }

  decideStructuredForm(event: CanonicalConversationEvent, result: { context: OrchestrationContext;
    interpretation?: LLMInterpretation; decision: OrchestrationDecision }): StructuredMutationDecision {
    const model = result.interpretation;
    if (!model || !result.decision || !Number.isFinite(model.confidence) ||
        result.context.userId && result.context.userId !== event.userId) return { outcome: 'invalid', reason: 'A valid semantic proposal is required.' };
    if (model.clarificationRequired || result.decision.action === 'ask_clarifying_question') return { outcome: 'clarification', reason: model.question ?? 'Please clarify the submitted form.' };
    const proposal = model.structuredOperation;
    if (!proposal || proposal.action !== 'submit_form') return { outcome: 'invalid', reason: 'The form operation was not proposed.' };
    const metaRestaurantReply = event.channel === 'whatsapp_meta' && event.eventType === 'interactive' &&
      event.metadata.interactionType === 'flow_reply';
    const formType = metaRestaurantReply ? 'restaurant' : event.payload.formType;
    const fields = metaRestaurantReply
      ? (event.payload.content as { responseData?: Record<string, unknown> }).responseData
      : event.payload.fields as Record<string, unknown> | undefined;
    if (!(event.channel === 'website_form' && event.eventType === 'form_submission' || metaRestaurantReply) ||
        proposal.formType !== formType || proposal.workflowId !== event.workflowId ||
        proposal.expectedRevision !== event.expectedStateVersion ||
        !fields || proposal.payloadDigest !== createHash('sha256').update(JSON.stringify(fields)).digest('hex')) {
      return { outcome: 'rejected', reason: 'The proposal does not match this form submission.' };
    }
    const allowedDecision = proposal.formType === 'profile'
      ? result.decision.action === 'send_form'
      : ['continue_flow', 'answer_general_question', 'send_form'].includes(result.decision.action);
    if (model.confidence < env.llm.confidenceThreshold || (model.proposedAction && model.proposedAction.name !== 'none') ||
        !allowedDecision) {
      return { outcome: 'rejected', reason: 'The form proposal conflicts with the validated conversation decision.' };
    }
    const expectedIntent: Record<string, OrchestrationIntent> = {
      profile: 'profile_update', hotel: 'hotel_search', restaurant: 'restaurant_search', excursion: 'excursion_search',
      logistics: 'logistics_request', itinerary: 'itinerary_plan', excursion_booking: 'excursion_search', logistics_booking: 'logistics_request',
    };
    if (model.intent !== expectedIntent[proposal.formType]) return { outcome: 'rejected', reason: 'The form intent does not match its operation.' };
    if (proposal.formType !== 'profile') {
      const task = [result.context.activeSession, ...(result.context.pausedSessions ?? [])]
        .find(item => item?.flow === (proposal.formType.replace(/_booking$/, '') as OrchestrationFlow));
      if (proposal.workflowId !== null && (!task || task.id !== proposal.workflowId || task.revision !== proposal.expectedRevision)) {
        return { outcome: 'rejected', reason: 'The target workflow changed.' };
      }
    }
    return this.authorizeMutation({ outcome: 'authorized', proposal }, result.context, event.userId);
  }

  decideItineraryEdit(event: CanonicalConversationEvent, result: { context: OrchestrationContext;
    interpretation?: LLMInterpretation; decision: OrchestrationDecision }): StructuredMutationDecision {
    const model = result.interpretation;
    if (!model || !Number.isFinite(model.confidence)) return { outcome: 'invalid', reason: 'A valid semantic proposal is required.' };
    if (model.clarificationRequired || result.decision.action === 'ask_clarifying_question') return { outcome: 'clarification', reason: model.question ?? 'Please clarify the itinerary change.' };
    const proposal = model.structuredOperation;
    const command = event.payload.command;
    const task = [result.context.activeSession, ...(result.context.pausedSessions ?? [])].find(item => item?.flow === 'itinerary');
    if (!proposal || proposal.action !== 'edit_itinerary' || event.channel !== 'website_ui' || event.eventType !== 'ui_action' ||
        event.payload.action !== 'edit_itinerary' || proposal.workflowId !== event.workflowId ||
        proposal.expectedRevision !== event.expectedStateVersion || !isDeepStrictEqual(proposal.command, command) ||
        !task || task.id !== proposal.workflowId || task.revision !== proposal.expectedRevision) {
      return { outcome: 'rejected', reason: 'The proposal does not match the current itinerary operation.' };
    }
    if (model.intent !== 'itinerary_plan' || model.confidence < env.llm.confidenceThreshold ||
        (model.proposedAction && model.proposedAction.name !== 'none') ||
        !['continue_flow', 'answer_general_question', 'require_profile'].includes(result.decision.action)) {
      return { outcome: 'rejected', reason: 'The itinerary proposal conflicts with the validated conversation decision.' };
    }
    return { outcome: 'authorized', proposal };
  }

  decide(input: DecisionEngineInput): OrchestrationDecision {
    const model = input.interpretation;
    // A recognized reset is a CORE command. Do not let an optional model hint
    // (for example taskTransition=pause on the word "reset") replace it with
    // a different lifecycle operation.
    if (input.analysis.role === 'command' && input.analysis.command === 'reset') {
      return { action: 'handle_command', intent: 'command',
        targetFlow: input.context.activeSession?.flow ?? 'none', confidence: 1,
        entities: {}, missingFields: [], reason: 'Handle deterministic command: reset.' };
    }
    if (input.context.conversationTopic === 'explore' && input.context.pendingQuestion &&
        !input.context.pendingQuestion.workflowId && input.analysis.role === 'answer_to_current_question' &&
        model && model.confidence >= env.llm.confidenceThreshold && !model.clarificationRequired &&
        (!model.proposedAction || model.proposedAction.name === 'none') &&
        (!model.taskTransition || ['none', 'continue'].includes(model.taskTransition))) {
      return { action: 'answer_general_question', intent: 'general_inquiry',
        targetFlow: input.context.activeSession?.flow ?? 'none', confidence: model.confidence,
        entities: {}, missingFields: input.context.activeSession?.missingFields ?? [],
        reason: 'Resolve the answer to the active exploration question without changing a workflow.' };
    }
    if (model && !input.context.profileComplete && requiresProfile(model.intent)) {
      return { action: 'require_profile', intent: model.intent, targetFlow: 'profile', confidence: model.confidence,
        entities: {}, missingFields: [], reason: 'Profile-first gate required before interpreting workflow proposals.' };
    }
    // A vertical suggestion for an informational follow-up is not a workflow
    // switch. Apply this before response-question ownership checks, which
    // otherwise turn a useful Explore answer into a cross-service confirmation.
    if (input.context.activeSession && model?.responseText?.trim() &&
        isInformationalRequest(input.context.message.text) &&
        !hasExplicitBookingRequest(input.context.message.text) &&
        !model.clarificationRequired && model.confidence >= env.llm.confidenceThreshold &&
        model.taskTransition !== 'pause' &&
        (!model.proposedAction || ['none', 'search'].includes(model.proposedAction.name))) {
      return { action: 'answer_general_question', intent: 'general_inquiry',
        targetFlow: input.context.activeSession.flow, confidence: model.confidence,
        entities: {}, missingFields: input.context.activeSession.missingFields,
        reason: 'Answer the informational follow-up while preserving the active workflow.' };
    }
    // Named resume is not a fresh service switch. Require an agreeing semantic
    // interpretation and an explicit restoration cue, then bind the saved
    // workflow before location transfer or pending-field reconciliation.
    const resumeFlow = model ? resolveTargetFlow(model.intent) : 'none';
    const resumeCue = /\b(?:resume|continue|return to|go back to|get back to)\b/i.test(input.context.message.text);
    const pausedSessions = input.context.pausedSessions ?? [];
    const matchingPaused = pausedSessions.filter(session => session.flow === resumeFlow);
    const unambiguousPausedResume = !input.context.activeSession && pausedSessions.length === 1 && matchingPaused.length === 1;
    if (model && resumeCue && !isInformationalRequest(input.context.message.text) &&
        !model.clarificationRequired && model.confidence >= env.llm.confidenceThreshold &&
        resumeFlow !== 'none' && resumeFlow !== 'profile' &&
        (new RegExp(resumeFlow === 'excursion' ? '\\b(?:excursions?|activities)\\b' : resumeFlow === 'logistics' ? '\\b(?:transport|logistics)\\b' : `\\b${resumeFlow}s?\\b`, 'i').test(input.context.message.text) ||
          model.taskTransition === 'resume' && (input.context.activeSession?.flow === resumeFlow || unambiguousPausedResume))) {
      const saved = [input.context.activeSession, ...(input.context.pausedSessions ?? [])]
        .find(session => session?.flow === resumeFlow);
      if (!saved) return { action:'ask_clarifying_question', intent:model.intent, targetFlow:resumeFlow,
        confidence:model.confidence, entities:{}, missingFields:[], reason:'No saved workflow is available to resume.' };
      const entities = validateCriteria(resumeFlow, supportedWorkflowFields(resumeFlow, model.entities,
        input.context.message.text, {existingFields:saved.collectedFields,restoringWorkflow:true}), false);
      return {action:'switch_flow', transitionMode:'resume', intent:model.intent,targetFlow:resumeFlow,
        confidence:model.confidence,entities,missingFields:saved.missingFields,
        sessionPatch:{...saved,collectedFields:{...saved.collectedFields,...entities}},
        reason:'Resume the explicitly selected authoritative workflow without executing a provider.'};
    }
    if (input.context.pendingQuestion && input.analysis.role !== 'answer_to_current_question') {
      const current = input.context.activeSession;
      const persistedSwitch = input.context.pendingQuestion?.proposedTransition;
      const shortSwitchConfirmation = input.context.pendingQuestion?.expectedAnswerType === 'service' &&
        /^(?:yes|yeah|yep|sure|okay|ok|please do|go ahead|switch(?: to the new one)?)[.! ]*$/i
          .test(input.context.message.text.trim());
      const matchesPersistedSwitch = !shortSwitchConfirmation ||
        Boolean(persistedSwitch && model?.structuredOperation?.action === 'workflow_transition' &&
          isDeepStrictEqual(model.structuredOperation, persistedSwitch));
      // A confirmation to a pending service-switch question is not an answer
      // to the old workflow's field. Let a complete, high-confidence switch
      // proposal continue to the ordinary switch decision and CORE lifecycle
      // authorization below. The proposal itself still grants no authority.
      const confirmedStructuredSwitch = Boolean(current && model?.taskTransition === 'switch' &&
        !model.clarificationRequired && model.confidence >= env.llm.confidenceThreshold &&
        resolveTargetFlow(model.intent) !== 'none' && resolveTargetFlow(model.intent) !== current.flow &&
        matchesPersistedSwitch &&
        model.structuredOperation?.action === 'workflow_transition' &&
        model.structuredOperation.operation === 'switch');
      if (shortSwitchConfirmation && !matchesPersistedSwitch) {
        return { action: 'ask_clarifying_question', intent: input.analysis.intent,
          targetFlow: current?.flow ?? input.analysis.targetFlow, confidence: input.analysis.confidence,
          entities: {}, missingFields: current?.missingFields ?? [],
          reason: 'The pending switch confirmation no longer matches the current request.' };
      }
      if (current && model?.role === 'change_existing_criteria' &&
          (!input.analysis.pendingAnswerMismatch || requestsExplicitFieldChange(input.context.message.text)) &&
          resolveTargetFlow(model.intent) === current.flow &&
          !model.clarificationRequired && model.confidence >= env.llm.confidenceThreshold &&
          model.taskTransition !== 'switch' && model.taskTransition !== 'pause' &&
          (!model.proposedAction || model.proposedAction.name === 'none')) {
        const candidates = supportedWorkflowFields(current.flow, model.entities, input.context.message.text,
          { existingFields: current.collectedFields,
            pendingField: expectedFieldForConversation(current.flow, input.context.pendingQuestion?.expectedAnswerType) ??
              current.awaitedField,
            confirmedLocation: current.pendingDecisions?.locationConfirmation });
        const pendingField = expectedFieldForConversation(current.flow,
          input.context.pendingQuestion?.expectedAnswerType) ?? current.awaitedField;
        const corrections = Object.fromEntries(Object.entries(candidates).filter(([field, value]) =>
          JSON.stringify(current.collectedFields[field]) !== JSON.stringify(value) &&
          (current.collectedFields[field] !== undefined || field === pendingField)));
        if (Object.keys(corrections).length) {
          const sessionPatch = buildPatchedSession(current, current.flow, corrections,
            current.requiredFields);
          return { action: 'continue_flow', intent: model.intent, targetFlow: current.flow,
            confidence: model.confidence, entities: corrections,
            missingFields: sessionPatch?.missingFields ?? [], sessionPatch,
            reason: 'Persist the corrected fields without running a new action.' };
        }
      }
      // A short informational detour can look like a malformed answer to the
      // pending field. Let a validated conversational reply answer it without
      // consuming the question or changing the saved workflow.
      if (input.analysis.pendingAnswerMismatch && model?.intent === 'general_inquiry' &&
          model.role === 'question_or_faq' && model.responseText?.trim() &&
          !model.clarificationRequired && model.confidence >= env.llm.confidenceThreshold &&
          model.taskTransition !== 'switch' && model.taskTransition !== 'pause' &&
          (!model.proposedAction || model.proposedAction.name === 'none') &&
          isInformationalRequest(input.context.message.text)) {
        return { action: 'answer_general_question', intent: 'general_inquiry',
          targetFlow: current?.flow ?? 'none', confidence: model.confidence,
          entities: {}, missingFields: current?.missingFields ?? [],
          reason: 'Answer the informational detour while retaining the pending question.' };
      }
      if (input.analysis.pendingAnswerMismatch && !confirmedStructuredSwitch) {
        return { action: 'ask_clarifying_question', intent: input.analysis.intent,
          targetFlow: input.analysis.targetFlow, confidence: input.analysis.confidence,
          entities: {}, missingFields: input.context.activeSession?.missingFields ?? [],
          reason: 'The reply does not match the pending answer type.' };
      }
    }
    if (model?.taskTransition === 'pause' && input.context.activeSession &&
        pauseIntentMatches(input.context.message.text, input.context.pendingQuestion?.text) &&
        !model.clarificationRequired && model.confidence >= env.llm.confidenceThreshold) {
      return {
        action: 'pause_flow', intent: model.intent, targetFlow: input.context.activeSession.flow,
        confidence: model.confidence, entities: {}, missingFields: input.context.activeSession.missingFields,
        reason: 'Validated model interpretation requested pausing the active workflow.',
      };
    }
    const continuationFlow = input.analysis.role === 'answer_to_current_question'
      ? input.analysis.targetFlow : 'none';
    const continuationField = expectedFieldForConversation(continuationFlow,
      input.context.pendingQuestion?.expectedAnswerType);
    const continuationValue = continuationField && input.analysis.entities[continuationField];
    if (!input.context.activeSession && continuationFlow !== 'none' && continuationField &&
        continuationValue !== undefined &&
        !model?.clarificationRequired) {
      const entities = validateCriteria(continuationFlow, {
        ...explicitAdditionalFields(input.context.message.text, continuationField),
        [continuationField]: continuationValue,
      }, false);
      const sessionPatch = buildPatchedSession(undefined, continuationFlow, entities,
        requiredFieldsForAction(continuationFlow, 'discovery'));
      return { action: 'continue_flow', intent: input.analysis.intent, targetFlow: continuationFlow,
        confidence: input.analysis.confidence, entities,
        missingFields: sessionPatch?.missingFields ?? [], sessionPatch,
        reason: 'Save a location answer before starting discovery.' };
    }
    const proposedQuestion = fieldQuestionPurpose(model?.responseText, model?.followUpQuestion);
    const proposedSwitchClarification = Boolean(input.context.activeSession && model?.taskTransition === 'switch' &&
      model.confidence >= env.llm.confidenceThreshold && !isInformationalRequest(input.context.message.text) &&
      resolveTargetFlow(model.intent) !== 'none' && resolveTargetFlow(model.intent) !== input.context.activeSession.flow);
    if (proposedQuestion?.ambiguous && !proposedSwitchClarification) {
      return { action: 'ask_clarifying_question', intent: input.analysis.intent,
        targetFlow: input.context.activeSession?.flow ?? 'none',
        confidence: model?.confidence ?? input.analysis.confidence, entities: {},
        missingFields: input.context.activeSession?.missingFields ?? [],
        reason: proposedQuestion.ambiguousField
          ? 'Clarify which field the proposed question asks for.'
          : 'Clarify which service owns the proposed field question.' };
    }
    const questionOwner = proposedQuestion && proposedQuestion.flow !== 'none' ? proposedQuestion.flow
      : model && resolveTargetFlow(model.intent) !== 'none' ? resolveTargetFlow(model.intent)
      : input.analysis.role === 'new_intent' ? input.analysis.targetFlow : 'none';
    const activeFlow = input.context.activeSession?.flow;
    const acceptedTopic = input.context.conversationTopic;
    const ownedFlow = activeFlow ?? (acceptedTopic === 'hotel' || acceptedTopic === 'restaurant' ||
      acceptedTopic === 'excursion' || acceptedTopic === 'logistics' || acceptedTopic === 'itinerary'
      ? acceptedTopic : undefined);
    // A clear traveller request remains authoritative when the model omits its
    // optional transition hint. Require independent analyzer evidence and an
    // agreeing interpreted service; a service mentioned in a question is not a switch.
    const explicitSwitch = Boolean(ownedFlow && input.analysis.role === 'new_intent' &&
      input.analysis.targetFlow !== 'none' && input.analysis.targetFlow !== ownedFlow &&
      input.analysis.confidence >= env.llm.confidenceThreshold &&
      isExplicitServiceRequest(input.context.message.text.trim().toLocaleLowerCase(),
        input.analysis.targetFlow, ownedFlow) &&
      !isInformationalRequest(input.context.message.text) &&
      (!model || resolveTargetFlow(model.intent) === input.analysis.targetFlow));
    const acceptedSwitch = (model?.taskTransition === 'switch' &&
      !isInformationalRequest(input.context.message.text) &&
      model.confidence >= env.llm.confidenceThreshold && resolveTargetFlow(model.intent) === questionOwner) ||
      (explicitSwitch && questionOwner === input.analysis.targetFlow);
    const isConversationalFollowUp = model?.role === 'question_or_faq' && model.intent === 'general_inquiry' &&
      model.taskTransition !== 'switch' && model.proposedAction?.name !== 'search' &&
      model.proposedAction?.name !== 'open_form' && model.proposedAction?.name !== 'handoff' &&
      model.suggestedAction !== 'execute_tool';
    if (proposedQuestion && ownedFlow && questionOwner !== 'none' && questionOwner !== ownedFlow &&
        !isConversationalFollowUp &&
        !acceptedSwitch) {
      return { action: 'ask_clarifying_question', intent: input.analysis.intent,
        targetFlow: ownedFlow, confidence: model?.confidence ?? input.analysis.confidence,
        entities: {}, missingFields: input.context.activeSession?.missingFields ?? [],
        reason: `Confirm whether to switch from ${ownedFlow} to ${questionOwner}.` };
    }
    if (proposedQuestion && ownedFlow && !activeFlow && questionOwner !== 'none' &&
        questionOwner !== ownedFlow && acceptedSwitch) {
      return { action: 'answer_general_question', intent: model!.intent, targetFlow: questionOwner,
        confidence: model!.confidence, entities: {}, missingFields: [],
        reason: 'Validated conversational topic switch without an active workflow.' };
    }
    // A validated conversational answer takes precedence over keyword hints.
    // A side question can mention another service without requesting a switch.
    if (model?.intent === 'general_inquiry' && model.role === 'question_or_faq' &&
        model.responseText && !model.clarificationRequired && model.taskTransition !== 'switch' &&
        model.confidence >= env.llm.confidenceThreshold &&
        !(model.followUpQuestion && input.context.activeSession &&
          input.analysis.role === 'new_intent' && input.analysis.targetFlow !== 'none' &&
          input.analysis.targetFlow !== input.context.activeSession.flow)) {
      return {
        action: 'answer_general_question', intent: 'general_inquiry',
        targetFlow: input.context.activeSession?.flow ?? 'none', confidence: model.confidence,
        entities: {}, missingFields: input.context.activeSession?.missingFields ?? [],
        reason: 'Answer the side question without changing the active workflow.',
      };
    }
    if (model?.intent === 'smalltalk' && model.responseText && !model.clarificationRequired &&
        model.taskTransition !== 'switch' && model.confidence >= env.llm.confidenceThreshold) {
      return { action: 'answer_smalltalk', intent: 'smalltalk',
        targetFlow: input.context.activeSession?.flow ?? 'none', confidence: model.confidence,
        entities: {}, missingFields: [], reason: 'A courtesy reply does not advance an active workflow.' };
    }
    // The prior assistant question and the active snapshot ground a short slot
    // answer. A generic model classification must not erase that evidence.
    // Explicit side questions, corrections and task switches still take priority.
    const active = input.context.activeSession;
    const awaitedField = active?.flow === continuationFlow && continuationField
      ? continuationField : active?.awaitedField;
    const awaitedValue = awaitedField && input.analysis.role === 'answer_to_current_question'
      ? input.analysis.entities[awaitedField] : undefined;
    const groundedAnswer = active && awaitedField && awaitedValue !== undefined &&
      input.analysis.targetFlow === active.flow &&
      !/[?]/.test(input.context.message.text);
    if (groundedAnswer && model?.clarificationRequired) {
      return { action: 'ask_clarifying_question', intent: model.intent,
        targetFlow: active.flow, confidence: model.confidence, entities: { [awaitedField]: awaitedValue },
        missingFields: active.missingFields,
        reason: 'Clarify the answer to the current question without changing saved fields.' };
    }
    if (groundedAnswer) {
      const entities = validateCriteria(active.flow, {
        [awaitedField]: awaitedValue,
        ...explicitAdditionalFields(input.context.message.text, awaitedField),
      }, false);
      const patchedSession = buildPatchedSession(active, active.flow, entities, active.requiredFields);
      return { action: 'continue_flow', intent: input.analysis.intent,
        targetFlow: active.flow, confidence: input.analysis.confidence, entities,
        missingFields: patchedSession?.missingFields ?? [], sessionPatch: patchedSession,
        reason: 'Persist the grounded answer to the current question.' };
    }
    // A short answer to the assistant's location question can precede the
    // creation of a workflow draft. Do not let a model's new clarification
    // (such as asking for a booking date) discard that grounded answer.
    const pendingFlow = resolveTargetFlow(model?.intent ?? input.analysis.intent);
    const pendingPlaceField = pendingFlow === 'excursion' ? 'destination'
      : pendingFlow === 'hotel' || pendingFlow === 'restaurant' ? 'location' : undefined;
    const shortPlaceReply = input.context.message.text.trim().replace(/[.!?]+$/, '').trim();
    const contextualPlace = /\b(?:which|what|where)\b.*\b(?:town|area|location|dine|stay|search)\b/i.test(
      input.context.pendingQuestion?.text ?? '') &&
      /^[A-Z][\p{L}'-]{2,}$/u.test(shortPlaceReply) ? shortPlaceReply : undefined;
    const pendingPlace = pendingPlaceField &&
      (model?.entities[pendingPlaceField] ?? input.analysis.entities[pendingPlaceField] ?? contextualPlace);
    if (!active && model && (model.clarificationRequired || model.suggestedAction === 'clarify') &&
        pendingPlaceField && typeof pendingPlace === 'string' &&
        /\b(?:which|what|where)\b.*\b(?:town|area|location|dine|stay|search)\b/i.test(input.context.pendingQuestion?.text ?? '') &&
        input.context.message.text.trim().replace(/[.!?]+$/, '').toLocaleLowerCase() === pendingPlace.trim().toLocaleLowerCase() &&
        (!model?.recommendedSchema || model.recommendedSchema === workflow(pendingFlow)?.schema) &&
        (!model?.proposedAction?.arguments.schemaId || model.proposedAction.arguments.schemaId === workflow(pendingFlow)?.schema)) {
      const occasion = pendingFlow === 'restaurant' ? recentRestaurantOccasion(input.context) : undefined;
      const entities = validateCriteria(pendingFlow, {
        [pendingPlaceField]: pendingPlace,
        ...(occasion ? { specialOccasion: occasion } : {}),
      }, false);
      const sessionPatch = buildPatchedSession(undefined, pendingFlow, entities,
        requiredFieldsForAction(pendingFlow, 'discovery'));
      return { action: 'continue_flow', intent: model?.intent ?? input.analysis.intent,
        targetFlow: pendingFlow, confidence: model?.confidence ?? input.analysis.confidence,
        entities, missingFields: sessionPatch?.missingFields ?? [], sessionPatch,
        reason: 'Save a location answer before starting discovery.' };
    }
    // The assistant explicitly invited an atmosphere or other preference for
    // this restaurant draft. A short reply supplies that preference even when
    // the model prematurely proposes a search or booking-field question. Keep the user's
    // wording if the model did not map it to a validated preference field.
    const preferenceReply = input.context.message.text.trim().replace(/[.!?]+$/, '').trim();
    if (active?.flow === 'restaurant' && active.state === 'awaiting_preferences' && model &&
        (resolveTargetFlow(model.intent) === 'restaurant' || model.intent === 'unclear') &&
        model.taskTransition !== 'switch' && model.taskTransition !== 'pause' &&
        input.analysis.role === 'extra_preference' &&
        /\b(?:atmosphere|preference|style)\b/i.test(input.context.pendingQuestion?.text ?? '') &&
        preferenceReply.length > 0 && preferenceReply.length <= 120 &&
        !/[?]/.test(input.context.message.text) &&
        !/\b(?:show|search|find|list|options|recommend|book|reserve)\b/i.test(preferenceReply) &&
        !hasExplicitBookingRequest(input.context.message.text)) {
      const proposedPreference = supportedWorkflowFields('restaurant', {
        additionalPreferences: model.entities.additionalPreferences ??
          model.entities.diningStyle ?? preferenceReply,
        ...explicitFieldsInPendingAnswer(input.context.message.text),
      }, input.context.message.text, { existingFields: active.collectedFields });
      const entities = validateCriteria('restaurant', {
        ...proposedPreference,
        ...(proposedPreference.additionalPreferences === undefined
          ? supportedWorkflowFields('restaurant', { additionalPreferences: preferenceReply },
              input.context.message.text, { existingFields: active.collectedFields }) : {}),
      }, false);
      if (!Object.keys(entities).length) {
        return { action: 'ask_clarifying_question', intent: 'restaurant_search',
          targetFlow: 'restaurant', confidence: model.confidence, entities: {},
          missingFields: active.missingFields,
          reason: 'Clarify a preference that was not supported by the traveller reply.' };
      }
      const sessionPatch = buildPatchedSession(active, 'restaurant', entities,
        requiredFieldsForAction('restaurant', 'discovery'));
      return { action: 'continue_flow', intent: 'restaurant_search', targetFlow: 'restaurant',
        confidence: model.confidence, entities, missingFields: sessionPatch?.missingFields ?? [],
        sessionPatch, reason: 'Save a preference before starting discovery.' };
    }
    // Commands are deterministic, validated against the active result state,
    // and still pass through the executor allowlist below.  A low-confidence
    // conversational model reply must not erase a canonical "next", details,
    // or selection command before that boundary is reached.
    if (input.analysis.role !== 'command' &&
        (model?.clarificationRequired || model?.suggestedAction === 'handoff' || model?.suggestedAction === 'clarify' ||
        (model && model.confidence < env.llm.confidenceThreshold))) {
      const requestedFlow = model ? resolveTargetFlow(model.intent) : 'none';
      const switchConfirmation = input.context.activeSession && model?.taskTransition === 'switch' &&
        requestedFlow !== 'none' && requestedFlow !== input.context.activeSession.flow;
      return {
        action: model.suggestedAction === 'handoff' && model.confidence >= env.llm.confidenceThreshold ? 'handoff' : 'ask_clarifying_question',
        intent: model.intent, targetFlow: input.context.activeSession?.flow ?? 'none',
        confidence: model.confidence, entities: {}, missingFields: input.context.activeSession?.missingFields ?? [],
        reason: switchConfirmation
          ? `Confirm whether to switch from ${input.context.activeSession!.flow} to ${requestedFlow}.`
          : 'Model proposal requires clarification or an authorized human handoff.',
      };
    }
    const signal = mergeSignals(input.analysis, input.interpretation);
    // A model proposal cannot turn a travel statement or a request for ideas
    // into a booking form. The traveller must explicitly ask to proceed.
    const explicitResendForActiveWorkflow = model?.proposedAction?.name === 'open_form' &&
      input.context.activeSession?.flow === resolveTargetFlow(model.intent) &&
      /\b(?:re[\s-]?send|send\s+(?:it|that|the\s+(?:hotel\s+)?form|the\s+link)\s+again|lost\s+(?:it|the\s+link|the\s+form))\b/i
        .test(input.context.message.text);
    if (model?.proposedAction?.name === 'open_form' &&
        !hasExplicitBookingRequest(input.context.message.text) && !explicitResendForActiveWorkflow) {
      return { action: 'answer_general_question', intent: 'general_inquiry',
        targetFlow: input.context.activeSession?.flow ?? 'none', confidence: model.confidence,
        entities: {}, missingFields: input.context.activeSession?.missingFields ?? [],
        reason: 'A booking form requires an explicit traveller request to proceed.' };
    }
    const informationalQuestion = isInformationalRequest(input.context.message.text);
    if (informationalQuestion && !hasExplicitBookingRequest(input.context.message.text) && model &&
        !model.clarificationRequired && (!model.proposedAction ||
          ['none', 'search'].includes(model.proposedAction.name)) &&
        (!model.taskTransition || ['none', 'continue'].includes(model.taskTransition))) {
      return { action: 'answer_general_question', intent: 'general_inquiry',
        targetFlow: input.context.activeSession?.flow ?? 'none', confidence: model.confidence,
        entities: {}, missingFields: input.context.activeSession?.missingFields ?? [],
        reason: 'Answer an informational question without changing saved workflow fields.' };
    }
    const targetFlow = resolveTargetFlow(signal.intent, input.context.activeSession?.flow);
    const registeredSchema = workflow(targetFlow)?.schema;
    const proposedSchema = model?.proposedAction?.arguments.schemaId;
    if (model && registeredSchema &&
        ((model.recommendedSchema && model.recommendedSchema !== registeredSchema) ||
          (proposedSchema && proposedSchema !== registeredSchema))) {
      return { action: 'ask_clarifying_question', intent: signal.intent,
        targetFlow: input.context.activeSession?.flow ?? 'none', confidence: model.confidence,
        entities: {}, missingFields: input.context.activeSession?.missingFields ?? [],
        reason: 'The proposed schema does not match the interpreted workflow.' };
    }
    // The analyzer supplies hints. Once the primary model has interpreted a
    // conversational turn, an awaited-field guess cannot become a field update.
    const claimedSelection = input.analysis.entities.selection;
    const verifiedResult = typeof claimedSelection === 'number'
      ? input.context.activeSession?.verifiedResults?.items.find((item) =>
        item.position === claimedSelection && item.resultId === input.analysis.entities.resultId)
      : undefined;
    const groundedResultReference = verifiedResult ? {
      selection: verifiedResult.position,
      resultId: verifiedResult.resultId,
      referencedResultName: verifiedResult.name,
    } : {};
    const modelEntities = input.interpretation?.entities ?? {};
    // A user may confirm a service switch with a short answer after stating
    // route details in the immediately preceding turn. Reuse only that exact
    // user turn, and only when the currently persisted pending question is the
    // matching service-switch question. This keeps CORE's field grounding
    // intact while avoiding a demand that the traveller repeat their route.
    const pendingSwitchEvidence = pendingServiceSwitchEvidence(input.context, input.interpretation, targetFlow);
    const modelFieldEvidence = pendingSwitchEvidence ?? input.context.message.text;
    const supportedModelFields = supportedWorkflowFields(targetFlow, modelEntities, input.context.message.text,
      { existingFields: input.context.activeSession?.flow === targetFlow
        ? input.context.activeSession.collectedFields : undefined,
        pendingField: expectedFieldForConversation(targetFlow, input.context.pendingQuestion?.expectedAnswerType) ??
          (input.context.activeSession?.flow === targetFlow ? input.context.activeSession.awaitedField : undefined),
        confirmedLocation: input.context.activeSession?.flow === targetFlow
          ? input.context.activeSession.pendingDecisions?.locationConfirmation : undefined });
    const supportedPendingSwitchFields = pendingSwitchEvidence
      ? supportedWorkflowFields(targetFlow, modelEntities, modelFieldEvidence)
      : {};
    Object.assign(supportedModelFields, supportedPendingSwitchFields);
    const entities: Record<string, unknown> = input.interpretation && input.analysis.role !== 'command'
      ? { ...Object.fromEntries(Object.entries(modelEntities).filter(([field]) => !canonicalField(targetFlow, field))),
          ...supportedModelFields, ...groundedResultReference }
      : { ...input.analysis.entities };
    // Resolve a traveller-named restaurant destination only against the
    // current, backend-supplied result batch. Require one exact/contained name
    // match in the message; ambiguous names remain unresolved for clarification.
    if (targetFlow === 'logistics' && input.context.activeSession?.flow === 'restaurant') {
      const proposedDestination = entities.destination;
      const message = normalizeContextValue(input.context.message.text);
      const namedRestaurantMention = /\b(?:to|at)\b.{1,100}\b(?:restaurant|cafe|café|dining place)\b/i
        .test(input.context.message.text);
      const proposed = typeof proposedDestination === 'string' ? normalizeContextValue(proposedDestination) : '';
      const candidates = (input.context.activeSession.verifiedResults?.items ?? []).filter((item) => {
        const name = normalizeContextValue(item.name);
        const namedInMessage = Boolean(name && message.includes(name));
        const proposedNameMatches = Boolean(proposed && (name === proposed || name.startsWith(`${proposed} `) ||
          proposed.startsWith(`${name} `)) && message.includes(proposed));
        return namedInMessage || proposedNameMatches;
      });
      if (candidates.length === 1 && (namedRestaurantMention || proposed)) {
        const place = candidates[0];
        entities.destinationName = place.name;
        if (place.placeId) entities.destinationPlaceId = place.placeId;
        if (place.address) {
          entities.destinationAddress = place.address;
          entities.destination = place.address;
        } else {
          entities.destination = place.name;
        }
      } else if (namedRestaurantMention) {
        return { action: 'ask_clarifying_question', intent: model?.intent ?? 'logistics_request',
          targetFlow: 'logistics', confidence: model?.confidence ?? input.analysis.confidence,
          entities: {}, missingFields: [],
          reason: 'Clarify the restaurant destination before creating a transport request.' };
      }
    }
    // Do not reinterpret a source workflow's search location as the traveller's
    // shared trip destination. A restaurant location is not automatically a
    // hotel destination. Explicit locations in this turn are validated above;
    // deictic references may use the separately revisioned destination context
    // below.
    // Resolve a deictic place reference for an explicitly requested service
    // from the durable conversation destination. This is temporary context,
    // not a profile preference. Require an unambiguous current destination,
    // a service-specific operational request, and agreement with any place
    // proposed by the model. General recommendations never create criteria.
    const destinationContext = input.context.destinationContext;
    const refersToCurrentDestination = /\b(?:there|that place|that area|that destination|same place|nearby)\b/i
      .test(input.context.message.text);
    if (!input.context.activeSession && !(input.context.pausedSessions?.length) &&
        destinationContext?.current && refersToCurrentDestination &&
        ['hotel', 'restaurant', 'excursion'].includes(targetFlow) &&
        (hasExplicitBookingRequest(input.context.message.text) ||
          isExplicitServiceRequest(input.context.message.text, targetFlow, 'none'))) {
      const targetPlace = targetFlow === 'excursion' ? 'destination' : 'location';
      const proposedPlace = Object.entries(modelEntities).find(([field]) =>
        canonicalField(targetFlow, field) === targetPlace)?.[1];
      const samePlace = typeof proposedPlace !== 'string' ||
        proposedPlace.trim().normalize('NFKC').toLocaleLowerCase() ===
          destinationContext.current.trim().normalize('NFKC').toLocaleLowerCase();
      if (samePlace && entities[targetPlace] === undefined) entities[targetPlace] = destinationContext.current;
    }
    // A direct restaurant-listing request may continue the current Explore
    // destination and a food preference established in the recent user turns.
    // These are temporary conversation context, not traveller memories or a
    // booking commitment. Keep the rule narrow: no active/paused task, an
    // explicit listing request, an exact match to the authoritative current
    // destination, and preference text actually stated by the traveller.
    const exploreRestaurantListing = targetFlow === 'restaurant' &&
      input.context.conversationTopic === 'explore' &&
      !input.context.activeSession && !(input.context.pausedSessions?.length) &&
      model?.intent === 'restaurant_search' && model.proposedAction?.name === 'search' &&
      !hasExplicitBookingRequest(input.context.message.text) &&
      isExplicitServiceRequest(input.context.message.text, 'restaurant', 'none');
    if (exploreRestaurantListing && destinationContext?.current) {
      const proposedLocation = Object.entries(modelEntities).find(([field]) =>
        canonicalField('restaurant', field) === 'location')?.[1];
      const sameAsCurrentDestination = proposedLocation === undefined ||
        (typeof proposedLocation === 'string' &&
          normalizeContextValue(proposedLocation) === normalizeContextValue(destinationContext.current));
      if (sameAsCurrentDestination && entities.location === undefined) {
        entities.location = destinationContext.current;
      }
      if (sameAsCurrentDestination) {
        for (const field of ['cuisine', 'diningStyle', 'dietaryRequirements', 'additionalPreferences'] as const) {
          const proposed = modelEntities[field];
          if (entities[field] === undefined && typeof proposed === 'string' &&
              recentUserContextSupports(input.context, proposed)) {
            entities[field] = proposed;
          }
        }
      }
    }
    if (model?.entities.additionalPreferences && entities.additionalPreferences === undefined &&
        input.context.activeSession?.flow === targetFlow && input.analysis.role === 'extra_preference' &&
        model.role === 'change_existing_criteria' && !/[?]/.test(input.context.message.text)) {
      const statedPreference = input.context.message.text.trim();
      Object.assign(entities, supportedWorkflowFields(targetFlow,
        { additionalPreferences: statedPreference }, input.context.message.text,
        { existingFields: input.context.activeSession.collectedFields }));
    }
    const unsupportedExistingChange = input.context.activeSession?.flow === targetFlow &&
      Object.entries(modelEntities).some(([field, value]) => {
        const canonical = canonicalField(targetFlow, field);
        return canonical && input.context.activeSession?.collectedFields[canonical] !== undefined &&
          JSON.stringify(input.context.activeSession.collectedFields[canonical]) !== JSON.stringify(value) &&
          supportedModelFields[canonical] === undefined;
      });
    if (unsupportedExistingChange && input.analysis.role !== 'question_or_faq' &&
        Object.keys(supportedModelFields).length === 0 && entities.additionalPreferences === undefined) {
      return { action: 'ask_clarifying_question', intent: signal.intent, targetFlow,
        confidence: signal.confidence, entities: {}, missingFields: input.context.activeSession?.missingFields ?? [],
        reason: 'Clarify a conflicting field proposal without changing saved fields.' };
    }
    if (!active && pendingPlaceField && contextualPlace && entities[pendingPlaceField] === undefined) {
      entities[pendingPlaceField] = contextualPlace;
    }
    if (targetFlow === 'restaurant' && entities.specialOccasion === undefined) {
      const occasion = recentRestaurantOccasion(input.context);
      if (occasion) entities.specialOccasion = occasion;
    }
    const placeField = targetFlow === 'logistics' ? 'pickupLocation'
      : targetFlow === 'excursion' ? 'destination'
      : targetFlow === 'hotel' || targetFlow === 'restaurant' ? 'location' : undefined;
    if (placeField && entities[placeField] === undefined && !input.context.activeSession?.collectedFields[placeField]) {
      const location = input.context.travellerMemories?.find((fact) =>
        fact.status === 'confirmed' && fact.key === 'current_location' &&
        (!fact.expiresAt || Date.parse(fact.expiresAt) > Date.now()));
      if (location && !/\b(in|at|to|around|near)\s+[A-Z][\p{L}-]{2,}/u.test(input.context.message.text)) {
        entities[placeField] = location.value;
      }
    }
    const current = input.context.activeSession;
    const pendingAnswerWithoutAction = current?.flow === targetFlow && model?.proposedAction?.name === 'search' &&
      input.analysis.role === 'answer_to_current_question' && input.context.pendingQuestion &&
      !/\b(?:show|search|find|list|options|recommend|book|reserve)\b/i.test(input.context.message.text);
    if (pendingAnswerWithoutAction) {
      const pendingField = expectedFieldForConversation(targetFlow, input.context.pendingQuestion!.expectedAnswerType);
      const answerFields = supportedWorkflowFields(targetFlow, entities, input.context.message.text, {
        existingFields: current!.collectedFields, pendingField,
        confirmedLocation: current!.pendingDecisions?.locationConfirmation,
      });
      if (Object.keys(answerFields).length) {
        const sessionPatch = buildPatchedSession(current, targetFlow, answerFields,
          requiredFieldsForAction(targetFlow, 'discovery'));
        return { action: 'continue_flow', intent: signal.intent, targetFlow,
          confidence: model!.confidence, entities: answerFields, missingFields: sessionPatch?.missingFields ?? [],
          sessionPatch, reason: 'Save the validated answer to the pending question without executing a search.' };
      }
    }
    const pendingLocationAnswer = !current && targetFlow !== 'none' &&
      /\b(?:which|what|where)\b.*\b(?:town|area|location|dine|stay|search)\b/i.test(input.context.pendingQuestion?.text ?? '') &&
      typeof entities[placeField ?? ''] === 'string' &&
      input.context.message.text.trim().replace(/[.!?]+$/, '').toLocaleLowerCase() ===
        String(entities[placeField ?? '']).trim().toLocaleLowerCase();
    if (pendingLocationAnswer) {
      const sessionPatch = buildPatchedSession(undefined, targetFlow, entities,
        requiredFieldsForAction(targetFlow, 'discovery'));
      return { action: 'continue_flow', intent: signal.intent, targetFlow,
        confidence: signal.confidence, entities, missingFields: sessionPatch?.missingFields ?? [],
        sessionPatch, reason: 'Save a location answer before starting discovery.' };
    }
    const preferenceOnlyAnswer = model?.proposedAction?.name === 'search' && targetFlow === 'restaurant' &&
      (typeof entities.additionalPreferences === 'string' || typeof entities.diningStyle === 'string') &&
      input.context.message.text.trim().split(/\s+/).length <= 5 &&
      !/\b(?:show|search|find|list|options|recommend|restaurants?|dining|book|reserve)\b/i.test(input.context.message.text);
    if (preferenceOnlyAnswer) {
      const sessionPatch = buildPatchedSession(current, targetFlow, entities,
        requiredFieldsForAction(targetFlow, 'discovery'));
      return { action: 'continue_flow', intent: signal.intent, targetFlow,
        confidence: signal.confidence, entities, missingFields: sessionPatch?.missingFields ?? [],
        sessionPatch, reason: 'Save a preference before starting discovery.' };
    }
    if (model && current?.flow === targetFlow && model.role !== 'change_existing_criteria' &&
        model.role !== 'answer_to_current_question' &&
        Object.entries(entities).some(([key, value]) => current.collectedFields[key] !== undefined &&
          JSON.stringify(current.collectedFields[key]) !== JSON.stringify(value))) {
      return { action: 'ask_clarifying_question', intent: signal.intent, targetFlow,
        confidence: signal.confidence, entities: {}, missingFields: current.missingFields,
        reason: 'Clarify a conflicting field proposal that was not interpreted as an update.' };
    }
    if (!input.context.profileComplete && requiresProfile(signal.intent)) {
      return {
        action: 'require_profile',
        intent: signal.intent,
        targetFlow: 'profile',
        confidence: signal.confidence,
        entities,
        missingFields: [],
        reason: 'Profile-first gate required before service orchestration.',
      };
    }

    if (signal.intent === 'profile_update') {
      return { action: 'send_form', intent: signal.intent, targetFlow: 'profile', confidence: signal.confidence,
        entities: {}, missingFields: [], reason: 'Profile corrections require a validated profile form.' };
    }

    if (model?.taskTransition === 'resume' && resumeCue && !input.context.activeSession &&
        (input.context.pausedSessions?.length ?? 0) > 1 &&
        !/\b(?:hotel|accommodation|restaurant|dining|excursions?|activities|transport|itinerary|trip plan)\b/i.test(input.context.message.text)) {
      return { action: 'ask_clarifying_question', intent: model.intent, targetFlow: 'none',
        confidence: model.confidence, entities: {}, missingFields: [],
        reason: 'Several paused workflows are available; ask which one to resume.' };
    }

    if (input.analysis.role === 'command') {
      return {
        action: 'handle_command',
        intent: 'command',
        targetFlow,
        confidence: input.analysis.confidence,
        entities,
        missingFields: [],
        reason: `Handle deterministic command${input.analysis.command ? `: ${input.analysis.command}` : ''}.`,
      };
    }

    const awaitingRestaurantOptions = input.context.activeSession?.flow === 'restaurant' &&
      input.context.activeSession.state === 'awaiting_preferences' &&
      /^(?:(?:yes|sure)[,!]?\s*(?:please)?\s*(?:show(?: me)?(?: a few| some| the)? options)?|show(?: me)?(?: a few| some| the)? options|search now)[.!?\s]*$/i.test(input.context.message.text.trim());
    if (awaitingRestaurantOptions && model?.taskTransition !== 'switch' && model?.taskTransition !== 'pause') {
      const sessionPatch = buildPatchedSession(input.context.activeSession, 'restaurant', {},
        requiredFieldsForAction('restaurant', 'provider_search'));
      if (sessionPatch && sessionPatch.missingFields.length === 0) {
        return { action: 'execute_search', intent: 'restaurant_search', targetFlow: 'restaurant',
          confidence: signal.confidence, entities: {}, missingFields: [], sessionPatch,
          reason: 'The traveller explicitly requested options for the saved draft.' };
      }
    }

    if (signal.intent === 'smalltalk') {
      return {
        action: 'answer_smalltalk',
        intent: signal.intent,
        targetFlow,
        confidence: signal.confidence,
        entities,
        missingFields: [],
        reason: 'Smalltalk should not mutate service flow state.',
      };
    }

    if (signal.intent === 'general_inquiry') {
      return {
        action: 'answer_general_question', intent: signal.intent, targetFlow: input.context.activeSession?.flow ?? 'none',
        confidence: signal.confidence, entities: {}, missingFields: input.context.activeSession?.missingFields ?? [],
        reason: 'Answer the general question without activating a transactional workflow.',
      };
    }

    const crossFlowQuestion = Boolean(current && targetFlow !== 'none' &&
      targetFlow !== current.flow && (model?.taskTransition === 'switch' || model?.followUpQuestion ||
        explicitSwitch));
    if (model?.responseText && (!model.proposedAction || model.proposedAction.name === 'none') &&
        model.taskTransition !== 'switch' && model.taskTransition !== 'resume' &&
        model.suggestedAction !== 'execute_tool' && Object.keys(entities).length === 0 &&
        !crossFlowQuestion &&
        (model.role === 'question_or_faq' || input.context.activeSession?.flow === targetFlow)) {
      return {
        action: 'answer_general_question', intent: signal.intent,
        targetFlow: input.context.activeSession?.flow ??
          (model.followUpQuestion && model.intent === signal.intent ? targetFlow : 'none'),
        confidence: model.confidence,
        entities: {}, missingFields: input.context.activeSession?.missingFields ?? [],
        reason: 'Use the primary conversational reply without advancing a workflow field.',
      };
    }

    if (signal.role === 'question_or_faq' && !crossFlowQuestion) {
      return {
        action: 'answer_general_question',
        intent: signal.intent,
        targetFlow,
        confidence: signal.confidence,
        entities,
        missingFields: input.context.activeSession?.missingFields ?? [],
        reason: 'Answer side question, then resume the current flow.',
      };
    }

    // A workflow change is a state transition, not an implicit consequence of
    // an uncertain classification. Require a confident explicit route or a
    // confident model switch proposal before replacing active journey state.
    if (current && targetFlow !== 'none' && targetFlow !== current.flow) {
      const pendingTransition = input.context.pendingQuestion?.proposedTransition;
      const shortSwitchConfirmation = input.context.pendingQuestion?.expectedAnswerType === 'service' &&
        /^(?:yes|yeah|yep|sure|okay|ok|please do|go ahead|switch(?: to the new one)?)[.! ]*$/i
          .test(input.context.message.text.trim());
      const matchesPendingTransition = !shortSwitchConfirmation || !pendingTransition ||
        Boolean(model?.structuredOperation?.action === 'workflow_transition' &&
          isDeepStrictEqual(model.structuredOperation, pendingTransition));
      const modelSwitch = model?.taskTransition === 'switch' &&
        !isInformationalRequest(input.context.message.text) &&
        model.confidence >= env.llm.confidenceThreshold && resolveTargetFlow(model.intent) === targetFlow &&
        matchesPendingTransition;
      if (!(modelSwitch || (explicitSwitch && input.analysis.targetFlow === targetFlow))) {
        return { action: 'ask_clarifying_question', intent: signal.intent, targetFlow: current.flow,
          confidence: signal.confidence, entities: {}, missingFields: current.missingFields,
          reason: `Confirm whether to switch from ${current.flow} to ${targetFlow}.` };
      }
      if (model?.proposedAction?.name === 'open_form' && hasExplicitBookingRequest(input.context.message.text)) {
        return { action: 'send_form', intent: signal.intent, targetFlow,
          confidence: signal.confidence, entities, missingFields: [],
          reason: `The traveller explicitly requested a ${targetFlow} booking form while switching tasks.` };
      }
    }

    // Search remains an operational proposal, not an inference from a field
    // alone. The validated model proposal is the only route into this stage;
    // field collection still returns continue_flow while requirements are
    // incomplete.
    const requestedStage: WorkflowActionStage = model?.proposedAction?.name === 'open_form' ? 'booking'
      : (model?.proposedAction?.name === 'search' ||
          (!model?.proposedAction && model?.suggestedAction === 'execute_tool'))
        ? 'provider_search' : 'discovery';
    const actionRequested = requestedStage !== 'discovery';
    const targetSession = current?.flow === targetFlow ? current
      : input.context.pausedSessions?.find((session) => session.flow === targetFlow);
    const requiredFields = model && (actionRequested || !targetSession)
      ? requiredFieldsForAction(targetFlow, requestedStage)
      : targetSession?.requiredFields ?? workflow(targetFlow)?.required ?? [];
    const combinedFields = { ...targetSession?.collectedFields, ...entities };
    if (targetFlow === 'hotel' || targetFlow === 'itinerary') {
      const [start, end] = targetFlow === 'hotel'
        ? ['checkinDate', 'checkoutDate'] : ['arrivalDate', 'departureDate'];
      if (typeof combinedFields[start] === 'string' && typeof combinedFields[end] === 'string' &&
          combinedFields[end] <= combinedFields[start]) {
        return { action: 'ask_clarifying_question', intent: signal.intent, targetFlow,
          confidence: signal.confidence, entities: {}, missingFields: current?.missingFields ?? [],
          reason: `Clarify the ${end} after the proposed ${start} change.` };
      }
    }
    const patchedSession = buildPatchedSession(targetSession, targetFlow, entities, requiredFields);
    const missingFields = patchedSession?.missingFields ?? [];

    // An explicit operational request may create a draft to collect missing
    // criteria, but only when the central interpreter also proposes the exact
    // create operation. Informational questions remain in Explore, and a
    // complete schema or create proposal never authorizes provider search.
    // decideStructuredWorkflow below still validates the full identity,
    // criteria and operation scope before ControlPlane persists anything.
    const authorizedDraftProposal = !current && model &&
      model.intent === signal.intent && resolveTargetFlow(model.intent) === targetFlow &&
      model.confidence >= env.llm.confidenceThreshold &&
      ['continue', 'none'].includes(model.taskTransition ?? '') &&
      model.structuredOperation?.action === 'workflow_transition' &&
      model.structuredOperation.operation === 'create' &&
      model.structuredOperation.intent === model.intent &&
      !isInformationalRequest(input.context.message.text) && !actionRequested;
    if (authorizedDraftProposal) {
      return { action: 'continue_flow', intent: signal.intent, targetFlow,
        confidence: model.confidence, entities, missingFields, sessionPatch: patchedSession,
        reason: 'Create the explicitly proposed workflow draft to collect missing details without searching providers.' };
    }

    if (model && !actionRequested && !current && model.taskTransition !== 'switch') {
      if (targetFlow !== 'none' && Object.keys(entities).length > 0) {
        return { action: 'continue_flow', intent: signal.intent, targetFlow,
          confidence: model.confidence, entities, missingFields, sessionPatch: patchedSession,
          reason: 'Create or update a discovery draft without executing a provider search.' };
      }
      return { action: 'answer_general_question', intent: signal.intent,
        targetFlow: proposedQuestion && model.confidence >= env.llm.confidenceThreshold &&
          model.intent === signal.intent && questionOwner === targetFlow ? targetFlow : 'none',
        confidence: model.confidence, entities: {}, missingFields: [],
        reason: 'A service mention alone does not activate a workflow.' };
    }

    if (
      input.context.activeSession &&
      targetFlow !== 'none' &&
      targetFlow !== input.context.activeSession.flow
    ) {
      return {
        action: 'switch_flow',
        intent: signal.intent,
        targetFlow,
        confidence: signal.confidence,
        entities,
        missingFields,
        sessionPatch: patchedSession,
        reason: `Switch from ${input.context.activeSession.flow} to ${targetFlow}.`,
      };
    }

    if (current?.flow === targetFlow && model?.role === 'change_existing_criteria' &&
        (!model.proposedAction || model.proposedAction.name === 'none') && model.suggestedAction !== 'execute_tool') {
      return { action: 'continue_flow', intent: signal.intent, targetFlow,
        confidence: signal.confidence, entities, missingFields,
        sessionPatch: patchedSession,
        reason: 'Persist the corrected fields without running a new action.' };
    }

    if (targetFlow !== 'none' && requestedStage === 'booking') {
      return { action: 'send_form', intent: signal.intent, targetFlow, confidence: signal.confidence,
        entities, missingFields, sessionPatch: patchedSession,
        reason: 'The traveller requested a structured service request; the backend form validates booking details.' };
    }

    if (model && !actionRequested && current?.flow === targetFlow) {
      return { action: Object.keys(entities).length ? 'continue_flow' : 'answer_general_question',
        intent: signal.intent, targetFlow, confidence: signal.confidence, entities,
        missingFields, sessionPatch: Object.keys(entities).length ? patchedSession : undefined,
        reason: 'Keep the active journey without automatically searching or collecting another field.' };
    }

    if (targetFlow !== 'none' && missingFields.length > 0) {
      return {
        action: model ? 'continue_flow' : input.context.activeSession ? 'continue_flow' : 'send_form',
        intent: signal.intent,
        targetFlow,
        confidence: signal.confidence,
        entities,
        missingFields,
        sessionPatch: patchedSession,
        reason: `Missing required fields: ${missingFields.join(', ')}.`,
      };
    }

    if (targetFlow !== 'none' && (!model || actionRequested)) {
      return {
        action: 'execute_search',
        intent: signal.intent,
        targetFlow,
        confidence: signal.confidence,
        entities,
        missingFields,
        sessionPatch: patchedSession,
        reason: 'Required criteria are complete after merging entities.',
      };
    }

    return {
      action: signal.confidence < 0.5 ? 'ask_clarifying_question' : 'no_op',
      intent: signal.intent,
      targetFlow: 'none',
      confidence: signal.confidence,
      entities,
      missingFields: [],
      reason: 'No executable service flow was identified.',
    };
  }

  /** Validate the question actually selected for delivery before any workflow
   * transition is applied. This is independent of optional model metadata. */
  validateResponseQuestion(input: DecisionEngineInput, decision: OrchestrationDecision,
    responseText?: string): OrchestrationDecision {
    const question = fieldQuestionPurpose(responseText);
    if (!question) return decision;
    const active = input.context.activeSession?.flow;
    const acceptedTopic = input.context.conversationTopic;
    const owner = active ?? (acceptedTopic === 'hotel' || acceptedTopic === 'restaurant' ||
      acceptedTopic === 'excursion' || acceptedTopic === 'logistics' || acceptedTopic === 'itinerary'
      ? acceptedTopic : undefined);
    // Explore has no workflow owner to switch away from. A natural follow-up
    // question (for example, asking what kind of activities the traveller
    // enjoys) is part of the answer, not a request to switch workflows.
    if (decision.action === 'answer_general_question' || (!owner && decision.action === 'no_op')) {
      return decision;
    }
    if (!question.ambiguous && (question.flow === 'none' ||
        question.flow === decision.targetFlow &&
        (question.flow === owner || decision.action === 'switch_flow' ||
          decision.reason === 'Validated conversational topic switch without an active workflow.' || !owner))) {
      return decision;
    }
    return { action: 'ask_clarifying_question', intent: input.analysis.intent,
      targetFlow: owner ?? 'none', confidence: input.interpretation?.confidence ?? input.analysis.confidence,
      entities: {}, missingFields: input.context.activeSession?.missingFields ?? [],
      reason: question.ambiguousField ? 'Clarify which field the proposed question asks for.'
        : question.ambiguous ? 'Clarify which service owns the proposed field question.'
        : `Confirm whether to switch from ${owner ?? 'the current topic'} to ${question.flow}.` };
  }
}

/** Additional pending-answer fields come from the traveller's message, not
 * from the model proposal. The caller validates them for its workflow. */
function explicitAdditionalFields(message: string, answeredField: string): Record<string, unknown> {
  const supported = explicitFieldsInPendingAnswer(message);
  delete supported[answeredField];
  return supported;
}

function hasExplicitBookingRequest(message: string): boolean {
  return /\b(?:book|reserve|purchase|pay)\b|\bconfirm\s+(?:the\s+|my\s+)?(?:booking|reservation|order)\b|\bproceed\s+with\s+(?:the\s+|my\s+)?(?:booking|reservation|order)\b|\bplace\s+(?:the\s+|an?\s+)?order\b/i.test(message);
}

function mergeSignals(
  analysis: ConversationAnalysis,
  interpretation?: LLMInterpretation
): {
  role: ConversationAnalysis['role'];
  intent: OrchestrationIntent;
  confidence: number;
} {
  if (!interpretation) {
    return {
      role: analysis.role,
      intent: analysis.intent,
      confidence: analysis.confidence,
    };
  }

  const interpretationWins = analysis.role !== 'command';
  return {
    role: interpretationWins ? interpretation.role : analysis.role,
    intent: interpretationWins ? interpretation.intent : analysis.intent,
    confidence: Math.max(analysis.confidence, interpretation.confidence),
  };
}

function recentRestaurantOccasion(context: OrchestrationContext): string | undefined {
  const recentUserText = (context.conversationHistory ?? []).slice(-6)
    .filter((turn) => turn.role === 'user').map((turn) => turn.content.toLocaleLowerCase()).join(' ');
  const occasion = context.travellerMemories?.find((fact) =>
    fact.key === 'occasion' && fact.status === 'confirmed' && fact.value.length > 2 &&
    recentUserText.includes(fact.value.toLocaleLowerCase()));
  if (occasion) return occasion.value;
  return /\banniversary\b/i.test(recentUserText) ? 'anniversary' : undefined;
}

function normalizeContextValue(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function recentUserContextSupports(context: OrchestrationContext, value: string): boolean {
  const expected = normalizeContextValue(value);
  if (!expected) return false;
  const recentUserText = (context.conversationHistory ?? []).filter((turn) => turn.role === 'user')
    .slice(-2).map((turn) => normalizeContextValue(turn.content)).join(' ');
  return ` ${recentUserText} `.includes(` ${expected} `);
}

function pendingServiceSwitchEvidence(context: OrchestrationContext,
  interpretation: LLMInterpretation | undefined, targetFlow: OrchestrationFlow): string | undefined {
  const active = context.activeSession;
  const currentText = context.message.text.trim();
  const explicitConfirmation = /^(?:yes|yeah|yep|sure|okay|ok|please do|go ahead|switch(?: to the new one)?)[.! ]*$/i
    .test(currentText);
  if (!active || context.pendingQuestion?.expectedAnswerType !== 'service' || !explicitConfirmation ||
      interpretation?.taskTransition !== 'switch' || interpretation.clarificationRequired ||
      interpretation.confidence < env.llm.confidenceThreshold || targetFlow === active.flow ||
      targetFlow === 'none' || targetFlow === 'profile') return undefined;

  const history = context.conversationHistory ?? [];
  const lastAssistantIndex = history.length - 1;
  const latestAssistant = history[lastAssistantIndex];
  if (latestAssistant?.role !== 'assistant' ||
      !latestAssistant.content.includes(context.pendingQuestion.text)) return undefined;
  for (let index = lastAssistantIndex - 1; index >= 0; index -= 1) {
    const turn = history[index];
    if (turn.role !== 'user') continue;
    return isInformationalRequest(turn.content) ||
      !isExplicitServiceRequest(turn.content.trim().toLocaleLowerCase(), targetFlow, active.flow)
      ? undefined : turn.content;
  }
  return undefined;
}

function pauseIntentMatches(message: string, pendingQuestion?: string): boolean {
  if (/\b(?:pause|put|place|hold)\b.{0,40}\b(?:request|search|plan|task|options|results|it|this)\b|\b(?:come back to|pick up)\b.{0,30}\b(?:later|tomorrow|this request|this plan)\b|\bsave\b.{0,30}\bfor later\b|\b(?:go back to|return to|switch back to)\s+(?:the\s+)?(?:general\s+)?explor(?:e|ation)\b|\b(?:pause|put aside|hold)\b.{0,50}\b(?:so|and)\s+(?:i|we)\s+can\s+(?:explore|look around|browse)\b/i.test(message)) {
    return true;
  }
  const confirmation = /^(?:yes|yeah|yep|sure|okay|ok|please do|that would be good)[.! ]*$/i.test(message.trim());
  return confirmation && Boolean(pendingQuestion &&
    /\b(?:pause|put|place|hold|come back|pick up later|save .* for later)\b/i.test(pendingQuestion));
}

function buildPatchedSession(
  current: OrchestrationSessionSnapshot | undefined,
  targetFlow: OrchestrationFlow,
  entities: Record<string, unknown>,
  requestedFields?: readonly string[]
): OrchestrationSessionSnapshot | undefined {
  if (targetFlow === 'none' || targetFlow === 'profile') {
    return undefined;
  }

  const requiredFields = requestedFields ?? (current?.flow === targetFlow
    ? current.requiredFields
    : defaultRequiredFields(targetFlow));
  const collectedFields = {
    ...(current?.flow === targetFlow ? current.collectedFields : {}),
    ...validateCriteria(targetFlow, entities, false),
  };

  return {
    id: current?.flow === targetFlow ? current.id : undefined,
    revision: current?.flow === targetFlow ? current.revision : undefined,
    flow: targetFlow,
    state: current?.flow === targetFlow ? current.state : 'collecting_required_details',
    activeSchema: schemaForFlow(targetFlow),
    collectedFields,
    requiredFields: [...requiredFields],
    missingFields: computeMissing(targetFlow, collectedFields, requiredFields),
    updatedAt: current?.updatedAt,
  };
}

function resolveTargetFlow(
  intent: OrchestrationIntent,
  activeFlow?: OrchestrationFlow
): OrchestrationFlow {
  if (intent === 'hotel_search') return 'hotel';
  if (intent === 'restaurant_search') return 'restaurant';
  if (intent === 'excursion_search') return 'excursion';
  if (intent === 'logistics_request') return 'logistics';
  if (intent === 'itinerary_plan') return 'itinerary';
  if (intent === 'profile_update') return 'profile';
  if (intent === 'smalltalk' || intent === 'command' || intent === 'unclear') {
    return activeFlow ?? 'none';
  }
  return 'none';
}

function requiresProfile(intent: OrchestrationIntent): boolean {
  return intent === 'hotel_search' ||
    intent === 'restaurant_search' ||
    intent === 'excursion_search' ||
    intent === 'logistics_request' ||
    intent === 'itinerary_plan';
}

function defaultRequiredFields(flow: OrchestrationFlow): string[] {
  return [...(workflow(flow)?.required ?? [])];
}

function schemaForFlow(flow: OrchestrationFlow): string | undefined {
  return workflow(flow)?.schema;
}

function removeUndefinedValues(
  value: Record<string, unknown>
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entryValue]) => entryValue !== undefined)
  );
}
