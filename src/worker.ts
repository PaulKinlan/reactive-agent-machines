const STRICT_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self' https://aifoc.us https://*.aifoc.us http://localhost:* http://127.0.0.1:*",
].join("; ") + ";";

interface AgentStepPayload {
  topic?: string;
  role?: string;
  turn?: number;
  delayMs?: number;
  claims?: string[];
  mode?: string;
}

const DEFAULT_ROLES = ["interviewer", "fact_checker", "drafter"] as const;

function buildStepRecord(
  role: string,
  turn: number,
  topic: string,
  claims: string[],
  mode: string
): Record<string, unknown> {
  if (role === "interviewer") {
    return {
      step: 1,
      role: "interviewer",
      turn,
      mode,
      action: "emit_question",
      question: `Turn ${turn}: Identify the transition boundary for "${topic}".`,
      ts: new Date().toISOString(),
    };
  }
  if (role === "fact_checker") {
    return {
      step: 2,
      role: "fact_checker",
      turn,
      mode,
      action: "verify_claims",
      verifiedClaims: claims.length > 0 ? claims.length : 1,
      confidence: 0.91,
      note: `Verified ${claims.length || 1} claim(s) against explicit predicate rules.`,
      ts: new Date().toISOString(),
    };
  }
  return {
    step: 3,
    role: "drafter",
    turn,
    mode,
    action: "assemble_draft",
    unresolvedFlags: 0,
    summary: `Turn ${turn} draft on "${topic}" ready after verification.`,
    ts: new Date().toISOString(),
  };
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);

    function onAbort() {
      clearTimeout(timer);
      resolve(false);
    }

    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function createNdjsonStream(
  payload: AgentStepPayload,
  signal: AbortSignal
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const topic = typeof payload.topic === "string" && payload.topic.trim()
    ? payload.topic.trim().slice(0, 140)
    : "Edge agent coordination";
  const turn = typeof payload.turn === "number" && Number.isFinite(payload.turn)
    ? Math.max(1, Math.min(20, Math.floor(payload.turn)))
    : 1;
  const delayMs = typeof payload.delayMs === "number" && Number.isFinite(payload.delayMs)
    ? Math.max(0, Math.min(1500, Math.floor(payload.delayMs)))
    : 90;
  const mode = typeof payload.mode === "string" && payload.mode.trim()
    ? payload.mode.trim().slice(0, 40)
    : "statechart-signals";
  const claims = Array.isArray(payload.claims)
    ? payload.claims.filter((c): c is string => typeof c === "string").slice(0, 10)
    : [];

  const roles: readonly string[] =
    typeof payload.role === "string" && payload.role.trim()
      ? [payload.role.trim()]
      : DEFAULT_ROLES;

  let cancelled = false;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const onAbort = () => {
        cancelled = true;
        try {
          controller.close();
        } catch {
          // Stream already closed
        }
      };

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });

      try {
        for (let i = 0; i < roles.length; i += 1) {
          if (cancelled || signal.aborted) break;
          if (i > 0) {
            const ok = await abortableSleep(delayMs, signal);
            if (!ok || cancelled || signal.aborted) break;
          }
          const record = buildStepRecord(roles[i], turn, topic, claims, mode);
          controller.enqueue(encoder.encode(`${JSON.stringify(record)}\n`));
        }

        if (!cancelled && !signal.aborted) {
          const doneRecord = {
            step: roles.length + 1,
            role: "coordinator",
            turn,
            mode,
            action: "stream_complete",
            aborted: false,
            ts: new Date().toISOString(),
          };
          controller.enqueue(encoder.encode(`${JSON.stringify(doneRecord)}\n`));
          controller.close();
        }
      } catch (error) {
        console.error(
          JSON.stringify({
            message: "ndjson stream failure",
            error: error instanceof Error ? error.message : String(error),
          })
        );
        if (!cancelled) {
          try {
            controller.error(error);
          } catch {
            // Stream already terminated
          }
        }
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
    cancel() {
      cancelled = true;
    },
  });
}

function applyDocumentSecurityHeaders(assetResponse: Response): Response {
  const headers = new Headers(assetResponse.headers);
  headers.set("Content-Security-Policy", STRICT_CSP);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  headers.set("Cache-Control", "no-cache");
  headers.delete("X-Frame-Options");
  return new Response(assetResponse.body, {
    status: assetResponse.status,
    statusText: assetResponse.statusText,
    headers,
  });
}

function applyNoCacheAssetHeaders(assetResponse: Response): Response {
  const headers = new Headers(assetResponse.headers);
  headers.set("Cache-Control", "no-cache");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  return new Response(assetResponse.body, {
    status: assetResponse.status,
    statusText: assetResponse.statusText,
    headers,
  });
}

function isNoCacheStaticAsset(pathname: string): boolean {
  return (
    pathname === "/styles.css" ||
    pathname === "/app.js" ||
    pathname === "/worker-actor.js" ||
    pathname.startsWith("/lib/")
  );
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    try {
      if (url.pathname === "/api/health" && request.method === "GET") {
        return Response.json(
          {
            ok: true,
            service: "reactive-agent-machines",
            cspWorkerSrcSelf: true,
          },
          {
            headers: {
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            },
          }
        );
      }

      if (url.pathname === "/api/agent-step") {
        if (request.method !== "POST") {
          return Response.json(
            { error: "Method not allowed; use POST" },
            { status: 405, headers: { Allow: "POST" } }
          );
        }

        let payload: AgentStepPayload;
        try {
          const raw = await request.json();
          payload = (raw && typeof raw === "object" ? raw : {}) as AgentStepPayload;
        } catch {
          return Response.json({ error: "Invalid JSON body" }, { status: 400 });
        }

        console.log(
          JSON.stringify({
            message: "agent-step stream start",
            path: url.pathname,
            role: payload.role || "all",
            turn: payload.turn || 1,
          })
        );

        const stream = createNdjsonStream(payload, request.signal);
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      if (
        (url.pathname === "/" || url.pathname === "/index.html") &&
        (request.method === "GET" || request.method === "HEAD")
      ) {
        const assetResponse = await env.ASSETS.fetch(request);
        return applyDocumentSecurityHeaders(assetResponse);
      }

      if (
        isNoCacheStaticAsset(url.pathname) &&
        (request.method === "GET" || request.method === "HEAD")
      ) {
        const assetResponse = await env.ASSETS.fetch(request);
        return applyNoCacheAssetHeaders(assetResponse);
      }

      return env.ASSETS.fetch(request);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ message: "worker unhandled error", path: url.pathname, error: msg }));
      return Response.json({ error: "Internal server error" }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
