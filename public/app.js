import {
  STATECHART_STATES,
  STATECHART_EVENTS,
  createInitialStatechartContext,
  createStatechartMachine,
  createBlackboard,
  recalculateDraftFlags,
  runBlackboardToFixedPoint,
  runSimpleComparison,
  testIllegalTransitionAcrossModels,
  createActorSupervisor,
} from "/lib/machines.js";
import { highlightElement } from "/lib/syntax-highlight.js";

const announcer = document.getElementById("sr-announcer");
function announce(text) {
  if (announcer) {
    announcer.textContent = text;
  }
}

// --- Tab Management (WAI-ARIA Tabs) ---
const tabButtons = [
  document.getElementById("tab-simple"),
  document.getElementById("tab-complex"),
];
const tabPanels = [
  document.getElementById("panel-simple"),
  document.getElementById("panel-complex"),
];
const activeGearBadge = document.getElementById("active-gear-badge");

function activateTab(index) {
  tabButtons.forEach((btn, i) => {
    const selected = i === index;
    btn.setAttribute("aria-selected", selected ? "true" : "false");
    btn.tabIndex = selected ? 0 : -1;
    if (selected) {
      tabPanels[i].removeAttribute("hidden");
    } else {
      tabPanels[i].setAttribute("hidden", "");
    }
  });
  if (activeGearBadge) {
    activeGearBadge.textContent = index === 0 ? "Gear 1: Simple Tests" : "Gear 2: Complex Stress Test";
  }
  announce(`Switched to ${tabButtons[index].textContent.trim()}`);
}

tabButtons.forEach((btn, idx) => {
  btn.addEventListener("click", () => activateTab(idx));
  btn.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowRight" || ev.key === "ArrowLeft") {
      ev.preventDefault();
      const nextIdx = (idx + 1) % tabButtons.length;
      activateTab(nextIdx);
      tabButtons[nextIdx].focus();
    } else if (ev.key === "Home") {
      ev.preventDefault();
      activateTab(0);
      tabButtons[0].focus();
    } else if (ev.key === "End") {
      ev.preventDefault();
      activateTab(tabButtons.length - 1);
      tabButtons[tabButtons.length - 1].focus();
    }
  });
});

// --- Wire Inspector State ---
let activeWireView = "event-log";
const wireCodeEl = document.getElementById("wire-inspector-code");
const wireTabButtons = [...document.querySelectorAll(".wire-tab-btn")];
const wireBuffers = {
  "event-log": "[]",
  ndjson: "Click 'Stream /api/agent-step' to inspect live abort-aware NDJSON chunks.",
  blackboard: "[]",
  actor: "[]",
};

function renderWireInspector() {
  wireTabButtons.forEach((btn) => {
    const isMatch = btn.dataset.wireView === activeWireView;
    btn.classList.toggle("is-active", isMatch);
    btn.setAttribute("aria-pressed", isMatch ? "true" : "false");
  });
  if (wireCodeEl) {
    const content = wireBuffers[activeWireView] || "";
    const lang = activeWireView === "ndjson" ? "auto" : "json";
    highlightElement(wireCodeEl, content, lang);
  }
}

wireTabButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    activeWireView = btn.dataset.wireView || "event-log";
    renderWireInspector();
  });
});

// --- Tab 1: Simple Tests ---
let stopSentinelEnabled = true;
const simpleGuardBanner = document.getElementById("simple-guard-banner");
const sentinelToggleBtn = document.getElementById("simple-sentinel-btn");

function setCellText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = String(val);
}

function renderSimpleComparison(data, bannerMessage, bannerTone) {
  const { cyclic, statechart, blackboard } = data;

  setCellText("m-cyclic-ticks", cyclic.ticks);
  setCellText("m-cyclic-spurious", cyclic.spuriousRuns);
  setCellText("m-cyclic-leaked", cyclic.leakedSubs);
  setCellText(
    "m-cyclic-blocked",
    cyclic.corruptedTransitions > 0
      ? `0 (${cyclic.corruptedTransitions} corrupted)`
      : cyclic.illegalBlocked
  );
  setCellText("m-cyclic-rules", cyclic.ruleFirings);
  setCellText("m-cyclic-term", cyclic.terminatedBy);

  setCellText("m-sc-ticks", statechart.ticks);
  setCellText("m-sc-spurious", statechart.spuriousRuns);
  setCellText("m-sc-leaked", statechart.leakedSubs);
  setCellText("m-sc-blocked", statechart.illegalBlocked);
  setCellText("m-sc-rules", statechart.ruleFirings);
  setCellText("m-sc-term", statechart.terminatedBy);

  setCellText("m-bb-ticks", blackboard.ticks);
  setCellText("m-bb-spurious", blackboard.spuriousRuns);
  setCellText("m-bb-leaked", blackboard.leakedSubs);
  setCellText("m-bb-blocked", blackboard.illegalBlocked);
  setCellText("m-bb-rules", blackboard.ruleFirings);
  setCellText("m-bb-term", blackboard.terminatedBy);

  setCellText("badge-cyclic", cyclic.terminatedBy);
  setCellText("badge-sc", statechart.terminatedBy);
  setCellText("badge-bb", blackboard.terminatedBy);

  highlightElement(
    document.getElementById("trace-cyclic"),
    cyclic.trace.join("\n"),
    "wire"
  );
  highlightElement(
    document.getElementById("trace-sc"),
    statechart.trace
      .map((t) => `[step ${t.step}] ${t.event}: ${t.from} -> ${t.to} (${t.valid ? "ok" : "BLOCKED"}) | ${t.reason}`)
      .join("\n"),
    "wire"
  );
  highlightElement(
    document.getElementById("trace-bb"),
    blackboard.trace.length > 0
      ? blackboard.trace
          .map((t) => `[pass ${t.step}] ${t.agent}.${t.ruleId} on ${t.tupleId} -> ${t.outcome}`)
          .join("\n")
      : blackboard.rejectedReason || "0 rule activations (predicate held).",
    "wire"
  );

  if (simpleGuardBanner && bannerMessage) {
    simpleGuardBanner.textContent = bannerMessage;
    simpleGuardBanner.className = `status-banner ${bannerTone || ""}`.trim();
  }
}

function executeSimpleLoop() {
  const result = runSimpleComparison({
    topic: "Agent runtime invariants",
    stopSentinel: stopSentinelEnabled,
  });
  renderSimpleComparison(
    result,
    `3-turn loop completed. Cyclic effect() hit safety guard at ${result.cyclic.ticks} ticks (${result.cyclic.spuriousRuns} spurious runs, ${result.cyclic.leakedSubs} leaked subs). Statechart terminated at "${result.statechart.terminatedBy}" and Blackboard converged at "${result.blackboard.terminatedBy}".`,
    "is-ok"
  );
  announce("Simple 3-turn comparison completed across all three models.");
}

function executeIllegalGuardTest() {
  const result = testIllegalTransitionAcrossModels("Agent runtime invariants");
  renderSimpleComparison(
    result,
    `Illegal FINALIZE_DRAFT injected mid-interview: Cyclic effect() accepted premature write (corruptedTransitions=${result.cyclic.corruptedTransitions}), Statechart blocked transition (${result.statechart.rejectedReason}), Blackboard predicate rejected publish (${result.blackboard.rejectedReason}).`,
    "is-warn"
  );
  announce("Illegal transition guard test executed across all three models.");
}

function resetSimpleTests() {
  for (const prefix of ["cyclic", "sc", "bb"]) {
    setCellText(`m-${prefix}-ticks`, 0);
    setCellText(`m-${prefix}-spurious`, 0);
    setCellText(`m-${prefix}-leaked`, 0);
    setCellText(`m-${prefix}-blocked`, 0);
    setCellText(`m-${prefix}-rules`, 0);
    setCellText(`m-${prefix}-term`, "idle");
  }
  setCellText("badge-cyclic", "idle");
  setCellText("badge-sc", "idle");
  setCellText("badge-bb", "idle");
  highlightElement(document.getElementById("trace-cyclic"), "Awaiting run...", "plain");
  highlightElement(document.getElementById("trace-sc"), "Awaiting run...", "plain");
  highlightElement(document.getElementById("trace-bb"), "Awaiting run...", "plain");
  if (simpleGuardBanner) {
    simpleGuardBanner.textContent =
      "Simple tests reset. Run 3-turn comparison or inject an illegal transition.";
    simpleGuardBanner.className = "status-banner";
  }
}

document.getElementById("simple-run-btn")?.addEventListener("click", executeSimpleLoop);
document.getElementById("simple-guard-btn")?.addEventListener("click", executeIllegalGuardTest);
document.getElementById("simple-reset-btn")?.addEventListener("click", resetSimpleTests);
sentinelToggleBtn?.addEventListener("click", () => {
  stopSentinelEnabled = !stopSentinelEnabled;
  sentinelToggleBtn.textContent = `Toggle ##STOP## Sentinel: ${stopSentinelEnabled ? "ON" : "OFF"}`;
  executeSimpleLoop();
});

// --- Tab 2A: Complex App Statechart & Read-Only Signals ---
const complexMachine = createStatechartMachine(
  createInitialStatechartContext("Multi-Agent Editorial Desk")
);
const scButtonsEl = document.getElementById("sc-transition-buttons");
const scFeedbackBanner = document.getElementById("sc-feedback-banner");
const scHumanInput = document.getElementById("sc-human-input");
const scConfidenceInput = document.getElementById("sc-confidence-input");
const scLowConfBtn = document.getElementById("sc-low-conf-btn");
const replayBanner = document.getElementById("replay-status-banner");
const downloadLogLink = document.getElementById("download-log-link");
let currentBlobUrl = null;

scLowConfBtn?.addEventListener("click", () => {
  if (scConfidenceInput) {
    scConfidenceInput.value = "0.42";
    announce("Set statechart claim confidence input to 0.42 (below 0.60 threshold).");
  }
});

function readConfidenceValue() {
  if (!scConfidenceInput) return 0.9;
  const parsed = Number.parseFloat(scConfidenceInput.value);
  if (!Number.isFinite(parsed)) return 0.9;
  return Math.max(0, Math.min(1, parsed));
}

function buildEventPayload(eventType) {
  const ctx = complexMachine.getContext();
  switch (eventType) {
    case "START_INTERVIEW":
      return { topic: "Multi-Agent Editorial Desk" };
    case "ASK_HUMAN":
      return { question: `Turn ${ctx.turns + 1}: Supply verifiable runtime claim` };
    case "SUBMIT_HUMAN_ANSWER":
      return {
        answer: scHumanInput && scHumanInput.value.trim()
          ? scHumanInput.value.trim()
          : "Worker isolates protect state transitions",
        confidence: readConfidenceValue(),
      };
    case "VERIFICATION_PASSED":
      return {};
    case "NEEDS_CLARIFICATION":
      return { question: "Cite Worker MessageChannel recovery invariant" };
    case "FINALIZE_DRAFT":
      return { summary: `Published ${ctx.claims.length} verified claim(s)` };
    case "RESET":
      return { topic: "Multi-Agent Editorial Desk" };
    default:
      return {};
  }
}

function renderStatechartDesk(lastOutcome) {
  const uiSignals = complexMachine.getUiSignals();
  const state = uiSignals.activeState;

  // Highlight active SVG state node
  for (const nodeName of STATECHART_STATES) {
    const g = document.querySelector(`[data-state-node="${nodeName}"]`);
    if (g) {
      g.classList.toggle("is-active", nodeName === state);
    }
  }

  setCellText("sc-active-badge", state);
  setCellText("sig-active-state", uiSignals.activeState);
  setCellText("sig-counts", `${uiSignals.turnCount} / ${uiSignals.claimCount}`);
  setCellText("sig-blocked", uiSignals.illegalBlocked);
  setCellText("sig-can-human", String(uiSignals.canSubmitHuman));
  setCellText("sig-can-publish", String(uiSignals.canPublish));
  setCellText("sig-unresolved", uiSignals.unresolvedCount);

  if (scButtonsEl) {
    const buttons = STATECHART_EVENTS.map((evName) => {
      const allowed = uiSignals.allowedEvents.includes(evName);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = allowed
        ? evName === "RESET"
          ? ""
          : "btn-primary"
        : "btn-illegal-probe";
      btn.textContent = allowed ? evName : `${evName} (Illegal)`;
      btn.addEventListener("click", () => {
        const outcome = complexMachine.dispatch({
          type: evName,
          payload: buildEventPayload(evName),
        });
        renderStatechartDesk(outcome);
      });
      return btn;
    });
    scButtonsEl.replaceChildren(...buttons);
  }

  if (scFeedbackBanner && lastOutcome) {
    scFeedbackBanner.textContent = lastOutcome.reason;
    scFeedbackBanner.className = `status-banner ${lastOutcome.valid ? "is-ok" : "is-warn"}`;
  }

  wireBuffers["event-log"] = JSON.stringify(
    {
      currentState: state,
      uiSignals,
      eventLog: complexMachine.getEventLog(),
    },
    null,
    2
  );
  renderWireInspector();
}

document.getElementById("export-log-btn")?.addEventListener("click", () => {
  const payload = JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      state: complexMachine.getState(),
      eventLog: complexMachine.getEventLog(),
    },
    null,
    2
  );
  wireBuffers["event-log"] = payload;
  activeWireView = "event-log";
  renderWireInspector();

  if (downloadLogLink) {
    if (currentBlobUrl) URL.revokeObjectURL(currentBlobUrl);
    const blob = new Blob([payload], { type: "application/json" });
    currentBlobUrl = URL.createObjectURL(blob);
    downloadLogLink.href = currentBlobUrl;
  }
  announce("Exported deterministic event log JSON.");
});

document.getElementById("replay-log-btn")?.addEventListener("click", () => {
  const replayed = complexMachine.replay();
  const stateMatches = replayed.state === complexMachine.getState();
  const ctxMatches =
    JSON.stringify(replayed.ctx) === JSON.stringify(complexMachine.getContext());
  const uiMatches =
    JSON.stringify(replayed.uiSignals) === JSON.stringify(complexMachine.getUiSignals());
  const exactParity = stateMatches && ctxMatches && uiMatches;

  if (replayBanner) {
    replayBanner.textContent = exactParity
      ? `Deterministic replay verified across ${replayed.trace.length} event(s): final state "${replayed.state}" and read-only UI signals match byte-for-byte.`
      : "Replay mismatch detected.";
    replayBanner.className = `status-banner ${exactParity ? "is-ok" : "is-danger"}`;
  }
  announce(`Replay completed with ${exactParity ? "exact parity" : "mismatch"}.`);
});

// --- Tab 2B: Shared Blackboard Fact Table & Human Escalation ---
const complexBlackboard = createBlackboard([
  {
    id: "draft-1",
    kind: "draft",
    title: "Editorial Desk Synthesis",
    unresolvedFlags: 1,
    published: false,
    revision: 1,
  },
  {
    id: "claim-1",
    kind: "claim",
    text: "Dedicated Web Workers isolate unhandled faults from UI state",
    verified: false,
    disputed: false,
    confidence: 0.91,
    escalationHandled: false,
    revision: 1,
  },
]);
let claimSeq = 1;
const bbTuplesBody = document.getElementById("bb-tuples-tbody");
const bbStatusBadge = document.getElementById("bb-status-badge");
const escalationBox = document.getElementById("escalation-box");
const escalationClaimLabel = document.getElementById("escalation-claim-label");
const escalationNoteInput = document.getElementById("escalation-note");
const escalationForm = document.getElementById("escalation-form");

function getPendingEscalation() {
  for (const tuple of complexBlackboard.tuples.values()) {
    if (tuple.kind === "escalation" && tuple.resolved === false) {
      return tuple;
    }
  }
  return null;
}

function getLatestClaim() {
  const claims = [...complexBlackboard.tuples.values()].filter((t) => t.kind === "claim");
  return claims.length > 0 ? claims[claims.length - 1] : null;
}

function renderBlackboard(convergeInfo) {
  if (bbTuplesBody) {
    const rows = [...complexBlackboard.tuples.values()].map((t) => {
      const tr = document.createElement("tr");

      const tdId = document.createElement("td");
      tdId.className = "mono-cell";
      tdId.textContent = String(t.id);

      const tdKind = document.createElement("td");
      tdKind.className = "mono-cell";
      tdKind.textContent = String(t.kind);

      const tdRev = document.createElement("td");
      tdRev.className = "mono-cell";
      tdRev.textContent = String(t.revision || 1);

      const tdStatus = document.createElement("td");
      tdStatus.className = "mono-cell";
      if (t.kind === "claim") {
        tdStatus.textContent = t.disputed
          ? "disputed"
          : t.verified
            ? "verified"
            : "pending";
      } else if (t.kind === "escalation") {
        tdStatus.textContent = t.resolved ? "resolved" : "awaiting_human";
      } else if (t.kind === "draft") {
        tdStatus.textContent = t.published
          ? "published"
          : `flags=${t.unresolvedFlags}`;
      } else {
        tdStatus.textContent = String(t.status || "ok");
      }

      const tdConf = document.createElement("td");
      tdConf.className = "mono-cell";
      tdConf.textContent = typeof t.confidence === "number" ? t.confidence.toFixed(2) : "-";

      const tdDetail = document.createElement("td");
      tdDetail.textContent = String(
        t.text || t.reason || t.title || (t.verifiedClaims ? `${t.verifiedClaims} claims` : "")
      );

      tr.append(tdId, tdKind, tdRev, tdStatus, tdConf, tdDetail);
      return tr;
    });
    bbTuplesBody.replaceChildren(...rows);
  }

  const pendingEsc = getPendingEscalation();
  if (escalationBox && escalationClaimLabel) {
    if (pendingEsc) {
      escalationBox.removeAttribute("hidden");
      escalationClaimLabel.textContent = `${pendingEsc.claimId}: ${pendingEsc.reason}`;
    } else {
      escalationBox.setAttribute("hidden", "");
    }
  }

  if (bbStatusBadge) {
    const term = convergeInfo ? convergeInfo.terminatedBy : "fixed_point";
    bbStatusBadge.textContent = `${term} (firings=${complexBlackboard.ruleFirings})`;
    bbStatusBadge.className = `badge ${pendingEsc ? "badge-warn" : "badge-ok"}`;
  }

  wireBuffers.blackboard = JSON.stringify(
    {
      terminatedBy: convergeInfo ? convergeInfo.terminatedBy : "fixed_point",
      ruleFirings: complexBlackboard.ruleFirings,
      tuples: [...complexBlackboard.tuples.values()],
      recentHistory: complexBlackboard.history.slice(-12),
    },
    null,
    2
  );
  renderWireInspector();
}

function injectNewClaim(confidence = 0.88, disputed = false) {
  claimSeq += 1;
  const id = `claim-${claimSeq}`;
  complexBlackboard.tuples.set(id, {
    id,
    kind: "claim",
    text: `Runtime assertion #${claimSeq}: revision dedupe prevents rule livelock`,
    verified: false,
    disputed,
    confidence,
    escalationHandled: false,
    revision: 1,
    updatedBy: "Operator",
  });
  recalculateDraftFlags(complexBlackboard);
  const info = runBlackboardToFixedPoint(complexBlackboard);
  renderBlackboard(info);
  return info;
}

function disputeLatestClaim() {
  const claim = getLatestClaim();
  if (!claim) {
    injectNewClaim(0.84, true);
    return;
  }
  claim.disputed = true;
  claim.verified = false;
  claim.escalationHandled = false;
  claim.revision = Number(claim.revision || 1) + 1;
  claim.updatedBy = "Operator";
  recalculateDraftFlags(complexBlackboard);
  const info = runBlackboardToFixedPoint(complexBlackboard);
  renderBlackboard(info);
  announce(`Disputed ${claim.id}; blackboard converged at ${info.terminatedBy}.`);
}

function dropClaimConfidence() {
  const claim = getLatestClaim();
  if (!claim || (typeof claim.confidence === "number" && claim.confidence < 0.6)) {
    const info = injectNewClaim(0.42, false);
    announce(`Added low-confidence claim-${claimSeq} (0.42); Human Escalation rule fired.`);
    return info;
  }
  claim.confidence = 0.42;
  claim.verified = false;
  claim.escalationHandled = false;
  claim.revision = Number(claim.revision || 1) + 1;
  claim.updatedBy = "Operator";
  recalculateDraftFlags(complexBlackboard);
  const info = runBlackboardToFixedPoint(complexBlackboard);
  renderBlackboard(info);
  announce(`Dropped ${claim.id} confidence to 0.42; Human Escalation rule fired.`);
  return info;
}

document.getElementById("bb-inject-btn")?.addEventListener("click", () => {
  const info = injectNewClaim(0.89, false);
  announce(`Injected claim-${claimSeq}; blackboard converged at ${info.terminatedBy}.`);
});
document.getElementById("bb-dispute-btn")?.addEventListener("click", disputeLatestClaim);
document.getElementById("bb-drop-conf-btn")?.addEventListener("click", dropClaimConfidence);

escalationForm?.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const pendingEsc = getPendingEscalation();
  if (!pendingEsc) return;
  pendingEsc.resolved = true;
  pendingEsc.humanNote = escalationNoteInput ? escalationNoteInput.value.trim() : "Confirmed";
  pendingEsc.revision = Number(pendingEsc.revision || 1) + 1;
  pendingEsc.updatedBy = "HumanOperator";
  recalculateDraftFlags(complexBlackboard);
  const info = runBlackboardToFixedPoint(complexBlackboard);
  renderBlackboard(info);
  announce(`Resolved ${pendingEsc.id}; blackboard re-converged at ${info.terminatedBy}.`);
});

// --- Tab 2C: Dedicated Web Worker Actor Supervision ---
const actorSlotsEl = document.getElementById("actor-slots");
let supervisor = null;
let batchSeq = 0;

function renderActorSnapshot(snap) {
  setCellText("actor-queue-cap", `${snap.queueDepth} / ${snap.concurrencyCap}`);
  setCellText("actor-inflight", snap.inFlightCount);
  setCellText("actor-completed", snap.completedCount);
  setCellText("actor-restarts", `${snap.failedFaults} / ${snap.restartCount}`);

  if (actorSlotsEl) {
    const cards = snap.actors.map((actor) => {
      const card = document.createElement("div");
      card.className = "actor-slot-card";

      const title = document.createElement("div");
      const strong = document.createElement("strong");
      strong.textContent = actor.actorId;
      const badge = document.createElement("span");
      badge.className = `badge ${
        actor.state === "restarting"
          ? "badge-danger"
          : actor.state === "busy"
            ? "badge-warn"
            : "badge-ok"
      }`;
      badge.textContent = actor.state;
      title.append(strong, document.createTextNode(" "), badge);

      const meta = document.createElement("div");
      meta.className = "mono-cell";
      meta.textContent = `MessageChannel=${actor.channelBound ? "bound" : "closed"} | completed=${actor.tasksCompleted} | crashes=${actor.crashes}`;

      card.append(title, meta);
      return card;
    });
    actorSlotsEl.replaceChildren(...cards);
  }

  wireBuffers.actor = JSON.stringify(snap, null, 2);
  renderWireInspector();
}

function ensureSupervisor() {
  if (supervisor) return supervisor;
  if (typeof Worker !== "function") {
    return null;
  }
  supervisor = createActorSupervisor({
    poolSize: 2,
    onUpdate: renderActorSnapshot,
  });
  return supervisor;
}

async function runParallelActorBatch() {
  const sup = ensureSupervisor();
  if (!sup) return;
  const roles = ["interviewer", "fact_checker", "drafter"];
  const tasks = Array.from({ length: 6 }, (_, i) => {
    batchSeq += 1;
    return {
      id: `job-${batchSeq}`,
      role: roles[i % roles.length],
      topic: `claim-batch-${batchSeq}`,
      delayMs: 220,
    };
  });
  announce("Dispatched 6 parallel tasks to 2-worker MessageChannel actor pool.");
  await sup.submitBatch(tasks);
  announce("All 6 queued actor batch jobs completed.");
}

document.getElementById("actor-batch-btn")?.addEventListener("click", () => {
  void runParallelActorBatch();
});

document.getElementById("actor-crash-btn")?.addEventListener("click", () => {
  const sup = ensureSupervisor();
  if (!sup) return;
  sup.injectCrash(0);
  announce("Injected actor crash on actor-1; supervisor restarting worker over new MessageChannel.");
});

// --- Built-in AI Feature Detection & Abortable /api/agent-step Stream ---
const builtinAiStatus = document.getElementById("builtin-ai-status");
const useBuiltinAiCheckbox = document.getElementById("use-builtin-ai");
const runNdjsonBtn = document.getElementById("run-ndjson-btn");
const abortNdjsonBtn = document.getElementById("abort-ndjson-btn");
let activeAbortController = null;
let builtInAiAvailable = false;

async function detectBuiltInAi() {
  const hasGlobal = "LanguageModel" in globalThis;
  if (!hasGlobal) {
    builtInAiAvailable = false;
    if (builtinAiStatus) {
      builtinAiStatus.textContent = "LanguageModel absent — Worker /api/agent-step fallback";
      builtinAiStatus.className = "badge";
    }
    if (useBuiltinAiCheckbox) {
      useBuiltinAiCheckbox.checked = false;
      useBuiltinAiCheckbox.disabled = true;
    }
    return;
  }

  try {
    const lm = globalThis.LanguageModel;
    const status = typeof lm.availability === "function" ? await lm.availability() : "available";
    builtInAiAvailable = status !== "unavailable";
    if (builtinAiStatus) {
      builtinAiStatus.textContent = `LanguageModel detected (${String(status)})`;
      builtinAiStatus.className = `badge ${builtInAiAvailable ? "badge-ok" : "badge-warn"}`;
    }
    if (useBuiltinAiCheckbox) {
      useBuiltinAiCheckbox.disabled = !builtInAiAvailable;
      useBuiltinAiCheckbox.checked = builtInAiAvailable;
    }
  } catch {
    builtInAiAvailable = false;
    if (builtinAiStatus) {
      builtinAiStatus.textContent = "LanguageModel probe failed — Worker /api/agent-step fallback";
      builtinAiStatus.className = "badge badge-warn";
    }
  }
}

async function runAgentStepStream() {
  if (activeAbortController) {
    activeAbortController.abort();
  }
  activeAbortController = new AbortController();
  const signal = activeAbortController.signal;

  if (abortNdjsonBtn) abortNdjsonBtn.disabled = false;
  if (runNdjsonBtn) runNdjsonBtn.disabled = true;

  const lines = [];
  const preferBuiltIn = Boolean(
    builtInAiAvailable && useBuiltinAiCheckbox && useBuiltinAiCheckbox.checked
  );

  try {
    if (preferBuiltIn && "LanguageModel" in globalThis) {
      lines.push(JSON.stringify({ source: "chrome.LanguageModel", status: "creating_session" }));
      const session = await globalThis.LanguageModel.create({
        systemPrompt: "Respond with one technical sentence about statechart guards.",
        signal,
      });
      const text = await session.prompt("Summarize why explicit transitions prevent signal cycles.", { signal });
      lines.push(JSON.stringify({ source: "chrome.LanguageModel", output: String(text) }));
      if (typeof session.destroy === "function") session.destroy();
    } else {
      const response = await fetch("/api/agent-step", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          topic: "Statecharts vs cyclic effect()",
          turn: 1,
          delayMs: 260,
          claims: ["Signals isolated as read-only projections"],
          mode: "statechart-signals",
        }),
        signal,
      });

      if (!response.body) {
        throw new Error("Empty response stream from /api/agent-step");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\n");
        buffer = parts.pop() || "";
        for (const line of parts) {
          if (line.trim()) {
            lines.push(line);
            wireBuffers.ndjson = lines.join("\n");
            activeWireView = "ndjson";
            renderWireInspector();
          }
        }
      }
      if (buffer.trim()) lines.push(buffer.trim());
    }
    wireBuffers.ndjson = lines.join("\n");
    activeWireView = "ndjson";
    renderWireInspector();
    announce(`Agent step stream completed with ${lines.length} record(s).`);
  } catch (err) {
    const isAbort = err && typeof err === "object" && err.name === "AbortError";
    lines.push(
      JSON.stringify({
        aborted: isAbort,
        reason: isAbort ? "Client aborted request.signal" : String(err),
      })
    );
    wireBuffers.ndjson = lines.join("\n");
    activeWireView = "ndjson";
    renderWireInspector();
    announce(isAbort ? "Agent step stream cancelled via AbortController." : "Agent step stream error.");
  } finally {
    if (abortNdjsonBtn) abortNdjsonBtn.disabled = true;
    if (runNdjsonBtn) runNdjsonBtn.disabled = false;
    activeAbortController = null;
  }
}

runNdjsonBtn?.addEventListener("click", () => {
  void runAgentStepStream();
});

abortNdjsonBtn?.addEventListener("click", () => {
  if (activeAbortController) {
    activeAbortController.abort();
  }
});

// --- 3 Things To Try Quick-Action Buttons ---
document.getElementById("try-1-btn")?.addEventListener("click", () => {
  activateTab(0);
  executeSimpleLoop();
});

document.getElementById("try-2-btn")?.addEventListener("click", () => {
  activateTab(0);
  executeIllegalGuardTest();
});

document.getElementById("try-3-btn")?.addEventListener("click", () => {
  activateTab(1);
  dropClaimConfidence();
  const sup = ensureSupervisor();
  if (sup) {
    void runParallelActorBatch();
    setTimeout(() => {
      sup.injectCrash(0);
    }, 120);
  }
});

// --- Boot Initial State ---
for (const codeBlock of document.querySelectorAll("pre.code-view > code")) {
  if (
    codeBlock.id !== "trace-cyclic" &&
    codeBlock.id !== "trace-sc" &&
    codeBlock.id !== "trace-bb" &&
    codeBlock.id !== "wire-inspector-code"
  ) {
    highlightElement(codeBlock);
  }
}
void detectBuiltInAi();
executeSimpleLoop();
renderStatechartDesk(null);
const initialBbInfo = runBlackboardToFixedPoint(complexBlackboard);
renderBlackboard(initialBbInfo);
ensureSupervisor();
renderWireInspector();
