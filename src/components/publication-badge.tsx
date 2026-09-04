"use client";

import { useGuardStore } from "@/lib/store";

/** DRAFT / COMMITTED / BLOCKED authorship badge. */
export function PublicationBadge() {
  const pub = useGuardStore((s) => s.lastPublication);
  const reason = useGuardStore((s) => s.lastPublicationReason);
  const eligible = useGuardStore((s) => s.lastCommitEligible);

  const label =
    pub === "blocked"
      ? "BLOCKED"
      : pub === "committed"
        ? "COMMITTED"
        : pub === "suggested"
          ? "SUGGESTED"
          : "DRAFT";

  const styles =
    pub === "committed"
      ? "border-emerald-500/50 bg-emerald-950/60 text-emerald-100"
      : pub === "blocked"
        ? "border-rose-500/50 bg-rose-950/60 text-rose-100"
        : "border-amber-500/40 bg-amber-950/50 text-amber-100";

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold tracking-wide ${styles}`}
      title={reason ?? "Authorship / commit gate status"}
      role="status"
      aria-label={`Publication ${label}${eligible ? ", commit eligible" : ""}`}
    >
      <span
        className={`h-1.5 w-1.5 rounded-full ${
          pub === "committed"
            ? "bg-emerald-400"
            : pub === "blocked"
              ? "bg-rose-400"
              : "bg-amber-400"
        }`}
        aria-hidden
      />
      {label}
      {eligible ? (
        <span className="font-normal opacity-80">· ready</span>
      ) : null}
    </span>
  );
}
