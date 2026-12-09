import type {
  OrchestrationFlow,
  OrchestrationResult,
} from './Orchestrator.js';

export type ExecutableWorkflow = Exclude<OrchestrationFlow, 'none' | 'profile'>;

export interface WorkflowExecutionResult {
  handled: boolean;
  reply?: string;
}

export type WorkflowExecutor<TContext> = (
  context: TContext,
  plan: OrchestrationResult
) => Promise<WorkflowExecutionResult>;

/**
 * Allow-listed workflow dispatch. The Orchestrator selects the target flow;
 * callers cannot request an arbitrary tool or provider by name.
 */
export class WorkflowExecutorRegistry<TContext> {
  private readonly executors = new Map<ExecutableWorkflow, WorkflowExecutor<TContext>>();

  register(flow: ExecutableWorkflow, executor: WorkflowExecutor<TContext>): void {
    if (this.executors.has(flow)) {
      throw new Error(`Workflow executor already registered: ${flow}`);
    }
    this.executors.set(flow, executor);
  }

  async execute(
    plan: OrchestrationResult,
    context: TContext,
    options: { requireActiveFlow?: boolean } = {}
  ): Promise<WorkflowExecutionResult> {
    // Executors are a backend-operation boundary, not a conversational
    // fallback. Only decisions that represent an already-authorised command
    // or provider execution may reach a vertical implementation.
    if (!isAuthorisedExecutionAction(plan)) {
      return { handled: false };
    }
    const flow = plan.decision.targetFlow;
    if (flow === 'none' || flow === 'profile') return { handled: false };
    if (options.requireActiveFlow && plan.context.activeSession?.flow !== flow) {
      return { handled: false };
    }

    const executor = this.executors.get(flow);
    if (!executor) return { handled: false };
    return executor(context, plan);
  }

  has(flow: ExecutableWorkflow): boolean {
    return this.executors.has(flow);
  }
}

/** DecisionEngine owns intent/clarification/continuation. The registry accepts
 * only concrete operations after that decision has been validated. */
function isAuthorisedExecutionAction(plan: OrchestrationResult): boolean {
  if (plan.decision.action === 'execute_search') return true;
  // These commands only read or page existing results. Booking, resumption,
  // reset and unclassified compatibility commands cannot reach vertical code
  // without an operation-bound CORE transition.
  return plan.decision.action === 'handle_command' &&
    ['details', 'next', 'status'].includes(plan.analysis.command ?? '');
}
