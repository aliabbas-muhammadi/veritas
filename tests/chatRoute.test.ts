import assert from "node:assert/strict";
import { test } from "node:test";
import { POST } from "../app/api/chat/route";
import { clear } from "../lib/gateway/cache";

process.env.VERCEL = "1";

const request = (extra: Record<string, unknown> = {}, ip = "198.51.100.1", headers: Record<string, string> = {}) =>
  new Request("http://localhost/api/chat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-vercel-forwarded-for": ip,
      ...headers,
    },
    body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }], model: "mock", ...extra }),
  });

test("chat route rejects invalid numeric, cache and cap settings", async () => {
  const invalid = [
    { maxTokens: 0 },
    { maxTokens: 1.5 },
    { temperature: "hot" },
    { topP: 0 },
    { cache: { mode: "auto", threshold: -1 } },
    { cache: { mode: "auto", threshold: "0.7" } },
    { cache: { mode: "invalid" } },
    { maxTokens: 513 },
    { model: "claude-opus-4-8" },
    { model: "not-a-real-model" },
    { system: "s".repeat(2001) },
    { messages: Array.from({ length: 13 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "hi" })) },
    { messages: [{ role: "user", content: "a".repeat(4001) }] },
    { messages: Array.from({ length: 4 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "a".repeat(4000) })) },
  ];
  for (const [index, extra] of invalid.entries()) {
    // Distinct trusted identity per case so the per-instance limiter doesn't mask validation.
    const res = await POST(request(extra, `198.51.100.${index + 2}`));
    assert.equal(res.status, 400, JSON.stringify(extra));
  }
});

test("chat route passes topP through to cache scope", async () => {
  clear();
  const first = await (await POST(request({ topP: 0.2 }))).text();
  const second = await (await POST(request({ topP: 0.8 }))).text();
  assert.equal(JSON.parse(first.split("\n")[0]!).cache, "miss");
  assert.equal(JSON.parse(second.split("\n")[0]!).cache, "miss");
  clear();
});

test("chat route enforces a request-body byte limit", async () => {
  const huge = JSON.stringify({
    model: "mock",
    messages: [{ role: "user", content: "a".repeat(70 * 1024) }],
  });
  const res = await POST(new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", "x-vercel-forwarded-for": "203.0.113.10" },
    body: huge,
  }));
  assert.equal(res.status, 413);
});

test("chat route trusts only the Vercel ingress identity header for rate limiting", async () => {
  const trustedIp = "203.0.113.77";
  for (let i = 0; i < 20; i++) {
    const res = await POST(request({}, trustedIp, { "x-forwarded-for": `10.0.0.${i}` }));
    assert.equal(res.status, 200);
    await res.text(); // drain the stream so the concurrency slot is released
  }
  const blocked = await POST(request({}, trustedIp, { "x-forwarded-for": "198.51.100.200" }));
  assert.equal(blocked.status, 429);
  await blocked.text();
});
