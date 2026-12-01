import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createInitialStatechartContext,
  transition,
  deriveUiSignals,
  createStatechartMachine,
  replayStatechart,
  runCyclicEffectLoop,
  matchTuplePattern,
  createBlackboard,
  recalculateDraftFlags,
  runBlackboardToFixedPoint,
  attemptBlackboardIllegalPublish,
  runSimpleComparison,
  testIllegalTransitionAcrossModels,
  processActorTask,
  createActorSupervisor,
} from "../public/lib/machines.js";
import worker from "../src/worker.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

test("1. cyclic-effect reproduces runaway ping-pong hitting safety guard cap", () => {
  const result = runCyclicEffectLoop({ maxTicks: 8, stopSentinel: true });
  assert.equal(result.model, "cyclic-effect");
  assert.equal(result.terminatedBy, "guard_cap");
  assert.equal(result.ticks, 8);
  assert.ok(result.spuriousRuns >= 4, `expected >= 4 spurious runs, got ${result.spuriousRuns}`);
  assert.ok(result.leakedSubs >= 2, `expected leaked subscriptions, got ${result.leakedSubs}`);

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

test("4. actor supervisor restarts cleanly after simulated worker fault and completes queued tasks", async () => {
  // In-process MessageChannel worker harness implementing exact worker-actor.js protocol
  function createMockActorWorker(actorId) {
    let port = null;
    let terminated = false;
    const workerStub = {
      onerror: null,
      postMessage(data, transfer) {
        if (terminated) return;
        if (data && data.type === "INIT_PORT" && transfer && transfer[0]) {
          port = transfer[0];
          port.onmessage = async (ev) => {
            if (terminated) return;
            const msg = ev.data || {};
            if (msg.type === "RUN_TASK" && msg.task) {
              try {
                const result = await processActorTask(msg.task, actorId);
                if (!terminated) {
                  port.postMessage({ type: "TASK_RESULT", taskId: msg.task.id, result });
                }
              } catch (err) {
                if (!terminated) {
                  port.postMessage({
                    type: "ACTOR_FAULT",
                    taskId: msg.task.id,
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
    return workerStub;
  }

  const supervisor = createActorSupervisor({
    poolSize: 2,
    createWorker: createMockActorWorker,
  });

  try {
    const tasks = [
      { id: "t-1", role: "interviewer", topic: "crash-trigger", simulateCrash: true, delayMs: 15 },
      { id: "t-2", role: "fact_checker", topic: "claim-a", delayMs: 20 },
      { id: "t-3", role: "drafter", topic: "claim-b", delayMs: 20 },
      { id: "t-4", role: "fact_checker", topic: "claim-c", delayMs: 20 },
      { id: "t-5", role: "drafter", topic: "claim-d", delayMs: 20 },
    ];

    const results = await supervisor.submitBatch(tasks);
    assert.equal(results.length, 5);
    assert.ok(results.every((r) => r.status === "completed"));

    const snap = supervisor.getSnapshot();
    assert.equal(snap.completedCount, 5);
    assert.equal(snap.failedFaults, 1);
    assert.equal(snap.restartCount, 1);
    assert.equal(snap.queueDepth, 0);
    assert.equal(snap.inFlightCount, 0);
  } finally {
    supervisor.shutdown();
  }
});

test("5. Worker GET / includes worker-src 'self' CSP and POST /api/agent-step streams abort-aware NDJSON", async () => {
  const indexHtml = await fs.readFile(path.join(rootDir, "public/index.html"), "utf8");
  const mockEnv = {
    ASSETS: {
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/") {
          return new Response(indexHtml, {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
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

  // Verify GET / CSP headers
  const rootRes = await worker.fetch(new Request("https://example.workers.dev/"), mockEnv, mockCtx);
  assert.equal(rootRes.status, 200);
  const csp = rootRes.headers.get("content-security-policy") || "";
  assert.ok(csp.includes("worker-src 'self'"), `Missing worker-src 'self' in CSP: ${csp}`);
  assert.ok(csp.includes("frame-ancestors 'self' https://aifoc.us"), `Missing frame-ancestors in CSP: ${csp}`);
  const htmlBody = await rootRes.text();
  assert.ok(htmlBody.includes("why-callout"));
  assert.ok(htmlBody.includes("concept-grid"));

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

test("6. Security & hygiene checks: zero innerHTML or inline styles/scripts in public assets", async () => {
  const publicFiles = ["public/index.html", "public/app.js", "public/worker-actor.js", "public/lib/machines.js"];
  for (const rel of publicFiles) {
    const content = await fs.readFile(path.join(rootDir, rel), "utf8");
    assert.equal(content.includes("innerHTML"), false, `${rel} must not contain innerHTML`);
    if (rel.endsWith(".html")) {
      assert.equal(/\sstyle="/i.test(content), false, "index.html must not contain inline style=''");
      assert.equal(/<style[\s>]/i.test(content), false, "index.html must not contain <style>");
      assert.equal(/\sonclick=/i.test(content), false, "index.html must not contain inline event handlers");
    }
  }
  const comp = runSimpleComparison();
  assert.equal(comp.cyclic.terminatedBy, "guard_cap");
  assert.equal(comp.statechart.terminatedBy, "terminal_done");
  assert.equal(comp.blackboard.terminatedBy, "fixed_point");
});
