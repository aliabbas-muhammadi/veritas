import assert from "node:assert/strict";
import { test } from "node:test";
import { clear, lookup, put } from "../lib/gateway/cache";
import { deterministicReject } from "../lib/gateway/rerank";
import { scopeKey } from "../lib/gateway/scopeKey";
import type { LookupOptions } from "../lib/gateway/cache";

function key(query: string, system = "", previous = "") {
  return scopeKey({
    model: "mock",
    maxTokens: 100,
    system,
    messages: [
      { role: "user", content: previous },
      { role: "assistant", content: "OK" },
      { role: "user", content: query },
    ],
  });
}

const semantic: LookupOptions = {
  embedding: [1, 0],
  semantic: true,
  threshold: 0.92,
  guard: (query, entry) => !deterministicReject(query, entry.query),
};

test("case and whitespace changes cannot replay an answer even with identical vectors", (t) => {
  t.after(clear);
  for (const [original, changed] of [
    ["Convert 1 MW to watts", "Convert 1 mW to watts"],
    ['Count the characters in "a  b"', 'Count the characters in "a b"'],
    ["Echo A", "Echo a"],
    ["Echo A", "Echo A "],
    ["a\nb", "a b"],
  ] as const) {
    clear();
    put(key(original), "mock", [1, 0], []);
    assert.equal(lookup(key(original), semantic).tier, "exact");
    assert.equal(lookup(key(changed), { ...semantic, semantic: false }).tier, "miss");
    const result = lookup(key(changed), semantic);
    assert.equal(result.tier, "miss");
    assert.equal(result.rejected?.similarity, 1);
  }
});

test("semantic matches require verbatim system and history text", (t) => {
  clear();
  t.after(clear);
  put(key("What is the value?", "Reply in MW", "A  B"), "mock", [1, 0], []);
  assert.equal(lookup(key("What is the value?", "Reply in mW", "A  B"), semantic).tier, "miss");
  assert.equal(lookup(key("What is the value?", "Reply in MW", "A B"), semantic).tier, "miss");
  assert.equal(lookup(key("Give me the value", "Reply in MW", "A  B"), semantic).tier, "semantic");
});

test("retention limits apply to event count and multibyte output independently", t => {
  clear();
  t.after(clear);
  const small = { type: "text" as const, text: "ok" };
  put(key("many"), "mock", null, Array(1025).fill(small));
  put(key("large"), "mock", null, [{ type: "text", text: "文".repeat(22000) }]);
  put(key("ordinary"), "mock", null, [small]);
  assert.equal(lookup(key("many"), semantic).tier, "miss");
  assert.equal(lookup(key("large"), semantic).tier, "miss");
  assert.equal(lookup(key("ordinary"), semantic).tier, "exact");
});
