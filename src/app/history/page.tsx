"use client";

import { useMemo, useState } from "react";
import { SessionLogPanel } from "@/components/session-log";
import { StateCharts } from "@/components/state-charts";
import { useGuardStore } from "@/lib/store";
import { formatTime } from "@/lib/utils";

type HistFilter = "all" | "draft" | "committed" | "blocked";

export default function HistoryPage() {
  const history = useGuardStore((s) => s.stateHistory);
  const log = useGuardStore((s) => s.log);
  const state = useGuardStore((s) => s.state);
  const [filter, setFilter] = useState<HistFilter>("all");

  const filtered = useMemo(() => {
    return log.filter((e) => {
      if (filter === "all") return true;
      if (filter === "draft") return e.publication === "draft";
      if (filter === "committed")
        return e.publication === "committed" || e.kind === "commit";
      if (filter === "blocked") return e.sinkDecision === "blocked";
      return true;
    });
  }, [log, filter]);

  const filters: { id: HistFilter; label: string }[] = [
    { id: "all", label: "All" },
    { id: "draft", label: "Draft" },
    { id: "committed", label: "Committed" },
    { id: "blocked", label: "Blocked" },
  ];

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Session History</h1>
        <p className="mt-1 max-w-2xl text-sm text-guard-muted">
          State history, authorship / commit log, and privacy events. Export
          includes publication tags; drafts never leave outbound sinks.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-4">
        {(
          [
            ["Load", state.cognitiveLoad],
            ["Focus", state.focus],
            ["Fatigue", state.fatigue],
            ["Agency", state.agency],
          ] as const
        ).map(([label, v]) => (
          <div key={label} className="guard-card text-center">
            <div className="guard-label">{label} (now)</div>
            <div className="mt-1 font-mono text-2xl font-bold">
              {v.toFixed(0)}
            </div>
          </div>
        ))}
      </div>

      <StateCharts history={history} />

      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Log filter">
        {filters.map((f) => (
          <button
            key={f.id}
            type="button"
            role="tab"
            aria-selected={filter === f.id}
            className={`guard-btn text-sm ${
              filter === f.id ? "guard-btn-primary" : "guard-btn-secondary"
            }`}
            onClick={() => setFilter(f.id)}
          >
            {f.label}
          </button>
        ))}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <SessionLogPanel />
        <div className="guard-card space-y-2">
          <h2 className="text-sm font-semibold">
            Authorship & privacy events
            <span className="ml-2 font-normal text-guard-muted">
              ({filtered.length})
            </span>
          </h2>
          <ul className="max-h-80 space-y-1 overflow-y-auto text-sm">
            {filtered.length === 0 ? (
              <li className="text-guard-muted">
                No matching events — inject private spikes or Commit a public
                draft.
              </li>
            ) : (
              filtered.map((e, i) => (
                <li
                  key={`${e.t}-${i}`}
                  className="border-b border-guard-border/40 py-1.5"
                >
                  <time className="font-mono text-xs text-guard-muted">
                    {formatTime(e.t)}
                  </time>{" "}
                  <span className="text-cyan-200">{e.kind}</span>
                  {e.publication ? (
                    <span className="ml-1 font-mono text-[10px] uppercase text-amber-200">
                      {e.publication}
                    </span>
                  ) : null}
                  {e.sinkDecision ? (
                    <span className="ml-1 font-mono text-[10px] uppercase text-violet-200">
                      {e.sinkDecision}
                    </span>
                  ) : null}{" "}
                  — {e.message}
                </li>
              ))
            )}
          </ul>
        </div>
      </div>
    </div>
  );
}
