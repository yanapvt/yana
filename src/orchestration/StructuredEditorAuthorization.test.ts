import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DecisionEngine } from './DecisionEngine.js';
import { ConversationControlPlane } from './ConversationControlPlane.js';
import { createWebsiteConversationEvent } from './CanonicalConversationEvent.js';
import { validateAndMapDecision } from './LLMDecisionInterpreter.js';

const event = { ...createWebsiteConversationEvent({ sourceEventId: 'editor-auth', correlationId: 'editor-auth',
  userId: 'whatsapp:+15550000000', channel: 'website_ui', eventType: 'ui_action', workflowId: 'hotel-1',
  expectedStateVersion: 2, payload: { action: 'update_draft', schemaId: 'search_hotels', fields: { location: 'Galle' } } }), stateVersion: 2 };
const proposal = { action: 'update_draft' as const, workflow: 'hotel' as const, workflowId: 'hotel-1', expectedRevision: 2, fields: { location: 'Galle' } };
function result() {
  return { context: { activeSession: { id: 'hotel-1', revision: 2, flow: 'hotel' } },
    interpretation: { role: 'change_existing_criteria', intent: 'hotel_search', confidence: 0.99, entities: {}, structuredOperation: proposal },
    decision: { action: 'continue_flow', targetFlow: 'hotel' } } as never;
}

describe('structured editor CORE authorization', () => {
  it('preserves the structured proposal through the real model-output validator', () => {
    const mapped = validateAndMapDecision({ intent: 'search_hotels', parameters: {}, missingFields: [],
      suggestedAction: 'none', confidence: .99, structuredOperation: proposal }, 'hotel');
    expect(mapped.structuredOperation).toEqual(proposal);
  });
  it('requires an explicit matching proposal, not a generic continuation', () => {
    const engine = new DecisionEngine();
    expect(engine.decideStructuredEditor(event, result()).outcome).toBe('authorized');
    const missing = result() as any; delete missing.interpretation.structuredOperation;
    expect(engine.decideStructuredEditor(event, missing).outcome).toBe('invalid');
    const changed = result() as any; changed.interpretation = { ...changed.interpretation,
      structuredOperation: { ...proposal, fields: { location: 'Ella' } } };
    expect(engine.decideStructuredEditor(event, changed).outcome).toBe('rejected');
    const stale = result() as any; stale.context.activeSession.revision = 3;
    expect(engine.decideStructuredEditor(event, stale).outcome).toBe('rejected');
    const clarification = result() as any; clarification.decision.action = 'ask_clarifying_question';
    expect(engine.decideStructuredEditor(event, clarification).outcome).toBe('clarification');
    const contradictory = result() as any; contradictory.decision.action = 'execute_search';
    expect(engine.decideStructuredEditor(event, contradictory).outcome).toBe('rejected');
  });

  it('rejects a direct editor call with matching event data and no issued grant', async () => {
    await expect(new ConversationControlPlane().applyWebsiteDraftPatch(event, 'hotel'))
      .rejects.toMatchObject({ code: 'INVALID_WORKFLOW_OUTPUT' });
  });

  it('consumes an authorized editor grant once at the ControlPlane mutation boundary', () => {
    const control = new ConversationControlPlane() as any;
    const decision = new DecisionEngine().decideStructuredEditor(event, result());
    expect(decision.outcome).toBe('authorized');
    control.structuredMutationDecisions.set(event, {
      decision, binding: control.editorBinding(event),
    });

    expect(() => control.requireStructuredOperation(event, 'update_draft',
      (granted: any) => granted.workflow === 'hotel' && granted.workflowId === 'hotel-1' && granted.expectedRevision === 2))
      .not.toThrow();
    expect(() => control.requireStructuredOperation(event, 'update_draft'))
      .toThrow('This structured operation was not authorized.');
  });

  it.each([
    ['different operation', 'submit_form', (granted: any) => granted.workflow === 'hotel'],
    ['different workflow', 'update_draft', (granted: any) => granted.workflow === 'restaurant'],
  ] as const)('consumes and rejects a grant bound to a %s', (_label, action, matches) => {
    const control = new ConversationControlPlane() as any;
    const decision = new DecisionEngine().decideStructuredEditor(event, result());
    control.structuredMutationDecisions.set(event, {
      decision, binding: control.editorBinding(event),
    });
    expect(() => control.requireStructuredOperation(event, action, matches))
      .toThrow('This structured operation was not authorized.');
    expect(() => control.requireStructuredOperation(event, 'update_draft'))
      .toThrow('This structured operation was not authorized.');
  });

  it('rejects a grant when the workflow identity or revision changes after CORE authorization', () => {
    const control = new ConversationControlPlane() as any;
    const decision = new DecisionEngine().decideStructuredEditor(event, result());
    control.structuredMutationDecisions.set(event, {
      decision, binding: control.editorBinding(event),
    });
    const changed = { ...event, workflowId: 'hotel-other' };
    expect(() => control.requireStructuredOperation(changed, 'update_draft'))
      .toThrow('This structured operation was not authorized.');

    const staleControl = new ConversationControlPlane() as any;
    staleControl.structuredMutationDecisions.set(event, {
      decision, binding: staleControl.editorBinding(event),
    });
    const stale = { ...event, expectedStateVersion: 3 };
    expect(() => staleControl.requireStructuredOperation(stale, 'update_draft'))
      .toThrow('This structured operation was not authorized.');
  });

  it('authorizes a website form only when the proposal binds its exact form, workflow revision and payload digest', () => {
    const formEvent = createWebsiteConversationEvent({ sourceEventId: 'form-auth', correlationId: 'form-auth',
      userId: 'whatsapp:+15550000000', channel: 'website_form', eventType: 'form_submission',
      workflowId: 'hotel-1', expectedStateVersion: 2, payload: { formType: 'hotel', fields: { location: 'Galle' } } });
    const payloadDigest = createHash('sha256').update(JSON.stringify(formEvent.payload.fields)).digest('hex');
    const formResult = { context: { activeSession: { id: 'hotel-1', revision: 2, flow: 'hotel' } },
      interpretation: { role: 'new_intent', intent: 'hotel_search', confidence: .99, entities: {},
        structuredOperation: { action: 'submit_form', formType: 'hotel', workflowId: 'hotel-1', expectedRevision: 2, payloadDigest } },
      decision: { action: 'continue_flow', targetFlow: 'hotel' } } as never;
    const engine = new DecisionEngine();
    expect(engine.decideStructuredForm(formEvent, formResult).outcome).toBe('authorized');
    const changedDigest = structuredClone(formResult) as any;
    changedDigest.interpretation.structuredOperation.payloadDigest = '0'.repeat(64);
    expect(engine.decideStructuredForm(formEvent, changedDigest).outcome).toBe('rejected');
    const genericOnly = structuredClone(formResult) as any;
    delete genericOnly.interpretation.structuredOperation;
    expect(engine.decideStructuredForm(formEvent, genericOnly).outcome).toBe('invalid');
    const search = structuredClone(formResult) as any;
    search.decision.action = 'execute_search';
    expect(engine.decideStructuredForm(formEvent, search).outcome).toBe('rejected');
    const profileGate = structuredClone(formResult) as any;
    profileGate.decision.action = 'require_profile';
    expect(engine.decideStructuredForm(formEvent, profileGate).outcome).toBe('rejected');
    const stale = structuredClone(formResult) as any;
    stale.context.activeSession.revision = 3;
    expect(engine.decideStructuredForm(formEvent, stale).outcome).toBe('rejected');
  });

  it('authorizes Meta restaurant replies only when the proposal binds the exact response and active workflow', async () => {
    const responseData = { flow_token: 'opaque-token', location: 'Galle', guests: '2' };
    const metaEvent = { ...event, eventId: '0a0a0a0a-0a0a-40a0-80a0-0a0a0a0a0a0a',
      sourceEventId: 'wamid-meta-flow', idempotencyKey: 'a'.repeat(64), channel: 'whatsapp_meta',
      eventType: 'interactive', workflowId: 'restaurant-1', expectedStateVersion: 4, stateVersion: 4,
      metadata: { interactionType: 'flow_reply' },
      payload: { content: { type: 'interactive', interactionType: 'flow_reply', selectedId: 'submit', responseData } } } as any;
    const payloadDigest = createHash('sha256').update(JSON.stringify(responseData)).digest('hex');
    const proposal = { action: 'submit_form', formType: 'restaurant', workflowId: 'restaurant-1',
      expectedRevision: 4, payloadDigest };
    const flowResult = { context: { activeSession: { id: 'restaurant-1', revision: 4, flow: 'restaurant' } },
      interpretation: { role: 'change_existing_criteria', intent: 'restaurant_search', confidence: .99, entities: {},
        structuredOperation: proposal },
      decision: { action: 'send_form', targetFlow: 'restaurant' } } as never;
    const engine = new DecisionEngine();
    expect(engine.decideStructuredForm(metaEvent, flowResult)).toMatchObject({ outcome: 'authorized' });
    const changed = structuredClone(flowResult) as any;
    changed.interpretation.structuredOperation.payloadDigest = '0'.repeat(64);
    expect(engine.decideStructuredForm(metaEvent, changed).outcome).toBe('rejected');
    const stale = structuredClone(flowResult) as any;
    stale.context.activeSession.revision = 5;
    expect(engine.decideStructuredForm(metaEvent, stale).outcome).toBe('rejected');
    await expect(new ConversationControlPlane().commitSearchForm(metaEvent, 'restaurant',
      { location: 'Galle', guests: 2 } as any, { location: 'Galle', guests: 2 }, 'meta-form'))
      .rejects.toMatchObject({ code: 'INVALID_WORKFLOW_OUTPUT' });
  });

  it('authorizes itinerary edits against the exact command and itinerary revision', () => {
    const command = { tripId: 'trip-1', expectedRevision: 2, day: 1, operation: 'replace', target: 'morning', value: 'Walk' };
    const itineraryEvent = createWebsiteConversationEvent({ sourceEventId: 'itinerary-auth', correlationId: 'itinerary-auth',
      userId: 'whatsapp:+15550000000', channel: 'website_ui', eventType: 'ui_action', workflowId: 'trip-1', expectedStateVersion: 2,
      payload: { action: 'edit_itinerary', command } });
    const editResult = { context: { activeSession: { id: 'trip-1', revision: 2, flow: 'itinerary' } },
      interpretation: { role: 'change_existing_criteria', intent: 'itinerary_plan', confidence: .99, entities: {},
        structuredOperation: { action: 'edit_itinerary', workflowId: 'trip-1', expectedRevision: 2, command } },
      decision: { action: 'continue_flow', targetFlow: 'itinerary' } } as never;
    const engine = new DecisionEngine();
    expect(engine.decideItineraryEdit(itineraryEvent, editResult).outcome).toBe('authorized');
    const changed = structuredClone(editResult) as any;
    changed.interpretation.structuredOperation.command.value = 'Book';
    expect(engine.decideItineraryEdit(itineraryEvent, changed).outcome).toBe('rejected');
    const switched = structuredClone(editResult) as any;
    switched.decision.action = 'switch_flow';
    expect(engine.decideItineraryEdit(itineraryEvent, switched).outcome).toBe('rejected');
  });
});
