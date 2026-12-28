import { BodyTooLarge, readJson } from "@/lib/readJson";
import { randomUUID } from "node:crypto";
import { clientIdentity, createLimiter, demoPolicy, parseChat } from "@/lib/demo/policy";
import { runGateway } from "@/lib/gateway";
import { scopeKey } from "@/lib/gateway/scopeKey";
import { encodeEvent, STREAM_HEADERS } from "@/lib/gateway/stream";

export const runtime = "nodejs";
export const maxDuration = 30;

const MAX_BYTES = 64 * 1024;
const allow = createLimiter();
const pending = new Set<string>();
let active = 0;
const failure = (status: number, error: string) =>
  Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(req: Request) {
  const identity = clientIdentity(req.headers);
  if (!allow(identity)) return failure(429, "Too many requests. Try again in a minute.");
  if (active >= 6) return failure(429, "The demo is busy. Try again shortly.");
  if (req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    return failure(415, "Expected application/json.");

  // Reserve before the first await, including slow uploads. The stream owns the
  // reservation until all upstream work has unwound, even after cancellation.
  active++;
  const controller = new AbortController();
  const { signal } = controller;
  let timedOut = false;
  let cancelled = false;
  let streaming = false;
  const reservations: string[] = [];
  const abort = () => controller.abort();
  const timer = setTimeout(() => { timedOut = true; abort(); }, 25_000);
  if (req.signal.aborted) abort();
  else req.signal.addEventListener("abort", abort, { once: true });
  function release() {
    clearTimeout(timer);
    req.signal.removeEventListener("abort", abort);
    for (const hash of reservations) pending.delete(hash);
    active--;
  }

  try {
    let body: unknown;
    try {
      body = await readJson(req, MAX_BYTES, signal);
    } catch (err) {
      if (err instanceof BodyTooLarge) return failure(413, "Request body too large.");
      if (signal.aborted) return failure(408, "Request interrupted.");
      return failure(400, "Invalid JSON body.");
    }
    let policy = demoPolicy();
    const chat = parseChat(body, policy.capabilities);
    if (!chat) return failure(400, "Invalid or unsupported demo request.");
    if (signal.aborted) return failure(408, "Request interrupted.");
    if (chat.model === "mock") policy = demoPolicy(true);

    // Cache isolation is independent of IP. A shared network is not a session.
    const existing = req.headers.get("cookie")?.match(/(?:^|;\s*)__Host-veritas=([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})(?:;|$)/)?.[1];
    const scope = existing ?? randomUUID();
    const key = scopeKey(chat, existing ?? identity).hash;
    if (pending.has(key)) return failure(409, "That request is already running.");
    reservations.push(key);
    if (!existing) reservations.push(scopeKey(chat, scope).hash);
    for (const hash of reservations) pending.add(hash);

    const stream = new ReadableStream<Uint8Array>({
      async start(out) {
        const error = () => out.enqueue(encodeEvent({ type: "error", message:
          timedOut ? "Request timed out." : "The request could not be completed. Please try again." }));
        try {
          for await (const event of runGateway(chat, signal, { ...policy, scope })) {
            if (signal.aborted) break;
            if (event.type === "error") { error(); return; }
            out.enqueue(encodeEvent(event));
          }
          if (timedOut && !cancelled) error();
        } catch {
          if (!cancelled && (timedOut || !signal.aborted)) error();
        } finally {
          release();
          if (!cancelled) out.close();
        }
      },
      cancel() { cancelled = true; abort(); },
    });
    streaming = true;
    const headers = new Headers(STREAM_HEADERS);
    if (!existing) headers.set("Set-Cookie", `__Host-veritas=${scope}; Secure; HttpOnly; Path=/; SameSite=Strict`);
    return new Response(stream, { headers });
  } finally {
    if (!streaming) release();
  }
}
