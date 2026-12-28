import assert from "node:assert/strict";
import { test } from "node:test";
import { runGateway, type GatewayRequest, type WireEvent } from "../lib/gateway";
import { clear } from "../lib/gateway/cache";
import { resetBreakers } from "../lib/gateway/resilience";
import { sseEvents } from "../lib/gateway/providers/sse";

async function exchange(req: GatewayRequest) {
  const events: WireEvent[] = [];
  for await (const event of runGateway(req)) events.push(event);
  return events;
}

for (const provider of ["anthropic", "openai"] as const) {
  for (const partial of [true, false]) {
    test(`${provider}: EOF ${partial ? "after" : "before"} text does not populate the cache`, async (t) => {
      clear();
      resetBreakers();
      const key = provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
      const other = provider === "anthropic" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
      const oldKey = process.env[key];
      const oldSemantic = process.env.SEMANTIC_CACHE;
      process.env.SEMANTIC_CACHE = "off";
      const oldOther = process.env[other];
      process.env[key] = "fixture";
      delete process.env[other];
      t.after(() => {
        if (oldSemantic === undefined) delete process.env.SEMANTIC_CACHE; else process.env.SEMANTIC_CACHE = oldSemantic;
        if (oldKey === undefined) delete process.env[key]; else process.env[key] = oldKey;
        if (oldOther === undefined) delete process.env[other]; else process.env[other] = oldOther;
        clear();
        resetBreakers();
      });

      const token = provider === "anthropic"
        ? 'event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"hello"}}\n\n'
        : 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n';
      const terminal = provider === "anthropic"
        ? 'event: message_delta\ndata: {"delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {}\n\n'
        : 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
      let calls = 0;
      t.mock.method(globalThis, "fetch", () => new Response(
        ++calls === 1 ? (partial ? token : "") : (token + terminal).replaceAll("\n", "\r\n"),
      ));
      const req: GatewayRequest = {
        model: provider === "anthropic" ? "claude-haiku-4-5" : "gpt-4o-mini",
        maxTokens: 8, cache: { mode: "auto" }, messages: [{ role: "user", content: "hello" }],
      };
      const first = await exchange(req);
      if (partial) {
        assert.ok(first.some(e => e.type === "text" && e.text === "hello"));
        assert.equal(first.at(-1)?.type, "error");
      } else {
        assert.ok(first.some(e => e.type === "meta" && e.provider === "mock" && e.rescued));
      }
      const recovered = await exchange(req);
      assert.ok(recovered.some(e => e.type === "meta" && e.cache === "miss" && e.provider === provider));
      assert.ok(recovered.some(e => e.type === "text" && e.text === "hello"));
      assert.equal(recovered.at(-1)?.type, "done");
      assert.ok((await exchange(req)).some(e => e.type === "meta" && e.cache === "exact"));
      assert.equal(calls, 2);
    });
  }
}

test("SSE preserves frames when a CRLF separator spans reads", async () => {
  const bytes = new TextEncoder().encode("data: one\r\n\r\ndata: two\r\n\r\n");
  const body = new ReadableStream<Uint8Array>({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  const values = [];
  for await (const frame of sseEvents(body)) values.push(frame.data);
  assert.deepEqual(values, ["one", "two"]);
});
