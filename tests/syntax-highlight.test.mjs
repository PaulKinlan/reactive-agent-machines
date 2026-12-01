import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  detectLanguage,
  tokenizeCode,
} from "../public/lib/syntax-highlight.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

describe("CSP-safe syntax highlighter", () => {
  it("tokenizes JS + HTML setup snippets losslessly without breaking comparisons", () => {
    const sample = [
      "<!-- 1. Page HTML Setup (public/index.html) -->",
      '<input id="sc-confidence-input" type="number" min="0" max="1" value="0.90" />',
      "// Comparison must not misparse as an HTML tag",
      "const lowConf = claim.confidence < 0.6 && count >= 1;",
      'const { nextState, valid } = transition(state, { type: "VERIFICATION_PASSED" }, ctx);',
    ].join("\n");

    assert.equal(detectLanguage(sample), "js");
    const tokens = tokenizeCode(sample, "js");
    assert.equal(tokens.map((t) => t.value).join(""), sample);

    const types = new Set(tokens.map((t) => t.type));
    assert.ok(types.has("cm"));
    assert.ok(types.has("tag"));
    assert.ok(types.has("attr"));
    assert.ok(types.has("str"));
    assert.ok(types.has("kw"));
    assert.ok(types.has("num"));
    assert.ok(types.has("fn"));
  });

  it("tokenizes JSON and NDJSON streams losslessly with status highlights", () => {
    const ndjson = [
      JSON.stringify({ role: "interviewer", turn: 1, action: "emit_question" }),
      JSON.stringify({ role: "coordinator", action: "stream_complete", aborted: false }),
    ].join("\n");

    assert.equal(detectLanguage(ndjson), "json");
    const ndTokens = tokenizeCode(ndjson, "json");
    assert.equal(ndTokens.map((t) => t.value).join(""), ndjson);
    assert.ok(ndTokens.some((t) => t.type === "key" && t.value === '"role"'));
    assert.ok(ndTokens.some((t) => t.type === "ok" && t.value === '"stream_complete"'));
    assert.ok(ndTokens.some((t) => t.type === "kw" && t.value === "false"));

    const faultJson = JSON.stringify({ terminatedBy: "guard_cap", type: "ACTOR_FAULT", count: 8 }, null, 2);
    const faultTokens = tokenizeCode(faultJson, "json");
    assert.equal(faultTokens.map((t) => t.value).join(""), faultJson);
    assert.ok(faultTokens.some((t) => t.type === "deny" && t.value === '"guard_cap"'));
    assert.ok(faultTokens.some((t) => t.type === "deny" && t.value === '"ACTOR_FAULT"'));
    assert.ok(faultTokens.some((t) => t.type === "num" && t.value === "8"));
  });

  it("tokenizes statechart, cyclic effect, and blackboard traces losslessly", () => {
    const sample = [
      "[tick 3] FactChecker reacted after ##STOP##",
      "[guard] Aborted cyclic effect() loop at maxTicks=8 (guard_cap)",
      "[step 2] FINALIZE_DRAFT: awaiting_human -> awaiting_human (BLOCKED) | Blocked",
      "[pass 1] FactChecker.fact-check-claim on claim-1 -> Verified (ok)",
    ].join("\n");

    assert.equal(detectLanguage(sample), "wire");
    const tokens = tokenizeCode(sample, "wire");
    assert.equal(tokens.map((t) => t.value).join(""), sample);

    assert.ok(tokens.some((t) => t.type === "cm" && t.value === "[tick 3]"));
    assert.ok(tokens.some((t) => t.type === "deny" && t.value === "##STOP##"));
    assert.ok(tokens.some((t) => t.type === "deny" && t.value === "[guard]"));
    assert.ok(tokens.some((t) => t.type === "deny" && t.value === "BLOCKED"));
    assert.ok(tokens.some((t) => t.type === "kw" && t.value === "FINALIZE_DRAFT"));
    assert.ok(tokens.some((t) => t.type === "ok" && t.value === "ok"));
  });

  it("keeps syntax highlighter and app client free of unsafe HTML injection sinks", () => {
    const hlSrc = fs.readFileSync(path.join(root, "public/lib/syntax-highlight.js"), "utf8");
    const appSrc = fs.readFileSync(path.join(root, "public/app.js"), "utf8");
    const sinkRe = /\b(innerHTML|outerHTML|insertAdjacentHTML|setHTMLUnsafe|document\.write)\b/;
    assert.equal(sinkRe.test(hlSrc), false);
    assert.equal(sinkRe.test(appSrc), false);
  });
});
