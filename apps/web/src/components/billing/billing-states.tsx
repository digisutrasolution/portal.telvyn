"use client";

import * as React from "react";
import { isApiError } from "@/lib/api/problem";

/** How a failed financial read is shown: forbidden / unavailable / not found / generic error. */
export type ReadFailure = { kind: "forbidden" | "unavailable" | "not_found" | "error"; message: string };

export function readFailure(err: unknown, what: string): ReadFailure {
  if (isApiError(err)) {
    if (err.status === 403) return { kind: "forbidden", message: `You don't have access to ${what}. Balance visibility needs the governed billing.balance.read permission.` };
    if (err.status === 503) return { kind: "unavailable", message: `Financial reads are busy right now. ${capitalize(what)} could not be loaded; try again shortly.` };
    if (err.status === 404) return { kind: "not_found", message: `${capitalize(what)} could not be found.` };
    if (err.status === 400) return { kind: "error", message: err.problem.detail ?? err.problem.title };
    return { kind: "error", message: err.problem.title };
  }
  return { kind: "error", message: `Couldn't load ${what}. Please try again.` };
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Alert for a failed read; `forbidden` and `unavailable` read differently from a fault. */
export function ReadFailureNotice({ failure, onRetry }: { failure: ReadFailure; onRetry?: () => void }) {
  const tone =
    failure.kind === "forbidden"
      ? "border-line bg-surface text-ink-2"
      : failure.kind === "unavailable"
        ? "border-warn bg-warn-soft text-warn"
        : "border-danger bg-danger-soft text-danger";
  return (
    <div role="alert" className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-4 py-3 text-[13px] ${tone}`}>
      <span>{failure.message}</span>
      {onRetry && failure.kind !== "forbidden" && (
        <button type="button" onClick={onRetry} className="rounded-md px-2 py-1 text-[12px] font-semibold underline underline-offset-2">
          Retry
        </button>
      )}
    </div>
  );
}

/** Explicit "not supported yet" marker: never rendered as a zero. */
export function NotYet({ reason }: { reason: string }) {
  return (
    <span className="text-[12px] text-muted" title={reason}>
      Not available yet<span className="sr-only">: {reason}</span>
    </span>
  );
}

export function Loading({ label }: { label: string }) {
  return (
    <p className="text-[13px] text-muted" role="status" aria-live="polite">
      {label}
    </p>
  );
}
