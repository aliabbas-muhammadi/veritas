import assert from "node:assert/strict";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { POST } from "../app/api/chat/route";
import { GET } from "../app/api/capabilities/route";
import { clientIdentity, createLimiter } from "../lib/demo/policy";
import { clear } from "../lib/gateway/cache";
import { isOpen, resetBreakers } from "../lib/gateway/resilience";

const reply = 'event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"answer"}}\n\n';
const terminal = 'event: message_delta\ndata: {"delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {}\n\n';
const fallback = 'data: {"choices":[{"delta":{"content":"other"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
const cookie = "__Host-veritas=08fdc346-cab3-49a2-b3aa-e3834fb928fe";
const text = (content = "hello") => ({ messages: [{ role: "user", content }] });
let client = 0;
function request(input: unknown, session = cookie, signal?: AbortSignal) {
  return new Request("https://example.test/api/chat", {
    method: "POST", signal, body: JSON.stringify(input),
    headers: { "content-type": "application/json", "x-vercel-forwarded-for": "192.0.2." + ++client, cookie: session },
  });
}
async function events(input: unknown, session = cookie) {
  const res = await POST(request(input, session));
  assert.equal(res.status, 200);
  return (await res.text()).trim().split("\n").map(line => JSON.parse(line));
}
function configure(t: TestContext, run: (body: Record<string, unknown>, signal: AbortSignal) => Response | Promise<Response>) {
  const calls: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const payload = JSON.parse(String(init.body));
    calls.push(payload);
    assert.ok(init.signal);
    assert.equal(init.redirect, "error");
    return run(payload, init.signal);
  });
  return calls;
}
const saved = process.env;
afterEach(() => { process.env = saved; });
beforeEach(() => {
  clear();
  resetBreakers();
  process.env = { ...saved, VERCEL: "1", ANTHROPIC_API_KEY: "fake-primary", OPENAI_API_KEY: "fake-fallback",
    GATEWAY_PRIMARY_MODEL: "claude-haiku-4-5", GATEWAY_FALLBACK_MODEL: "gpt-4o-mini",
    GATEWAY_LIVE_DEMO: "on", SEMANTIC_CACHE: "off", GATEWAY_DEMO_OUTAGE_CONTROL: "off",
    GUARD_JUDGE: "on", CACHE_THRESHOLD: "0.92", EMBEDDING_MODEL: "text-embedding-3-small", GUARD_JUDGE_MODEL: "claude-haiku-4-5" };
});

test("refused requests never buy generation, embeddings or judge work", async t => {
  process.env.SEMANTIC_CACHE = "on";
  const calls = configure(t, () => new Response("should not be called"));
  const invalid = [null, [], { ...text(), system: {} }, { ...text(), model: "gpt-4o-mini" },
    ...["n", "max_tokens", "max_completion_tokens", "maxOutputTokens", "modelOptions", "provider", "tools", "stream_options"].map(
      name => ({ ...text(), [name]: { maxTokens: 1024 } })),
    ...[null, "512", true, 0, -2, 0.01, 513, 1e20].map(maxTokens => ({ ...text(), maxTokens })),
    { ...text(), temperature: 1.1 }, { ...text(), cache: { mode: "auto", threshold: 0.1 } },
    { ...text(), cache: { mode: "auto", provider: {} } }, { ...text(), forceOutage: "anthropic" },
    { ...text(), system: "x".repeat(2001) }, text("中".repeat(3000)), text(" "), text("x".repeat(4001)),
    { messages: [{ role: "user", content: ["x"] }] }, { messages: [{ role: "system", content: "x" }] },
    { messages: [{ role: "user", content: "x", options: { max_tokens: 5000 } }] },
    { messages: [...text().messages, { role: "assistant", content: "x" }] },
    { messages: Array.from({ length: 13 }, () => text().messages[0]) }];
  for (const input of invalid) assert.equal((await POST(request(input))).status, 400);
  const huge = request(text("x".repeat(65536)));
  huge.headers.set("content-length", "5");
  assert.equal((await POST(huge)).status, 413);
  const other = request(text());
  other.headers.set("content-type", "text/plain");
  assert.equal((await POST(other)).status, 415);
  assert.equal(calls.length, 0);
});

test("keys, router settings and unsafe defaults cannot turn on paid access", async t => {
  process.env.GATEWAY_ROUTING = "on";
  process.env.SEMANTIC_CACHE = "on";
  delete process.env.GATEWAY_LIVE_DEMO;
  const calls = configure(t, () => new Response("unexpected"));
  assert.equal((await (await GET()).json()).liveProvider, false);
  assert.equal((await events(text("prove a theorem")))[0].provider, "mock");
  process.env.GATEWAY_LIVE_DEMO = "on";
  assert.equal((await events({ ...text("prove a theorem"), model: "mock" }))[0].provider, "mock");
  process.env.GATEWAY_FALLBACK_MODEL = "unsafe";
  assert.equal((await events(text("another")))[0].provider, "mock");
  assert.equal(calls.length, 0);
  process.env.GATEWAY_FALLBACK_MODEL = "gpt-4o-mini";
  process.env.CACHE_THRESHOLD = "broken";
  assert.equal((await (await GET()).json()).semantic, false);
  assert.equal((await (await GET()).json()).threshold, 0.92);
  process.env.CACHE_THRESHOLD = "0.72";
  process.env.GUARD_JUDGE_MODEL = "other";
  assert.equal((await (await GET()).json()).semantic, false);
});

test("a bounded live miss uses only configured models, including the fallback", async t => {
  process.env.GATEWAY_ROUTING = "on";
  const calls = configure(t, body => body.model === "gpt-4o-mini"
    ? new Response(fallback) : new Response("private provider detail", { status: 503 }));
  const result = await events({ ...text("prove this"), maxTokens: 12 });
  assert.equal(result[0].rescued, true);
  assert.equal(result.at(-1).type, "done");
  assert.deepEqual(calls.map(p => [p.model, p.max_tokens]), [["claude-haiku-4-5", 12], ["gpt-4o-mini", 12]]);
  assert.doesNotMatch(JSON.stringify(result), /private provider detail|fake-primary/);
  delete process.env.ANTHROPIC_API_KEY;
  assert.equal((await (await GET()).json()).model, "gpt-4o-mini");
});

test("cache hits and guard candidates are session-private and off bypasses both directions", async t => {
  process.env.SEMANTIC_CACHE = "on";
  const calls = configure(t, body => body.input ? Response.json({ data: [{ embedding: [1, 0] }] })
    : body.stream ? new Response(reply + terminal)
    : Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "YES" }] }));
  const first = await POST(request(text("first prompt"), ""));
  const token = first.headers.get("set-cookie")!;
  assert.match(token, /Secure; HttpOnly; Path=\/; SameSite=Strict/);
  await first.text();
  assert.equal((await events(text("first prompt"), token.split(";")[0]))[0].cache, "exact");
  assert.equal(calls.length, 2);
  const stranger = (await events(text("new prompt")))[0];
  assert.equal(stranger.cache, "miss");
  assert.equal(stranger.guard, undefined);
  assert.equal((await events(text("alternate prompt")))[0].cache, "semantic");
  assert.equal(calls.at(-1)?.max_tokens, 4);
  assert.equal((await events({ ...text("new prompt"), cache: { mode: "off" } }))[0].cache, "miss");
  await events({ ...text("different"), cache: { mode: "off" } });
  process.env.SEMANTIC_CACHE = "off";
  assert.equal((await events(text("different")))[0].cache, "miss");
  assert.equal((await events({ ...text("new prompt"), temperature: 0.01 }))[0].cache, "miss");
});

test("the seventh slow upload is refused, abort and timeout release all six slots", async t => {
  const calls = configure(t, () => new Response(reply + terminal));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = (signal?: AbortSignal) => new Request("https://example.test/api/chat", {
    method: "POST", headers: { "content-type": "application/json" }, signal,
    body: new ReadableStream(), duplex: "half",
  } as RequestInit);
  const abort = new AbortController();
  const uploads = [POST(slow(abort.signal)), ...Array.from({ length: 5 }, () => POST(slow()))];
  assert.equal((await POST(request(text()))).status, 429);
  abort.abort();
  t.mock.timers.tick(25_000);
  assert.deepEqual((await Promise.all(uploads)).map(r => r.status), [408, 408, 408, 408, 408, 408]);
  assert.equal((await POST(request(text(), cookie, abort.signal))).status, 408);
  assert.equal(calls.length, 0);
  assert.equal((await events(text())).at(-1).type, "done");
});

test("an identical in-flight request is rejected and cancellation stops fallback", async t => {
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const calls = configure(t, (_, signal) => new Promise<Response>((_, reject) => {
    started();
    signal.addEventListener("abort", () => reject(new Error("private detail")));
  }));
  const current = await POST(request(text()));
  await ready;
  assert.equal((await POST(request(text()))).status, 409);
  await current.body!.cancel();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(isOpen("anthropic"), false);
});

test("interruptions never populate either cache or leak a provider error", async t => {
  const calls = configure(t, () => new Response(reply + 'event: error\ndata: {"error":"fake-secret"}\n\n'));
  for (let i = 0; i < 2; i++) {
    const result = await events(text());
    assert.equal(result.at(-1).type, "error");
    assert.doesNotMatch(JSON.stringify(result), /fake-secret|fake-primary/);
  }
  assert.equal(calls.length, 2);
});

test("a saturated sliding window bounds denials and recovers without trusting proxy lists", () => {
  const allow = createLimiter();
  for (let i = 0; i < 5000; i++) assert.equal(allow(String(i), 0), true);
  assert.equal(allow("other", 50), false);
  for (let i = 0; i < 19; i++) assert.ok(allow("1", 100));
  for (let i = 0; i < 5000; i++) assert.equal(allow("1", 1000), false);
  assert.ok(allow("other", 60_000));
  assert.ok(allow("1", 60_000));
  assert.equal(allow("1", 60_001), false);
  const header = (value: string) => clientIdentity(new Headers({ "x-vercel-forwarded-for": value }));
  assert.equal(header("2001:db8:0:0:0::1"), header("2001:db8::1"));
  assert.equal(header("192.0.2.1, 192.0.2.2"), "unresolved");
  delete process.env.VERCEL;
  assert.equal(header("192.0.2.1"), "unresolved");
});

test("aborting an embedding or a judge never starts the next provider", async t => {
  process.env.SEMANTIC_CACHE = "on";
  let phase: "prime" | "embed" | "judge" = "prime";
  let ready!: () => void;
  const calls = configure(t, (body, signal) => {
    if ((phase === "embed" && body.input) || (phase === "judge" && !body.input && !body.stream)) {
      ready();
      return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    }
    return body.input ? Response.json({ data: [{ embedding: [1, 0] }] }) : new Response(reply + terminal);
  });
  await events(text("prime"));
  for (const stage of ["embed", "judge"] as const) {
    phase = stage;
    const started = new Promise<void>(resolve => { ready = resolve; });
    const owner = new AbortController();
    const res = await POST(request(text("different"), cookie, owner.signal));
    await started;
    owner.abort();
    assert.equal(await res.text(), "");
  }
  assert.deepEqual(calls.map(c => c.model), ["text-embedding-3-small", "claude-haiku-4-5",
    "text-embedding-3-small", "text-embedding-3-small", "claude-haiku-4-5"]);
});

test("timeouts stop stalled generation, never fail over and keep retries usable", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let closed = 0;
  const calls = configure(t, () => new Response(new ReadableStream({ cancel() { closed++; } })));
  for (let i = 0; i < 7; i++) {
    const res = await POST(request(text("stall")));
    assert.equal(res.status, 200);
    t.mock.timers.tick(25_000);
    assert.match(await res.text(), /timed out/);
  }
  assert.equal(calls.length, 7);
  assert.equal(closed, 7);
  assert.equal(isOpen("anthropic"), false);
});

test("a terminal marker cannot turn interrupted output into a cached answer", async t => {
  let payload = "";
  const calls = configure(t, () => new Response(payload));
  for (const tail of [terminal.replace("end_turn", "max_tokens"), terminal.replace("end_turn", "refusal"),
    "data: [DONE]\n\n", 'event: message_stop\ndata: {}\n\n', 'data: {bad}\n\n' + terminal]) {
    payload = reply + tail;
    assert.equal((await events(text("partial"))).at(-1).type, "error");
  }
  delete process.env.ANTHROPIC_API_KEY;
  for (const reason of ["length", "content_filter", "tool_calls"]) {
    payload = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n' +
      `data: {"choices":[{"finish_reason":"${reason}"}]}\n\ndata: [DONE]\n\n`;
    assert.equal((await events(text("partial"))).at(-1).type, "error");
  }
  assert.equal(calls.length, 8);
});

test("the tour outage does not poison future routing or store a forced fallback", async t => {
  process.env.GATEWAY_DEMO_OUTAGE_CONTROL = "on";
  const calls = configure(t, body => new Response(body.model === "gpt-4o-mini" ? fallback : reply + terminal));
  for (let i = 0; i < 3; i++) {
    assert.equal((await events({ ...text(), forceOutage: "anthropic" }))[0].provider, "openai");
  }
  assert.equal(isOpen("anthropic"), false);
  assert.equal((await events(text()))[0].provider, "anthropic");
  assert.equal(calls.length, 4);
});

test("the guard never sends two queries that jointly exceed its input cap", async t => {
  const { llmJudgeGuard } = await import("../lib/gateway/rerank");
  const calls = configure(t, () => Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: "YES" }] }));
  const { signal } = new AbortController();
  assert.equal(await llmJudgeGuard("a".repeat(4000), "b".repeat(4000), signal), false);
  assert.equal(calls.length, 0);
  assert.equal(await llmJudgeGuard("small query", "another query", signal), true);
  assert.equal(calls.length, 1);
});
