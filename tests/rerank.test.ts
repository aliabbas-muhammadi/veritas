import assert from "node:assert/strict";
import { test } from "node:test";
import { llmJudgeGuard } from "../lib/gateway/rerank";

test("judge accepts only an explicit YES verdict", async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "test-key";
  try {
    for (const [reply, expected] of [["YES", true], ["NO", false], ["MAYBE", false], ["", false]] as const) {
      globalThis.fetch = async () => new Response(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: reply }] }));
      assert.equal(await llmJudgeGuard("first", "second"), expected, reply);
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalKey;
  }
});

test("judge sends no temperature to a model that rejects it, and keeps it for Haiku 4.5", async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.ANTHROPIC_API_KEY;
  const originalModel = process.env.GUARD_JUDGE_MODEL;
  process.env.ANTHROPIC_API_KEY = "test-key";
  try {
    for (const [model, expectTemp] of [["claude-opus-4-8", false], ["claude-haiku-4-5", true]] as const) {
      process.env.GUARD_JUDGE_MODEL = model;
      let body: Record<string, unknown> = {};
      globalThis.fetch = async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "YES" }] }));
      };
      await llmJudgeGuard("first", "second");
      assert.equal(body.model, model);
      assert.equal("temperature" in body, expectTemp, model);
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalKey;
    if (originalModel === undefined) delete process.env.GUARD_JUDGE_MODEL;
    else process.env.GUARD_JUDGE_MODEL = originalModel;
  }
});
