/**
 * Placeholders for the pieces that do not exist yet (RESERVATION-RENEWAL-DESIGN.md
 * §12): the UsageReservation parent + segments (slice 5) and the renewal
 * protocol (slice 6). They throw on every call and no harness path executes
 * them; a later slice replaces them with real drivers against real APIs.
 */

export class NotImplementedInSkeleton extends Error {
  constructor(what: string) {
    super(`${what}: not implemented (slice 5/6)`);
    this.name = "NotImplementedInSkeleton";
  }
}

/** Renewal of one segment `n` of a live call's holds (§5). */
export interface RenewalDriver {
  renew(callKey: string, segment: number): Promise<never>;
}

/** Financial UsageReservation parent + segments (§4, §11). */
export interface UsageReservationDriver {
  reserve(callKey: string): Promise<never>;
  settle(callKey: string): Promise<never>;
}

export const renewalDriverStub: RenewalDriver = {
  renew: () => Promise.reject(new NotImplementedInSkeleton("renewal protocol")),
};

export const usageReservationDriverStub: UsageReservationDriver = {
  reserve: () => Promise.reject(new NotImplementedInSkeleton("UsageReservation reserve")),
  settle: () => Promise.reject(new NotImplementedInSkeleton("UsageReservation settle")),
};
