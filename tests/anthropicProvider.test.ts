import assert from "node:assert/strict";
import { test } from "node:test";
import { AnthropicProvider } from "../lib/gateway/providers/anthropic";

/** Run one request through the provider and return the JSON body it sent. */
async function sentBody(model: string, topP?: number): Promise<Record<string, unknown>> {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "test-key";
  let body: Record<string, unknown> = {};
  try {
    globalThis.fetch = async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response(
        'event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"hello"}}\n\n' +
        'event: message_delta\ndata: {"delta":{"stop_reason":"end_turn"}}\n\n' +
        'event: message_stop\ndata: {}\n\n',
      );
    };
    const provider = new AnthropicProvider();
    const events = provider.stream({
      model,
      maxTokens: 8,
      temperature: 0,
      topP,
      messages: [{ role: "user", content: "hi" }],
    });
    while (!(await events.next()).done) {
      // drain the stream so the request is sent
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalKey;
  }
  return body;
}

test("models that reject sampling parameters get none (Opus 4.8 returns 400 on temperature)", async () => {
  for (const model of ["claude-opus-4-8", "claude-opus-4-7", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]) {
    const body = await sentBody(model, 0.9);
    assert.equal("temperature" in body, false, `${model} temperature`);
    assert.equal("top_p" in body, false, `${model} top_p`);
  }
});

test("older models get temperature or top_p, never both (Anthropic rejects the pair)", async () => {
  for (const model of ["claude-haiku-4-5", "claude-sonnet-4-6", "claude-opus-4-6", "claude-sonnet-4-20250514"]) {
    const plain = await sentBody(model);
    assert.equal(plain.temperature, 0, `${model} temperature`);
    assert.equal("top_p" in plain, false, `${model} top_p`);
    const nucleus = await sentBody(model, 0.9);
    assert.equal(nucleus.top_p, 0.9, `${model} top_p`);
    assert.equal("temperature" in nucleus, false, `${model} temperature`);
    const unlimited = await sentBody(model, 1);
    assert.equal(unlimited.temperature, 0, `${model} keeps temperature when top_p is 1`);
    assert.equal("top_p" in unlimited, false, `${model} top_p of 1`);
  }
});
