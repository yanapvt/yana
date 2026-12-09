import { describe, expect, it } from 'vitest';
import { consumeWorkflowMutationPermit, DecisionEngine } from './DecisionEngine.js';
import type { OrchestrationContext, OrchestrationResult } from './Orchestrator.js';

const session = (flow: 'hotel' | 'restaurant' | 'excursion', id: string, revision: number,
  lifecycleStatus: 'active' | 'paused', collectedFields: Record<string, unknown> = {}) => ({
  flow, id, revision, lifecycleStatus, collectedFields, requiredFields: [], missingFields: [],
});

function result(operation: 'create' | 'switch' | 'pause' | 'resume'): OrchestrationResult {
  const active = operation === 'create' ? undefined : session(
    operation === 'pause' ? 'restaurant' : 'hotel', 'source-1', 4, 'active', { location: 'Colombo' });
  const target = operation === 'resume' ? session('excursion', 'target-1', 7, 'paused', { destination: 'Ella' })
    : operation === 'create' ? undefined : operation === 'pause' ? active : undefined;
  const flow = operation === 'pause' ? 'restaurant' : operation === 'resume' ? 'excursion'
    : operation === 'switch' ? 'excursion' : 'hotel';
  const criteria = operation === 'pause' ? {} : operation === 'resume' ? { destination: 'Galle' }
    : operation === 'create' ? { location: 'Ella' } : { destination: 'Ella' };
  const intent = flow === 'hotel' ? 'hotel_search' : flow === 'restaurant' ? 'restaurant_search' : 'excursion_search';
  const decision: any = operation === 'pause'
    ? { action: 'pause_flow', intent, targetFlow: flow, entities: {}, missingFields: [], reason: 'Pause.' }
    : operation === 'resume'
      ? { action: 'switch_flow', transitionMode: 'resume', intent, targetFlow: flow, entities: criteria,
        sessionPatch: { ...target, collectedFields: { destination: 'Galle' } }, missingFields: [], reason: 'Resume.' }
      : operation === 'switch'
        ? { action: 'switch_flow', intent, targetFlow: flow, entities: criteria,
          sessionPatch: { ...session(flow, 'target-new', 0, 'paused'), collectedFields: criteria }, missingFields: [], reason: 'Switch.' }
        : { action: 'continue_flow', intent, targetFlow: flow, entities: criteria,
          sessionPatch: { ...session(flow, 'target-new', 0, 'active'), collectedFields: criteria }, missingFields: [], reason: 'Create.' };
  const lifecycleSource = active ? { workflow: active.flow, id: active.id, expectedRevision: active.revision,
    expectedLifecycleStatus: active.lifecycleStatus } : null;
  const lifecycleTarget = operation === 'pause' ? null : target
    ? { workflow: target.flow, id: target.id, expectedRevision: target.revision, expectedLifecycleStatus: target.lifecycleStatus }
    : operation === 'switch'
      ? { workflow: flow, id: null, expectedRevision: null, expectedLifecycleStatus: 'absent' }
      : operation === 'create'
        ? { workflow: flow, id: null, expectedRevision: null, expectedLifecycleStatus: 'absent' }
        : null;
  const context: OrchestrationContext = {
    userId: 'whatsapp:+94770000000', profileComplete: true,
    message: { messageId: 'event-1', from: 'whatsapp:+94770000000', inputType: 'text',
      text: operation === 'pause' ? 'Please pause this request' : 'explicit request' },
    metadata: {}, activeSession: active, pausedSessions: operation === 'resume' ? [target!] : [],
  };
  const interpretation: any = { role: 'new_intent', intent, entities: criteria, confidence: .99,
    taskTransition: ({ create: 'none', switch: 'switch', pause: 'pause', resume: 'resume' } as const)[operation],
    structuredOperation: { action: 'workflow_transition', operation, intent, source: lifecycleSource,
      target: lifecycleTarget, criteria: { ...criteria } } };
  const output = { context, analysis: {} as any, interpretation, decision, memoryUpdate: { shouldPersist: false, reason: 'test' } };
  return output;
}

describe('operation-bound workflow lifecycle authorization', () => {
  it.each(['create', 'switch', 'pause', 'resume'] as const)('authorizes only the exact %s transition', operation => {
    expect(new DecisionEngine().decideWorkflowLifecycle(result(operation)).outcome).toBe('authorized');
  });

  it('rejects generic transitions without an explicit lifecycle proposal', () => {
    const candidate = result('switch');
    delete (candidate.interpretation as any).structuredOperation;
    expect(new DecisionEngine().decideWorkflowLifecycle(candidate).outcome).toBe('invalid');
  });

  it('authorizes a criteria update only for the current workflow identity and revision', () => {
    const active = session('hotel', 'hotel-1', 6, 'active', { location: 'Colombo' });
    const criteria = { location: 'Colombo', additionalPreferences: 'Quiet room' };
    const candidate: OrchestrationResult = {
      context: { userId: 'whatsapp:+94770000000', profileComplete: true,
        message: { messageId: 'update-event', from: 'whatsapp:+94770000000', inputType: 'text',
          text: 'Update my hotel request with a quiet room' }, metadata: {}, activeSession: active, pausedSessions: [] },
      analysis: {} as any,
      interpretation: { role: 'change_existing_criteria', intent: 'hotel_search', entities: criteria,
        confidence: .99, taskTransition: 'continue', proposedAction: { name: 'none', arguments: {} },
        structuredOperation: { action: 'workflow_transition', operation: 'update', intent: 'hotel_search',
          source: { workflow: 'hotel', id: active.id!, expectedRevision: active.revision!, expectedLifecycleStatus: 'active' },
          target: { workflow: 'hotel', id: active.id!, expectedRevision: active.revision!, expectedLifecycleStatus: 'active' },
          criteria } },
      decision: { action: 'continue_flow', intent: 'hotel_search', targetFlow: 'hotel', entities: criteria,
        sessionPatch: { ...active, collectedFields: criteria }, missingFields: [], confidence: .99, reason: 'Update.' },
      memoryUpdate: { shouldPersist: true, session: { ...active, collectedFields: criteria }, reason: 'test' },
    } as OrchestrationResult;
    const engine = new DecisionEngine();
    expect(engine.decideWorkflowLifecycle(candidate).outcome).toBe('authorized');
    (candidate.interpretation!.structuredOperation as any).source.expectedRevision++;
    expect(engine.decideWorkflowLifecycle(candidate).outcome).not.toBe('authorized');
    (candidate.interpretation!.structuredOperation as any).source.expectedRevision--;
    (candidate.interpretation!.structuredOperation as any).operation = 'resume';
    expect(engine.decideWorkflowLifecycle(candidate).outcome).not.toBe('authorized');
  });

  it('issues a CORE update grant only for criteria explicitly grounded in the current turn', () => {
    const active = session('hotel', 'hotel-grounded', 3, 'active', { location: 'Colombo' });
    const candidate = {
      context: { userId: 'whatsapp:+94770000000', profileComplete: true,
        message: { messageId: 'grounded-update', from: 'whatsapp:+94770000000', inputType: 'text',
          text: 'Change my hotel area to Galle' }, metadata: {}, activeSession: active, pausedSessions: [] },
      interpretation: { role: 'change_existing_criteria', intent: 'hotel_search', confidence: .99,
        taskTransition: 'continue', proposedAction: { name: 'none', arguments: {} } },
      decision: { action: 'continue_flow', intent: 'hotel_search', targetFlow: 'hotel',
        entities: { location: 'Galle' }, sessionPatch: { ...active, collectedFields: { location: 'Galle' } } },
    } as unknown as OrchestrationResult;
    const engine = new DecisionEngine();
    expect(engine.decideWorkflowCriteriaUpdate(candidate)).toMatchObject({ outcome: 'authorized',
      proposal: { action: 'workflow_transition', operation: 'update', source: { id: 'hotel-grounded', expectedRevision: 3 },
        target: { id: 'hotel-grounded', expectedRevision: 3 }, criteria: { location: 'Galle' } } });
    candidate.context.message.text = 'What hotels are near Galle?';
    expect(engine.decideWorkflowCriteriaUpdate(candidate).outcome).toBe('rejected');
  });

  it.each([
    ['criteria changed', (proposal: any) => { proposal.criteria.destination = 'Kandy'; }],
    ['source revision changed', (proposal: any) => { proposal.source.expectedRevision++; }],
    ['target identity changed', (proposal: any) => { proposal.target.id = 'other-target'; }],
    ['operation changed', (proposal: any) => { proposal.operation = 'resume'; }],
  ])('rejects a lifecycle proposal when %s', (_label, change) => {
    const candidate = result('switch');
    change((candidate.interpretation as any).structuredOperation);
    expect(new DecisionEngine().decideWorkflowLifecycle(candidate).outcome).not.toBe('authorized');
  });

  it('rejects clarification even when the model includes a lifecycle proposal', () => {
    const candidate = result('switch');
    candidate.interpretation!.clarificationRequired = true;
    expect(new DecisionEngine().decideWorkflowLifecycle(candidate).outcome).toBe('clarification');
  });

  it('issues a one-use grant bound to the exact user, operation, workflow and revision', () => {
    const candidate = result('switch');
    const engine = new DecisionEngine();
    const authorized = engine.decideWorkflowLifecycle(candidate);
    expect(authorized.outcome).toBe('authorized');
    if (authorized.outcome !== 'authorized') return;
    const claim = { userId: candidate.context.userId, workflow: 'hotel' as const, operation: 'pause' as const,
      workflowId: 'source-1', expectedRevision: 4, expectedLifecycleStatus: 'active' as const };
    const permit = engine.issueWorkflowMutationPermit(authorized, claim);
    expect(() => consumeWorkflowMutationPermit(permit, claim)).not.toThrow();
    expect(() => consumeWorkflowMutationPermit(permit, claim)).toThrow(/authorization/i);
    expect(() => engine.issueWorkflowMutationPermit(authorized, claim)).toThrow(/already been issued/i);
  });

  it('allows a switch to pause each exact active competing workflow from the CORE snapshot', () => {
    const candidate = result('switch');
    candidate.context.pausedSessions = [
      session('restaurant', 'competing-1', 2, 'active', { location: 'Galle' }),
    ];
    const engine = new DecisionEngine();
    const authorized = engine.decideWorkflowLifecycle(candidate);
    if (authorized.outcome !== 'authorized') throw new Error('switch was not authorized');
    const exactCompetitor = { userId: candidate.context.userId, workflow: 'restaurant' as const,
      operation: 'pause' as const, workflowId: 'competing-1', expectedRevision: 2,
      expectedLifecycleStatus: 'active' as const };
    expect(() => engine.issueWorkflowMutationPermit(authorized, exactCompetitor)).not.toThrow();
    expect(() => engine.issueWorkflowMutationPermit(authorized, { ...exactCompetitor,
      workflowId: 'introduced-after-decision' })).toThrow(/does not cover/i);
    expect(() => engine.issueWorkflowMutationPermit(authorized, { ...exactCompetitor,
      workflow: 'restaurant', expectedLifecycleStatus: 'paused' })).toThrow(/does not cover/i);
  });

  it('rejects forged decisions, another workflow, another operation and another user', () => {
    const candidate = result('switch');
    const engine = new DecisionEngine();
    const authorized = engine.decideWorkflowLifecycle(candidate);
    if (authorized.outcome !== 'authorized') throw new Error('fixture was not authorized');
    const wrong = [
      { userId: candidate.context.userId, workflow: 'restaurant', operation: 'pause', workflowId: 'source-1', expectedRevision: 4, expectedLifecycleStatus: 'active' },
      { userId: candidate.context.userId, workflow: 'hotel', operation: 'resume', workflowId: 'source-1', expectedRevision: 4, expectedLifecycleStatus: 'active' },
      { userId: 'another-user', workflow: 'hotel', operation: 'pause', workflowId: 'source-1', expectedRevision: 4, expectedLifecycleStatus: 'active' },
    ] as const;
    for (const claim of wrong) expect(() => engine.issueWorkflowMutationPermit(authorized, claim as any)).toThrow();
    expect(() => engine.issueWorkflowMutationPermit({ ...authorized } as any,
      { userId: candidate.context.userId, workflow: 'hotel', operation: 'pause', workflowId: 'source-1', expectedRevision: 4,
        expectedLifecycleStatus: 'active' })).toThrow(/did not authorize/i);
  });
});
