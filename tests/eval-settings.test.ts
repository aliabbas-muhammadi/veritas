import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

function evaluate(settings: Record<string, string>) {
  return spawnSync(process.execPath, ["--import", "tsx", "eval/run.ts"], {
    encoding: "utf8",
    env: {
      ...process.env,
      CACHE_THRESHOLD: "0.92",
      FP_BUDGET: "0.02",
      PRECISION_GATE: "0.95",
      GATE_ARM: "semantic",
      ROUTING_GATE: "report",
      ...settings,
    },
  });
}

test("malformed settings cannot silently disable the cache gate", () => {
  for (const [name, value] of [
    ["CACHE_THRESHOLD", "typo"],
    ["CACHE_THRESHOLD", "-1.01"],
    ["FP_BUDGET", "Infinity"],
    ["FP_BUDGET", "-0.1"],
    ["PRECISION_GATE", "  "],
    ["PRECISION_GATE", "1.01"],
  ]) {
    const result = evaluate({ [name]: value });
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(name + " must be a finite number"));
    assert.doesNotMatch(result.stdout, /PASS/);
  }
});

test("explicit zero and one are valid gate boundaries", () => {
  const result = evaluate({ FP_BUDGET: "1", PRECISION_GATE: "0" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PASS/);
});
