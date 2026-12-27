import { isIP } from "node:net";
import { runGateway } from "@/lib/gateway";
import { encodeEvent, STREAM_HEADERS } from "@/lib/gateway/stream";
import type { GatewayRequest, ProviderName } from "@/lib/gateway/types";
import type { Message, Role } from "@/lib/gateway/providers/types";

// Node runtime: the gateway uses node:crypto (scope hash) and isn't edge-bound.
export const runtime = "nodejs";
export const maxDuration = 30;

const MAX_QUERY_LEN = 4000;
const DEFAULT_MODEL = process.env.GATEWAY_PRIMARY_MODEL || "claude-haiku-4-5";
const DEFAULT_MAX_TOKENS = 512;

// Public demo caps: bound the worst-case provider spend of one request.
// Raise only with an owner-approved provider spend cap.
const MAX_TOKENS_CAP = 512;
const MAX_MESSAGES = 12;
const MAX_MESSAGE_CHARS = 4000;
const MAX_TOTAL_CHARS = 12_000;
const MAX_SYSTEM_CHARS = 2000;
const MAX_REQUEST_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_CONCURRENT_STREAMS = 6;
// Fixed cheap demo models. A caller cannot select an arbitrary paid model or
// override the server's provider defaults; env-selected primary/fallback models
// remain server defaults only.
const SAFE_MODELS = new Set<string>([
  "mock",
  "claude-haiku-4-5",
  "claude-haiku-4-5-20251001",
  "gpt-4o-mini",
]);

const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 20; // requests per trusted IP per window, PER INSTANCE ONLY

// This in-memory limiter is per serverless instance, not a global or billing
// cap. It is defence-in-depth only; real aggregate spending must be bounded by
// the provider's server-side spend limit. See README "Public demo limits".
const hits = new Map<string, number[]>();
let activeStreams = 0;

/** Vercel overwrites x-vercel-forwarded-for at ingress. Outside Vercel no header is trusted. */
function clientIdentity(req: Request): string {
  if (process.env.VERCEL !== "1") return "unresolved";
  const ip = req.headers.get("x-vercel-forwarded-for")?.trim();
  return ip && isIP(ip) ? ip : "unresolved";
}

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const cutoff = now - RATE_WINDOW_MS;
  const fresh = (hits.get(ip) ?? []).filter((t) => t > cutoff);
  if (!hits.has(ip) && hits.size >= 5000) {
    // Bound memory: refuse new identities while the table is full (existing
    // identities continue under their own buckets), prune expired ones first.
    for (const [k, v] of hits) if (v.every((t) => t <= cutoff)) hits.delete(k);
    if (hits.size >= 5000) return true;
  }
  fresh.push(now);
  hits.set(ip, fresh);
  return fresh.length > RATE_MAX;
}

class BodyTooLarge extends Error {}

async function readJsonLimited(req: Request, maxBytes: number): Promise<unknown> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLarge();
  if (!req.body) throw new SyntaxError("empty body");
  const reader = req.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new BodyTooLarge();
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const VALID_ROLES: Role[] = ["user", "assistant"];

/** Parse + validate the request body into a normalized GatewayRequest. */
function parseBody(body: unknown): GatewayRequest | { error: string } {
  if (typeof body !== "object" || body === null) return { error: "body must be an object" };
  const b = body as Record<string, unknown>;

  const rawMessages = b.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return { error: "messages is required (non-empty array)" };
  }
  const messages: Message[] = [];
  for (const m of rawMessages) {
    if (typeof m !== "object" || m === null) return { error: "each message must be an object" };
    const mm = m as Record<string, unknown>;
    if (!VALID_ROLES.includes(mm.role as Role)) return { error: "invalid message role" };
    if (typeof mm.content !== "string") return { error: "message content must be a string" };
    if (mm.content.length > MAX_MESSAGE_CHARS) {
      return { error: `message too long (max ${MAX_MESSAGE_CHARS} characters)` };
    }
    messages.push({ role: mm.role as Role, content: mm.content });
  }
  if (messages.length > MAX_MESSAGES) {
    return { error: `too many messages (max ${MAX_MESSAGES})` };
  }
  const totalChars = messages.reduce((n, m) => n + m.content.length, 0);
  if (totalChars > MAX_TOTAL_CHARS) {
    return { error: `conversation too long (max ${MAX_TOTAL_CHARS} characters)` };
  }

  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  if (!lastUser || !lastUser.content.trim()) return { error: "a non-empty user message is required" };
  if (lastUser.content.length > MAX_QUERY_LEN) {
    return { error: `query too long (max ${MAX_QUERY_LEN} characters)` };
  }

  const model = b.model === undefined ? DEFAULT_MODEL : b.model;
  if (typeof model !== "string" || !SAFE_MODELS.has(model)) {
    return { error: "model is not available on this demo" };
  }
  const maxTokens = b.maxTokens === undefined ? DEFAULT_MAX_TOKENS : b.maxTokens;
  if (
    typeof maxTokens !== "number" ||
    !Number.isSafeInteger(maxTokens) ||
    maxTokens < 1 ||
    maxTokens > MAX_TOKENS_CAP
  ) {
    return { error: `maxTokens must be an integer between 1 and ${MAX_TOKENS_CAP}` };
  }
  const temperature = b.temperature === undefined ? 0 : b.temperature;
  if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0) {
    return { error: "temperature must be a finite non-negative number" };
  }
  const topP = b.topP;
  if (topP !== undefined && (typeof topP !== "number" || !Number.isFinite(topP) || topP <= 0 || topP > 1)) {
    return { error: "topP must be a number greater than 0 and at most 1" };
  }
  const system = typeof b.system === "string" ? b.system : undefined;
  if (system !== undefined && system.length > MAX_SYSTEM_CHARS) {
    return { error: `system too long (max ${MAX_SYSTEM_CHARS} characters)` };
  }
  // Failover demo switch: server-controlled only. Ignore client input unless
  // the owner explicitly enables the demo control on the deployment.
  const forceOutage =
    process.env.GATEWAY_DEMO_OUTAGE_CONTROL === "on" &&
    (b.forceOutage === "anthropic" || b.forceOutage === "openai" || b.forceOutage === "mock")
      ? (b.forceOutage as ProviderName)
      : null;
  let cache: GatewayRequest["cache"];
  if (b.cache !== undefined) {
    if (typeof b.cache !== "object" || b.cache === null || Array.isArray(b.cache)) {
      return { error: "cache must be an object" };
    }
    const rawCache = b.cache as Record<string, unknown>;
    if (rawCache.mode !== "auto" && rawCache.mode !== "off") {
      return { error: "cache.mode must be auto or off" };
    }
    const threshold = rawCache.threshold;
    if (threshold !== undefined &&
        (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0 || threshold > 1)) {
      return { error: "cache.threshold must be a number between 0 and 1" };
    }
    cache = { mode: rawCache.mode, ...(threshold === undefined ? {} : { threshold }) };
  }

  return { system, messages, model, temperature, topP, maxTokens, forceOutage, cache };
}

/**
 * Streams a normalized answer as newline-delimited JSON (NDJSON): a `meta` event
 * first (cache verdict + chosen provider), then `text` deltas, then `done` — or
 * `error`. A cache hit replays its stored events at $0; a miss streams from the
 * chosen provider (mock when no keys are set) and caches the result.
 */
export async function POST(req: Request) {
  if (rateLimited(clientIdentity(req))) {
    return json({ error: "Rate limit exceeded — try again in a moment." }, 429);
  }
  if (activeStreams >= MAX_CONCURRENT_STREAMS) {
    return json({ error: "The demo is busy — try again in a moment." }, 429);
  }

  let body: unknown;
  try {
    body = await readJsonLimited(req, MAX_REQUEST_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLarge) return json({ error: "request body too large" }, 413);
    return json({ error: "invalid JSON body" }, 400);
  }

  const parsed = parseBody(body);
  if ("error" in parsed) return json({ error: parsed.error }, 400);

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("request timeout"));
  }, REQUEST_TIMEOUT_MS);
  const onClientAbort = () => controller.abort(req.signal.reason);
  if (req.signal.aborted) onClientAbort();
  else req.signal.addEventListener("abort", onClientAbort, { once: true });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    req.signal.removeEventListener("abort", onClientAbort);
    activeStreams = Math.max(0, activeStreams - 1);
  };
  activeStreams += 1;

  let stream: ReadableStream<Uint8Array>;
  try {
    stream = new ReadableStream({
      async start(streamController) {
        try {
          for await (const ev of runGateway(parsed, controller.signal)) {
            if (ev.type === "error") {
              // Do not forward raw upstream/provider error bodies to a public client.
              streamController.enqueue(encodeEvent({
                type: "error",
                message: "The request could not be completed. Please try again.",
              }));
            } else {
              streamController.enqueue(encodeEvent(ev));
            }
          }
        } catch (err) {
          if (timedOut) {
            streamController.enqueue(encodeEvent({ type: "error", message: "Request timed out." }));
          } else if (!(err instanceof Error && err.name === "AbortError")) {
            streamController.enqueue(
              encodeEvent({ type: "error", message: "The request could not be completed. Please try again." }),
            );
          }
        } finally {
          release();
          streamController.close();
        }
      },
      cancel() {
        release();
        controller.abort(new Error("client cancelled"));
      },
    });
  } catch (err) {
    release();
    throw err;
  }

  return new Response(stream, { headers: STREAM_HEADERS });
}
