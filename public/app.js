import {
  STATECHART_STATES,
  STATECHART_EVENTS,
  createInitialStatechartContext,
  createStatechartMachine,
  createBlackboard,
  recalculateDraftFlags,
  runBlackboardWithActors,
  runSimpleComparison,
  testIllegalTransitionAcrossModels,
  createActorSupervisor,
} from "/lib/machines.js";
import { highlightElement } from "/lib/syntax-highlight.js";

// --- Embed Mode (?embed=1 or iframe) & rAF-throttled ResizeObserver Height Bridge ---
function initEmbedBridge() {
  let isFramed = false;
  try {
    isFramed = window.self !== window.top;
  } catch {
    isFramed = true;
  }
  const embedParam = new URLSearchParams(location.search).get("embed") === "1";
  if (embedParam || isFramed) {
    document.documentElement.dataset.embed = "1";
  }

  let rafPending = false;
  let lastReportedHeight = 0;

  function postHeightNow() {
    rafPending = false;
    if (!window.parent || window.parent === window) return;
    const height = Math.ceil(document.documentElement.scrollHeight);
    if (height <= 0 || height === lastReportedHeight) return;
    lastReportedHeight = height;
    window.parent.postMessage({ type: "aifocus:lab-height", height }, "*");
  }

  function scheduleHeightPost() {
    if (rafPending) return;
    rafPending = true;
    window.requestAnimationFrame(postHeightNow);
  }

  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(scheduleHeightPost);
    ro.observe(document.documentElement);
    if (document.body) {
      ro.observe(document.body);
    }
  }
  window.addEventListener("load", scheduleHeightPost);
  scheduleHeightPost();
  return scheduleHeightPost;
}

const notifyEmbedHeight = initEmbedBridge();

const announcer = document.getElementById("sr-announcer");
/** @param {string} text */
function announce(text) {
  if (announcer) {
    announcer.textContent = text;
  }
}

// --- Tab Management (WAI-ARIA Tabs) ---
/** @type {HTMLButtonElement[]} */
const tabButtons = [
  /** @type {HTMLButtonElement} */ (document.getElementById("tab-simple")),
  /** @type {HTMLButtonElement} */ (document.getElementById("tab-complex")),
].filter((el) => el !== null);
/** @type {HTMLElement[]} */
const tabPanels = [
  /** @type {HTMLElement} */ (document.getElementById("panel-simple")),
  /** @type {HTMLElement} */ (document.getElementById("panel-complex")),
].filter((el) => el !== null);
const activeGearBadge = document.getElementById("active-gear-badge");

/** @param {number} index */
function activateTab(index) {
  tabButtons.forEach((btn, i) => {
    const selected = i === index;
    btn.setAttribute("aria-selected", selected ? "true" : "false");
    btn.tabIndex = selected ? 0 : -1;
    const panel = tabPanels[i];
    if (panel) {
      if (selected) {
        panel.removeAttribute("hidden");
      } else {
        panel.setAttribute("hidden", "");
      }
    }
  });
  if (activeGearBadge) {
    activeGearBadge.textContent = index === 0 ? "Gear 1: Simple Tests" : "Gear 2: Complex Stress Test";
  }
  const activeBtn = tabButtons[index];
  if (activeBtn && activeBtn.textContent) {
    announce(`Switched to ${activeBtn.textContent.trim()}`);
  }
  notifyEmbedHeight();
}

tabButtons.forEach((btn, idx) => {
  btn.addEventListener("click", () => activateTab(idx));
  btn.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowRight" || ev.key === "ArrowLeft") {
      ev.preventDefault();
      const nextIdx = (idx + 1) % tabButtons.length;
      activateTab(nextIdx);
      tabButtons[nextIdx]?.focus();
    } else if (ev.key === "Home") {
      ev.preventDefault();
      activateTab(0);
      tabButtons[0]?.focus();
    } else if (ev.key === "End") {
      ev.preventDefault();
      activateTab(tabButtons.length - 1);
      tabButtons[tabButtons.length - 1]?.focus();
    }
  });
});

// --- Wire Inspector State ---
let activeWireView = "event-log";
const wireCodeEl = document.getElementById("wire-inspector-code");
/** @type {HTMLButtonElement[]} */
const wireTabButtons = /** @type {HTMLButtonElement[]} */ ([
  ...document.querySelectorAll(".wire-tab-btn"),
]);
/** @type {Record<string, string>} */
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
let asyncRaceEnabled = true;
const simpleGuardBanner = document.getElementById("simple-guard-banner");
const sentinelToggleBtn = document.getElementById("simple-sentinel-btn");
const raceToggleBtn = document.getElementById("simple-race-btn");

/**
 * @param {string} id
 * @param {string | number} val
 */
function setCellText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = String(val);
}

/**
 * @param {ReturnType<typeof runSimpleComparison> | ReturnType<typeof testIllegalTransitionAcrossModels>} data
 * @param {string} bannerMessage
 * @param {string} bannerTone
 */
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

  const cyclicBadge = document.getElementById("badge-cyclic");
  if (cyclicBadge) {
    cyclicBadge.textContent = cyclic.terminatedBy;
    cyclicBadge.className = `badge ${cyclic.terminatedBy === "sentinel_stop" ? "badge-ok" : "badge-danger"}`;
  }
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
  notifyEmbedHeight();
}

function executeSimpleLoop() {
  const result = runSimpleComparison({
    topic: "Agent runtime invariants",
    stopSentinel: stopSentinelEnabled,
    asyncRace: asyncRaceEnabled,
  });
  let cyclicSummary = "";
  if (result.cyclic.terminatedBy === "sentinel_stop") {
    cyclicSummary = `Cyclic effect() halted cleanly at ${result.cyclic.ticks} ticks via ##STOP## + checked-final (sync FactChecker, ${result.cyclic.leakedSubs} leaked subs).`;
  } else if (stopSentinelEnabled && asyncRaceEnabled) {
    cyclicSummary = `Cyclic effect() hit guard_cap at ${result.cyclic.ticks} ticks because an async FactChecker writeback raced with ##STOP## (${result.cyclic.spuriousRuns} spurious runs, ${result.cyclic.leakedSubs} leaked subs). Toggle Async Race OFF to observe clean sentinel_stop.`;
  } else {
    cyclicSummary = `Cyclic effect() hit guard_cap at ${result.cyclic.ticks} ticks because ##STOP## sentinel is OFF (${result.cyclic.spuriousRuns} spurious runs, ${result.cyclic.leakedSubs} leaked subs).`;
  }
  renderSimpleComparison(
    result,
    `${cyclicSummary} Statechart terminated at "${result.statechart.terminatedBy}" and Blackboard converged at "${result.blackboard.terminatedBy}".`,
    result.cyclic.terminatedBy === "sentinel_stop" ? "is-ok" : "is-warn"
  );
  announce("Simple 3-turn comparison completed across all three models.");
}

function executeIllegalGuardTest() {
  const result = testIllegalTransitionAcrossModels("Agent runtime invariants");
  renderSimpleComparison(
    result,
    `Illegal FINALIZE_DRAFT injected mid-interview: Cyclic effect() accepted premature write (corruptedTransitions=${result.cyclic.corruptedTransitions}), Statechart blocked transition (${result.statechart.rejectedReason || "blocked"}), Blackboard predicate rejected publish (${result.blackboard.rejectedReason || "blocked"}).`,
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
  const cyclicBadge = document.getElementById("badge-cyclic");
  if (cyclicBadge) {
    cyclicBadge.textContent = "idle";
    cyclicBadge.className = "badge badge-danger";
  }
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
raceToggleBtn?.addEventListener("click", () => {
  asyncRaceEnabled = !asyncRaceEnabled;
  raceToggleBtn.textContent = `Async FactChecker Race: ${asyncRaceEnabled ? "ON" : "OFF"}`;
  executeSimpleLoop();
});

// --- Tab 2A: Complex App Statechart & Read-Only Signals ---
const complexMachine = createStatechartMachine(
  createInitialStatechartContext("Multi-Agent Editorial Desk")
);
const scButtonsEl = document.getElementById("sc-transition-buttons");
const scFeedbackBanner = document.getElementById("sc-feedback-banner");
const scHumanInput = /** @type {HTMLInputElement | null} */ (document.getElementById("sc-human-input"));
const scConfidenceInput = /** @type {HTMLInputElement | null} */ (
  document.getElementById("sc-confidence-input")
);
const scLowConfBtn = document.getElementById("sc-low-conf-btn");
const replayBanner = document.getElementById("replay-status-banner");
const downloadLogLink = /** @type {HTMLAnchorElement | null} */ (
  document.getElementById("download-log-link")
);
/** @type {string | null} */
let currentBlobUrl = null;

function buildEventLogExportPayload() {
  return JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      state: complexMachine.getState(),
      uiSignals: complexMachine.getUiSignals(),
      eventLog: complexMachine.getEventLog(),
    },
    null,
    2
  );
}

/**
 * Always maintain a live Blob Object URL on #download-log-link so first-click
 * downloads produce real JSON even before clicking "Export Event Log (JSON)".
 */
function refreshDownloadLogLink() {
  const payload = buildEventLogExportPayload();
  if (downloadLogLink) {
    if (currentBlobUrl) {
      URL.revokeObjectURL(currentBlobUrl);
      currentBlobUrl = null;
    }
    const blob = new Blob([payload], { type: "application/json" });
    currentBlobUrl = URL.createObjectURL(blob);
    downloadLogLink.href = currentBlobUrl;
  }
  return payload;
}

window.addEventListener("pagehide", () => {
  if (currentBlobUrl) {
    URL.revokeObjectURL(currentBlobUrl);
    currentBlobUrl = null;
  }
});

downloadLogLink?.addEventListener("click", () => {
  refreshDownloadLogLink();
});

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

/**
 * @param {string} eventType
 * @returns {Record<string, unknown>}
 */
function buildEventPayload(eventType) {
  const ctx = complexMachine.getContext();
  switch (eventType) {
    case "START_INTERVIEW":
      return { topic: "Multi-Agent Editorial Desk" };
    case "ASK_HUMAN":
      return { question: `Turn ${ctx.turns + 1}: Supply verifiable runtime claim` };
    case "SUBMIT_HUMAN_ANSWER":
      return {
        answer:
          scHumanInput && scHumanInput.value.trim()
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

/**
 * @param {{ valid: boolean, reason: string } | null} lastOutcome
 */
function renderStatechartDesk(lastOutcome) {
  const uiSignals = complexMachine.getUiSignals();
  const state = uiSignals.activeState;

  // Highlight active semantic HTML statechart node
  for (const nodeName of STATECHART_STATES) {
    const nodeEl = document.querySelector(`[data-state-node="${nodeName}"]`);
    if (nodeEl) {
      nodeEl.classList.toggle("is-active", nodeName === state);
      nodeEl.setAttribute("aria-current", nodeName === state ? "step" : "false");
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

  wireBuffers["event-log"] = refreshDownloadLogLink();
  renderWireInspector();
  notifyEmbedHeight();
}

document.getElementById("export-log-btn")?.addEventListener("click", () => {
  const payload = refreshDownloadLogLink();
  wireBuffers["event-log"] = payload;
  activeWireView = "event-log";
  renderWireInspector();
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

// --- Tab 2C: Dedicated Web Worker Actor Supervision ---
const actorSlotsEl = document.getElementById("actor-slots");
/** @type {ReturnType<typeof createActorSupervisor> | null} */
let supervisor = null;
let batchSeq = 0;

/**
 * @param {import("/lib/machines.js").ActorSupervisorSnapshot} snap
 */
function renderActorSnapshot(snap) {
  setCellText("actor-queue-cap", `${snap.queueDepth} / ${snap.concurrencyCap}`);
  setCellText("actor-inflight", snap.inFlightCount);
  setCellText("actor-completed", snap.completedCount);
  setCellText("actor-restarts", `${snap.failedFaults} / ${snap.restartCount} / ${snap.deadLetterCount}`);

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
      title.replaceChildren(strong, document.createTextNode(" "), badge);

      const meta = document.createElement("div");
      meta.className = "mono-cell";
      meta.textContent = `MessageChannel=${actor.channelBound ? "bound" : "closed"} | completed=${actor.tasksCompleted} | crashes=${actor.crashes}`;

      card.replaceChildren(title, meta);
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

// --- Tab 2B: Shared Blackboard Fact Table & Human Escalation (Executed in /worker-actor.js) ---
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
const escalationNoteInput = /** @type {HTMLInputElement | null} */ (
  document.getElementById("escalation-note")
);
const escalationForm = document.getElementById("escalation-form");
/** @type {Promise<unknown>} */
let blackboardRunChain = Promise.resolve();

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

/**
 * @param {{ terminatedBy?: string, deadLetters?: number } | null} convergeInfo
 */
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
          : `flags=${String(t.unresolvedFlags)}`;
      } else if (t.kind === "dead_letter") {
        tdStatus.textContent = "dead_letter";
      } else {
        tdStatus.textContent = String(t.status || "ok");
      }

      const tdConf = document.createElement("td");
      tdConf.className = "mono-cell";
      tdConf.textContent = typeof t.confidence === "number" ? t.confidence.toFixed(2) : "-";

      const tdDetail = document.createElement("td");
      const actorTag = typeof t.actorId === "string" && t.actorId ? ` [${t.actorId}]` : "";
      const baseText = String(
        t.error ||
          t.text ||
          t.reason ||
          t.title ||
          (t.verifiedClaims ? `${String(t.verifiedClaims)} verified claims` : "")
      );
      tdDetail.textContent = `${baseText}${actorTag}`;

      tr.replaceChildren(tdId, tdKind, tdRev, tdStatus, tdConf, tdDetail);
      return tr;
    });
    bbTuplesBody.replaceChildren(...rows);
  }

  const pendingEsc = getPendingEscalation();
  const hasDeadLetter = [...complexBlackboard.tuples.values()].some(
    (t) => t.kind === "dead_letter"
  );
  if (escalationBox && escalationClaimLabel) {
    if (pendingEsc) {
      escalationBox.removeAttribute("hidden");
      escalationClaimLabel.textContent = `${String(pendingEsc.claimId)}: ${String(pendingEsc.reason)}`;
    } else {
      escalationBox.setAttribute("hidden", "");
    }
  }

  if (bbStatusBadge) {
    const term = convergeInfo && convergeInfo.terminatedBy ? convergeInfo.terminatedBy : "fixed_point";
    bbStatusBadge.textContent = `${term} (firings=${complexBlackboard.ruleFirings})`;
    bbStatusBadge.className = `badge ${
      term === "running_in_workers"
        ? "badge-warn"
        : hasDeadLetter
          ? "badge-danger"
          : pendingEsc
            ? "badge-warn"
            : "badge-ok"
    }`;
  }

  wireBuffers.blackboard = JSON.stringify(
    {
      terminatedBy: convergeInfo && convergeInfo.terminatedBy ? convergeInfo.terminatedBy : "fixed_point",
      ruleFirings: complexBlackboard.ruleFirings,
      tuples: [...complexBlackboard.tuples.values()],
      recentHistory: complexBlackboard.history.slice(-14),
    },
    null,
    2
  );
  renderWireInspector();
  notifyEmbedHeight();
}

/**
 * Serialize blackboard convergence runs through the Dedicated Web Worker actor pool
 * so UI updates and tuple patch writebacks never interleave out of order.
 * @param {{ delayMs?: number, faultRuleId?: string, faultTupleId?: string, faultMode?: "transient" | "permanent" }} [runOpts]
 */
function convergeBlackboardInWorkers(runOpts = {}) {
  const nextRun = blackboardRunChain.then(async () => {
    renderBlackboard({ terminatedBy: "running_in_workers" });
    const info = await runBlackboardWithActors(complexBlackboard, {
      supervisor: ensureSupervisor(),
      delayMs: typeof runOpts.delayMs === "number" ? runOpts.delayMs : 70,
      faultRuleId: runOpts.faultRuleId,
      faultTupleId: runOpts.faultTupleId,
      faultMode: runOpts.faultMode,
      onPass: () => {
        renderBlackboard({ terminatedBy: "running_in_workers" });
      },
    });
    renderBlackboard(info);
    return info;
  });
  blackboardRunChain = nextRun.catch(() => {});
  return nextRun;
}

/**
 * @param {number} [confidence]
 * @param {boolean} [disputed]
 * @param {{ delayMs?: number, faultRuleId?: string, faultMode?: "transient" | "permanent" }} [runOpts]
 */
async function injectNewClaim(confidence = 0.88, disputed = false, runOpts = {}) {
  claimSeq += 1;
  const id = `claim-${claimSeq}`;
  complexBlackboard.tuples.set(id, {
    id,
    kind: "claim",
    text: `Runtime assertion #${claimSeq}: worker rule patches converge to fixed point`,
    verified: false,
    disputed,
    confidence,
    escalationHandled: false,
    revision: 1,
    updatedBy: "Operator",
  });
  recalculateDraftFlags(complexBlackboard);
  const info = await convergeBlackboardInWorkers({
    ...runOpts,
    faultTupleId: runOpts.faultRuleId ? id : undefined,
  });
  return { id, info };
}

async function disputeLatestClaim() {
  const claim = getLatestClaim();
  if (!claim) {
    await injectNewClaim(0.84, true);
    return;
  }
  claim.disputed = true;
  claim.verified = false;
  claim.escalationHandled = false;
  claim.revision = Number(claim.revision || 1) + 1;
  claim.updatedBy = "Operator";
  recalculateDraftFlags(complexBlackboard);
  const info = await convergeBlackboardInWorkers();
  announce(`Disputed ${String(claim.id)}; blackboard converged at ${info.terminatedBy}.`);
}

async function dropClaimConfidence() {
  const claim = getLatestClaim();
  if (!claim || (typeof claim.confidence === "number" && claim.confidence < 0.6)) {
    const { id, info } = await injectNewClaim(0.42, false);
    announce(`Added low-confidence ${id} (0.42); EscalationRouter fired in worker (${info.terminatedBy}).`);
    return info;
  }
  claim.confidence = 0.42;
  claim.verified = false;
  claim.escalationHandled = false;
  claim.revision = Number(claim.revision || 1) + 1;
  claim.updatedBy = "Operator";
  recalculateDraftFlags(complexBlackboard);
  const info = await convergeBlackboardInWorkers();
  announce(`Dropped ${String(claim.id)} confidence to 0.42; EscalationRouter fired in worker.`);
  return info;
}

document.getElementById("bb-inject-btn")?.addEventListener("click", () => {
  void injectNewClaim(0.89, false).then(({ id, info }) => {
    announce(`Injected ${id}; workers converged blackboard at ${info.terminatedBy}.`);
  });
});
document.getElementById("bb-dispute-btn")?.addEventListener("click", () => {
  void disputeLatestClaim();
});
document.getElementById("bb-drop-conf-btn")?.addEventListener("click", () => {
  void dropClaimConfidence();
});
document.getElementById("bb-crash-rule-btn")?.addEventListener("click", () => {
  announce("Injecting claim with transient worker crash mid-FactChecker rule; supervisor will restart and retry.");
  void injectNewClaim(0.92, false, {
    delayMs: 140,
    faultRuleId: "fact-check-claim",
    faultMode: "transient",
  }).then(({ id, info }) => {
    announce(`Worker recovered after crash mid-FactChecker on ${id}; blackboard converged at ${info.terminatedBy}.`);
  });
});
document.getElementById("bb-poison-btn")?.addEventListener("click", () => {
  announce("Injecting poison-pill claim (permanent fault) to demonstrate retry cap >= 3 and dead-letter tuple.");
  void injectNewClaim(0.86, false, {
    delayMs: 45,
    faultRuleId: "fact-check-claim",
    faultMode: "permanent",
  }).then(({ id, info }) => {
    announce(`Poison-pill rule on ${id} exhausted retries; routed to dead_letter (${info.terminatedBy}).`);
  });
});

escalationForm?.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const pendingEsc = getPendingEscalation();
  if (!pendingEsc) return;
  pendingEsc.resolved = true;
  pendingEsc.humanNote = escalationNoteInput ? escalationNoteInput.value.trim() : "Confirmed";
  pendingEsc.revision = Number(pendingEsc.revision || 1) + 1;
  pendingEsc.updatedBy = "HumanOperator";
  recalculateDraftFlags(complexBlackboard);
  void convergeBlackboardInWorkers().then((info) => {
    announce(`Resolved ${String(pendingEsc.id)} in worker pool; blackboard re-converged at ${info.terminatedBy}.`);
  });
});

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
  announce("Injected actor crash on actor-1 over MessageChannel; supervisor restarting worker.");
});

// --- Built-in AI Feature Detection & Abortable /api/agent-step Stream ---
const builtinAiStatus = document.getElementById("builtin-ai-status");
const useBuiltinAiCheckbox = /** @type {HTMLInputElement | null} */ (
  document.getElementById("use-builtin-ai")
);
const runNdjsonBtn = /** @type {HTMLButtonElement | null} */ (
  document.getElementById("run-ndjson-btn")
);
const abortNdjsonBtn = /** @type {HTMLButtonElement | null} */ (
  document.getElementById("abort-ndjson-btn")
);
/** @type {AbortController | null} */
let activeAbortController = null;
let builtInAiAvailable = false;

/**
 * @typedef {{
 *   availability?: () => Promise<string>,
 *   create: (opts: {
 *     initialPrompts: Array<{ role: "system" | "user" | "assistant", content: string }>,
 *     signal?: AbortSignal,
 *   }) => Promise<{ prompt: (input: string, opts?: { signal?: AbortSignal }) => Promise<string>, destroy?: () => void }>,
 * }} BuiltInLanguageModelApi
 */

/** @returns {BuiltInLanguageModelApi | null} */
function getLanguageModelApi() {
  const candidate = /** @type {{ LanguageModel?: BuiltInLanguageModelApi }} */ (globalThis)
    .LanguageModel;
  return candidate && typeof candidate.create === "function" ? candidate : null;
}

async function detectBuiltInAi() {
  const lm = getLanguageModelApi();
  if (!lm) {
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

  /** @type {string[]} */
  const lines = [];
  const preferBuiltIn = Boolean(
    builtInAiAvailable && useBuiltinAiCheckbox && useBuiltinAiCheckbox.checked
  );

  try {
    const lm = getLanguageModelApi();
    if (preferBuiltIn && lm) {
      lines.push(JSON.stringify({ source: "chrome.LanguageModel", status: "creating_session" }));
      const session = await lm.create({
        initialPrompts: [
          {
            role: "system",
            content: "Respond with one technical sentence about statechart guards.",
          },
        ],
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
    const isAbort = err instanceof Error && err.name === "AbortError";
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
  // Inject a claim that faults mid-FactChecker inside /worker-actor.js, retries on restart,
  // publishes cleanly, and then demonstrates low-confidence human escalation.
  void injectNewClaim(0.92, false, {
    delayMs: 140,
    faultRuleId: "fact-check-claim",
    faultMode: "transient",
  }).then(() => dropClaimConfidence());
});

// --- Boot Initial State ---
for (const codeBlock of document.querySelectorAll("pre.code-view > code")) {
  if (
    codeBlock instanceof HTMLElement &&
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
ensureSupervisor();
void convergeBlackboardInWorkers({ delayMs: 25 });
renderWireInspector();
