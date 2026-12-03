"use client";

import * as React from "react";
import { ShieldCheck } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, errorId } from "@/components/ui/field";
import { isApiError } from "@/lib/api/problem";
import type { StepUpPurpose } from "@/lib/contracts";
import { issueStepUp, type StepUp } from "@/lib/billing/reconciliation-actions";

export interface StepUpRequest {
  /** What the person is approving, in words (shown in the dialog). */
  title: string;
  /** The exact details the grant is bound to, shown for review. */
  summary: Array<[string, string]>;
  purpose: StepUpPurpose;
  operation: Record<string, string>;
  /** Executes the protected call with the issued grant. */
  run: (stepUp: StepUp) => Promise<unknown>;
}

/**
 * Step-up confirmation for one reconciliation proposal or decision (ADR-0028 R10).
 *
 * Asks for a fresh authenticator code, issues a single-use grant bound to the exact
 * `operation` details, then runs the protected call. The code is never stored. A
 * refusal of either step is shown in the dialog (the server's reason) and the person
 * can retry with a new code. Nothing here is decided client-side.
 */
export function StepUpDialog({ request, onClose, onDone }: { request: StepUpRequest | null; onClose: () => void; onDone: (result: unknown) => void }) {
  const [code, setCode] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    setCode("");
    setError(null);
    setBusy(false);
  }, [request]);

  const valid = /^\d{6}$/.test(code);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!request || !valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      const grant = await issueStepUp(request.purpose, request.operation, code);
      const result = await request.run({ stepUpGrantId: grant.grantId, stepUpAttestation: grant.attestation });
      onDone(result);
    } catch (err) {
      setCode("");
      if (isApiError(err)) {
        setError(err.status === 403 && err.problem.title === "Forbidden" ? "The code was not accepted. Enter a new code from your authenticator." : (err.problem.detail ?? err.problem.title));
      } else {
        setError("The request did not complete. Check your connection and try again.");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={request !== null} onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="w-[min(480px,92vw)]">
        <form onSubmit={submit} className="space-y-4">
          <div className="flex items-start gap-3">
            <ShieldCheck aria-hidden className="mt-0.5 size-5 text-accent" />
            <div>
              <DialogTitle className="text-[15px] font-semibold text-ink">{request?.title}</DialogTitle>
              <DialogDescription className="text-[12px] text-muted">
                Confirm with a code from your authenticator app. The approval is bound to exactly these details and can be used once.
              </DialogDescription>
            </div>
          </div>
          {request && (
            <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 rounded-md border border-line bg-surface-2 px-3 py-2 text-[12px]">
              {request.summary.map(([k, v]) => (
                <React.Fragment key={k}>
                  <dt className="text-muted">{k}</dt>
                  <dd className="break-all font-mono text-ink">{v}</dd>
                </React.Fragment>
              ))}
            </dl>
          )}
          <Field id="step-up-code" label="Authenticator code" error={error}>
            <Input
              id="step-up-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId("step-up-code") : undefined}
              autoFocus
            />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={!valid || busy}>{busy ? "Confirming…" : "Confirm"}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
