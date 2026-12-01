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

const ALLOWED_EVENTS_BY_STATE = Object.freeze({
  idle: ["START_INTERVIEW", "RESET"],
  interviewing: ["ASK_HUMAN", "RESET"],
  awaiting_human: ["SUBMIT_HUMAN_ANSWER", "RESET"],
  fact_checking: ["VERIFICATION_PASSED", "NEEDS_CLARIFICATION", "RESET"],
  revising: ["FINALIZE_DRAFT", "RESET"],
  done: ["RESET"],
});

/**
 * Create a clean initial context object for the statechart reducer.
 * @param {string} [topic]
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
 * @param {ReturnType<typeof createInitialStatechartContext>} ctx
 */
export function transition(state, event, ctx = createInitialStatechartContext()) {
  const safeCtx = cloneCtx(ctx);
  const eventType = event && typeof event.type === "string" ? event.type : "UNKNOWN";
  const payload = event && event.payload && typeof event.payload === "object" ? event.payload : {};

  if (!STATECHART_STATES.includes(state)) {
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
  const stageIndex = Math.max(0, STATECHART_STATES.indexOf(state));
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
 * Faithful reproduction of @paulkinlan/reactive-agent cyclic signal + effect() collapse.
 * Demonstrates ping-pong ticks, spurious re-runs, leaked inner effect subscriptions,
 * ##STOP## sentinel fragility, and safety guard termination at maxTicks (default 8).
 * @param {{ maxTicks?: number, stopSentinel?: boolean, injectIllegalFinalize?: boolean, topic?: string }} [options]
 */
export function runCyclicEffectLoop(options = {}) {
  const maxTicks = typeof options.maxTicks === "number" ? options.maxTicks : 8;
  const stopSentinel = options.stopSentinel !== false;
  const topic = options.topic || "Edge agent coordination";

  let ticks = 0;
  let spuriousRuns = 0;
  let leakedSubs = 0;
  let corruptedTransitions = 0;
  let terminatedBy = "settled";
  let currentObserver = null;
  const trace = [];
  const signals = [];

  function createSignal(name, initialValue) {
    let value = initialValue;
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

  const pendingEffects = [];
  const scheduledSet = new Set();

  function scheduleEffect(eff) {
    if (!scheduledSet.has(eff)) {
      scheduledSet.add(eff);
      pendingEffects.push(eff);
    }
  }

  function createEffect(label, fn, { isLeaked = false } = {}) {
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
    if (humanMsg.includes("##STOP##") && fcMsg.includes("checked-final")) {
      trace.push(`[tick ${ticks}] Interviewer observed ##STOP## sentinel and halted`);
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
      spuriousRuns += 1;
      trace.push(`[tick ${ticks}] FactChecker reacted after ##STOP## and wrote back to factCheckerSignal (bypassed sentinel)`);
      writeSignal(factCheckerSig, `partial-check: verified "${h.replace("##STOP##", "").trim()}"`);
      writeSignal(draftSig, `DRAFT_MUTATED_AFTER_STOP_TICK_${ticks}`);
      return;
    }

    trace.push(`[tick ${ticks}] FactChecker wrote verification status into factCheckerSignal`);
    writeSignal(factCheckerSig, `partial-check: turn ${turn} pending review`);
    writeSignal(draftSig, `UNVERIFIED_DRAFT_TURN_${turn}`);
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
    scheduledSet.delete(nextEff);
    nextEff.run();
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
 * Recalculate unresolvedFlags on the primary draft tuple without spurious revision bumps.
 * @param {{ tuples: Map<string, Record<string, unknown>>, firedKeys: Set<string>, history: Array<Record<string, unknown>> }} space
 */
export function recalculateDraftFlags(space) {
  const claims = [];
  const escalations = [];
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

export const BLACKBOARD_RULES = Object.freeze([
  {
    id: "escalate-low-confidence",
    agent: "EscalationRouter",
    description: "Route claims with confidence < 0.60 to human escalation",
    when: { kind: "claim", confidenceLt: 0.6, escalationHandled: false },
    act(tuple, space) {
      tuple.escalationHandled = true;
      tuple.verified = false;
      tuple.revision = Number(tuple.revision || 1) + 1;
      tuple.updatedBy = "EscalationRouter";

      const escId = `esc-${tuple.id}`;
      space.tuples.set(escId, {
        id: escId,
        kind: "escalation",
        claimId: tuple.id,
        reason: `Confidence ${Number(tuple.confidence).toFixed(2)} < 0.60`,
        resolved: false,
        applied: false,
        humanNote: "",
        revision: 1,
        updatedBy: "EscalationRouter",
      });
      recalculateDraftFlags(space);
      return `Created ${escId} for low-confidence ${tuple.id}`;
    },
  },
  {
    id: "escalate-disputed-claim",
    agent: "EscalationRouter",
    description: "Route disputed claims to human escalation",
    when: { kind: "claim", disputed: true, escalationHandled: false },
    act(tuple, space) {
      tuple.escalationHandled = true;
      tuple.verified = false;
      tuple.revision = Number(tuple.revision || 1) + 1;
      tuple.updatedBy = "EscalationRouter";

      const escId = `esc-${tuple.id}`;
      space.tuples.set(escId, {
        id: escId,
        kind: "escalation",
        claimId: tuple.id,
        reason: "Claim marked disputed",
        resolved: false,
        applied: false,
        humanNote: "",
        revision: 1,
        updatedBy: "EscalationRouter",
      });
      recalculateDraftFlags(space);
      return `Created ${escId} for disputed ${tuple.id}`;
    },
  },
  {
    id: "apply-human-escalation",
    agent: "Reconciler",
    description: "Apply resolved human escalation back to referenced claim",
    when: { kind: "escalation", resolved: true, applied: false },
    act(tuple, space) {
      tuple.applied = true;
      tuple.revision = Number(tuple.revision || 1) + 1;
      tuple.updatedBy = "Reconciler";

      const claim = space.tuples.get(String(tuple.claimId));
      if (claim) {
        claim.verified = true;
        claim.disputed = false;
        claim.confidence = 0.94;
        claim.resolutionNote = String(tuple.humanNote || "Confirmed by operator");
        claim.revision = Number(claim.revision || 1) + 1;
        claim.updatedBy = "Reconciler";
      }
      recalculateDraftFlags(space);
      return `Applied ${tuple.id} to ${tuple.claimId}`;
    },
  },
  {
    id: "fact-check-claim",
    agent: "FactChecker",
    description: "Verify unverified, undisputed claims with confidence >= 0.60",
    when: { kind: "claim", verified: false, disputed: false, confidenceGte: 0.6 },
    act(tuple, space) {
      tuple.verified = true;
      tuple.evidence = "Cross-checked against deterministic ledger";
      tuple.revision = Number(tuple.revision || 1) + 1;
      tuple.updatedBy = "FactChecker";
      recalculateDraftFlags(space);
      return `Verified ${tuple.id} (confidence=${Number(tuple.confidence).toFixed(2)})`;
    },
  },
  {
    id: "publish-clean-draft",
    agent: "Publisher",
    description: "Publish draft once unresolvedFlags === 0 and claims exist",
    when: { kind: "draft", unresolvedFlags: 0, published: false },
    act(tuple, space) {
      const claims = [...space.tuples.values()].filter((t) => t.kind === "claim");
      if (claims.length === 0 || claims.some((c) => !c.verified || c.disputed)) {
        return null;
      }
      tuple.published = true;
      tuple.revision = Number(tuple.revision || 1) + 1;
      tuple.updatedBy = "Publisher";

      const pubId = `pub-${tuple.id}`;
      space.tuples.set(pubId, {
        id: pubId,
        kind: "publication",
        draftId: tuple.id,
        status: "published",
        verifiedClaims: claims.length,
        revision: 1,
        updatedBy: "Publisher",
      });
      return `Published ${tuple.id} with ${claims.length} verified claim(s)`;
    },
  },
]);

/**
 * Create an inspectable tuple-space blackboard.
 * @param {Array<Record<string, unknown>>} [initialTuples]
 */
export function createBlackboard(initialTuples = []) {
  /** @type {Map<string, Record<string, unknown>>} */
  const tuples = new Map();
  for (const t of initialTuples) {
    tuples.set(String(t.id), { revision: 1, ...t });
  }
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
 * Evaluate blackboard rules until fixed point (0 matching unfired activations in a pass).
 * Fact-revision dedupe guarantees each (rule.id, tuple.id, revision) executes at most once.
 * @param {ReturnType<typeof createBlackboard>} space
 * @param {ReadonlyArray<{ id: string, agent: string, description: string, when: Record<string, unknown>, act: (tuple: Record<string, unknown>, space: ReturnType<typeof createBlackboard>) => string | null }>} [rules]
 * @param {number} [maxSteps]
 */
export function runBlackboardToFixedPoint(space, rules = BLACKBOARD_RULES, maxSteps = 32) {
  let steps = 0;
  let firedInRun = 0;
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
 * Attempt an out-of-order publish directly against the blackboard predicate guard.
 * @param {ReturnType<typeof createBlackboard>} space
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
 * @param {{ topic?: string, stopSentinel?: boolean }} [options]
 */
export function runSimpleComparison(options = {}) {
  const cyclic = runCyclicEffectLoop({ topic: options.topic, stopSentinel: options.stopSentinel });
  const statechart = runSimpleStatechartLoop({ topic: options.topic });
  const blackboard = runSimpleBlackboardLoop({ topic: options.topic });
  return { cyclic, statechart, blackboard };
}

/**
 * Test an illegal out-of-phase FINALIZE_DRAFT injection across all 3 architectures.
 * Uses mid-interview state so guards are actively exercised.
 */
export function testIllegalTransitionAcrossModels(topic = "Edge agent coordination") {
  const cyclic = runCyclicEffectLoop({ topic, injectIllegalFinalize: true });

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
 * Pure task processor shared by Dedicated Web Worker actor and Node unit tests.
 * @param {{ id: string, role?: string, topic?: string, simulateCrash?: boolean, delayMs?: number }} task
 * @param {string} [actorId]
 */
export async function processActorTask(task, actorId = "actor-1") {
  const delayMs = typeof task.delayMs === "number" ? Math.max(0, Math.min(1000, task.delayMs)) : 35;
  if (delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  if (task.simulateCrash) {
    throw new Error(`Actor ${actorId} faulted on task ${task.id}`);
  }
  const role = task.role || "fact_checker";
  const topic = task.topic || "blackboard claim";
  return {
    taskId: task.id,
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
 * @param {{ poolSize?: number, createWorker?: (actorId: string) => { postMessage: (data: unknown, transfer?: Transferable[]) => void, terminate: () => void, onerror?: ((ev: unknown) => void) | null }, onUpdate?: (snapshot: Record<string, unknown>) => void }} [options]
 */
export function createActorSupervisor(options = {}) {
  const poolSize = typeof options.poolSize === "number" && options.poolSize > 0 ? options.poolSize : 2;
  const onUpdate = typeof options.onUpdate === "function" ? options.onUpdate : () => {};
  const defaultCreateWorker = (actorId) => {
    if (typeof Worker !== "function") {
      throw new Error("Global Worker constructor unavailable; pass createWorker option");
    }
    return new Worker("/worker-actor.js", { type: "module", name: actorId });
  };
  const createWorker = typeof options.createWorker === "function" ? options.createWorker : defaultCreateWorker;

  /** @type {Array<{ task: Record<string, unknown>, retries: number, resolve: (value: unknown) => void, reject: (err: Error) => void }>} */
  const queue = [];
  /** @type {Array<{ actorId: string, state: string, tasksCompleted: number, crashes: number, channelBound: boolean, worker: ReturnType<typeof defaultCreateWorker> | null, port1: MessagePort | null, currentItem: { task: Record<string, unknown>, retries: number, resolve: (value: unknown) => void, reject: (err: Error) => void } | null }>} */
  const actors = [];
  const logs = [];
  let completedCount = 0;
  let failedFaults = 0;
  let restartCount = 0;
  let seq = 0;
  let disposed = false;

  function logEvent(type, detail) {
    logs.push({ seq: logs.length + 1, type, detail, ts: new Date().toISOString() });
    if (logs.length > 60) logs.shift();
  }

  function snapshot() {
    const snap = {
      poolSize,
      concurrencyCap: poolSize,
      queueDepth: queue.length,
      inFlightCount: actors.filter((a) => a.currentItem !== null).length,
      completedCount,
      failedFaults,
      restartCount,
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
        logEvent("TASK_RESULT", `${actorId} completed ${msg.taskId}`);
        if (active) active.resolve(msg.result);
        pumpQueue();
        snapshot();
      } else if (msg.type === "ACTOR_FAULT") {
        handleActorFault(slotIndex, msg.error || "Reported actor fault");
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
        const retriedTask = { ...interrupted.task, simulateCrash: false };
        queue.unshift({
          task: retriedTask,
          retries: interrupted.retries + 1,
          resolve: interrupted.resolve,
          reject: interrupted.reject,
        });
        logEvent("TASK_REQUEUED", `Requeued ${String(interrupted.task.id)} (attempt ${interrupted.retries + 2})`);
      } else {
        interrupted.reject(new Error(`Task ${String(interrupted.task.id)} exceeded retry cap after crash`));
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
        slot.currentItem = nextItem;
        slot.state = "busy";
        logEvent("DISPATCH", `${slot.actorId} -> ${String(nextItem.task.id)}`);
        slot.port1.postMessage({ type: "RUN_TASK", task: nextItem.task });
      }
    }
    if (queue.length === 0 && actors.every((a) => a.currentItem === null)) {
      logEvent("QUEUE_DRAINED", `Completed=${completedCount}, Restarts=${restartCount}`);
    }
  }

  for (let i = 0; i < poolSize; i += 1) {
    spawnActor(i, false);
  }
  snapshot();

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

  function submitBatch(tasks) {
    return Promise.all(tasks.map((t) => submitTask(t)));
  }

  function injectCrash(actorIndex = 0) {
    if (disposed) return false;
    const idx = Math.max(0, Math.min(actors.length - 1, actorIndex));
    const slot = actors[idx];
    if (!slot) return false;
    if (slot.currentItem && slot.port1) {
      // Trigger fault inside worker over channel or directly on in-flight work
      handleActorFault(idx, `Injected crash while running ${String(slot.currentItem.task.id)}`);
      return true;
    }
    // If idle, submit an explicit fault task that crashes inside the actor worker
    const faultPromise = submitTask({
      id: `fault-probe-${++seq}`,
      role: "fault_probe",
      topic: "Simulated actor exception",
      simulateCrash: true,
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
