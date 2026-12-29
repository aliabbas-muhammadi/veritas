import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { ProviderHttpError, type Provider } from "../lib/gateway/providers/types";
import { establishStream, isOpen, resetBreakers } from "../lib/gateway/resilience";
import type { GatewayRequest } from "../lib/gateway/types";

const req: GatewayRequest = { model: "claude-haiku-4-5", maxTokens: 8, messages: [{ role: "user", content: "hi" }] };

function failing(error: Error): Provider {
  return {
    name: "anthropic",
    defaultModel: "claude-haiku-4-5",
    canServe: () => true,
    available: () => true,
    async *stream() {
      throw error;
    },
  };
}

beforeEach(resetBreakers);

test("rejected requests do not open the breaker shared by every caller", async () => {
  for (const status of [400, 413, 422]) {
    for (let i = 0; i < 3; i++) await establishStream([failing(new ProviderHttpError("anthropic", status))], req);
    assert.equal(isOpen("anthropic"), false, `status ${status}`);
  }
});

test("outages, rate limits, bad keys and transport errors still open the breaker", async () => {
  for (const error of [
    new ProviderHttpError("anthropic", 500),
    new ProviderHttpError("anthropic", 429),
    new ProviderHttpError("anthropic", 401),
    new Error("socket hang up"),
  ]) {
    resetBreakers();
    for (let i = 0; i < 3; i++) await establishStream([failing(error)], req);
    assert.equal(isOpen("anthropic"), true, error.message);
  }
});
