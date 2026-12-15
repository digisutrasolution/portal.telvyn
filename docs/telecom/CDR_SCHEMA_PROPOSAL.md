# CDR, call session and tariff schema — PROPOSAL (WS-C, ADR-0033)

> **Status: PROPOSAL ONLY.** This is not a migration and must not be copied into
> `apps/api/prisma/migrations/`. No timestamp is allocated (WS-C block `20261220…` is reserved but
> unused). Implementation requires: ADR-0033 acceptance, OD-C01 (CDR source), DB-005 (volume →
> partition sizing), the OD-C policy values, ADR-0030 (RLS) direction, and a controller-allocated
> migration timestamp. Naming follows the repository convention (Prisma model names as quoted
> PascalCase tables, camelCase columns, `uuidv7()` defaults, `Currency` enum, BIGINT micros).

## 1. Design rules applied

- UUIDv7 PKs; `createdAt` everywhere; FKs and indexes on every relation (constitution).
- **Partitioned** tables: `CallSession`, `CallLegRecord` — monthly `RANGE` on the event time
  (`startedAt`). PostgreSQL requires the partition key in the PK and in every unique index, so:
  - PK = `(startedAt, id)`;
  - global uniqueness (`callSessionId`, dedup key) lives in **non-partitioned guard tables**
    (ADR-0022 D4 precedent: one table, never time-partitioned).
- Prisma does not manage declarative partitioning. The partitioned parents and their partitions are
  created in reviewed raw-SQL migrations; Prisma models map to the parent for reads; **partition
  creation is an automated job** (create N months ahead; alert when fewer than 2 future partitions
  exist). A `DEFAULT` partition is **not** created — a row outside every partition must fail loudly,
  not land silently (the ingest path quarantines it instead).
- Raw CDRs are **evidence**: insert-only for the producer path; no `updatedAt` on raw records;
  corrections are new records (`recordVersion`), never edits. Soft delete does not apply to evidence
  (retention is by partition detach/archive under OD-C13); this is an explicit, documented exception
  to the `deletedAt` rule, consistent with `FraudEvent` and ledger legs.
- Every tenant-owned row carries `tenantId` (RLS-ready, ADR-0030). Rows whose tenant is unknown
  (orphans, rejected records) live only in the PLATFORM-only quarantine table.
- Money: BIGINT micros + `Currency`; no float anywhere. Durations: integer milliseconds.

## 2. Tables (DDL sketch — illustrative, not executable as-is)

```sql
-- Global identity guard for sessions (non-partitioned).
CREATE TABLE "CallSessionKey" (
  "callSessionId"  uuid PRIMARY KEY,                    -- uuidv7 minted at admission
  "edgeNodeId"     uuid NOT NULL REFERENCES "TelecomNode"(id) ON DELETE RESTRICT,
  "edgeCallRef"    uuid NOT NULL,
  "tenantId"       uuid NOT NULL REFERENCES "Tenant"(id) ON DELETE RESTRICT,
  "startedAt"      timestamptz(3) NOT NULL,             -- locates the partitioned row
  "createdAt"      timestamptz(6) NOT NULL DEFAULT now(),
  UNIQUE ("edgeNodeId", "edgeCallRef")                  -- admission idempotency
);

-- One row per call (partitioned by month of startedAt).
CREATE TABLE "CallSession" (
  "id"                 uuid NOT NULL,                   -- = callSessionId
  "startedAt"          timestamptz(3) NOT NULL,         -- admission request time (server clock)
  "tenantId"           uuid NOT NULL,
  "direction"          text NOT NULL CHECK ("direction" IN ('INBOUND','OUTBOUND')),
  "state"              text NOT NULL,                   -- ADR-0032 §5 states
  "ingressTrunkId"     uuid NULL,                       -- tenant SipTrunk (outbound)
  "ingressCarrierId"   uuid NULL,                       -- carrier (inbound)
  "didId"              uuid NULL,
  "callingE164"        varchar(16) NULL,
  "calledE164"         varchar(16) NOT NULL,
  "decision"           text NOT NULL,                   -- ALLOW / DENY
  "decisionCode"       text NULL,
  "maxDurationSeconds" integer NULL,
  "fraudReservationKey" varchar(128) NULL,              -- "cs:<id>"
  "usageReservationId" uuid NULL,                       -- ADR-0035 (reserved; when built)
  "billingAccountId"   uuid NULL,
  "endedAt"            timestamptz(3) NULL,
  "lastEventSequence"  integer NOT NULL DEFAULT 0,
  "createdAt"          timestamptz(6) NOT NULL DEFAULT now(),
  "updatedAt"          timestamptz(6) NOT NULL DEFAULT now(),   -- state projection is mutable
  PRIMARY KEY ("startedAt", "id")
) PARTITION BY RANGE ("startedAt");
-- FKs from a partitioned table to Tenant/SipTrunk/Carrier/Did/BillingAccount: declared on the parent
-- (supported since PG 12). Indexes (per partition, via parent):
--   ("tenantId", "startedAt" DESC), ("tenantId", "state") WHERE "endedAt" IS NULL, ("didId", "startedAt").

-- Non-partitioned dedup guard for CDRs (retention >= late window, OD-C09).
CREATE TABLE "CdrDedupKey" (
  "sourceSystem"   text NOT NULL,                       -- 'EDGE' | 'CARRIER:<carrierId>'
  "callLegId"      uuid NOT NULL,
  "recordKind"     text NOT NULL CHECK ("recordKind" IN ('INTERIM','FINAL')),
  "recordVersion"  integer NOT NULL CHECK ("recordVersion" >= 0),
  "cdrRecordId"    uuid NOT NULL,
  "contentHash"    bytea NOT NULL,                      -- sha-256 of canonical immutable fields
  "startedAt"      timestamptz(3) NOT NULL,             -- locates the partitioned row
  "createdAt"      timestamptz(6) NOT NULL DEFAULT now(),
  PRIMARY KEY ("sourceSystem", "callLegId", "recordKind", "recordVersion")
);

-- Raw leg records (partitioned by month of startedAt = invitedAt of the leg).
CREATE TABLE "CallLegRecord" (
  "id"               uuid NOT NULL,                     -- cdrRecordId (producer uuidv7)
  "startedAt"        timestamptz(3) NOT NULL,           -- leg invitedAt
  "tenantId"         uuid NOT NULL,
  "callSessionId"    uuid NOT NULL,                     -- FK enforced via CallSessionKey (non-partitioned)
  "callLegId"        uuid NOT NULL,
  "legRole"          text NOT NULL CHECK ("legRole" IN ('INGRESS','EGRESS')),
  "attemptIndex"     smallint NOT NULL CHECK ("attemptIndex" BETWEEN 0 AND 20),
  "sourceSystem"     text NOT NULL,
  "recordKind"       text NOT NULL,
  "recordVersion"    integer NOT NULL,
  "schemaVersion"    smallint NOT NULL,
  "edgeNodeId"       uuid NOT NULL,
  "mediaNodeId"      uuid NULL,
  "carrierId"        uuid NULL,
  "sipTrunkId"       uuid NULL,
  "progressAt"       timestamptz(3) NULL,
  "answeredAt"       timestamptz(3) NULL,
  "endedAt"          timestamptz(3) NOT NULL,
  "setupMs"          integer NOT NULL CHECK ("setupMs" >= 0),
  "ringMs"           integer NOT NULL CHECK ("ringMs" >= 0),
  "talkMs"           bigint  NOT NULL CHECK ("talkMs" >= 0),
  "disposition"      text NOT NULL,                     -- ANSWERED/BUSY/NO_ANSWER/FAILED/CANCELLED/REJECTED/TERMINATED
  "sipFinalCode"     smallint NULL,
  "q850Cause"        smallint NULL,
  "releasedBy"       text NULL,                         -- CALLER/CALLEE/EDGE_POLICY/EDGE_ERROR
  "callingE164"      varchar(16) NULL,
  "calledE164"       varchar(16) NOT NULL,
  "sipCallIdHash"    bytea NULL,                        -- sha-256; raw Call-ID kept only in edge spool retention
  "codec"            varchar(32) NULL,
  "mediaStats"       jsonb NULL,                        -- bounded: packets, lost, jitterMs, mosX10
  "receivedAt"       timestamptz(6) NOT NULL,
  "ingestBatchId"    uuid NOT NULL,
  "createdAt"        timestamptz(6) NOT NULL DEFAULT now(),
  PRIMARY KEY ("startedAt", "id"),
  CHECK ("endedAt" >= "startedAt")
) PARTITION BY RANGE ("startedAt");
-- Indexes: ("tenantId","startedAt" DESC), ("callSessionId"), ("callLegId"), ("carrierId","startedAt").

CREATE TABLE "CdrIngestBatch" (
  "id"           uuid PRIMARY KEY DEFAULT uuidv7(),
  "edgeNodeId"   uuid NOT NULL REFERENCES "TelecomNode"(id) ON DELETE RESTRICT,
  "batchRef"     uuid NOT NULL,                         -- shipper's id; retried batch = same ref
  "recordCount"  integer NOT NULL,
  "accepted"     integer NOT NULL, "duplicates" integer NOT NULL,
  "conflicts"    integer NOT NULL, "rejected"   integer NOT NULL,
  "createdAt"    timestamptz(6) NOT NULL DEFAULT now(),
  UNIQUE ("edgeNodeId", "batchRef")
);

-- PLATFORM-only quarantine (orphan / conflict / rejected / out-of-range). Never rated until resolved.
CREATE TABLE "CdrQuarantine" (
  "id"            uuid PRIMARY KEY DEFAULT uuidv7(),
  "reason"        text NOT NULL,                        -- ORPHAN | CONFLICT | SCHEMA | CLOCK_SKEW | NO_PARTITION
  "cdrRecordId"   uuid NULL,
  "callLegId"     uuid NULL,
  "tenantId"      uuid NULL,
  "payload"       jsonb NOT NULL,                       -- bounded size; numbers retained (evidence)
  "ingestBatchId" uuid NOT NULL REFERENCES "CdrIngestBatch"(id) ON DELETE RESTRICT,
  "resolvedAt"    timestamptz(6) NULL,
  "resolvedById"  uuid NULL, "resolution" text NULL,    -- maker-checker on resolution (proposal)
  "createdAt"     timestamptz(6) NOT NULL DEFAULT now(),
  "updatedAt"     timestamptz(6) NOT NULL DEFAULT now()
);

-- Rating results (partitioned like CallLegRecord; insert-only; re-rate = new row).
CREATE TABLE "UsageRating" (
  "id"                   uuid NOT NULL,                 -- ratingId
  "startedAt"            timestamptz(3) NOT NULL,
  "tenantId"             uuid NOT NULL,
  "callSessionId"        uuid NOT NULL,
  "callLegId"            uuid NOT NULL,
  "cdrRecordId"          uuid NOT NULL,
  "tariffVersionId"      uuid NOT NULL,
  "ratingPolicyId"       uuid NOT NULL,
  "ratingFunctionVersion" text NOT NULL,
  "inputsHash"           bytea NOT NULL,
  "currency"             "Currency" NOT NULL,
  "billedSeconds"        integer NOT NULL CHECK ("billedSeconds" >= 0),
  "connectFeeMicros"     bigint NOT NULL CHECK ("connectFeeMicros" >= 0),
  "durationChargeMicros" bigint NOT NULL CHECK ("durationChargeMicros" >= 0),
  "totalChargeMicros"    bigint NOT NULL CHECK ("totalChargeMicros" >= 0),
  "supersedesRatingId"   uuid NULL,
  "createdAt"            timestamptz(6) NOT NULL DEFAULT now(),
  PRIMARY KEY ("startedAt", "id"),
  CHECK ("totalChargeMicros" = "connectFeeMicros" + "durationChargeMicros")
) PARTITION BY RANGE ("startedAt");
```

Tariff tables (not partitioned; low volume):

```sql
CREATE TABLE "Tariff" (id uuid PK, name text UNIQUE, currency "Currency" NOT NULL,
  createdAt, updatedAt, deletedAt);
CREATE TABLE "RatingPolicy" (id uuid PK, name text, version integer, status text,   -- DRAFT/PUBLISHED/RETIRED
  minimumBilledSeconds integer NULL, initialIncrementSeconds integer NULL,
  subsequentIncrementSeconds integer NULL, subSecondMode text NULL, residualMicrosMode text NULL,
  chargeUnanswered boolean NULL, ratingTimeBasis text NULL,
  publishedAt, publishedById, approvedById, createdAt, updatedAt, UNIQUE(name, version));
  -- every policy column is NULLABLE until the owner decides (OD-C02..C04); publishing a policy with
  -- any NULL policy column is refused by a CHECK on status='PUBLISHED'.
CREATE TABLE "TariffVersion" (id uuid PK, tariffId FK, version integer, status text,
  effectiveFrom timestamptz NOT NULL, ratingPolicyId FK NOT NULL,
  publishedAt, publishedById, approvedById, createdAt, updatedAt, UNIQUE(tariffId, version));
CREATE TABLE "TariffRate" (id uuid PK, tariffVersionId FK, direction text, prefix varchar(15),
  destinationGroup text NULL, ratePerMinuteMicros bigint NOT NULL CHECK (>= 0),
  connectFeeMicros bigint NOT NULL DEFAULT 0 CHECK (>= 0), createdAt,
  UNIQUE(tariffVersionId, direction, prefix));
  -- rows of a PUBLISHED version are immutable (trigger, ledger-leg precedent).
CREATE TABLE "TariffAssignment" (id uuid PK, tenantId FK, billingAccountId FK, tariffId FK,
  effectiveFrom timestamptz NOT NULL, effectiveTo timestamptz NULL, createdById, createdAt, updatedAt,
  deletedAt, EXCLUDE USING gist (billingAccountId WITH =, tstzrange(effectiveFrom, effectiveTo) WITH &&)
  WHERE (deletedAt IS NULL));   -- no overlapping assignments (btree_gist needed — extension decision)
```

## 3. Ingest transaction (per batch)

```
BEGIN;
  INSERT INTO "CdrIngestBatch" ... ON CONFLICT ("edgeNodeId","batchRef") DO NOTHING;  -- retried batch
  for each record r (validated):
    INSERT INTO "CdrDedupKey" (...) VALUES (...) ON CONFLICT DO NOTHING RETURNING 1;
    if inserted:            INSERT INTO "CallLegRecord" ...; INSERT INTO outbox('cdr.recorded', r.id)
    elif hash equal:        result DUPLICATE
    else:                   INSERT INTO "CdrQuarantine"(reason='CONFLICT'); alert CRITICAL; result CONFLICT
COMMIT;   -- per-record results returned only after COMMIT
```

Partition absent for `startedAt` → record quarantined `NO_PARTITION` + CRITICAL (partition job
failure), never dropped.

## 4. Sizing inputs still missing

Expected CDR volume (DB-005), retention (OD-C13), and archive target decide partition granularity
(monthly proposed), index set and the archive/detach cadence. None is known today.
