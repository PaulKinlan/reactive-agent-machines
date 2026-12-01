# reactive-agent-machines

Interactive Cloudflare Workers workbench investigating why cyclic `effect()` signal graphs with out-of-band `##STOP##` sentinels collapse under bidirectional `Agent <-> Human` loops (`@paulkinlan/reactive-agent`), compared against two deterministic architectures:

1. **Explicit Finite-State Statecharts + Read-Only UI Signals** (`transition(state, event, ctx)` + frozen `deriveUiSignals()` projection + deterministic event-log replay)
2. **Tuple-Space Blackboard with Pattern Predicates + Fixed-Point Termination** (`matchTuplePattern()` + `(ruleId, tupleId, revision)` dedupe) dispatched across a **Supervised Dedicated Web Worker Actor Pool** over `MessageChannel`.

## Architecture

- [`public/lib/machines.js`](public/lib/machines.js) (+ [`public/lib/machines.d.ts`](public/lib/machines.d.ts)): Shared pure ESM implementation used by the browser UI, Dedicated Web Worker actors, and Node test suite.
- [`public/worker-actor.js`](public/worker-actor.js): Dedicated Web Worker (`new Worker('/worker-actor.js', { type: 'module' })`) receiving transferred `MessageChannel` ports and executing actor tasks with fault propagation.
- [`src/worker.ts`](src/worker.ts): Cloudflare Worker handling:
  - `GET /`: serves `public/index.html` with strict CSP including `worker-src 'self'` and `frame-ancestors 'self' https://aifoc.us https://*.aifoc.us http://localhost:* http://127.0.0.1:*;`.
  - `POST /api/agent-step`: abort-aware `application/x-ndjson` `ReadableStream` simulating interviewer, fact-checker, and drafter steps with `request.signal` cancellation.
  - `GET /api/health`: runtime health probe.
- [`public/index.html`](public/index.html), [`public/app.js`](public/app.js), [`public/styles.css`](public/styles.css): Two-gear UI (`Simple Tests` and `Complex App Stress Test`), zero inline scripts/styles, zero `innerHTML`, and feature-detected Chrome Built-in AI (`"LanguageModel" in globalThis`) toggle with Worker `/api/agent-step` fallback.

## Development & Verification

```bash
npm install
npx wrangler types
npm run check
```

`npm run check` executes `tsc --noEmit`, `node --test tests/*.test.mjs`, and `npx wrangler deploy --dry-run`.

## Related Links

- Motivating essay: [https://aifoc.us/agent-do-my-agent-loop/](https://aifoc.us/agent-do-my-agent-loop/)
- Baseline experiment: [https://github.com/PaulKinlan/reactive-agent](https://github.com/PaulKinlan/reactive-agent)
- Projects index: [https://aifoc.us/projects/](https://aifoc.us/projects/)
