/**
 * Pure ESM computational models for comparing reactive agent coordination:
 * 1. Cyclic effect() + "##STOP##" string sentinels (reproducing @paulkinlan/reactive-agent collapse)
 * 2. Deterministic Statechart + read-only derived UI Signals
 * 3. Tuple-Space Blackboard with pattern predicates & fixed-point convergence
 * 4. Dedicated Web Worker Actor Supervisor over MessageChannel
 */

export const STATECHART_STATES = Object.freeze([
  "idle",
  "interviewing",
  "awaiting_human",
  "fact_checking",
  "revising",
  "done",
]);

export const STATECHART_EVENTS = Object.freeze([
  "START_INTERVIEW",
  "ASK_HUMAN",
  "SUBMIT_HUMAN_ANSWER",
  "VERIFICATION_PASSED",
  "NEEDS_CLARIFICATION",
  "FINALIZE_DRAFT",
  "RESET",
]);

/** @type {Record<string, readonly string[]>} */
const ALLOWED_EVENTS_BY_STATE = Object.freeze({
  idle: ["START_INTERVIEW", "RESET"],
  interviewing: ["ASK_HUMAN", "RESET"],
  awaiting_human: ["SUBMIT_HUMAN_ANSWER", "RESET"],
  fact_checking: ["VERIFICATION_PASSED", "NEEDS_CLARIFICATION", "RESET"],
  revising: ["FINALIZE_DRAFT", "RESET"],
  done: ["RESET"],
});

/**
 * @typedef {{
 *   id: string,
 *   text: string,
 *   verified: boolean,
 *   confidence: number,
 *   turn: number,
 *   clarifiedBy?: string,
 * }} StatechartClaim
 */

/**
 * @typedef {{
 *   topic: string,
 *   turns: number,
 *   maxTurns: number,
 *   pendingQuestion: string,
 *   claims: StatechartClaim[],
 *   draft: string,
 *   finalDraft: string,
 *   verificationPassed: boolean,
 *   illegalBlocked: number,
 *   effectsExecuted: number,
 * }} StatechartContext
 */

/**
 * Create a clean initial context object for the statechart reducer.
 * @param {string} [topic]
 * @returns {StatechartContext}
 */
export function createInitialStatechartContext(topic = "Edge agent coordination") {
  return {
    topic,
    turns: 0,
    maxTurns: 3,
    pendingQuestion: "",
    claims: [],
    draft: "",
    finalDraft: "",
    verificationPassed: false,
    illegalBlocked: 0,
    effectsExecuted: 0,
  };
}

/**
 * @param {StatechartContext} ctx
 * @returns {StatechartContext}
 */
function cloneCtx(ctx) {
  return {
    ...ctx,
    claims: Array.isArray(ctx.claims) ? ctx.claims.map((c) => ({ ...c })) : [],
  };
}

/**
 * Pure deterministic statechart transition reducer.
 * @param {string} state
 * @param {{ type: string, payload?: Record<string, unknown> }} event
 * @param {StatechartContext} [ctx]
 */
export function transition(state, event, ctx = createInitialStatechartContext()) {
  const safeCtx = cloneCtx(ctx);
  const eventType = event && typeof event.type === "string" ? event.type : "UNKNOWN";
  const payload = event && event.payload && typeof event.payload === "object" ? event.payload : {};

  if (!/** @type {readonly string[]} */ (STATECHART_STATES).includes(state)) {
    return {
      nextState: "idle",
      nextCtx: { ...safeCtx, illegalBlocked: safeCtx.illegalBlocked + 1 },
      valid: false,
      reason: `Unknown state "${state}" rejected; reverted guard check`,
      effects: [],
    };
  }

  if (eventType === "RESET") {
    const topic = typeof payload.topic === "string" && payload.topic.trim()
      ? payload.topic.trim()
      : safeCtx.topic;
    return {
      nextState: "idle",
      nextCtx: createInitialStatechartContext(topic),
      valid: true,
      reason: `Reset statechart from ${state} to idle`,
      effects: [{ kind: "ui.reset", state: "idle" }],
    };
  }

  const allowed = ALLOWED_EVENTS_BY_STATE[state] || [];
  if (!allowed.includes(eventType)) {
    return {
      nextState: state,
      nextCtx: { ...safeCtx, illegalBlocked: safeCtx.illegalBlocked + 1 },
      valid: false,
      reason: `Blocked ${eventType} in state "${state}"; allowed: [${allowed.join(", ")}]`,
      effects: [],
    };
  }

  switch (state) {
    case "idle": {
      const topic = typeof payload.topic === "string" && payload.topic.trim()
        ? payload.topic.trim()
        : safeCtx.topic;
      if (!topic) {
        return {
          nextState: state,
          nextCtx: { ...safeCtx, illegalBlocked: safeCtx.illegalBlocked + 1 },
          valid: false,
          reason: "Guard failed: START_INTERVIEW requires non-empty topic",
          effects: [],
        };
      }
      const nextCtx = {
        ...createInitialStatechartContext(topic),
        effectsExecuted: safeCtx.effectsExecuted + 1,
      };
      return {
        nextState: "interviewing",
        nextCtx,
        valid: true,
        reason: `Started interview on "${topic}"`,
        effects: [{ kind: "agent.interviewer.prepare", topic }],
      };
    }

    case "interviewing": {
      const question = typeof payload.question === "string" && payload.question.trim()
        ? payload.question.trim()
        : `Clarify primary mechanism for turn ${safeCtx.turns + 1}`;
      const nextCtx = {
        ...safeCtx,
        turns: safeCtx.turns + 1,
        pendingQuestion: question,
        verificationPassed: false,
        effectsExecuted: safeCtx.effectsExecuted + 1,
      };
      return {
        nextState: "awaiting_human",
        nextCtx,
        valid: true,
        reason: `Dispatched question #${nextCtx.turns} to human`,
        effects: [{ kind: "ui.prompt_human", turn: nextCtx.turns, question }],
      };
    }

    case "awaiting_human": {
      const answer = typeof payload.answer === "string" ? payload.answer.trim() : "";
      if (!answer) {
        return {
          nextState: state,
          nextCtx: { ...safeCtx, illegalBlocked: safeCtx.illegalBlocked + 1 },
          valid: false,
          reason: "Guard failed: SUBMIT_HUMAN_ANSWER requires non-empty answer",
          effects: [],
        };
      }
      const confidence = typeof payload.confidence === "number" ? payload.confidence : 0.88;
      const claimId = `claim-${safeCtx.claims.length + 1}`;
      const priorClaims = confidence >= 0.6
        ? safeCtx.claims.map((c) =>
            !c.verified && c.confidence < 0.6 && !c.clarifiedBy
              ? { ...c, clarifiedBy: claimId }
              : c
          )
        : safeCtx.claims;
      const nextClaims = [
        ...priorClaims,
        {
          id: claimId,
          text: answer,
          verified: false,
          confidence,
          turn: safeCtx.turns,
        },
      ];
      const nextCtx = {
        ...safeCtx,
        pendingQuestion: "",
        claims: nextClaims,
        verificationPassed: false,
        effectsExecuted: safeCtx.effectsExecuted + 1,
      };
      return {
        nextState: "fact_checking",
        nextCtx,
        valid: true,
        reason: `Recorded ${claimId} from human response; routing to fact-checker`,
        effects: [{ kind: "agent.fact_checker.verify", claimId }],
      };
    }

    case "fact_checking": {
      if (eventType === "NEEDS_CLARIFICATION") {
        const question = typeof payload.question === "string" && payload.question.trim()
          ? payload.question.trim()
          : "Provide source citation for unverified claim";
        const nextCtx = {
          ...safeCtx,
          pendingQuestion: question,
          verificationPassed: false,
          effectsExecuted: safeCtx.effectsExecuted + 1,
        };
        return {
          nextState: "awaiting_human",
          nextCtx,
          valid: true,
          reason: `Fact-checker requested clarification: ${question}`,
          effects: [{ kind: "ui.prompt_human", question }],
        };
      }

      // VERIFICATION_PASSED
      if (safeCtx.claims.length === 0) {
        return {
          nextState: state,
          nextCtx: { ...safeCtx, illegalBlocked: safeCtx.illegalBlocked + 1 },
          valid: false,
          reason: "Guard failed: VERIFICATION_PASSED requires at least one recorded claim",
          effects: [],
        };
      }
      const hasLowConfidence =
        safeCtx.claims.some((c) => c.confidence < 0.6 && !c.clarifiedBy) &&
        payload.override !== true;
      if (hasLowConfidence) {
        return {
          nextState: state,
          nextCtx: { ...safeCtx, illegalBlocked: safeCtx.illegalBlocked + 1 },
          valid: false,
          reason: "Guard failed: claim confidence < 0.60 requires clarification",
          effects: [],
        };
      }
      const verifiedClaims = safeCtx.claims.map((c) => ({ ...c, verified: true }));
      const draft = verifiedClaims.map((c) => `[verified] ${c.text}`).join(" | ");
      const nextCtx = {
        ...safeCtx,
        claims: verifiedClaims,
        verificationPassed: true,
        draft,
        effectsExecuted: safeCtx.effectsExecuted + 1,
      };
      return {
        nextState: "revising",
        nextCtx,
        valid: true,
        reason: `Verified ${verifiedClaims.length} claim(s); assembled revision draft`,
        effects: [{ kind: "agent.drafter.assemble", verifiedCount: verifiedClaims.length }],
      };
    }

    case "revising": {
      if (!safeCtx.verificationPassed || safeCtx.claims.some((c) => !c.verified)) {
        return {
          nextState: state,
          nextCtx: { ...safeCtx, illegalBlocked: safeCtx.illegalBlocked + 1 },
          valid: false,
          reason: "Guard failed: FINALIZE_DRAFT blocked until all claims pass verification",
          effects: [],
        };
      }
      const summary = typeof payload.summary === "string" && payload.summary.trim()
        ? payload.summary.trim()
        : safeCtx.draft || `Finalized report on ${safeCtx.topic}`;
      const nextCtx = {
        ...safeCtx,
        finalDraft: summary,
        effectsExecuted: safeCtx.effectsExecuted + 1,
      };
      return {
        nextState: "done",
        nextCtx,
        valid: true,
        reason: "Published verified draft; reached terminal state done",
        effects: [{ kind: "ui.publish_complete", summary }],
      };
    }

    default:
      return {
        nextState: state,
        nextCtx: { ...safeCtx, illegalBlocked: safeCtx.illegalBlocked + 1 },
        valid: false,
        reason: `Blocked ${eventType} in terminal state "${state}"`,
        effects: [],
      };
  }
}

/**
 * Derive a deeply frozen read-only UI signal projection from state and context.
 * UI components read this projection only; they never write back into state transitions.
 * @param {string} state
 * @param {ReturnType<typeof createInitialStatechartContext>} ctx
 */
export function deriveUiSignals(state, ctx) {
  const allowed = ALLOWED_EVENTS_BY_STATE[state] || [];
  const blocked = STATECHART_EVENTS.filter((ev) => !allowed.includes(ev));
  const unresolvedCount = ctx.claims.filter((c) => !c.verified).length;
  const stageIndex = Math.max(0, /** @type {readonly string[]} */ (STATECHART_STATES).indexOf(state));
  const progressPct = Math.round((stageIndex / (STATECHART_STATES.length - 1)) * 100);

  return Object.freeze({
    activeState: state,
    allowedEvents: Object.freeze([...allowed]),
    blockedEvents: Object.freeze([...blocked]),
    canSubmitHuman: state === "awaiting_human",
    canPublish: state === "revising" && ctx.verificationPassed && unresolvedCount === 0,
    isTerminal: state === "done",
    turnCount: ctx.turns,
    claimCount: ctx.claims.length,
    unresolvedCount,
    illegalBlocked: ctx.illegalBlocked,
    effectsExecuted: ctx.effectsExecuted,
    progressPct,
    statusLabel: `${state} (${ctx.claims.length} claims, ${unresolvedCount} unverified)`,
  });
}

/**
 * Stateful controller wrapping the pure statechart reducer + event log.
 * @param {ReturnType<typeof createInitialStatechartContext>} [initialCtx]
 */
export function createStatechartMachine(initialCtx = createInitialStatechartContext()) {
  const baseCtx = cloneCtx(initialCtx);
  let state = "idle";
  let ctx = cloneCtx(initialCtx);
  /** @type {Array<{ type: string, payload?: Record<string, unknown> }>} */
  const eventLog = [];
  /** @type {Array<{ step: number, event: string, from: string, to: string, valid: boolean, reason: string, effects: Array<Record<string, unknown>> }>} */
  const trace = [];

  /**
   * @param {{ type: string, payload?: Record<string, unknown> }} event
   */
  function dispatch(event) {
    const prevState = state;
    const result = transition(state, event, ctx);
    eventLog.push({
      type: event.type,
      payload: event.payload ? { ...event.payload } : undefined,
    });
    state = result.nextState;
    ctx = result.nextCtx;
    const entry = {
      step: trace.length + 1,
      event: event.type,
      from: prevState,
      to: state,
      valid: result.valid,
      reason: result.reason,
      effects: result.effects,
    };
    trace.push(entry);
    return {
      ...result,
      uiSignals: deriveUiSignals(state, ctx),
      entry,
    };
  }

  return {
    getState: () => state,
    getContext: () => cloneCtx(ctx),
    getUiSignals: () => deriveUiSignals(state, ctx),
    getEventLog: () => eventLog.map((ev) => ({ ...ev, payload: ev.payload ? { ...ev.payload } : undefined })),
    getTrace: () => trace.map((t) => ({ ...t })),
    dispatch,
    replay: () => replayStatechart(eventLog, baseCtx),
  };
}

/**
 * Deterministically replay an event log from idle + initialCtx.
 * @param {Array<{ type: string, payload?: Record<string, unknown> }>} eventLog
 * @param {ReturnType<typeof createInitialStatechartContext>} [initialCtx]
 */
export function replayStatechart(eventLog, initialCtx = createInitialStatechartContext()) {
  let state = "idle";
  let ctx = cloneCtx(initialCtx);
  /** @type {Array<{ step: number, event: string, from: string, to: string, valid: boolean, reason: string }>} */
  const trace = [];

  for (const event of eventLog) {
    const prevState = state;
    const result = transition(state, event, ctx);
    state = result.nextState;
    ctx = result.nextCtx;
    trace.push({
      step: trace.length + 1,
      event: event.type,
      from: prevState,
      to: state,
      valid: result.valid,
      reason: result.reason,
    });
  }

  return {
    state,
    ctx: cloneCtx(ctx),
    uiSignals: deriveUiSignals(state, ctx),
    trace,
  };
}

/**
 * Faithful reproduction of @paulkinlan/reactive-agent cyclic signal + effect() behavior.
 * Demonstrates ping-pong ticks, spurious re-runs, leaked inner effect subscriptions,
 * clean ##STOP## termination when FactChecker completes synchronously without async race,
 * and guard_cap termination when an async FactChecker writeback races with ##STOP##
 * (or when stopSentinel is disabled).
 * @param {{ maxTicks?: number, stopSentinel?: boolean, asyncRace?: boolean, injectIllegalFinalize?: boolean, topic?: string }} [options]
 */
export function runCyclicEffectLoop(options = {}) {
  const maxTicks = typeof options.maxTicks === "number" ? options.maxTicks : 8;
  const stopSentinel = options.stopSentinel !== false;
  const asyncRace = Boolean(options.asyncRace);
  const topic = options.topic || "Edge agent coordination";

  let ticks = 0;
  let spuriousRuns = 0;
  let leakedSubs = 0;
  let corruptedTransitions = 0;
  let terminatedBy = "settled";
  /** @type {{ label: string, isLeaked: boolean, runs: number, run: () => void } | null} */
  let currentObserver = null;
  /** @type {string[]} */
  const trace = [];
  /** @type {Array<{ name: string, get: () => string, peek: () => string, set: (next: string) => Array<{ label: string, isLeaked: boolean, runs: number, run: () => void }>, subCount: () => number }>} */
  const signals = [];
  /** @type {Array<{ deliverAtTick: number, fcValue: string, draftValue: string, reason: string }>} */
  const pendingAsyncWritebacks = [];

  /**
   * @param {string} name
   * @param {string} initialValue
   */
  function createSignal(name, initialValue) {
    let value = initialValue;
    /** @type {Set<{ label: string, isLeaked: boolean, runs: number, run: () => void }>} */
    const subs = new Set();
    const sig = {
      name,
      get() {
        if (currentObserver) {
          subs.add(currentObserver);
        }
        return value;
      },
      peek() {
        return value;
      },
      /** @param {string} next */
      set(next) {
        value = next;
        // Enqueue subscribers in micro-queue style (captured snapshot)
        return [...subs];
      },
      subCount() {
        return subs.size;
      },
    };
    signals.push(sig);
    return sig;
  }

  /** @type {Array<{ label: string, isLeaked: boolean, runs: number, run: () => void }>} */
  const pendingEffects = [];
  /** @type {Set<{ label: string, isLeaked: boolean, runs: number, run: () => void }>} */
  const scheduledSet = new Set();

  /** @param {{ label: string, isLeaked: boolean, runs: number, run: () => void }} eff */
  function scheduleEffect(eff) {
    if (!scheduledSet.has(eff)) {
      scheduledSet.add(eff);
      pendingEffects.push(eff);
    }
  }

  /**
   * @param {string} label
   * @param {() => void} fn
   * @param {{ isLeaked?: boolean }} [effectOpts]
   */
  function createEffect(label, fn, effectOpts = {}) {
    const isLeaked = Boolean(effectOpts.isLeaked);
    const eff = {
      label,
      isLeaked,
      runs: 0,
      run() {
        const prev = currentObserver;
        currentObserver = eff;
        try {
          eff.runs += 1;
          fn();
        } finally {
          currentObserver = prev;
        }
      },
    };
    if (isLeaked) {
      leakedSubs += 1;
    }
    eff.run();
    return eff;
  }

  /**
   * @param {{ set: (next: string) => Array<{ label: string, isLeaked: boolean, runs: number, run: () => void }> }} sig
   * @param {string} nextValue
   */
  function writeSignal(sig, nextValue) {
    const notified = sig.set(nextValue);
    for (const eff of notified) {
      scheduleEffect(eff);
    }
  }

  const topicSig = createSignal("topic", topic);
  const interviewerSig = createSignal("interviewer", "");
  const humanSig = createSignal("human", "");
  const factCheckerSig = createSignal("factChecker", "");
  const draftSig = createSignal("draft", "");

  let turn = 0;
  let initialized = false;

  createEffect("Interviewer.effect", () => {
    const t = topicSig.get();
    const fcMsg = factCheckerSig.get();
    if (!initialized) return;

    ticks += 1;
    if (ticks > maxTicks) return;

    const humanMsg = humanSig.peek();
    if (stopSentinel && humanMsg.includes("##STOP##") && fcMsg.includes("checked-final")) {
      terminatedBy = "sentinel_stop";
      trace.push(`[tick ${ticks}] Interviewer observed ##STOP## + checked-final and halted cleanly`);
      return;
    }

    turn += 1;
    if (fcMsg.includes("partial-check")) {
      spuriousRuns += 1;
      trace.push(
        `[tick ${ticks}] Interviewer spurious re-run #${turn} triggered by FactChecker writeback (${fcMsg})`
      );
    } else {
      trace.push(`[tick ${ticks}] Interviewer emitted question #${turn} for "${t}"`);
    }
    writeSignal(interviewerSig, `Q${turn}: Clarify runtime boundary on ${t}`);
  });

  createEffect("Human.effect", () => {
    const q = interviewerSig.get();
    if (!initialized || !q) return;

    ticks += 1;
    if (ticks > maxTicks) return;

    const shouldStop = turn >= 2 && stopSentinel;
    const reply = shouldStop
      ? `Turn ${turn} claim: State transitions isolate UI ##STOP##`
      : `Turn ${turn} claim: Shared signal cycle at tick ${ticks}`;

    trace.push(`[tick ${ticks}] Human replied (${shouldStop ? "emitted ##STOP## sentinel" : "active turn"})`);

    // Faithful reproduction of nested reactive-agent watcher created without cleanup disposer
    createEffect(`Human.leakedWatcher#${leakedSubs + 1}`, () => {
      const fc = factCheckerSig.get();
      if (fc) {
        spuriousRuns += 1;
      }
    }, { isLeaked: true });
    trace.push(`[tick ${ticks}] Leaked inner Human watcher subscription #${leakedSubs} (missing cleanup disposer)`);

    writeSignal(humanSig, reply);
  });

  createEffect("FactChecker.effect", () => {
    const h = humanSig.get();
    if (!initialized || !h) return;

    ticks += 1;
    if (ticks > maxTicks) return;

    if (h.includes("##STOP##")) {
      const cleanedClaim = h.replace("##STOP##", "").trim();
      trace.push(`[tick ${ticks}] FactChecker completed verification after ##STOP## and wrote checked-final`);
      writeSignal(factCheckerSig, `checked-final: verified "${cleanedClaim}"`);
      writeSignal(draftSig, `VERIFIED_FINAL_DRAFT_TURN_${turn}`);
      return;
    }

    trace.push(`[tick ${ticks}] FactChecker wrote verification status into factCheckerSignal`);
    writeSignal(factCheckerSig, `partial-check: turn ${turn} pending review`);
    writeSignal(draftSig, `UNVERIFIED_DRAFT_TURN_${turn}`);

    if (asyncRace && turn === 1) {
      pendingAsyncWritebacks.push({
        deliverAtTick: 6,
        fcValue: `partial-check: late async writeback from turn 1`,
        draftValue: `DRAFT_MUTATED_AFTER_STOP_TICK_6`,
        reason: `Late async FactChecker writeback from turn 1 clobbered checked-final after ##STOP##`,
      });
    }
  });

  initialized = true;
  writeSignal(topicSig, topic);

  while (pendingEffects.length > 0) {
    if (ticks >= maxTicks) {
      terminatedBy = "guard_cap";
      trace.push(`[guard] Aborted cyclic effect() loop at maxTicks=${maxTicks} (pending queue=${pendingEffects.length})`);
      break;
    }
    const nextEff = pendingEffects.shift();
    if (!nextEff) break;
    scheduledSet.delete(nextEff);
    nextEff.run();

    // Deliver any delayed async FactChecker writebacks scheduled to race after this tick
    for (let i = pendingAsyncWritebacks.length - 1; i >= 0; i -= 1) {
      const wb = pendingAsyncWritebacks[i];
      if (ticks >= wb.deliverAtTick) {
        pendingAsyncWritebacks.splice(i, 1);
        spuriousRuns += 1;
        trace.push(`[async-race] ${wb.reason}`);
        writeSignal(factCheckerSig, wb.fcValue);
        writeSignal(draftSig, wb.draftValue);
      }
    }
  }

  if (options.injectIllegalFinalize) {
    // No transition guard exists in raw signal graph: writing draftSignal succeeds silently
    corruptedTransitions += 1;
    ticks += 1;
    spuriousRuns += 1;
    writeSignal(draftSig, "PUBLISHED_PREMATURELY_WITHOUT_VERIFICATION");
    trace.push(`[corrupt] Out-of-order FINALIZE_DRAFT overwrote draftSignal unguarded (corruptedTransitions=${corruptedTransitions})`);
  }

  return {
    model: "cyclic-effect",
    ticks,
    maxTicks,
    stopSentinel,
    asyncRace,
    spuriousRuns,
    leakedSubs,
    illegalBlocked: 0,
    corruptedTransitions,
    ruleFirings: 0,
    terminatedBy,
    activeSubscriptions: signals.reduce((sum, s) => sum + s.subCount(), 0),
    output: draftSig.peek(),
    trace,
  };
}

/**
 * Pattern matcher for tuple-space blackboard predicates.
 * Supports exact field matches, confidenceLt, confidenceGte, and kindIn.
 * @param {Record<string, unknown>} tuple
 * @param {Record<string, unknown>} pattern
 */
export function matchTuplePattern(tuple, pattern) {
  for (const [key, expected] of Object.entries(pattern)) {
    if (key === "confidenceLt") {
      if (typeof tuple.confidence !== "number" || !(tuple.confidence < Number(expected))) {
        return false;
      }
      continue;
    }
    if (key === "confidenceGte") {
      if (typeof tuple.confidence !== "number" || !(tuple.confidence >= Number(expected))) {
        return false;
      }
      continue;
    }
    if (key === "kindIn") {
      if (!Array.isArray(expected) || !expected.includes(tuple.kind)) {
        return false;
      }
      continue;
    }
    if (tuple[key] !== expected) {
      return false;
    }
  }
  return true;
}

/**
 * @typedef {{
 *   step: number,
 *   ruleId: string,
 *   agent: string,
 *   actorId?: string,
 *   tupleId: string,
 *   dedupeKey: string,
 *   outcome: string,
 * }} BlackboardTraceEntry
 */

/**
 * @typedef {{
 *   tuples: Map<string, Record<string, unknown>>,
 *   firedKeys: Set<string>,
 *   history: BlackboardTraceEntry[],
 *   predicateBlocked: number,
 *   ticks: number,
 *   ruleFirings: number,
 * }} BlackboardSpace
 */

/**
 * @typedef {{
 *   applied: boolean,
 *   ruleId: string,
 *   agent: string,
 *   tupleId: string,
 *   actorId: string,
 *   outcome: string | null,
 *   patches: Array<Record<string, unknown>>,
 * }} BlackboardRulePatchResult
 */

/**
 * @typedef {{
 *   id: string,
 *   agent: string,
 *   description: string,
 *   when: Record<string, unknown>,
 *   act: (tuple: Record<string, unknown>, space: BlackboardSpace) => string | null,
 * }} BlackboardRule
 */

/**
 * Recalculate unresolvedFlags on the primary draft tuple without spurious revision bumps.
 * @param {BlackboardSpace} space
 */
export function recalculateDraftFlags(space) {
  /** @type {Array<Record<string, unknown>>} */
  const claims = [];
  /** @type {Array<Record<string, unknown>>} */
  const escalations = [];
  /** @type {Record<string, unknown> | null} */
  let draft = null;

  for (const tuple of space.tuples.values()) {
    if (tuple.kind === "claim") claims.push(tuple);
    else if (tuple.kind === "escalation") escalations.push(tuple);
    else if (tuple.kind === "draft") draft = tuple;
  }

  if (!draft) return 0;

  const unresolvedClaims = claims.filter((c) => !c.verified || c.disputed).length;
  const unresolvedEscalations = escalations.filter((e) => !e.resolved).length;
  const unresolvedFlags = unresolvedClaims + unresolvedEscalations;

  if (draft.unresolvedFlags !== unresolvedFlags) {
    draft.unresolvedFlags = unresolvedFlags;
    if (unresolvedFlags > 0) {
      draft.published = false;
    }
    draft.revision = Number(draft.revision || 1) + 1;
    draft.updatedBy = "DraftFlagAggregator";
  }
  return unresolvedFlags;
}

/**
 * Apply serializable tuple patches returned by a rule activation (from a Web Worker actor
 * or synchronous evaluator) back into the blackboard space and update draft flags.
 * @param {BlackboardSpace} space
 * @param {ReadonlyArray<Record<string, unknown>>} patches
 */
export function applyBlackboardPatches(space, patches) {
  for (const patch of patches) {
    if (!patch || typeof patch !== "object" || !("id" in patch)) continue;
    space.tuples.set(String(patch.id), { ...patch });
  }
  recalculateDraftFlags(space);
}

/**
 * Pure, serializable rule activation evaluator executed inside Dedicated Web Workers
 * (`/worker-actor.js`) over MessageChannel or in-process for synchronous/Node runs.
 * Returns immutable tuple patches to write back into the blackboard.
 * @param {string} ruleId
 * @param {Record<string, unknown>} tupleSnapshot
 * @param {ReadonlyArray<Record<string, unknown>>} allTuples
 * @param {string} [actorId]
 * @returns {BlackboardRulePatchResult}
 */
export function evaluateBlackboardRuleTask(
  ruleId,
  tupleSnapshot,
  allTuples = [],
  actorId = "main-thread"
) {
  const tuple = { ...tupleSnapshot };
  const tupleId = String(tuple.id || "tuple");

  switch (ruleId) {
    case "escalate-low-confidence": {
      const updatedClaim = {
        ...tuple,
        escalationHandled: true,
        verified: false,
        revision: Number(tuple.revision || 1) + 1,
        updatedBy: "EscalationRouter",
        actorId,
      };
      const escId = `esc-${tupleId}`;
      const escalationTuple = {
        id: escId,
        kind: "escalation",
        claimId: tupleId,
        reason: `Confidence ${Number(tuple.confidence).toFixed(2)} < 0.60`,
        resolved: false,
        applied: false,
        humanNote: "",
        revision: 1,
        updatedBy: "EscalationRouter",
        actorId,
      };
      return {
        applied: true,
        ruleId,
        agent: "EscalationRouter",
        tupleId,
        actorId,
        outcome: `Created ${escId} for low-confidence ${tupleId}`,
        patches: [updatedClaim, escalationTuple],
      };
    }

    case "escalate-disputed-claim": {
      const updatedClaim = {
        ...tuple,
        escalationHandled: true,
        verified: false,
        revision: Number(tuple.revision || 1) + 1,
        updatedBy: "EscalationRouter",
        actorId,
      };
      const escId = `esc-${tupleId}`;
      const escalationTuple = {
        id: escId,
        kind: "escalation",
        claimId: tupleId,
        reason: "Claim marked disputed",
        resolved: false,
        applied: false,
        humanNote: "",
        revision: 1,
        updatedBy: "EscalationRouter",
        actorId,
      };
      return {
        applied: true,
        ruleId,
        agent: "EscalationRouter",
        tupleId,
        actorId,
        outcome: `Created ${escId} for disputed ${tupleId}`,
        patches: [updatedClaim, escalationTuple],
      };
    }

    case "apply-human-escalation": {
      const updatedEsc = {
        ...tuple,
        applied: true,
        revision: Number(tuple.revision || 1) + 1,
        updatedBy: "Reconciler",
        actorId,
      };
      /** @type {Array<Record<string, unknown>>} */
      const patches = [updatedEsc];
      const claimId = String(tuple.claimId || "");
      const matchedClaim = allTuples.find((t) => String(t.id) === claimId);
      if (matchedClaim) {
        patches.push({
          ...matchedClaim,
          verified: true,
          disputed: false,
          confidence: 0.94,
          resolutionNote: String(tuple.humanNote || "Confirmed by operator"),
          revision: Number(matchedClaim.revision || 1) + 1,
          updatedBy: "Reconciler",
          actorId,
        });
      }
      return {
        applied: true,
        ruleId,
        agent: "Reconciler",
        tupleId,
        actorId,
        outcome: `Applied ${tupleId} to ${claimId}`,
        patches,
      };
    }

    case "fact-check-claim": {
      const updatedClaim = {
        ...tuple,
        verified: true,
        evidence: `Cross-checked by ${actorId} against deterministic ledger`,
        revision: Number(tuple.revision || 1) + 1,
        updatedBy: "FactChecker",
        actorId,
      };
      return {
        applied: true,
        ruleId,
        agent: "FactChecker",
        tupleId,
        actorId,
        outcome: `Verified ${tupleId} (confidence=${Number(tuple.confidence).toFixed(2)})`,
        patches: [updatedClaim],
      };
    }

    case "publish-clean-draft": {
      const claims = allTuples.filter((t) => t.kind === "claim");
      if (claims.length === 0 || claims.some((c) => !c.verified || c.disputed)) {
        return {
          applied: false,
          ruleId,
          agent: "Publisher",
          tupleId,
          actorId,
          outcome: null,
          patches: [],
        };
      }
      const updatedDraft = {
        ...tuple,
        published: true,
        revision: Number(tuple.revision || 1) + 1,
        updatedBy: "Publisher",
        actorId,
      };
      const pubId = `pub-${tupleId}`;
      const pubTuple = {
        id: pubId,
        kind: "publication",
        draftId: tupleId,
        status: "published",
        verifiedClaims: claims.length,
        revision: 1,
        updatedBy: "Publisher",
        actorId,
      };
      return {
        applied: true,
        ruleId,
        agent: "Publisher",
        tupleId,
        actorId,
        outcome: `Published ${tupleId} with ${claims.length} verified claim(s)`,
        patches: [updatedDraft, pubTuple],
      };
    }

    default:
      throw new Error(`Unknown blackboard rule: ${ruleId}`);
  }
}

/**
 * @param {string} ruleId
 * @param {Record<string, unknown>} tuple
 * @param {BlackboardSpace} space
 * @returns {string | null}
 */
function runSyncRuleViaPatch(ruleId, tuple, space) {
  const result = evaluateBlackboardRuleTask(
    ruleId,
    tuple,
    [...space.tuples.values()],
    "main-thread"
  );
  if (!result.applied) return null;
  applyBlackboardPatches(space, result.patches);
  return result.outcome;
}

/** @type {readonly BlackboardRule[]} */
export const BLACKBOARD_RULES = Object.freeze([
  {
    id: "escalate-low-confidence",
    agent: "EscalationRouter",
    description: "Route claims with confidence < 0.60 to human escalation",
    when: { kind: "claim", confidenceLt: 0.6, escalationHandled: false },
    act(tuple, space) {
      return runSyncRuleViaPatch("escalate-low-confidence", tuple, space);
    },
  },
  {
    id: "escalate-disputed-claim",
    agent: "EscalationRouter",
    description: "Route disputed claims to human escalation",
    when: { kind: "claim", disputed: true, escalationHandled: false },
    act(tuple, space) {
      return runSyncRuleViaPatch("escalate-disputed-claim", tuple, space);
    },
  },
  {
    id: "apply-human-escalation",
    agent: "Reconciler",
    description: "Apply resolved human escalation back to referenced claim",
    when: { kind: "escalation", resolved: true, applied: false },
    act(tuple, space) {
      return runSyncRuleViaPatch("apply-human-escalation", tuple, space);
    },
  },
  {
    id: "fact-check-claim",
    agent: "FactChecker",
    description: "Verify unverified, undisputed claims with confidence >= 0.60",
    when: { kind: "claim", verified: false, disputed: false, confidenceGte: 0.6 },
    act(tuple, space) {
      return runSyncRuleViaPatch("fact-check-claim", tuple, space);
    },
  },
  {
    id: "publish-clean-draft",
    agent: "Publisher",
    description: "Publish draft once unresolvedFlags === 0 and claims exist",
    when: { kind: "draft", unresolvedFlags: 0, published: false },
    act(tuple, space) {
      return runSyncRuleViaPatch("publish-clean-draft", tuple, space);
    },
  },
]);

/**
 * Create an inspectable tuple-space blackboard.
 * @param {Array<Record<string, unknown>>} [initialTuples]
 * @returns {BlackboardSpace}
 */
export function createBlackboard(initialTuples = []) {
  /** @type {Map<string, Record<string, unknown>>} */
  const tuples = new Map();
  for (const t of initialTuples) {
    tuples.set(String(t.id), { revision: 1, ...t });
  }
  /** @type {BlackboardSpace} */
  const space = {
    tuples,
    firedKeys: new Set(),
    history: [],
    predicateBlocked: 0,
    ticks: 0,
    ruleFirings: 0,
  };
  recalculateDraftFlags(space);
  return space;
}

/**
 * Evaluate blackboard rules synchronously until fixed point (0 matching unfired activations in a pass).
 * Fact-revision dedupe guarantees each (rule.id, tuple.id, revision) executes at most once.
 * @param {BlackboardSpace} space
 * @param {readonly BlackboardRule[]} [rules]
 * @param {number} [maxSteps]
 */
export function runBlackboardToFixedPoint(space, rules = BLACKBOARD_RULES, maxSteps = 32) {
  let steps = 0;
  let firedInRun = 0;
  /** @type {BlackboardTraceEntry[]} */
  const trace = [];

  while (steps < maxSteps) {
    steps += 1;
    space.ticks += 1;
    let firedThisPass = 0;

    for (const rule of rules) {
      const snapshotTuples = [...space.tuples.values()];
      for (const tuple of snapshotTuples) {
        if (!matchTuplePattern(tuple, rule.when)) continue;

        const dedupeKey = `${rule.id}:${tuple.id}:rev${tuple.revision || 1}`;
        if (space.firedKeys.has(dedupeKey)) continue;

        const outcome = rule.act(tuple, space);
        space.firedKeys.add(dedupeKey);
        if (outcome) {
          firedThisPass += 1;
          firedInRun += 1;
          space.ruleFirings += 1;
          const entry = {
            step: space.ticks,
            ruleId: rule.id,
            agent: rule.agent,
            actorId: "main-thread",
            tupleId: String(tuple.id),
            dedupeKey,
            outcome,
          };
          space.history.push(entry);
          trace.push(entry);
        }
      }
    }

    if (firedThisPass === 0) {
      const pendingEscalations = [...space.tuples.values()].filter(
        (t) => t.kind === "escalation" && t.resolved === false
      );
      const waitingForHuman = pendingEscalations.length > 0;
      return {
        converged: true,
        terminatedBy: waitingForHuman ? "fixed_point_awaiting_human" : "fixed_point",
        steps,
        ruleFirings: firedInRun,
        waitingForHuman,
        trace,
      };
    }
  }

  return {
    converged: false,
    terminatedBy: "max_steps_guard",
    steps,
    ruleFirings: firedInRun,
    waitingForHuman: false,
    trace,
  };
}

/**
 * Execute a blackboard rule task in-process with the same retry semantics as ActorSupervisor
 * (deterministic fallback when Dedicated Workers / supervisor are unavailable).
 * @param {ActorTask} task
 * @returns {Promise<ActorTaskResult>}
 */
async function executeTaskInProcessWithRetries(task) {
  let attemptTask = { ...task };
  let retries = 0;
  while (true) {
    try {
      return await processActorTask(attemptTask, "in-process-actor");
    } catch (err) {
      if (retries < 3) {
        const keepFault = attemptTask.simulateCrash === "permanent";
        attemptTask = {
          ...attemptTask,
          simulateCrash: keepFault ? "permanent" : false,
        };
        retries += 1;
        continue;
      }
      throw new Error(`Task ${String(task.id || "task")} exceeded retry cap after crash`);
    }
  }
}

/**
 * Execute matching BLACKBOARD_RULES activations through `/worker-actor.js` via
 * `supervisor.submitTask` over MessageChannel (with deterministic in-process fallback
 * when `supervisor` is omitted), writing returned tuple patches back into `space`
 * until fixed point. Tasks exhausting retries are written as `dead_letter` tuples.
 * @param {BlackboardSpace} space
 * @param {{
 *   supervisor?: ReturnType<typeof createActorSupervisor> | null,
 *   rules?: readonly BlackboardRule[],
 *   maxSteps?: number,
 *   delayMs?: number,
 *   faultRuleId?: string,
 *   faultTupleId?: string,
 *   faultMode?: "transient" | "permanent",
 *   onPass?: (info: { pass: number, dispatched: number, deadLetters: number, space: BlackboardSpace }) => void,
 * }} [options]
 */
export async function runBlackboardWithActors(space, options = {}) {
  const supervisor = options.supervisor || null;
  const rules = options.rules || BLACKBOARD_RULES;
  const maxSteps = typeof options.maxSteps === "number" ? options.maxSteps : 32;
  const delayMs = typeof options.delayMs === "number" ? options.delayMs : supervisor ? 35 : 0;
  const faultRuleId = options.faultRuleId || "";
  const faultTupleId = options.faultTupleId || "";
  const faultMode = options.faultMode === "permanent" ? "permanent" : "transient";
  const onPass = typeof options.onPass === "function" ? options.onPass : null;

  let steps = 0;
  let firedInRun = 0;
  let deadLettersInRun = 0;
  let transientFaultConsumed = false;
  /** @type {BlackboardTraceEntry[]} */
  const trace = [];

  while (steps < maxSteps) {
    steps += 1;
    space.ticks += 1;

    const allTuples = [...space.tuples.values()].map((t) => ({ ...t }));
    /** @type {Set<string>} */
    const claimedTupleIds = new Set();
    /** @type {Array<{ rule: BlackboardRule, tuple: Record<string, unknown>, dedupeKey: string, task: ActorTask }>} */
    const activations = [];

    for (const rule of rules) {
      for (const tuple of allTuples) {
        const tupleId = String(tuple.id);
        if (claimedTupleIds.has(tupleId)) continue;
        if (!matchTuplePattern(tuple, rule.when)) continue;

        const dedupeKey = `${rule.id}:${tupleId}:rev${tuple.revision || 1}`;
        if (space.firedKeys.has(dedupeKey)) continue;

        const matchesFaultRule = Boolean(faultRuleId) && rule.id === faultRuleId;
        const matchesFaultTuple = !faultTupleId || tupleId === faultTupleId;
        const shouldFault =
          matchesFaultRule &&
          matchesFaultTuple &&
          (faultMode === "permanent" || !transientFaultConsumed);
        if (shouldFault && faultMode !== "permanent") {
          transientFaultConsumed = true;
        }

        /** @type {ActorTask} */
        const task = {
          id: `bb-${rule.id}-${tupleId}-r${tuple.revision || 1}`,
          kind: "blackboard_rule",
          ruleId: rule.id,
          role: rule.agent.toLowerCase(),
          topic: `${rule.id}:${tupleId}`,
          tuple: { ...tuple },
          allTuples,
          delayMs,
          simulateCrash: shouldFault ? faultMode : false,
        };
        activations.push({ rule, tuple, dedupeKey, task });
        claimedTupleIds.add(tupleId);
      }
    }

    if (activations.length === 0) {
      const pendingEscalations = [...space.tuples.values()].filter(
        (t) => t.kind === "escalation" && t.resolved === false
      );
      const totalDeadLetters = [...space.tuples.values()].filter(
        (t) => t.kind === "dead_letter"
      ).length;
      const waitingForHuman = pendingEscalations.length > 0;
      const terminatedBy = waitingForHuman
        ? "fixed_point_awaiting_human"
        : totalDeadLetters > 0
          ? "fixed_point_with_dead_letters"
          : "fixed_point";
      return {
        converged: true,
        terminatedBy,
        steps,
        ruleFirings: firedInRun,
        waitingForHuman,
        deadLetters: totalDeadLetters,
        trace,
      };
    }

    const settledList = await Promise.allSettled(
      activations.map((act) =>
        supervisor
          ? supervisor.submitTask(act.task)
          : executeTaskInProcessWithRetries(act.task)
      )
    );

    let firedThisPass = 0;
    let deadLettersThisPass = 0;

    for (let i = 0; i < activations.length; i += 1) {
      const act = activations[i];
      const settled = settledList[i];
      space.firedKeys.add(act.dedupeKey);

      if (settled.status === "fulfilled") {
        const res = settled.value;
        if (res && res.applied && Array.isArray(res.patches) && res.patches.length > 0) {
          applyBlackboardPatches(space, res.patches);
          firedThisPass += 1;
          firedInRun += 1;
          space.ruleFirings += 1;
          const entry = {
            step: space.ticks,
            ruleId: act.rule.id,
            agent: act.rule.agent,
            actorId: res.actorId,
            tupleId: String(act.tuple.id),
            dedupeKey: act.dedupeKey,
            outcome: res.outcome || res.summary,
          };
          space.history.push(entry);
          trace.push(entry);
        }
      } else {
        const errMsg =
          settled.reason instanceof Error ? settled.reason.message : String(settled.reason);
        const dlqId = `dlq-${act.rule.id}-${String(act.tuple.id)}`;
        space.tuples.set(dlqId, {
          id: dlqId,
          kind: "dead_letter",
          ruleId: act.rule.id,
          agent: act.rule.agent,
          tupleId: String(act.tuple.id),
          status: "dead_letter",
          error: errMsg,
          revision: 1,
          updatedBy: "ActorSupervisor",
        });
        recalculateDraftFlags(space);
        deadLettersThisPass += 1;
        deadLettersInRun += 1;
        const entry = {
          step: space.ticks,
          ruleId: act.rule.id,
          agent: act.rule.agent,
          actorId: "supervisor",
          tupleId: String(act.tuple.id),
          dedupeKey: act.dedupeKey,
          outcome: `DEAD_LETTER: ${errMsg}`,
        };
        space.history.push(entry);
        trace.push(entry);
      }
    }

    if (onPass) {
      onPass({
        pass: steps,
        dispatched: activations.length,
        deadLetters: deadLettersInRun,
        space,
      });
    }

    if (firedThisPass === 0 && deadLettersThisPass === 0) {
      const pendingEscalations = [...space.tuples.values()].filter(
        (t) => t.kind === "escalation" && t.resolved === false
      );
      const totalDeadLetters = [...space.tuples.values()].filter(
        (t) => t.kind === "dead_letter"
      ).length;
      const waitingForHuman = pendingEscalations.length > 0;
      return {
        converged: true,
        terminatedBy: waitingForHuman
          ? "fixed_point_awaiting_human"
          : totalDeadLetters > 0
            ? "fixed_point_with_dead_letters"
            : "fixed_point",
        steps,
        ruleFirings: firedInRun,
        waitingForHuman,
        deadLetters: totalDeadLetters,
        trace,
      };
    }
  }

  return {
    converged: false,
    terminatedBy: "max_steps_guard",
    steps,
    ruleFirings: firedInRun,
    waitingForHuman: false,
    deadLetters: deadLettersInRun,
    trace,
  };
}

/**
 * Attempt an out-of-order publish directly against the blackboard predicate guard.
 * @param {BlackboardSpace} space
 */
export function attemptBlackboardIllegalPublish(space) {
  const publishRule = BLACKBOARD_RULES.find((r) => r.id === "publish-clean-draft");
  const draft = [...space.tuples.values()].find((t) => t.kind === "draft");
  if (!publishRule || !draft) {
    return { blocked: true, reason: "Missing draft tuple" };
  }
  if (!matchTuplePattern(draft, publishRule.when)) {
    space.predicateBlocked += 1;
    return {
      blocked: true,
      reason: `Predicate rejected publish-clean-draft: unresolvedFlags=${draft.unresolvedFlags}, published=${draft.published}`,
    };
  }
  return { blocked: false, reason: "Draft met predicate conditions" };
}

/**
 * Run the 3-turn comparison loop on the deterministic statechart engine.
 * @param {{ topic?: string }} [options]
 */
export function runSimpleStatechartLoop(options = {}) {
  const topic = options.topic || "Edge agent coordination";

  const turns = [
    {
      question: "Turn 1: What causes cyclic effect() ping-pong?",
      answer: "Signal subscriptions re-trigger upstream effects without state guards",
      confidence: 0.91,
    },
    {
      question: "Turn 2: Why does ##STOP## fail across multiple agents?",
      answer: "Out-of-band string sentinels do not prevent intermediate signal writes",
      confidence: 0.87,
    },
    {
      question: "Turn 3: How do read-only UI signals prevent cycles?",
      answer: "Derived projections cannot write back into transition reducers",
      confidence: 0.95,
    },
  ];

  // Explicit multi-turn statechart sequence exercising strict transitions across all 6 states
  const cleanMachine = createStatechartMachine(createInitialStatechartContext(topic));
  cleanMachine.dispatch({ type: "START_INTERVIEW", payload: { topic } });
  cleanMachine.dispatch({ type: "ASK_HUMAN", payload: { question: turns[0].question } });
  cleanMachine.dispatch({ type: "SUBMIT_HUMAN_ANSWER", payload: { answer: turns[0].answer, confidence: turns[0].confidence } });
  cleanMachine.dispatch({ type: "NEEDS_CLARIFICATION", payload: { question: turns[1].question } });
  cleanMachine.dispatch({ type: "SUBMIT_HUMAN_ANSWER", payload: { answer: turns[1].answer, confidence: turns[1].confidence } });
  cleanMachine.dispatch({ type: "NEEDS_CLARIFICATION", payload: { question: turns[2].question } });
  cleanMachine.dispatch({ type: "SUBMIT_HUMAN_ANSWER", payload: { answer: turns[2].answer, confidence: turns[2].confidence } });
  cleanMachine.dispatch({ type: "VERIFICATION_PASSED", payload: {} });
  cleanMachine.dispatch({ type: "FINALIZE_DRAFT", payload: { summary: `Verified 3-turn synthesis for ${topic}` } });

  const ctx = cleanMachine.getContext();
  const trace = cleanMachine.getTrace();

  return {
    model: "statechart-signals",
    ticks: trace.length,
    spuriousRuns: 0,
    leakedSubs: 0,
    illegalBlocked: ctx.illegalBlocked,
    ruleFirings: 0,
    terminatedBy: cleanMachine.getState() === "done" ? "terminal_done" : cleanMachine.getState(),
    state: cleanMachine.getState(),
    uiSignals: cleanMachine.getUiSignals(),
    eventLog: cleanMachine.getEventLog(),
    trace,
    machine: cleanMachine,
  };
}

/**
 * Run the 3-turn comparison loop on the tuple-space blackboard engine.
 * @param {{ topic?: string }} [options]
 */
export function runSimpleBlackboardLoop(options = {}) {
  const topic = options.topic || "Edge agent coordination";
  const space = createBlackboard([
    { id: "draft-1", kind: "draft", title: topic, unresolvedFlags: 3, published: false, revision: 1 },
    { id: "claim-1", kind: "claim", text: "Cyclic effect() writes trigger upstream re-runs", verified: false, disputed: false, confidence: 0.91, escalationHandled: false, revision: 1 },
    { id: "claim-2", kind: "claim", text: "##STOP## string tokens do not enforce transition invariants", verified: false, disputed: false, confidence: 0.87, escalationHandled: false, revision: 1 },
    { id: "claim-3", kind: "claim", text: "Fact-revision dedupe guarantees fixed-point termination", verified: false, disputed: false, confidence: 0.95, escalationHandled: false, revision: 1 },
  ]);

  const result = runBlackboardToFixedPoint(space);
  const draft = space.tuples.get("draft-1");

  return {
    model: "blackboard-rules",
    ticks: space.ticks,
    spuriousRuns: 0,
    leakedSubs: 0,
    illegalBlocked: space.predicateBlocked,
    ruleFirings: space.ruleFirings,
    terminatedBy: result.terminatedBy,
    converged: result.converged,
    published: Boolean(draft && draft.published),
    space,
    trace: result.trace,
  };
}

/**
 * Execute the side-by-side 3-turn comparison across all three models.
 * @param {{ topic?: string, stopSentinel?: boolean, asyncRace?: boolean }} [options]
 */
export function runSimpleComparison(options = {}) {
  const asyncRace = options.asyncRace !== undefined ? Boolean(options.asyncRace) : true;
  const cyclic = runCyclicEffectLoop({
    topic: options.topic,
    stopSentinel: options.stopSentinel,
    asyncRace,
  });
  const statechart = runSimpleStatechartLoop({ topic: options.topic });
  const blackboard = runSimpleBlackboardLoop({ topic: options.topic });
  return { cyclic, statechart, blackboard };
}

/**
 * Test an illegal out-of-phase FINALIZE_DRAFT injection across all 3 architectures.
 * Uses mid-interview state so guards are actively exercised.
 * @param {string} [topic]
 */
export function testIllegalTransitionAcrossModels(topic = "Edge agent coordination") {
  const cyclic = runCyclicEffectLoop({
    topic,
    stopSentinel: true,
    asyncRace: true,
    injectIllegalFinalize: true,
  });

  const midMachine = createStatechartMachine(createInitialStatechartContext(topic));
  midMachine.dispatch({ type: "START_INTERVIEW", payload: { topic } });
  midMachine.dispatch({ type: "ASK_HUMAN", payload: { question: "Turn 1: Define actor boundary" } });
  const illegalDispatch = midMachine.dispatch({
    type: "FINALIZE_DRAFT",
    payload: { summary: "Premature unverified publish" },
  });

  const midBlackboard = createBlackboard([
    { id: "draft-1", kind: "draft", title: topic, unresolvedFlags: 1, published: false, revision: 1 },
    { id: "claim-1", kind: "claim", text: "Pending claim awaiting verification", verified: false, disputed: false, confidence: 0.85, escalationHandled: false, revision: 1 },
  ]);
  const bbBlock = attemptBlackboardIllegalPublish(midBlackboard);

  return {
    cyclic,
    statechart: {
      model: "statechart-signals",
      ticks: midMachine.getTrace().length,
      spuriousRuns: 0,
      leakedSubs: 0,
      illegalBlocked: midMachine.getContext().illegalBlocked,
      ruleFirings: 0,
      terminatedBy: `held_at_${midMachine.getState()}`,
      rejectedReason: illegalDispatch.reason,
      trace: midMachine.getTrace(),
      uiSignals: midMachine.getUiSignals(),
    },
    blackboard: {
      model: "blackboard-rules",
      ticks: midBlackboard.ticks,
      spuriousRuns: 0,
      leakedSubs: 0,
      illegalBlocked: midBlackboard.predicateBlocked,
      ruleFirings: midBlackboard.ruleFirings,
      terminatedBy: "predicate_guard_held",
      rejectedReason: bbBlock.reason,
      trace: midBlackboard.history,
    },
  };
}

/**
 * @typedef {{
 *   id?: string,
 *   kind?: string,
 *   ruleId?: string,
 *   role?: string,
 *   topic?: string,
 *   tuple?: Record<string, unknown>,
 *   allTuples?: Array<Record<string, unknown>>,
 *   simulateCrash?: boolean | "transient" | "permanent",
 *   delayMs?: number,
 * }} ActorTask
 */

/**
 * @typedef {{
 *   taskId: string,
 *   actorId: string,
 *   role: string,
 *   status: string,
 *   summary: string,
 *   completedAt: string,
 *   kind?: string,
 *   ruleId?: string,
 *   agent?: string,
 *   tupleId?: string,
 *   applied?: boolean,
 *   outcome?: string | null,
 *   patches?: Array<Record<string, unknown>>,
 * }} ActorTaskResult
 */

/**
 * @typedef {{
 *   postMessage: (data: unknown, transfer?: Transferable[]) => void,
 *   terminate: () => void,
 *   onerror?: ((ev: unknown) => void) | null,
 * }} ActorWorkerLike
 */

/**
 * @typedef {{
 *   poolSize: number,
 *   concurrencyCap: number,
 *   queueDepth: number,
 *   inFlightCount: number,
 *   completedCount: number,
 *   failedFaults: number,
 *   restartCount: number,
 *   deadLetterCount: number,
 *   deadLetters: Array<{ taskId: string, retries: number, error: string, ts: string }>,
 *   actors: Array<{
 *     actorId: string,
 *     state: string,
 *     tasksCompleted: number,
 *     crashes: number,
 *     channelBound: boolean,
 *   }>,
 *   logs: Array<{ seq: number, type: string, detail: string, ts: string }>,
 * }} ActorSupervisorSnapshot
 */

/**
 * Pure task processor shared by Dedicated Web Worker actor (`/worker-actor.js`) and Node unit tests.
 * Supports both general actor tasks and `blackboard_rule` tasks returning tuple patches.
 * @param {ActorTask} task
 * @param {string} [actorId]
 * @returns {Promise<ActorTaskResult>}
 */
export async function processActorTask(task, actorId = "actor-1") {
  const delayMs = typeof task.delayMs === "number" ? Math.max(0, Math.min(1000, task.delayMs)) : 35;
  if (delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  if (
    task.simulateCrash === true ||
    task.simulateCrash === "transient" ||
    task.simulateCrash === "permanent"
  ) {
    throw new Error(`Actor ${actorId} faulted on task ${String(task.id || "task")}`);
  }

  const taskId = String(task.id || "task");
  if (task.kind === "blackboard_rule" && typeof task.ruleId === "string" && task.tuple) {
    const ruleResult = evaluateBlackboardRuleTask(
      task.ruleId,
      task.tuple,
      Array.isArray(task.allTuples) ? task.allTuples : [task.tuple],
      actorId
    );
    return {
      taskId,
      actorId,
      role: task.role || ruleResult.agent.toLowerCase(),
      status: "completed",
      kind: "blackboard_rule",
      ruleId: ruleResult.ruleId,
      agent: ruleResult.agent,
      tupleId: ruleResult.tupleId,
      applied: ruleResult.applied,
      outcome: ruleResult.outcome,
      patches: ruleResult.patches,
      summary: `[${actorId}/${ruleResult.agent}] ${ruleResult.outcome || `No-op for ${ruleResult.ruleId}`}`,
      completedAt: new Date().toISOString(),
    };
  }

  const role = task.role || "fact_checker";
  const topic = task.topic || "blackboard claim";
  return {
    taskId,
    actorId,
    role,
    status: "completed",
    summary: `[${actorId}/${role}] Processed "${topic}"`,
    completedAt: new Date().toISOString(),
  };
}

/**
 * Create a supervised Dedicated Web Worker actor pool over MessageChannel.
 * Supports browser Worker + MessageChannel and injectable createWorker in Node tests.
 * @param {{
 *   poolSize?: number,
 *   createWorker?: (actorId: string) => ActorWorkerLike,
 *   onUpdate?: (snapshot: ActorSupervisorSnapshot) => void,
 * }} [options]
 */
export function createActorSupervisor(options = {}) {
  const poolSize = typeof options.poolSize === "number" && options.poolSize > 0 ? options.poolSize : 2;
  const onUpdate = typeof options.onUpdate === "function" ? options.onUpdate : () => {};
  /**
   * @param {string} actorId
   * @returns {ActorWorkerLike}
   */
  const defaultCreateWorker = (actorId) => {
    const WorkerCtor = /** @type {{ Worker?: new (url: string, opts?: { type?: string, name?: string }) => ActorWorkerLike }} */ (
      globalThis
    ).Worker;
    if (typeof WorkerCtor !== "function") {
      throw new Error("Global Worker constructor unavailable; pass createWorker option");
    }
    return new WorkerCtor("/worker-actor.js", { type: "module", name: actorId });
  };
  const createWorker = typeof options.createWorker === "function" ? options.createWorker : defaultCreateWorker;

  /** @typedef {{ task: ActorTask & { id: string }, retries: number, resolve: (value: ActorTaskResult) => void, reject: (err: Error) => void }} QueueItem */

  /** @type {QueueItem[]} */
  const queue = [];
  /** @type {Array<{ actorId: string, state: string, tasksCompleted: number, crashes: number, channelBound: boolean, worker: ActorWorkerLike | null, port1: MessagePort | null, currentItem: QueueItem | null }>} */
  const actors = [];
  /** @type {Array<{ seq: number, type: string, detail: string, ts: string }>} */
  const logs = [];
  /** @type {Array<{ taskId: string, retries: number, error: string, ts: string }>} */
  const deadLetters = [];
  let completedCount = 0;
  let failedFaults = 0;
  let restartCount = 0;
  let deadLetterCount = 0;
  let seq = 0;
  let disposed = false;

  /**
   * @param {string} type
   * @param {string} detail
   */
  function logEvent(type, detail) {
    logs.push({ seq: logs.length + 1, type, detail, ts: new Date().toISOString() });
    if (logs.length > 60) logs.shift();
  }

  /** @returns {ActorSupervisorSnapshot} */
  function snapshot() {
    const snap = {
      poolSize,
      concurrencyCap: poolSize,
      queueDepth: queue.length,
      inFlightCount: actors.filter((a) => a.currentItem !== null).length,
      completedCount,
      failedFaults,
      restartCount,
      deadLetterCount,
      deadLetters: deadLetters.map((d) => ({ ...d })),
      actors: actors.map((a) => ({
        actorId: a.actorId,
        state: a.state,
        tasksCompleted: a.tasksCompleted,
        crashes: a.crashes,
        channelBound: a.channelBound,
      })),
      logs: logs.map((l) => ({ ...l })),
    };
    onUpdate(snap);
    return snap;
  }

  /**
   * @param {number} slotIndex
   * @param {boolean} [isRestart]
   */
  function spawnActor(slotIndex, isRestart = false) {
    const actorId = `actor-${slotIndex + 1}`;
    const worker = createWorker(actorId);
    const channel = new MessageChannel();

    const slot = actors[slotIndex] || {
      actorId,
      state: "idle",
      tasksCompleted: 0,
      crashes: 0,
      channelBound: false,
      worker: null,
      port1: null,
      currentItem: null,
    };

    slot.worker = worker;
    slot.port1 = channel.port1;
    slot.channelBound = true;
    slot.state = "idle";
    actors[slotIndex] = slot;

    channel.port1.onmessage = (ev) => {
      if (disposed) return;
      const msg = ev.data || {};
      if (msg.type === "TASK_RESULT") {
        const active = slot.currentItem;
        slot.currentItem = null;
        slot.state = "idle";
        slot.tasksCompleted += 1;
        completedCount += 1;
        logEvent("TASK_RESULT", `${actorId} completed ${String(msg.taskId)}`);
        if (active) active.resolve(msg.result);
        pumpQueue();
        snapshot();
      } else if (msg.type === "ACTOR_FAULT") {
        handleActorFault(slotIndex, String(msg.error || "Reported actor fault"));
      }
    };

    worker.onerror = (err) => {
      if (disposed) return;
      const msg = err && typeof err === "object" && "message" in err ? String(err.message) : "Worker onerror";
      handleActorFault(slotIndex, msg);
    };

    worker.postMessage({ type: "INIT_PORT", actorId }, [channel.port2]);
    logEvent(isRestart ? "ACTOR_RESTARTED" : "INIT_CHANNEL", `${actorId} bound new MessageChannel`);
  }

  /**
   * @param {number} slotIndex
   * @param {string} reason
   */
  function handleActorFault(slotIndex, reason) {
    const slot = actors[slotIndex];
    if (!slot || disposed) return;

    failedFaults += 1;
    slot.crashes += 1;
    slot.state = "restarting";
    slot.channelBound = false;

    const interrupted = slot.currentItem;
    slot.currentItem = null;

    try {
      if (slot.port1) slot.port1.close();
    } catch {
      // Ignore already-closed port
    }
    try {
      if (slot.worker) slot.worker.terminate();
    } catch {
      // Ignore already-terminated worker
    }

    logEvent("FAULT_DETECTED", `${slot.actorId} terminated: ${reason}`);

    if (interrupted) {
      if (interrupted.retries < 3) {
        const keepFault = interrupted.task.simulateCrash === "permanent";
        const retriedTask = {
          ...interrupted.task,
          simulateCrash: keepFault ? /** @type {"permanent"} */ ("permanent") : false,
        };
        queue.unshift({
          task: retriedTask,
          retries: interrupted.retries + 1,
          resolve: interrupted.resolve,
          reject: interrupted.reject,
        });
        logEvent("TASK_REQUEUED", `Requeued ${String(interrupted.task.id)} (attempt ${interrupted.retries + 2})`);
      } else {
        deadLetterCount += 1;
        const err = new Error(`Task ${String(interrupted.task.id)} exceeded retry cap after crash`);
        deadLetters.push({
          taskId: String(interrupted.task.id),
          retries: interrupted.retries,
          error: err.message,
          ts: new Date().toISOString(),
        });
        if (deadLetters.length > 30) deadLetters.shift();
        logEvent(
          "TASK_DEAD_LETTER",
          `${String(interrupted.task.id)} routed to dead-letter after ${interrupted.retries + 1} attempts`
        );
        interrupted.reject(err);
      }
    }

    restartCount += 1;
    spawnActor(slotIndex, true);
    pumpQueue();
    snapshot();
  }

  function pumpQueue() {
    if (disposed) return;
    for (let i = 0; i < actors.length; i += 1) {
      const slot = actors[i];
      if (slot.state === "idle" && slot.currentItem === null && queue.length > 0 && slot.port1) {
        const nextItem = queue.shift();
        if (!nextItem) break;
        slot.currentItem = nextItem;
        slot.state = "busy";
        logEvent("DISPATCH", `${slot.actorId} -> ${String(nextItem.task.id)}`);
        slot.port1.postMessage({ type: "RUN_TASK", task: nextItem.task });
      }
    }
    if (queue.length === 0 && actors.every((a) => a.currentItem === null)) {
      logEvent("QUEUE_DRAINED", `Completed=${completedCount}, Restarts=${restartCount}, DeadLetters=${deadLetterCount}`);
    }
  }

  for (let i = 0; i < poolSize; i += 1) {
    spawnActor(i, false);
  }
  snapshot();

  /**
   * @param {ActorTask} task
   * @returns {Promise<ActorTaskResult>}
   */
  function submitTask(task) {
    if (disposed) {
      return Promise.reject(new Error("Actor supervisor is shut down"));
    }
    const id = task.id || `task-${++seq}`;
    const normalized = { ...task, id };
    return new Promise((resolve, reject) => {
      queue.push({ task: normalized, retries: 0, resolve, reject });
      pumpQueue();
      snapshot();
    });
  }

  /**
   * @param {ActorTask[]} tasks
   * @returns {Promise<ActorTaskResult[]>}
   */
  function submitBatch(tasks) {
    return Promise.all(tasks.map((t) => submitTask(t)));
  }

  /**
   * Inject a fault on the target actor slot. When busy, signals the Dedicated Worker
   * over MessageChannel (`INJECT_FAULT`) so the worker emits `ACTOR_FAULT`; when idle,
   * dispatches a transient fault probe task through the worker.
   * @param {number} [actorIndex]
   */
  function injectCrash(actorIndex = 0) {
    if (disposed) return false;
    const idx = Math.max(0, Math.min(actors.length - 1, actorIndex));
    const slot = actors[idx];
    if (!slot) return false;
    if (slot.state === "busy" && slot.currentItem && slot.port1) {
      slot.port1.postMessage({
        type: "INJECT_FAULT",
        taskId: slot.currentItem.task.id,
        reason: `Injected crash while running ${String(slot.currentItem.task.id)}`,
      });
      return true;
    }
    // If idle, submit an explicit fault task that crashes inside the actor worker
    const faultPromise = submitTask({
      id: `fault-probe-${++seq}`,
      role: "fault_probe",
      topic: "Simulated actor exception",
      simulateCrash: "transient",
      delayMs: 20,
    });
    faultPromise.catch(() => {});
    return true;
  }

  function shutdown() {
    disposed = true;
    while (queue.length > 0) {
      const pending = queue.shift();
      if (pending) pending.reject(new Error("Supervisor shut down"));
    }
    for (const slot of actors) {
      if (slot.currentItem) {
        slot.currentItem.reject(new Error("Supervisor shut down"));
        slot.currentItem = null;
      }
      try {
        if (slot.port1) slot.port1.close();
      } catch {
        // ignore
      }
      try {
        if (slot.worker) slot.worker.terminate();
      } catch {
        // ignore
      }
    }
  }

  return {
    submitTask,
    submitBatch,
    injectCrash,
    getSnapshot: snapshot,
    shutdown,
  };
}
