-- ADR-0030 prototype gate 7.6 (database side): RLS predicate and context cost, measured inside ONE
-- transaction that is ROLLED BACK (nothing persists; no E2E guard involved). Profile ws-e only.
-- Run (repository root):
--   Get-Content -Raw apps/api/prisma/rls/prototype/perf.sql |
--     docker exec -i telvyn-ws-e-pg psql -U telvyn -d telvyn_ws_e -X -q -v ON_ERROR_STOP=1 -f -
-- Data: 50 tenants x 1,000 FraudEvent rows (50,000) + 50 SpendLimit rows per tenant.
-- Compared, same SQL text and the same app-layer "tenantId" = $1 filter in both:
--   (a) owner path   - SET ROLE telvyn_migrator: RLS not applied (table owner, not forced) = baseline;
--   (b) RLS path     - SET ROLE telvyn_app with app.tenant_id set: policy predicate + InitPlan added.
--   (c) context cost - set_config('app.tenant_id', ..., true) + set_config('app.user_id', ..., true).
\set ON_ERROR_STOP 1
BEGIN;
DO $$ BEGIN IF current_setting('telvyn.e2e_instance', true) IS DISTINCT FROM 'telvyn-launch/ws-e' THEN
  RAISE EXCEPTION 'perf.sql refuses to run outside profile ws-e'; END IF; END $$;

CREATE TEMP TABLE perf_tenants ON COMMIT DROP AS
  SELECT uuidv7() AS id, g AS n FROM generate_series(1, 50) g;
GRANT SELECT ON perf_tenants TO telvyn_app, telvyn_migrator;
INSERT INTO "Tenant" ("id","slug","name","updatedAt") SELECT id, 'rls-perf-' || n, 'RLS perf ' || n, now() FROM perf_tenants;
INSERT INTO "FraudEvent" ("tenantId","type","source","code","createdAt")
  SELECT t.id, (enum_range(NULL::"FraudEventType"))[1], 'rls-perf', 'P' || g, now() - (g || ' seconds')::interval
    FROM perf_tenants t, generate_series(1, 1000) g;
INSERT INTO "SpendLimit" ("tenantId","period","amountMicros","updatedAt")
  SELECT t.id, (enum_range(NULL::"SpendLimitPeriod"))[1 + g % 3], 1000 * g, now() FROM perf_tenants t, generate_series(1, 50) g;
ANALYZE "FraudEvent"; ANALYZE "SpendLimit";
SELECT set_config('perf.tenant', (SELECT id::text FROM perf_tenants WHERE n = 7), true);

-- Plans (one tenant, latest 50 events), owner vs RLS.
SET LOCAL ROLE telvyn_migrator;
EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF)
  SELECT "id","createdAt" FROM "FraudEvent" WHERE "tenantId" = current_setting('perf.tenant')::uuid ORDER BY "createdAt" DESC LIMIT 50;
RESET ROLE;
SET LOCAL ROLE telvyn_app;
SELECT set_config('app.tenant_id', current_setting('perf.tenant'), true);
EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF)
  SELECT "id","createdAt" FROM "FraudEvent" WHERE "tenantId" = current_setting('perf.tenant')::uuid ORDER BY "createdAt" DESC LIMIT 50;
RESET ROLE;

CREATE FUNCTION pg_temp.bench(label text, iters int) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE t0 timestamptz; tid uuid := current_setting('perf.tenant')::uuid; x bigint; i int; ms numeric;
BEGIN
  FOR i IN 1..50 LOOP PERFORM count(*) FROM "FraudEvent" WHERE "tenantId" = tid; END LOOP; -- warm-up
  t0 := clock_timestamp();
  FOR i IN 1..iters LOOP
    SELECT count(*) INTO x FROM (SELECT "id" FROM "FraudEvent" WHERE "tenantId" = tid ORDER BY "createdAt" DESC LIMIT 50) s;
    SELECT count(*) INTO x FROM "SpendLimit" WHERE "tenantId" = tid AND "deletedAt" IS NULL;
  END LOOP;
  ms := extract(epoch FROM clock_timestamp() - t0) * 1000;
  RAISE NOTICE 'RLS_PERF % role=% iters=% total_ms=% per_iter_us=% (2 statements / iter, rows seen=%)',
    label, current_user, iters, round(ms, 1), round(ms * 1000 / iters, 1), x;
END $f$;
GRANT EXECUTE ON FUNCTION pg_temp.bench(text, int) TO telvyn_app, telvyn_migrator;

SET LOCAL ROLE telvyn_migrator;
SELECT pg_temp.bench('a_owner_no_rls', 3000);
SELECT pg_temp.bench('a_owner_no_rls', 3000);
RESET ROLE;
SET LOCAL ROLE telvyn_app;
SELECT set_config('app.tenant_id', current_setting('perf.tenant'), true);
SELECT pg_temp.bench('b_app_rls', 3000);
SELECT pg_temp.bench('b_app_rls', 3000);
DO $c$
DECLARE t0 timestamptz := clock_timestamp(); i int; tid text := current_setting('perf.tenant'); ms numeric;
BEGIN
  FOR i IN 1..20000 LOOP
    PERFORM set_config('app.tenant_id', tid, true), set_config('app.user_id', '0190f5a0-0000-7000-8000-000000000011', true);
  END LOOP;
  ms := extract(epoch FROM clock_timestamp() - t0) * 1000;
  RAISE NOTICE 'RLS_PERF c_set_config_pair iters=20000 total_ms=% per_call_us=%', round(ms, 1), round(ms * 1000 / 20000, 2);
END $c$;
RESET ROLE;
ROLLBACK;
SELECT 'after rollback: perf tenants=' || count(*) FROM "Tenant" WHERE slug LIKE 'rls-perf-%';
