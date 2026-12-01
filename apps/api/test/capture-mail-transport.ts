import type { AuthnMailMessage, AuthnMailTransport, DeliveryLogger } from "../src/authn/authn-message-delivery.service";

/**
 * E2E-only delivery transport (TXSIG-DELIVERY-001 verification): an in-memory mailbox.
 * Nothing leaves the test process — no SMTP, no provider, no real recipient. It can be
 * told to fail or to stall, to exercise the worker's failure, timeout and retry paths.
 */
export class CaptureMailTransport implements AuthnMailTransport {
  readonly name = "e2e-capture";
  readonly delivered: AuthnMailMessage[] = [];
  /** The next N sends reject (transport outage). */
  failNext = 0;
  /** Every send waits this long first (honours the abort signal). */
  delayMs = 0;
  attempts = 0;

  async send(message: AuthnMailMessage, signal: AbortSignal): Promise<void> {
    this.attempts++;
    if (this.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, this.delayMs);
        signal.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new Error("aborted"));
        });
      });
    }
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("transport unavailable");
    }
    this.delivered.push({ ...message });
  }

  /** Messages delivered to `to`, oldest first. */
  inbox(to: string): AuthnMailMessage[] {
    return this.delivered.filter((m) => m.to === to);
  }

  /** The one-time code of the newest message to `to`. */
  latestCode(to: string): { code: string; message: AuthnMailMessage } {
    const box = this.inbox(to);
    const message = box[box.length - 1];
    if (!message) throw new Error("no message delivered to this recipient");
    const m = /Confirmation code: (\d{8})/.exec(message.body);
    if (!m) throw new Error("the delivered message carries no code");
    return { code: m[1], message };
  }
}

/** Records every log line, so a test can prove no code / recipient / body is logged. */
export class CaptureLogger implements DeliveryLogger {
  readonly lines: string[] = [];
  log(message: string): void {
    this.lines.push(message);
  }
  warn(message: string): void {
    this.lines.push(message);
  }
}
