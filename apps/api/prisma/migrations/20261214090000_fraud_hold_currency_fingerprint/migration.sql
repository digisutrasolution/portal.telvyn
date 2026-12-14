-- Wave 2 fraud remediation (F-BC-07, F-BC-08). Additive / relaxing only; no data rewrite.
--
-- F-BC-08: a spend hold carries the currency of the tenant's spend limits. The
-- column loses its USD default so nothing is ever silently tagged USD again, and
-- becomes nullable: NULL means no spend limit determined a currency (the hold is
-- then not counted against any currency's spend gauge). Existing rows keep their
-- stored value.
ALTER TABLE "SpendReservation" ALTER COLUMN "currency" DROP DEFAULT;
ALTER TABLE "SpendReservation" ALTER COLUMN "currency" DROP NOT NULL;

-- F-BC-07: SHA-256 (lowercase hex) of the canonical authorization request, so a
-- replayed callKey with a different payload is refused (409 CALL_KEY_REUSED).
-- NULL only on rows created before this migration; such a row never matches a
-- replay (fail closed).
ALTER TABLE "SpendReservation" ADD COLUMN "requestFingerprint" TEXT;
-- NOT VALID: the column was added just above, so every existing row is NULL and
-- satisfies the CHECK; skipping the validation scan keeps the ACCESS EXCLUSIVE
-- lock on this per-call table to a catalog change. New and updated rows are checked.
ALTER TABLE "SpendReservation" ADD CONSTRAINT "SpendReservation_requestFingerprint_check"
  CHECK ("requestFingerprint" IS NULL OR "requestFingerprint" ~ '^[0-9a-f]{64}$') NOT VALID;

-- F-BC-05: set by the authorizing request once every cap passed. A replay of a
-- callKey whose hold is ACTIVE but not yet admitted (the original authorization
-- is still in flight) is denied rather than reported as ALLOW, and the in-flight
-- authorization denies itself if an abandon / complete / expiry finalized its
-- hold first — so a concurrent retry or abandon can never admit an uncounted call.
ALTER TABLE "SpendReservation" ADD COLUMN "admittedAt" TIMESTAMP(3);
