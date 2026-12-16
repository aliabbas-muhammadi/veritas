import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

function replay(threshold: string) {
  return execFileSync(process.execPath, ["--import", "tsx", "eval/run.ts", "--explain"], {
    encoding: "utf8",
    env: { ...process.env, CACHE_THRESHOLD: threshold, ROUTING_GATE: "report" },
  });
}

test("explain separates wrong served hits from false positives and accounts for misses", () => {
  const report = replay("0.92");
  assert.match(report, /Raw: 13\/25 served hits wrong \(52.0%\), 13\/44 non-equivalent pairs accepted \(29.5%\)/);
  assert.match(report, /Guarded: 0\/12 served hits wrong/);
  assert.equal(report.match(/prevented wrong hit/g)?.length, 13);
  assert.equal(report.match(/missed match/g)?.length, 19);
  assert.match(report, /\[temp-convert-flip\] prevented wrong hit · judge rejection/);
  assert.match(report, /\[capital-france-para\] missed match · below threshold/);
});

test("explain uses the selected threshold for both stages", () => {
  const report = replay("0.72");
  assert.match(report, /Raw: 39\/69 served hits wrong/);
  assert.match(report, /Guarded: 0\/30 served hits wrong/);
  assert.equal(report.match(/missed match/g)?.length, 1);
});
