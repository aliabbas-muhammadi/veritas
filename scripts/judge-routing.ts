/**
 * Precompute the routing eval's answers and verdicts and commit them to
 * data/routing-verdicts.json, so eval/run.ts can score always-cheap,
 * always-strong and the router in keyless CI, the way committed guard verdicts
 * let the cache gate run without a key.
 *
 *   ANTHROPIC_API_KEY=sk-ant-... npm run judge:routing
 *   ROUTING_SET=v2 npm run judge:routing   # the harder set → data/routing-verdicts-v2.json
 *
 * Re-run this after editing eval/routing-golden.json. Per item it records the
 * cheap and the strong model's answer with their real token usage, then has the
 * strong model judge each answer blind (query + rubric + answer only, never the
 * model that wrote it), one answer at a time, PASS or FAIL. Calls go straight to
 * the provider, not through the gateway, so no cache, failover or mock can stand
 * in for a model. Progress is saved after every item (a crash resumes) and the
 * run stops before ROUTING_BUDGET_USD (default 5) is spent. No key: exit 1,
 * because there is no deterministic fallback for an answer.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AnthropicProvider } from "@/lib/gateway/providers/anthropic";
import type { Usage } from "@/lib/gateway/providers/types";
import { costUsd, priced } from "@/lib/gateway/pricing";
import { CHEAP, STRONG } from "@/lib/gateway/router";

type GoldenItem = { id: string; tier: string; category: string; query: string; rubric: string };
type Answer = { pass: boolean; in: number; out: number; truncated: boolean; answer: string; judgeRetried?: true };
type Verdict = { cheap: Answer; strong: Answer };
type VerdictFile = {
  judge: string;
  models: { cheap: string; strong: string };
  note: string;
  count: number;
  costUsd: number;
  verdicts: Record<string, Verdict>;
};

const ANSWER_MAX_TOKENS = 4096;
const JUDGE_MAX_TOKENS = 8;
const BUDGET_USD = Number(process.env.ROUTING_BUDGET_USD ?? 5);
const SET = process.env.ROUTING_SET === "v2" ? "-v2" : "";
const goldenPath = join(process.cwd(), "eval", `routing-golden${SET}.json`);
const outPath = join(process.cwd(), "data", `routing-verdicts${SET}.json`);
const partialPath = `${outPath}.partial`;

const provider = new AnthropicProvider();
let spent = 0;

async function complete(model: string, content: string, maxTokens: number): Promise<{ text: string; usage: Usage }> {
  let text = "";
  let usage: Usage | undefined;
  for await (const ev of provider.stream({ model, maxTokens, messages: [{ role: "user", content }] })) {
    if (ev.type === "text") text += ev.text;
    if (ev.type === "done") usage = ev.usage;
  }
  if (!usage) throw new Error(`${model}: no usage reported`);
  spent += costUsd(model, usage);
  if (spent > BUDGET_USD) throw new Error(`budget: spent $${spent.toFixed(3)} > $${BUDGET_USD}; progress kept in ${partialPath}`);
  return { text, usage };
}

function judgePrompt(item: GoldenItem, answer: string): string {
  return [
    "You are grading one answer against a rubric. Judge only whether the answer meets the rubric's content requirements.",
    "Ignore style, length and formatting. A correct final answer with minor extra explanation passes. A wrong or missing final answer fails.",
    "",
    `<question>\n${item.query}\n</question>`,
    `<rubric>\n${item.rubric}\n</rubric>`,
    `<answer>\n${answer}\n</answer>`,
    "",
    "Reply with exactly one word: PASS or FAIL.",
  ].join("\n");
}

async function grade(item: GoldenItem, model: string): Promise<Answer> {
  const { text, usage } = await complete(model, item.query, ANSWER_MAX_TOKENS);
  const truncated = usage.outputTokens >= ANSWER_MAX_TOKENS;
  const ask = async (prompt: string) =>
    (await complete(STRONG, prompt, JUDGE_MAX_TOKENS)).text.trim().toUpperCase().replace(/[.!]$/, "");
  let verdict = await ask(judgePrompt(item, text));
  let judgeRetried = false;
  if (verdict !== "PASS" && verdict !== "FAIL") {
    // The judge sometimes starts solving the problem itself. One retry that says the
    // rubric is authoritative; a second non-verdict still aborts. Recorded per answer.
    judgeRetried = true;
    verdict = await ask(`${judgePrompt(item, text)}\nThe rubric's expected answer is authoritative: do not work the problem. Your reply must be the single word PASS or FAIL.`);
  }
  if (verdict !== "PASS" && verdict !== "FAIL") throw new Error(`${item.id}/${model}: judge replied ${JSON.stringify(verdict)}`);
  return { pass: verdict === "PASS", in: usage.inputTokens, out: usage.outputTokens, truncated, answer: text, ...(judgeRetried ? { judgeRetried: true as const } : {}) };
}

async function main() {
  if (!provider.available()) {
    console.error("judge:routing needs ANTHROPIC_API_KEY: answers cannot be produced without calling both models.");
    process.exit(1);
  }
  for (const model of [CHEAP, STRONG]) if (!priced(model)) throw new Error(`${model} has no price in data/pricing.json`);

  const golden = JSON.parse(readFileSync(goldenPath, "utf8")) as GoldenItem[];
  const file: VerdictFile = existsSync(partialPath)
    ? (JSON.parse(readFileSync(partialPath, "utf8")) as VerdictFile)
    : {
        judge: STRONG,
        models: { cheap: CHEAP, strong: STRONG },
        note: "Answers sampled once at each model's default settings (no thinking requested). Judged blind, one answer at a time.",
        count: golden.length,
        costUsd: 0,
        verdicts: {},
      };
  if (file.models.cheap !== CHEAP || file.models.strong !== STRONG) throw new Error("partial file was made with other models; delete it");
  spent = file.costUsd;

  for (const item of golden) {
    if (file.verdicts[item.id]) continue;
    file.verdicts[item.id] = { cheap: await grade(item, CHEAP), strong: await grade(item, STRONG) };
    file.costUsd = Number(spent.toFixed(4));
    writeFileSync(partialPath, JSON.stringify(file, null, 2) + "\n");
    const v = file.verdicts[item.id];
    console.log(`${item.id.padEnd(18)} cheap ${v.cheap.pass ? "PASS" : "FAIL"}  strong ${v.strong.pass ? "PASS" : "FAIL"}  $${spent.toFixed(3)}`);
  }
  renameSync(partialPath, outPath);
  console.log(`Wrote ${golden.length} routing verdicts → ${outPath} ($${spent.toFixed(3)})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
