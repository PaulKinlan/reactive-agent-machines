export declare const STATECHART_STATES: readonly [
  "idle",
  "interviewing",
  "awaiting_human",
  "fact_checking",
  "revising",
  "done"
];

export declare const STATECHART_EVENTS: readonly [
  "START_INTERVIEW",
  "ASK_HUMAN",
  "SUBMIT_HUMAN_ANSWER",
  "VERIFICATION_PASSED",
  "NEEDS_CLARIFICATION",
  "FINALIZE_DRAFT",
  "RESET"
];

export interface StatechartClaim {
  id: string;
  text: string;
  verified: boolean;
  confidence: number;
  turn: number;
  clarifiedBy?: string;
}

export interface StatechartContext {
  topic: string;
  turns: number;
  maxTurns: number;
  pendingQuestion: string;
  claims: StatechartClaim[];
  draft: string;
  finalDraft: string;
  verificationPassed: boolean;
  illegalBlocked: number;
  effectsExecuted: number;
}

export interface StatechartEvent {
  type: string;
  payload?: Record<string, unknown>;
}

export interface StatechartTransitionResult {
  nextState: string;
  nextCtx: StatechartContext;
  valid: boolean;
  reason: string;
  effects: Array<Record<string, unknown>>;
}

export interface DerivedUiSignals {
  readonly activeState: string;
  readonly allowedEvents: readonly string[];
  readonly blockedEvents: readonly string[];
  readonly canSubmitHuman: boolean;
  readonly canPublish: boolean;
  readonly isTerminal: boolean;
  readonly turnCount: number;
  readonly claimCount: number;
  readonly unresolvedCount: number;
  readonly illegalBlocked: number;
  readonly effectsExecuted: number;
  readonly progressPct: number;
  readonly statusLabel: string;
}

export interface StatechartTraceEntry {
  step: number;
  event: string;
  from: string;
  to: string;
  valid: boolean;
  reason: string;
  effects?: Array<Record<string, unknown>>;
}

export interface StatechartMachine {
  getState(): string;
  getContext(): StatechartContext;
  getUiSignals(): DerivedUiSignals;
  getEventLog(): StatechartEvent[];
  getTrace(): StatechartTraceEntry[];
  dispatch(event: StatechartEvent): StatechartTransitionResult & {
    uiSignals: DerivedUiSignals;
    entry: StatechartTraceEntry;
  };
  replay(): {
    state: string;
    ctx: StatechartContext;
    uiSignals: DerivedUiSignals;
    trace: StatechartTraceEntry[];
  };
}

export declare function createInitialStatechartContext(topic?: string): StatechartContext;
export declare function transition(
  state: string,
  event: StatechartEvent,
  ctx?: StatechartContext
): StatechartTransitionResult;
export declare function deriveUiSignals(state: string, ctx: StatechartContext): DerivedUiSignals;
export declare function createStatechartMachine(initialCtx?: StatechartContext): StatechartMachine;
export declare function replayStatechart(
  eventLog: StatechartEvent[],
  initialCtx?: StatechartContext
): {
  state: string;
  ctx: StatechartContext;
  uiSignals: DerivedUiSignals;
  trace: StatechartTraceEntry[];
};

export interface CyclicEffectResult {
  model: "cyclic-effect";
  ticks: number;
  maxTicks: number;
  stopSentinel: boolean;
  asyncRace: boolean;
  spuriousRuns: number;
  leakedSubs: number;
  illegalBlocked: number;
  corruptedTransitions: number;
  ruleFirings: number;
  terminatedBy: string;
  activeSubscriptions: number;
  output: string;
  trace: string[];
}

export declare function runCyclicEffectLoop(options?: {
  maxTicks?: number;
  stopSentinel?: boolean;
  asyncRace?: boolean;
  injectIllegalFinalize?: boolean;
  topic?: string;
}): CyclicEffectResult;

export interface BlackboardRule {
  id: string;
  agent: string;
  description: string;
  when: Record<string, unknown>;
  act: (tuple: Record<string, unknown>, space: BlackboardSpace) => string | null;
}

export interface BlackboardRulePatchResult {
  applied: boolean;
  ruleId: string;
  agent: string;
  tupleId: string;
  actorId: string;
  outcome: string | null;
  patches: Array<Record<string, unknown>>;
}

export interface BlackboardTraceEntry {
  step: number;
  ruleId: string;
  agent: string;
  actorId?: string;
  tupleId: string;
  dedupeKey: string;
  outcome: string;
}

export interface BlackboardSpace {
  tuples: Map<string, Record<string, unknown>>;
  firedKeys: Set<string>;
  history: BlackboardTraceEntry[];
  predicateBlocked: number;
  ticks: number;
  ruleFirings: number;
}

export declare const BLACKBOARD_RULES: readonly BlackboardRule[];
export declare function matchTuplePattern(
  tuple: Record<string, unknown>,
  pattern: Record<string, unknown>
): boolean;
export declare function createBlackboard(initialTuples?: Array<Record<string, unknown>>): BlackboardSpace;
export declare function recalculateDraftFlags(space: BlackboardSpace): number;
export declare function applyBlackboardPatches(
  space: BlackboardSpace,
  patches: ReadonlyArray<Record<string, unknown>>
): void;
export declare function evaluateBlackboardRuleTask(
  ruleId: string,
  tupleSnapshot: Record<string, unknown>,
  allTuples?: ReadonlyArray<Record<string, unknown>>,
  actorId?: string
): BlackboardRulePatchResult;
export declare function runBlackboardToFixedPoint(
  space: BlackboardSpace,
  rules?: readonly BlackboardRule[],
  maxSteps?: number
): {
  converged: boolean;
  terminatedBy: string;
  steps: number;
  ruleFirings: number;
  waitingForHuman: boolean;
  trace: BlackboardTraceEntry[];
};
export declare function runBlackboardWithActors(
  space: BlackboardSpace,
  options?: {
    supervisor?: ActorSupervisor | null;
    rules?: readonly BlackboardRule[];
    maxSteps?: number;
    delayMs?: number;
    faultRuleId?: string;
    faultTupleId?: string;
    faultMode?: "transient" | "permanent";
    onPass?: (info: {
      pass: number;
      dispatched: number;
      deadLetters: number;
      space: BlackboardSpace;
    }) => void;
  }
): Promise<{
  converged: boolean;
  terminatedBy: string;
  steps: number;
  ruleFirings: number;
  waitingForHuman: boolean;
  deadLetters: number;
  trace: BlackboardTraceEntry[];
}>;
export declare function attemptBlackboardIllegalPublish(space: BlackboardSpace): {
  blocked: boolean;
  reason: string;
};

export interface SimpleStatechartResult {
  model: "statechart-signals";
  ticks: number;
  spuriousRuns: number;
  leakedSubs: number;
  illegalBlocked: number;
  ruleFirings: number;
  terminatedBy: string;
  state?: string;
  rejectedReason?: string;
  uiSignals: DerivedUiSignals;
  eventLog?: StatechartEvent[];
  trace: StatechartTraceEntry[];
  machine?: StatechartMachine;
}

export interface SimpleBlackboardResult {
  model: "blackboard-rules";
  ticks: number;
  spuriousRuns: number;
  leakedSubs: number;
  illegalBlocked: number;
  ruleFirings: number;
  terminatedBy: string;
  converged?: boolean;
  published?: boolean;
  rejectedReason?: string;
  space?: BlackboardSpace;
  trace: BlackboardTraceEntry[];
}

export declare function runSimpleStatechartLoop(options?: { topic?: string }): SimpleStatechartResult;
export declare function runSimpleBlackboardLoop(options?: { topic?: string }): SimpleBlackboardResult;
export declare function runSimpleComparison(options?: {
  topic?: string;
  stopSentinel?: boolean;
  asyncRace?: boolean;
}): {
  cyclic: CyclicEffectResult;
  statechart: SimpleStatechartResult;
  blackboard: SimpleBlackboardResult;
};
export declare function testIllegalTransitionAcrossModels(topic?: string): {
  cyclic: CyclicEffectResult;
  statechart: SimpleStatechartResult;
  blackboard: SimpleBlackboardResult;
};

export interface ActorTask {
  id?: string;
  kind?: string;
  ruleId?: string;
  role?: string;
  topic?: string;
  tuple?: Record<string, unknown>;
  allTuples?: Array<Record<string, unknown>>;
  simulateCrash?: boolean | "transient" | "permanent";
  delayMs?: number;
}

export interface ActorTaskResult {
  taskId: string;
  actorId: string;
  role: string;
  status: string;
  summary: string;
  completedAt: string;
  kind?: string;
  ruleId?: string;
  agent?: string;
  tupleId?: string;
  applied?: boolean;
  outcome?: string | null;
  patches?: Array<Record<string, unknown>>;
}

export declare function processActorTask(task: ActorTask, actorId?: string): Promise<ActorTaskResult>;

export interface ActorWorkerLike {
  postMessage(data: unknown, transfer?: unknown[]): void;
  terminate(): void;
  onerror?: ((ev: unknown) => void) | null;
}

export interface ActorSupervisorSnapshot {
  poolSize: number;
  concurrencyCap: number;
  queueDepth: number;
  inFlightCount: number;
  completedCount: number;
  failedFaults: number;
  restartCount: number;
  deadLetterCount: number;
  deadLetters: Array<{ taskId: string; retries: number; error: string; ts: string }>;
  actors: Array<{
    actorId: string;
    state: string;
    tasksCompleted: number;
    crashes: number;
    channelBound: boolean;
  }>;
  logs: Array<{ seq: number; type: string; detail: string; ts: string }>;
}

export interface ActorSupervisor {
  submitTask(task: ActorTask): Promise<ActorTaskResult>;
  submitBatch(tasks: ActorTask[]): Promise<ActorTaskResult[]>;
  injectCrash(actorIndex?: number): boolean;
  getSnapshot(): ActorSupervisorSnapshot;
  shutdown(): void;
}

export declare function createActorSupervisor(options?: {
  poolSize?: number;
  createWorker?: (actorId: string) => ActorWorkerLike;
  onUpdate?: (snapshot: ActorSupervisorSnapshot) => void;
}): ActorSupervisor;
