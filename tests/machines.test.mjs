import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createInitialStatechartContext,
  createStatechartMachine,
  replayStatechart,
  runCyclicEffectLoop,
  matchTuplePattern,
  createBlackboard,
  recalculateDraftFlags,
  runBlackboardToFixedPoint,
  runBlackboardWithActors,
  attemptBlackboardIllegalPublish,
  runSimpleComparison,
  testIllegalTransitionAcrossModels,
  processActorTask,
  createActorSupervisor,
} from "../public/lib/machines.js";
import worker from "../src/worker.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

/**
 * In-process MessageChannel worker harness implementing the exact public/worker-actor.js protocol
 * (`INIT_PORT`, `RUN_TASK`, `INJECT_FAULT`, `TASK_RESULT`, `ACTOR_FAULT`).
 */
function createMockActorWorker(actorId) {
  let port = null;
  let terminated = false;
  const faultedTaskIds = new Set();

  return {
    onerror: null,
    postMessage(data, transfer) {
      if (terminated) return;
      if (data && data.type === "INIT_PORT" && transfer && transfer[0]) {
        port = transfer[0];
        port.onmessage = async (ev) => {
          if (terminated) return;
          const msg = ev.data || {};
          if (msg.type === "INJECT_FAULT") {
            const taskId = String(msg.taskId || "active-task");
            faultedTaskIds.add(taskId);
            if (!terminated) {
              port.postMessage({
                type: "ACTOR_FAULT",
                taskId,
                error: String(msg.reason || `Injected fault on ${actorId}`),
              });
            }
            return;
          }
          if (msg.type === "RUN_TASK" && msg.task) {
            const taskId = String(msg.task.id || "task");
            try {
              const result = await processActorTask(msg.task, actorId);
              if (faultedTaskIds.has(taskId)) {
                faultedTaskIds.delete(taskId);
                return;
              }
              if (!terminated) {
                port.postMessage({ type: "TASK_RESULT", taskId, result });
              }
            } catch (err) {
              faultedTaskIds.delete(taskId);
              if (!terminated) {
                port.postMessage({
                  type: "ACTOR_FAULT",
                  taskId,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
          }
        };
      }
    },
    terminate() {
      terminated = true;
      if (port) {
        try {
          port.close();
        } catch {
          // ignore
        }
      }
    },
  };
}

test("1. cyclic-effect ##STOP## terminates cleanly when sync, and hits guard_cap on async race or sentinel OFF", () => {
  // Synchronous FactChecker + ##STOP## ON -> clean sentinel_stop (eliminates strawman)
  const syncClean = runCyclicEffectLoop({ maxTicks: 8, stopSentinel: true, asyncRace: false });
  assert.equal(syncClean.model, "cyclic-effect");
  assert.equal(syncClean.terminatedBy, "sentinel_stop");
  assert.ok(syncClean.ticks < 8, `expected clean sync termination < 8 ticks, got ${syncClean.ticks}`);
  assert.ok(
    syncClean.trace.some((line) => line.includes("checked-final") && line.includes("##STOP##")),
    "expected trace to confirm ##STOP## + checked-final termination"
  );
  assert.ok(syncClean.leakedSubs >= 2, `expected leaked inner watchers even in sync mode, got ${syncClean.leakedSubs}`);

  // ##STOP## OFF (even without async race) -> hits guard_cap
  const sentinelOff = runCyclicEffectLoop({ maxTicks: 8, stopSentinel: false, asyncRace: false });
  assert.equal(sentinelOff.terminatedBy, "guard_cap");
  assert.equal(sentinelOff.ticks, 8);

  // ##STOP## ON + async FactChecker writeback race -> late turn-1 writeback clobbers checked-final -> guard_cap
  const asyncRaced = runCyclicEffectLoop({ maxTicks: 8, stopSentinel: true, asyncRace: true });
  assert.equal(asyncRaced.terminatedBy, "guard_cap");
  assert.equal(asyncRaced.ticks, 8);
  assert.ok(asyncRaced.spuriousRuns >= 4, `expected >= 4 spurious runs, got ${asyncRaced.spuriousRuns}`);
  assert.ok(asyncRaced.leakedSubs >= 2, `expected leaked subscriptions, got ${asyncRaced.leakedSubs}`);
  assert.ok(
    asyncRaced.trace.some((line) => line.includes("[async-race]")),
    "expected async-race trace entry when FactChecker writeback races with ##STOP##"
  );

  // Illegal transition injection across all three models
  const corrupted = testIllegalTransitionAcrossModels();
  assert.equal(corrupted.cyclic.corruptedTransitions, 1);
  assert.equal(corrupted.statechart.illegalBlocked, 1);
  assert.equal(corrupted.blackboard.illegalBlocked, 1);
});

test("2. statechart-signals blocks illegal transitions and deterministically replays from event log", () => {
  const machine = createStatechartMachine(createInitialStatechartContext("Replay check"));
  const s1 = machine.dispatch({ type: "START_INTERVIEW", payload: { topic: "Replay check" } });
  assert.equal(s1.valid, true);
  assert.equal(machine.getState(), "interviewing");

  // Illegal event in interviewing state
  const illegal = machine.dispatch({ type: "FINALIZE_DRAFT", payload: { summary: "Premature" } });
  assert.equal(illegal.valid, false);
  assert.equal(machine.getState(), "interviewing");
  assert.equal(machine.getContext().illegalBlocked, 1);

  // Read-only UI signal projection must be frozen
  const ui = machine.getUiSignals();
  assert.equal(Object.isFrozen(ui), true);
  assert.throws(() => {
    // @ts-expect-error testing runtime freeze
    ui.activeState = "done";
  }, TypeError);

  machine.dispatch({ type: "ASK_HUMAN", payload: { question: "Q1" } });
  machine.dispatch({
    type: "SUBMIT_HUMAN_ANSWER",
    payload: { answer: "Explicit reducers enforce guards", confidence: 0.92 },
  });
  machine.dispatch({ type: "VERIFICATION_PASSED", payload: {} });
  const done = machine.dispatch({ type: "FINALIZE_DRAFT", payload: { summary: "Published cleanly" } });
  assert.equal(done.valid, true);
  assert.equal(machine.getState(), "done");

  const replayed = replayStatechart(
    machine.getEventLog(),
    createInitialStatechartContext("Replay check")
  );
  assert.equal(replayed.state, machine.getState());
  assert.deepEqual(replayed.ctx, machine.getContext());
  assert.deepEqual(replayed.uiSignals, machine.getUiSignals());

  // Low-confidence claim blocks VERIFICATION_PASSED until clarified
  const lowConfMachine = createStatechartMachine(createInitialStatechartContext("Confidence check"));
  lowConfMachine.dispatch({ type: "START_INTERVIEW", payload: { topic: "Confidence check" } });
  lowConfMachine.dispatch({ type: "ASK_HUMAN", payload: { question: "Q1" } });
  lowConfMachine.dispatch({
    type: "SUBMIT_HUMAN_ANSWER",
    payload: { answer: "Uncertain claim", confidence: 0.42 },
  });
  const blockedLow = lowConfMachine.dispatch({ type: "VERIFICATION_PASSED", payload: {} });
  assert.equal(blockedLow.valid, false);
  assert.equal(lowConfMachine.getState(), "fact_checking");

  lowConfMachine.dispatch({ type: "NEEDS_CLARIFICATION", payload: { question: "Cite source" } });
  lowConfMachine.dispatch({
    type: "SUBMIT_HUMAN_ANSWER",
    payload: { answer: "Verified source citation", confidence: 0.91 },
  });
  const passedAfterClarify = lowConfMachine.dispatch({ type: "VERIFICATION_PASSED", payload: {} });
  assert.equal(passedAfterClarify.valid, true);
  assert.equal(lowConfMachine.getState(), "revising");
});

test("3. blackboard-rules fires matching predicates and converges to fixed point", () => {
  assert.equal(
    matchTuplePattern(
      { kind: "claim", confidence: 0.45, escalationHandled: false },
      { kind: "claim", confidenceLt: 0.6, escalationHandled: false }
    ),
    true
  );
  assert.equal(
    matchTuplePattern(
      { kind: "claim", confidence: 0.85, escalationHandled: false },
      { kind: "claim", confidenceLt: 0.6, escalationHandled: false }
    ),
    false
  );

  const space = createBlackboard([
    { id: "draft-1", kind: "draft", title: "Blackboard test", unresolvedFlags: 2, published: false, revision: 1 },
    { id: "claim-1", kind: "claim", text: "Solid claim", verified: false, disputed: false, confidence: 0.9, escalationHandled: false, revision: 1 },
    { id: "claim-2", kind: "claim", text: "Uncertain claim", verified: false, disputed: false, confidence: 0.41, escalationHandled: false, revision: 1 },
  ]);

  const firstPass = runBlackboardToFixedPoint(space);
  assert.equal(firstPass.converged, true);
  assert.equal(firstPass.terminatedBy, "fixed_point_awaiting_human");
  assert.equal(firstPass.waitingForHuman, true);
  assert.equal(space.tuples.get("claim-1")?.verified, true);
  assert.equal(space.tuples.get("claim-2")?.verified, false);
  assert.equal(space.tuples.get("draft-1")?.published, false);

  // Attempting premature publish before resolving escalation is blocked by predicate
  const blocked = attemptBlackboardIllegalPublish(space);
  assert.equal(blocked.blocked, true);

  // Re-running without changes triggers 0 new firings (revision dedupe + fixed point)
  const idempotent = runBlackboardToFixedPoint(space);
  assert.equal(idempotent.converged, true);
  assert.equal(idempotent.ruleFirings, 0);

  // Resolve human escalation and re-converge -> publishes cleanly
  const esc = space.tuples.get("esc-claim-2");
  assert.ok(esc);
  esc.resolved = true;
  esc.humanNote = "Verified manually";
  esc.revision = Number(esc.revision || 1) + 1;
  recalculateDraftFlags(space);

  const secondPass = runBlackboardToFixedPoint(space);
  assert.equal(secondPass.converged, true);
  assert.equal(secondPass.terminatedBy, "fixed_point");
  assert.equal(space.tuples.get("claim-2")?.verified, true);
  assert.equal(space.tuples.get("draft-1")?.published, true);
});

test("4. Blackboard rules execute in supervised Worker actors over MessageChannel with tuple patch writeback and crash retry", async () => {
  const supervisor = createActorSupervisor({
    poolSize: 2,
    createWorker: createMockActorWorker,
  });

  try {
    const space = createBlackboard([
      { id: "draft-1", kind: "draft", title: "Actor-backed Blackboard", unresolvedFlags: 2, published: false, revision: 1 },
      { id: "claim-1", kind: "claim", text: "Worker executes FactChecker rule", verified: false, disputed: false, confidence: 0.92, escalationHandled: false, revision: 1 },
      { id: "claim-2", kind: "claim", text: "Low-confidence claim routes via EscalationRouter", verified: false, disputed: false, confidence: 0.44, escalationHandled: false, revision: 1 },
    ]);

    // First convergence: inject transient worker crash mid-FactChecker rule on claim-1
    const pass1 = await runBlackboardWithActors(space, {
      supervisor,
      delayMs: 12,
      faultRuleId: "fact-check-claim",
      faultTupleId: "claim-1",
      faultMode: "transient",
    });

    assert.equal(pass1.converged, true);
    assert.equal(pass1.terminatedBy, "fixed_point_awaiting_human");
    assert.equal(pass1.waitingForHuman, true);
    assert.equal(pass1.deadLetters, 0);

    // claim-1 must have been retried and verified by an actor worker
    const claim1 = space.tuples.get("claim-1");
    assert.equal(claim1?.verified, true);
    assert.match(String(claim1?.actorId || ""), /^actor-[12]$/);

    // claim-2 must have triggered EscalationRouter inside a worker, blocking draft-1 publish
    const esc = space.tuples.get("esc-claim-2");
    assert.ok(esc);
    assert.match(String(esc.actorId || ""), /^actor-[12]$/);
    assert.equal(space.tuples.get("draft-1")?.published, false);

    // Supervisor recorded the mid-rule crash and restarted the worker cleanly
    const snapAfterCrash = supervisor.getSnapshot();
    assert.equal(snapAfterCrash.failedFaults, 1);
    assert.equal(snapAfterCrash.restartCount, 1);
    assert.equal(snapAfterCrash.deadLetterCount, 0);

    // Resolve human escalation and re-converge in workers -> Reconciler + Publisher complete publication
    esc.resolved = true;
    esc.humanNote = "Verified by operator";
    esc.revision = Number(esc.revision || 1) + 1;
    recalculateDraftFlags(space);

    const pass2 = await runBlackboardWithActors(space, {
      supervisor,
      delayMs: 10,
    });
    assert.equal(pass2.converged, true);
    assert.equal(pass2.terminatedBy, "fixed_point");
    assert.equal(space.tuples.get("claim-2")?.verified, true);
    assert.equal(space.tuples.get("draft-1")?.published, true);
    assert.match(String(space.tuples.get("pub-draft-1")?.actorId || ""), /^actor-[12]$/);

    // Also verify live INJECT_FAULT via supervisor.injectCrash(0) mid-rule stalls and completes publish
    const liveCrashSpace = createBlackboard([
      { id: "draft-1", kind: "draft", title: "Live injectCrash mid-rule", unresolvedFlags: 1, published: false, revision: 1 },
      { id: "claim-1", kind: "claim", text: "Busy worker faulted via INJECT_FAULT", verified: false, disputed: false, confidence: 0.9, escalationHandled: false, revision: 1 },
    ]);
    const liveRunPromise = runBlackboardWithActors(liveCrashSpace, {
      supervisor,
      delayMs: 35,
    });
    await new Promise((r) => setTimeout(r, 8));
    assert.equal(supervisor.injectCrash(0), true);
    const liveCrashRes = await liveRunPromise;
    assert.equal(liveCrashRes.converged, true);
    assert.equal(liveCrashRes.terminatedBy, "fixed_point");
    assert.equal(liveCrashSpace.tuples.get("draft-1")?.published, true);
    assert.ok(supervisor.getSnapshot().restartCount >= 2);

    // Also verify deterministic in-process fallback (no supervisor)
    const fallbackSpace = createBlackboard([
      { id: "draft-1", kind: "draft", title: "Fallback test", unresolvedFlags: 1, published: false, revision: 1 },
      { id: "claim-1", kind: "claim", text: "In-process fallback rule", verified: false, disputed: false, confidence: 0.9, escalationHandled: false, revision: 1 },
    ]);
    const fallbackRes = await runBlackboardWithActors(fallbackSpace, {
      faultRuleId: "fact-check-claim",
      faultMode: "transient",
    });
    assert.equal(fallbackRes.converged, true);
    assert.equal(fallbackRes.terminatedBy, "fixed_point");
    assert.equal(fallbackSpace.tuples.get("draft-1")?.published, true);
    assert.equal(fallbackSpace.tuples.get("claim-1")?.actorId, "in-process-actor");
  } finally {
    supervisor.shutdown();
  }
});

test("5. actor supervisor recovers from transient crashes and routes retry-exhausted tasks to dead-letter", async () => {
  const supervisor = createActorSupervisor({
    poolSize: 2,
    createWorker: createMockActorWorker,
  });

  try {
    // 5A: Transient crash in a batch recovers and completes all 5 tasks
    const tasks = [
      { id: "t-1", role: "interviewer", topic: "crash-trigger", simulateCrash: "transient", delayMs: 12 },
      { id: "t-2", role: "fact_checker", topic: "claim-a", delayMs: 15 },
      { id: "t-3", role: "drafter", topic: "claim-b", delayMs: 15 },
      { id: "t-4", role: "fact_checker", topic: "claim-c", delayMs: 15 },
      { id: "t-5", role: "drafter", topic: "claim-d", delayMs: 15 },
    ];
    const results = await supervisor.submitBatch(tasks);
    assert.equal(results.length, 5);
    assert.ok(results.every((r) => r.status === "completed"));

    const midSnap = supervisor.getSnapshot();
    assert.equal(midSnap.completedCount, 5);
    assert.equal(midSnap.failedFaults, 1);
    assert.equal(midSnap.restartCount, 1);
    assert.equal(midSnap.deadLetterCount, 0);

    // 5B: Permanent fault exhausts retries (>= 3) and rejects into dead-letter
    await assert.rejects(
      () =>
        supervisor.submitTask({
          id: "poison-1",
          role: "fact_checker",
          topic: "unrecoverable-fault",
          simulateCrash: "permanent",
          delayMs: 8,
        }),
      /exceeded retry cap after crash/
    );

    const dlqSnap = supervisor.getSnapshot();
    assert.equal(dlqSnap.deadLetterCount, 1);
    assert.equal(dlqSnap.deadLetters.length, 1);
    assert.equal(dlqSnap.deadLetters[0].taskId, "poison-1");
    assert.equal(dlqSnap.deadLetters[0].retries, 3);
    assert.ok(
      dlqSnap.logs.some((l) => l.type === "TASK_DEAD_LETTER"),
      "expected TASK_DEAD_LETTER supervisor log entry"
    );

    // 5C: Blackboard run with permanent fault writes dead_letter tuple and blocks premature publish
    const poisonedSpace = createBlackboard([
      { id: "draft-1", kind: "draft", title: "Dead-letter isolation", unresolvedFlags: 1, published: false, revision: 1 },
      { id: "claim-1", kind: "claim", text: "Poison-pill claim", verified: false, disputed: false, confidence: 0.9, escalationHandled: false, revision: 1 },
    ]);
    const poisonedResult = await runBlackboardWithActors(poisonedSpace, {
      supervisor,
      delayMs: 8,
      faultRuleId: "fact-check-claim",
      faultMode: "permanent",
    });
    assert.equal(poisonedResult.converged, true);
    assert.equal(poisonedResult.terminatedBy, "fixed_point_with_dead_letters");
    assert.equal(poisonedResult.deadLetters, 1);
    assert.equal(poisonedSpace.tuples.get("draft-1")?.published, false);
    const dlqTuple = poisonedSpace.tuples.get("dlq-fact-check-claim-claim-1");
    assert.ok(dlqTuple, "expected dead_letter tuple in blackboard space");
    assert.equal(dlqTuple.kind, "dead_letter");
  } finally {
    supervisor.shutdown();
  }
});

test("6. Worker sets strict CSP + security headers on HTML and static assets and streams abort-aware NDJSON", async () => {
  const indexHtml = await fs.readFile(path.join(rootDir, "public/index.html"), "utf8");
  const mockEnv = {
    ASSETS: {
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/" || u.pathname === "/index.html") {
          return new Response(indexHtml, {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
        if (
          u.pathname === "/styles.css" ||
          u.pathname === "/app.js" ||
          u.pathname === "/worker-actor.js" ||
          u.pathname.startsWith("/lib/")
        ) {
          return new Response("/* asset */", {
            status: 200,
            headers: {
              "Content-Type": u.pathname.endsWith(".css")
                ? "text/css; charset=utf-8"
                : "application/javascript; charset=utf-8",
            },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    },
  };
  const mockCtx = {
    waitUntil() {},
    passThroughOnException() {},
  };

  // Verify GET / and /index.html CSP + security headers
  for (const docPath of ["/", "/index.html"]) {
    const docRes = await worker.fetch(new Request(`https://example.workers.dev${docPath}`), mockEnv, mockCtx);
    assert.equal(docRes.status, 200);
    const csp = docRes.headers.get("content-security-policy") || "";
    assert.ok(csp.includes("worker-src 'self'"), `Missing worker-src 'self' in CSP: ${csp}`);
    assert.ok(csp.includes("form-action 'self'"), `Missing form-action 'self' in CSP: ${csp}`);
    assert.ok(
      csp.includes("frame-ancestors 'self' https://aifoc.us https://*.aifoc.us http://localhost:* http://127.0.0.1:*"),
      `Missing frame-ancestors in CSP: ${csp}`
    );
    assert.equal(docRes.headers.get("x-frame-options"), null, "X-Frame-Options must not be set");
    assert.equal(docRes.headers.get("cache-control"), "no-cache", `${docPath} must set Cache-Control: no-cache`);
    assert.equal(docRes.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.equal(docRes.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=()");
    const htmlBody = await docRes.text();
    assert.ok(htmlBody.includes("why-callout"));
    assert.ok(htmlBody.includes("concept-grid"));
  }

  // Verify static assets emit Cache-Control: no-cache + security headers
  for (const assetPath of [
    "/styles.css",
    "/app.js",
    "/worker-actor.js",
    "/lib/machines.js",
    "/lib/syntax-highlight.js",
  ]) {
    const assetRes = await worker.fetch(new Request(`https://example.workers.dev${assetPath}`), mockEnv, mockCtx);
    assert.equal(assetRes.status, 200);
    assert.equal(assetRes.headers.get("cache-control"), "no-cache", `${assetPath} must set Cache-Control: no-cache`);
    assert.equal(assetRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(assetRes.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.equal(assetRes.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=()");
  }

  // Verify POST /api/agent-step NDJSON stream
  const apiRes = await worker.fetch(
    new Request("https://example.workers.dev/api/agent-step", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topic: "CSP workers", turn: 1, delayMs: 5 }),
    }),
    mockEnv,
    mockCtx
  );
  assert.equal(apiRes.status, 200);
  assert.ok((apiRes.headers.get("content-type") || "").includes("application/x-ndjson"));
  const ndjsonText = await apiRes.text();
  const parsedLines = ndjsonText
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(parsedLines.length, 4);
  assert.deepEqual(
    parsedLines.map((l) => l.role),
    ["interviewer", "fact_checker", "drafter", "coordinator"]
  );

  // Verify AbortController cancellation closes stream early
  const ac = new AbortController();
  const abortReq = new Request("https://example.workers.dev/api/agent-step", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ topic: "Abort test", turn: 1, delayMs: 250 }),
    signal: ac.signal,
  });
  const abortRes = await worker.fetch(abortReq, mockEnv, mockCtx);
  const reader = abortRes.body.getReader();
  const firstChunk = await reader.read();
  assert.equal(firstChunk.done, false);
  ac.abort();
  const afterAbort = await reader.read();
  assert.equal(afterAbort.done, true);
});

test("7. Security, responsive @container diagrams, embed mode, dark mode, and tone hygiene checks", async () => {
  const publicFiles = [
    "public/index.html",
    "public/app.js",
    "public/worker-actor.js",
    "public/lib/machines.js",
    "public/lib/syntax-highlight.js",
  ];
  const sinkRe = /\b(innerHTML|outerHTML|insertAdjacentHTML|setHTMLUnsafe|srcdoc|createContextualFragment|document\.write|eval)\b|\bnew\s+Function\b/;
  const anthropomorphismRe = /\b(thinks|believes|knows|understands|wants|learns|remembers|brain)\b/i;

  for (const rel of publicFiles) {
    const content = await fs.readFile(path.join(rootDir, rel), "utf8");
    assert.equal(sinkRe.test(content), false, `${rel} must not contain unsafe HTML/script sinks`);
    assert.equal(anthropomorphismRe.test(content), false, `${rel} must not contain anthropomorphism`);

    if (rel.endsWith(".html")) {
      assert.equal(/\sstyle="/i.test(content), false, "index.html must not contain inline style=''");
      assert.equal(/<style[\s>]/i.test(content), false, "index.html must not contain <style>");
      assert.equal(/\son[a-z]+\s*=/i.test(content), false, "index.html must not contain inline on* event handlers");
      assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(content), false, "index.html must not contain inline <script>");
      assert.equal(/<text[\s>]/i.test(content), false, "index.html must contain ZERO <text> elements inside any <svg>");
      assert.ok(content.includes('class="diagram-card'), "index.html must render responsive @container diagram cards");

      // Every target="_blank" link must include rel="noopener noreferrer"
      const blankLinks = content.match(/<a\b[^>]*target="_blank"[^>]*>/gi) || [];
      for (const anchor of blankLinks) {
        assert.ok(
          /rel="[^"]*noopener[^"]*noreferrer[^"]*"/i.test(anchor),
          `External target="_blank" link missing rel="noopener noreferrer": ${anchor}`
        );
      }
    }
  }

  const appJs = await fs.readFile(path.join(rootDir, "public/app.js"), "utf8");
  assert.ok(appJs.includes("initialPrompts"), "app.js must use LanguageModel initialPrompts");
  assert.equal(/\bsystemPrompt\b/.test(appJs), false, "app.js must not use deprecated systemPrompt");
  assert.ok(appJs.includes("dataset.embed"), "app.js must support ?embed=1 dataset.embed mode");
  assert.ok(appJs.includes("aifocus:lab-height"), "app.js must emit aifocus:lab-height via ResizeObserver");
  assert.ok(appJs.includes("refreshDownloadLogLink"), "app.js must keep #download-log-link Blob URL fresh");

  const stylesCss = await fs.readFile(path.join(rootDir, "public/styles.css"), "utf8");
  assert.ok(stylesCss.includes("color-scheme: light dark"), "styles.css must set color-scheme: light dark");
  assert.ok(stylesCss.includes("light-dark("), "styles.css must use light-dark() tokens");
  assert.ok(stylesCss.includes("prefers-color-scheme: dark"), "styles.css must provide dark media fallback");
  assert.ok(stylesCss.includes("#1c1a17"), "styles.css dark background must align with aifoc.us #1c1a17");
  assert.ok(stylesCss.includes("container: arch-diagram / inline-size"), "styles.css must configure @container arch-diagram");
  assert.ok(stylesCss.includes(':root[data-embed="1"]'), "styles.css must collapse chrome in embed mode");

  const comp = runSimpleComparison();
  assert.equal(comp.cyclic.terminatedBy, "guard_cap");
  assert.equal(comp.statechart.terminatedBy, "terminal_done");
  assert.equal(comp.blackboard.terminatedBy, "fixed_point");

  const syncComp = runSimpleComparison({ stopSentinel: true, asyncRace: false });
  assert.equal(syncComp.cyclic.terminatedBy, "sentinel_stop");
});
