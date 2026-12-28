"use client";

import { useEffect, useRef, useState } from "react";
import { CacheBadge } from "./CacheBadge";
import { MetricsStrip } from "./MetricsStrip";
import { OutageToggle } from "./OutageToggle";
import {
  SCENARIO,
  streamChat,
  type Capabilities,
  type ProviderName,
  type Scenario,
  type Turn,
} from "./gateway-client";

export function Playground() {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [outage, setOutage] = useState(false);
  const [running, setRunning] = useState(false);
  const [tourIdx, setTourIdx] = useState(0);
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [metricsKey, setMetricsKey] = useState(0);
  const idRef = useRef(1);
  const active = useRef<AbortController | null>(null);

  useEffect(() => {
    fetch("/api/capabilities", { cache: "no-store" })
      .then((r) => r.json())
      .then((c: Capabilities) => setCaps(c))
      .catch(() => {});
    return () => active.current?.abort();
  }, []);

  async function send(query: string, forceOutage: ProviderName | null) {
    if (!query.trim() || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setRunning(true);
    const id = idRef.current++;
    setTurns((t) => [{ id, query, text: "", streaming: true, outage: forceOutage }, ...t]);
    const patch = (p: Partial<Turn>) =>
      setTurns((ts) => ts.map((t) => (t.id === id ? { ...t, ...p } : t)));

    let acc = "";
    try {
      for await (const ev of streamChat(query, { forceOutage, signal: controller.signal })) {
        if (ev.type === "meta") {
          patch({
            cache: ev.cache,
            similarity: ev.similarity,
            provider: ev.provider,
            model: ev.model,
            guard: ev.guard,
            rescued: ev.rescued,
          });
        } else if (ev.type === "text") {
          acc += ev.text;
          patch({ text: acc });
        } else if (ev.type === "done") {
          patch({
            done: true,
            cached: ev.cached,
            ttftMs: ev.ttftMs,
            totalMs: ev.totalMs,
            costUsd: ev.costUsd,
            streaming: false,
          });
        } else if (ev.type === "error") {
          patch({ error: ev.message, streaming: false });
        }
      }
    } catch (e) {
      patch({ error: e instanceof Error ? e.message : "request failed", streaming: false });
    } finally {
      patch({ streaming: false });
      active.current = null;
      setRunning(false);
      setMetricsKey((k) => k + 1);
    }
  }

  async function runStep(i: number, s: Scenario) {
    if (s.forceOutage) setOutage(true);
    await send(s.query, s.forceOutage ?? (outage ? "anthropic" : null));
    setTourIdx(Math.min(i + 1, steps.length));
  }

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    const q = input.trim();
    if (!q) return;
    setInput("");
    send(q, outage ? "anthropic" : null);
  }

  // Group the scenario into its narrative arcs for display.
  const steps = caps?.outageControl ? SCENARIO : SCENARIO.filter(s => !s.forceOutage);
  const arcs: { arc: string; steps: { i: number; s: Scenario }[] }[] = [];
  steps.forEach((s, i) => {
    const last = arcs[arcs.length - 1];
    if (last && last.arc === s.arc) last.steps.push({ i, s });
    else arcs.push({ arc: s.arc, steps: [{ i, s }] });
  });

  return (
    <div className="space-y-6">
      {caps && <ModeBanner caps={caps} />}

      <MetricsStrip refreshKey={metricsKey} />

      {/* The guided tour */}
      <section className="rounded-xl border border-line p-4 sm:p-5">
        <h2 className="eyebrow">Guided tour — click in order</h2>
        <p className="mt-1 text-xs text-ink-faint">
          {caps?.semantic
            ? "Each prime caches an answer the next step tries to reuse."
            : "Semantic matching is off. The examples below use exact matching only."}
        </p>
        <div className="mt-3 space-y-3">
          {arcs.map((group) => (
            <div key={group.arc}>
              <p className="font-mono text-[11px] font-medium text-ink-faint">{group.arc}</p>
              <div className="mt-1.5 flex flex-wrap gap-2">
                {group.steps.map(({ i, s }) => (
                  <button
                    key={i}
                    type="button"
                    disabled={running}
                    onClick={() => runStep(i, s)}
                    title={caps?.semantic || s.forceOutage ? s.hint : s.query}
                    className={
                      "rounded-lg border px-3 py-1.5 text-left text-xs transition-colors disabled:opacity-40 " +
                      (i === tourIdx
                        ? "border-accent bg-accent text-on-accent"
                        : "border-line text-ink-muted hover:border-line-strong hover:text-ink")
                    }
                  >
                    <span className="font-mono text-[10px] opacity-60">{i + 1}</span> {s.label}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
        <p className="mt-3 text-[11px] text-ink-faint">
          {tourIdx >= steps.length
            ? "Tour complete — try your own questions below."
            : `Next up: ${caps?.semantic ? steps[tourIdx]?.hint : steps[tourIdx]?.query}`}
        </p>
      </section>

      {/* Free-form input */}
      <form onSubmit={onSubmit} className="space-y-2">
        <div className="flex items-center gap-2">
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={running}
            placeholder="Ask anything — or paraphrase a question you already asked…"
            className="min-w-0 flex-1 rounded-lg border border-line bg-paper px-3 py-2 text-sm text-ink outline-none transition-colors placeholder:text-ink-faint focus:border-accent disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={running || !input.trim()}
            className="shrink-0 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-on-accent transition-colors hover:bg-accent-strong disabled:opacity-40"
          >
            {running ? "…" : "Send"}
          </button>
        </div>
        {caps?.outageControl && <OutageToggle on={outage} onChange={setOutage} disabled={running} />}
      </form>

      {/* Transcript — newest first */}
      <div className="space-y-3">
        {turns.length === 0 && (
          <p className="rounded-xl border border-dashed border-line px-4 py-10 text-center text-sm text-ink-faint">
            Start the guided tour, or ask a question.
          </p>
        )}
        {turns.map((turn) => (
          <TurnCard key={turn.id} turn={turn} />
        ))}
      </div>
    </div>
  );
}

function ModeBanner({ caps }: { caps: Capabilities }) {
  const live = caps.liveProvider;
  return (
    <div
      className={
        "flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border px-3 py-2 text-xs " +
        (live
          ? "border-accent/40 bg-accent-soft text-accent-strong"
          : "border-line bg-paper-sunken/60 text-ink-muted")
      }
    >
      <span className="font-medium">{live ? "Live mode" : "Offline demo"}</span>
      <span className="opacity-90">
        semantic cache {caps.semantic ? "on" : "off"} · judge {caps.judge ? "on" : "off"} · τ{" "}
        {caps.threshold} · {caps.model}
      </span>
      {!live && (
        <span className="opacity-90">
          No provider calls. Repeat a question verbatim to see an exact cache hit.
        </span>
      )}
    </div>
  );
}

function TurnCard({ turn }: { turn: Turn }) {
  // The guard-blocked turn is the money shot — promote it above routine hits/misses.
  const blocked = turn.cache === "miss" && !!turn.guard;
  return (
    <div
      className={
        "rounded-xl border p-4 " +
        (blocked ? "border-accent bg-accent-soft/20 ring-1 ring-accent/20" : "border-line bg-paper")
      }
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="text-sm font-medium text-ink">{turn.query}</p>
        <CacheBadge turn={turn} />
      </div>

      {turn.guard && (
        <p className="mt-2 rounded-lg border border-accent/30 bg-accent-soft/40 px-3 py-2 text-[12px] leading-relaxed text-ink-muted">
          Close embedding (cosine {turn.guard.similarity.toFixed(2)} ≥ τ), opposite intent — a
          fixed threshold would have served the cached answer to{" "}
          <span className="font-medium text-ink line-through decoration-accent decoration-2">
            &ldquo;{turn.guard.candidate}&rdquo;
          </span>
          . The {turn.guard.by === "judge" ? "LLM judge" : "keyless guard"} caught the inversion,
          so a fresh, correct answer was generated instead.
        </p>
      )}

      {turn.error ? (
        <p className="mt-2 font-mono text-xs text-red-600 dark:text-red-400">{turn.error}</p>
      ) : (
        (turn.text || turn.streaming) && (
          <div className="mt-2 max-h-44 overflow-y-auto whitespace-pre-wrap text-sm leading-relaxed text-ink-muted">
            {turn.text}
            {turn.streaming && (
              <span className="ml-0.5 inline-block h-[1em] w-px translate-y-[2px] bg-accent/70 align-middle" />
            )}
          </div>
        )
      )}

      {turn.done && (
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] text-ink-faint">
          <span>{turn.cached ? "replayed" : turn.provider}</span>
          {!turn.cached && turn.model && <span>{turn.model}</span>}
          {typeof turn.ttftMs === "number" && <span>TTFT {turn.ttftMs}ms</span>}
          {typeof turn.totalMs === "number" && <span>total {turn.totalMs}ms</span>}
          <span>est. generation cost {turn.costUsd == null ? "—" : "$" + turn.costUsd.toFixed(5)}</span>
        </div>
      )}
    </div>
  );
}
