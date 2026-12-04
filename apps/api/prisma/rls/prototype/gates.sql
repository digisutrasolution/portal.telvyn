-- ADR-0030 section 7 gates 1-3 for the step-1 prototype. Run ONLY by run-gates.ps1, which wraps
-- migration + this file in BEGIN ... ROLLBACK on profile ws-e: nothing persists.
\set ON_ERROR_STOP 1
DO $$ BEGIN IF current_setting('telvyn.e2e_instance', true) IS DISTINCT FROM 'telvyn-launch/ws-e' THEN
  RAISE EXCEPTION 'RLS gates refuse to run outside profile ws-e'; END IF; END $$;
-- fixtures (as the admin role, before switching to telvyn_app)
INSERT INTO "Tenant" ("id","slug","name","updatedAt") VALUES ('0190f5a0-0000-7000-8000-00000000a0a0','rls-gate-a','RLS gate A',now()),('0190f5a0-0000-7000-8000-00000000b0b0','rls-gate-b','RLS gate B',now());
INSERT INTO "Carrier" ("id","name","updatedAt") VALUES ('0190f5a0-0000-7000-8000-0000000ca001','rls-gate-carrier',now());
INSERT INTO "SipTrunk" ("id","tenantId","name","carrierId","updatedAt") VALUES ('78efb14b-e13d-555f-9b2b-09f664496126','0190f5a0-0000-7000-8000-00000000a0a0','rls-a','0190f5a0-0000-7000-8000-0000000ca001',now()),('476036a7-6304-54ae-899a-9a87f60f7b2a','0190f5a0-0000-7000-8000-00000000b0b0','rls-b','0190f5a0-0000-7000-8000-0000000ca001',now());
INSERT INTO "RoutingProfile" ("id","tenantId","name","updatedAt") VALUES ('12670955-9123-5116-af93-b08387d91655','0190f5a0-0000-7000-8000-00000000a0a0','rls-a',now()),('f0ef7764-952b-5bcf-acc5-4218e61ccf89','0190f5a0-0000-7000-8000-00000000b0b0','rls-b',now());
INSERT INTO "LcrPolicy" ("id","tenantId","name","updatedAt") VALUES ('ab5ec8ec-7345-56cb-9078-462f035adb44','0190f5a0-0000-7000-8000-00000000a0a0','rls-a',now()),('5b94e6db-812a-5a56-8acb-af5518b1f76c','0190f5a0-0000-7000-8000-00000000b0b0','rls-b',now());
INSERT INTO "SpendLimit" ("id","tenantId","period","amountMicros","updatedAt") VALUES ('4e7f6f17-ff32-5039-87fd-34dd871685c3','0190f5a0-0000-7000-8000-00000000a0a0',(enum_range(NULL::"SpendLimitPeriod"))[1],1000,now()),('95a57ddf-f147-503b-9d3b-018a7670dece','0190f5a0-0000-7000-8000-00000000b0b0',(enum_range(NULL::"SpendLimitPeriod"))[1],1000,now());
INSERT INTO "VelocityLimit" ("id","tenantId","metric","limit","updatedAt") VALUES ('79078d1c-9719-5528-8c53-d962fd6a77e9','0190f5a0-0000-7000-8000-00000000a0a0',(enum_range(NULL::"VelocityMetric"))[1],10,now()),('613aeee5-f0be-5a26-a4fd-3b8bc72f6d0b','0190f5a0-0000-7000-8000-00000000b0b0',(enum_range(NULL::"VelocityMetric"))[1],10,now());
INSERT INTO "DestinationRule" ("id","tenantId","matchType","matchValue","action","updatedAt") VALUES ('751926ce-1be6-5f4f-a002-e56a8414f99d','0190f5a0-0000-7000-8000-00000000a0a0',(enum_range(NULL::"DestinationMatchType"))[1],'rls-a',(enum_range(NULL::"DestinationAction"))[1],now()),('3bd671e5-c608-5380-86c3-cbc9d4714656','0190f5a0-0000-7000-8000-00000000b0b0',(enum_range(NULL::"DestinationMatchType"))[1],'rls-b',(enum_range(NULL::"DestinationAction"))[1],now());
INSERT INTO "SpendReservation" ("id","tenantId","idempotencyKey","amountMicros","expiresAt","updatedAt") VALUES ('74d19446-a1d8-52b6-afd1-f1beadf062cb','0190f5a0-0000-7000-8000-00000000a0a0','rls-a',1000,now()+interval '1 hour',now()),('16296424-3b09-5346-833b-1fa6c8fcabd1','0190f5a0-0000-7000-8000-00000000b0b0','rls-b',1000,now()+interval '1 hour',now());
INSERT INTO "FraudEvent" ("id","tenantId","type","source","code") VALUES ('05d29fe0-287a-5ba3-8743-fcf8b756050c','0190f5a0-0000-7000-8000-00000000a0a0',(enum_range(NULL::"FraudEventType"))[1],'rls-gate','RLS_a'),('651b9622-9e94-5c67-9c1b-523641123c13','0190f5a0-0000-7000-8000-00000000b0b0',(enum_range(NULL::"FraudEventType"))[1],'rls-gate','RLS_b');
SELECT 'FIXTURES_OK' AS gate;

SET LOCAL ROLE telvyn_app;
DO $gates$
DECLARE n bigint; refused boolean; tbl text;
BEGIN
  IF current_user <> 'telvyn_app' THEN RAISE EXCEPTION 'not running as telvyn_app'; END IF;
  tbl := 'SipTrunk';
  -- G1: no context => 0 rows, writes refused / affect nothing
  PERFORM set_config('app.tenant_id', '', true);
  SELECT count(*) INTO n FROM "SipTrunk"; IF n <> 0 THEN RAISE EXCEPTION 'G1 % saw % rows without context', tbl, n; END IF;
  refused := false; BEGIN INSERT INTO "SipTrunk" ("id","tenantId","name","carrierId","updatedAt") VALUES ('1ad0c191-91b5-5404-bd4f-0bbc3a77ba5f','0190f5a0-0000-7000-8000-00000000a0a0','rls-g1','0190f5a0-0000-7000-8000-0000000ca001',now()); EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G1 % insert without context was not refused', tbl; END IF;
  UPDATE "SipTrunk" SET "updatedAt" = now() WHERE "id" IN ('78efb14b-e13d-555f-9b2b-09f664496126','476036a7-6304-54ae-899a-9a87f60f7b2a'); GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G1 % update touched % rows', tbl, n; END IF;
  DELETE FROM "SipTrunk" WHERE "id" IN ('78efb14b-e13d-555f-9b2b-09f664496126','476036a7-6304-54ae-899a-9a87f60f7b2a'); GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G1 % delete touched % rows', tbl, n; END IF;
  -- G2: set then reset in the same transaction => 0 rows, no error
  PERFORM set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
  SELECT count(*) INTO n FROM "SipTrunk"; IF n <> 1 THEN RAISE EXCEPTION 'G2 % own-tenant count % (expected 1)', tbl, n; END IF;
  PERFORM set_config('app.tenant_id', '', true);
  SELECT count(*) INTO n FROM "SipTrunk"; IF n <> 0 THEN RAISE EXCEPTION 'G2 % saw % rows after reset', tbl, n; END IF;
  -- G3: tenant A context against tenant B rows => invisible, unwritable
  PERFORM set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
  SELECT count(*) INTO n FROM "SipTrunk" WHERE "id" = '476036a7-6304-54ae-899a-9a87f60f7b2a'; IF n <> 0 THEN RAISE EXCEPTION 'G3 % B row visible to A', tbl; END IF;
  SELECT count(*) INTO n FROM "SipTrunk" WHERE "id" = '78efb14b-e13d-555f-9b2b-09f664496126'; IF n <> 1 THEN RAISE EXCEPTION 'G3 % own row not visible', tbl; END IF;
  refused := false; BEGIN INSERT INTO "SipTrunk" ("id","tenantId","name","carrierId","updatedAt") VALUES ('19ec443f-9f8c-5f3b-8b04-c01feffae2ee','0190f5a0-0000-7000-8000-00000000b0b0','rls-g3','0190f5a0-0000-7000-8000-0000000ca001',now()); EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G3 % insert for B under A context was not refused', tbl; END IF;
  INSERT INTO "SipTrunk" ("id","tenantId","name","carrierId","updatedAt") VALUES ('1ad0c191-91b5-5404-bd4f-0bbc3a77ba5f','0190f5a0-0000-7000-8000-00000000a0a0','rls-g3own','0190f5a0-0000-7000-8000-0000000ca001',now());  -- own-tenant insert succeeds
  UPDATE "SipTrunk" SET "updatedAt" = now() WHERE "id" = '476036a7-6304-54ae-899a-9a87f60f7b2a'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G3 % updated a B row', tbl; END IF;
  DELETE FROM "SipTrunk" WHERE "id" = '476036a7-6304-54ae-899a-9a87f60f7b2a'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G3 % deleted a B row', tbl; END IF;
  refused := false; BEGIN UPDATE "SipTrunk" SET "tenantId" = '0190f5a0-0000-7000-8000-00000000b0b0' WHERE "id" = '78efb14b-e13d-555f-9b2b-09f664496126'; EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G3 % moving an A row to B was not refused', tbl; END IF;
  UPDATE "SipTrunk" SET "updatedAt" = now() WHERE "id" = '78efb14b-e13d-555f-9b2b-09f664496126'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'G3 % own update touched %', tbl, n; END IF;
  RAISE NOTICE 'RLS_GATES_OK %', tbl;
  tbl := 'RoutingProfile';
  -- G1: no context => 0 rows, writes refused / affect nothing
  PERFORM set_config('app.tenant_id', '', true);
  SELECT count(*) INTO n FROM "RoutingProfile"; IF n <> 0 THEN RAISE EXCEPTION 'G1 % saw % rows without context', tbl, n; END IF;
  refused := false; BEGIN INSERT INTO "RoutingProfile" ("id","tenantId","name","updatedAt") VALUES ('66a4e8fd-de23-55a0-9d50-665a9b9f4f00','0190f5a0-0000-7000-8000-00000000a0a0','rls-g1',now()); EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G1 % insert without context was not refused', tbl; END IF;
  UPDATE "RoutingProfile" SET "updatedAt" = now() WHERE "id" IN ('12670955-9123-5116-af93-b08387d91655','f0ef7764-952b-5bcf-acc5-4218e61ccf89'); GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G1 % update touched % rows', tbl, n; END IF;
  DELETE FROM "RoutingProfile" WHERE "id" IN ('12670955-9123-5116-af93-b08387d91655','f0ef7764-952b-5bcf-acc5-4218e61ccf89'); GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G1 % delete touched % rows', tbl, n; END IF;
  -- G2: set then reset in the same transaction => 0 rows, no error
  PERFORM set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
  SELECT count(*) INTO n FROM "RoutingProfile"; IF n <> 1 THEN RAISE EXCEPTION 'G2 % own-tenant count % (expected 1)', tbl, n; END IF;
  PERFORM set_config('app.tenant_id', '', true);
  SELECT count(*) INTO n FROM "RoutingProfile"; IF n <> 0 THEN RAISE EXCEPTION 'G2 % saw % rows after reset', tbl, n; END IF;
  -- G3: tenant A context against tenant B rows => invisible, unwritable
  PERFORM set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
  SELECT count(*) INTO n FROM "RoutingProfile" WHERE "id" = 'f0ef7764-952b-5bcf-acc5-4218e61ccf89'; IF n <> 0 THEN RAISE EXCEPTION 'G3 % B row visible to A', tbl; END IF;
  SELECT count(*) INTO n FROM "RoutingProfile" WHERE "id" = '12670955-9123-5116-af93-b08387d91655'; IF n <> 1 THEN RAISE EXCEPTION 'G3 % own row not visible', tbl; END IF;
  refused := false; BEGIN INSERT INTO "RoutingProfile" ("id","tenantId","name","updatedAt") VALUES ('3444b8e3-307e-5158-9dde-4cf6f3a6c0ff','0190f5a0-0000-7000-8000-00000000b0b0','rls-g3',now()); EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G3 % insert for B under A context was not refused', tbl; END IF;
  INSERT INTO "RoutingProfile" ("id","tenantId","name","updatedAt") VALUES ('66a4e8fd-de23-55a0-9d50-665a9b9f4f00','0190f5a0-0000-7000-8000-00000000a0a0','rls-g3own',now());  -- own-tenant insert succeeds
  UPDATE "RoutingProfile" SET "updatedAt" = now() WHERE "id" = 'f0ef7764-952b-5bcf-acc5-4218e61ccf89'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G3 % updated a B row', tbl; END IF;
  DELETE FROM "RoutingProfile" WHERE "id" = 'f0ef7764-952b-5bcf-acc5-4218e61ccf89'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G3 % deleted a B row', tbl; END IF;
  refused := false; BEGIN UPDATE "RoutingProfile" SET "tenantId" = '0190f5a0-0000-7000-8000-00000000b0b0' WHERE "id" = '12670955-9123-5116-af93-b08387d91655'; EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G3 % moving an A row to B was not refused', tbl; END IF;
  UPDATE "RoutingProfile" SET "updatedAt" = now() WHERE "id" = '12670955-9123-5116-af93-b08387d91655'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'G3 % own update touched %', tbl, n; END IF;
  RAISE NOTICE 'RLS_GATES_OK %', tbl;
  tbl := 'LcrPolicy';
  -- G1: no context => 0 rows, writes refused / affect nothing
  PERFORM set_config('app.tenant_id', '', true);
  SELECT count(*) INTO n FROM "LcrPolicy"; IF n <> 0 THEN RAISE EXCEPTION 'G1 % saw % rows without context', tbl, n; END IF;
  refused := false; BEGIN INSERT INTO "LcrPolicy" ("id","tenantId","name","updatedAt") VALUES ('2cf9957a-c287-5efc-884f-505c4172f49b','0190f5a0-0000-7000-8000-00000000a0a0','rls-g1',now()); EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G1 % insert without context was not refused', tbl; END IF;
  UPDATE "LcrPolicy" SET "updatedAt" = now() WHERE "id" IN ('ab5ec8ec-7345-56cb-9078-462f035adb44','5b94e6db-812a-5a56-8acb-af5518b1f76c'); GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G1 % update touched % rows', tbl, n; END IF;
  DELETE FROM "LcrPolicy" WHERE "id" IN ('ab5ec8ec-7345-56cb-9078-462f035adb44','5b94e6db-812a-5a56-8acb-af5518b1f76c'); GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G1 % delete touched % rows', tbl, n; END IF;
  -- G2: set then reset in the same transaction => 0 rows, no error
  PERFORM set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
  SELECT count(*) INTO n FROM "LcrPolicy"; IF n <> 1 THEN RAISE EXCEPTION 'G2 % own-tenant count % (expected 1)', tbl, n; END IF;
  PERFORM set_config('app.tenant_id', '', true);
  SELECT count(*) INTO n FROM "LcrPolicy"; IF n <> 0 THEN RAISE EXCEPTION 'G2 % saw % rows after reset', tbl, n; END IF;
  -- G3: tenant A context against tenant B rows => invisible, unwritable
  PERFORM set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
  SELECT count(*) INTO n FROM "LcrPolicy" WHERE "id" = '5b94e6db-812a-5a56-8acb-af5518b1f76c'; IF n <> 0 THEN RAISE EXCEPTION 'G3 % B row visible to A', tbl; END IF;
  SELECT count(*) INTO n FROM "LcrPolicy" WHERE "id" = 'ab5ec8ec-7345-56cb-9078-462f035adb44'; IF n <> 1 THEN RAISE EXCEPTION 'G3 % own row not visible', tbl; END IF;
  refused := false; BEGIN INSERT INTO "LcrPolicy" ("id","tenantId","name","updatedAt") VALUES ('f0a6a5d6-1cb6-5277-9625-e78a3ddebf14','0190f5a0-0000-7000-8000-00000000b0b0','rls-g3',now()); EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G3 % insert for B under A context was not refused', tbl; END IF;
  INSERT INTO "LcrPolicy" ("id","tenantId","name","updatedAt") VALUES ('2cf9957a-c287-5efc-884f-505c4172f49b','0190f5a0-0000-7000-8000-00000000a0a0','rls-g3own',now());  -- own-tenant insert succeeds
  UPDATE "LcrPolicy" SET "updatedAt" = now() WHERE "id" = '5b94e6db-812a-5a56-8acb-af5518b1f76c'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G3 % updated a B row', tbl; END IF;
  DELETE FROM "LcrPolicy" WHERE "id" = '5b94e6db-812a-5a56-8acb-af5518b1f76c'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G3 % deleted a B row', tbl; END IF;
  refused := false; BEGIN UPDATE "LcrPolicy" SET "tenantId" = '0190f5a0-0000-7000-8000-00000000b0b0' WHERE "id" = 'ab5ec8ec-7345-56cb-9078-462f035adb44'; EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G3 % moving an A row to B was not refused', tbl; END IF;
  UPDATE "LcrPolicy" SET "updatedAt" = now() WHERE "id" = 'ab5ec8ec-7345-56cb-9078-462f035adb44'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'G3 % own update touched %', tbl, n; END IF;
  RAISE NOTICE 'RLS_GATES_OK %', tbl;
  tbl := 'SpendLimit';
  -- G1: no context => 0 rows, writes refused / affect nothing
  PERFORM set_config('app.tenant_id', '', true);
  SELECT count(*) INTO n FROM "SpendLimit"; IF n <> 0 THEN RAISE EXCEPTION 'G1 % saw % rows without context', tbl, n; END IF;
  refused := false; BEGIN INSERT INTO "SpendLimit" ("id","tenantId","period","amountMicros","updatedAt") VALUES ('59f06b91-7978-5635-be93-eaac5070bf50','0190f5a0-0000-7000-8000-00000000a0a0',(enum_range(NULL::"SpendLimitPeriod"))[1],1000,now()); EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G1 % insert without context was not refused', tbl; END IF;
  UPDATE "SpendLimit" SET "updatedAt" = now() WHERE "id" IN ('4e7f6f17-ff32-5039-87fd-34dd871685c3','95a57ddf-f147-503b-9d3b-018a7670dece'); GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G1 % update touched % rows', tbl, n; END IF;
  DELETE FROM "SpendLimit" WHERE "id" IN ('4e7f6f17-ff32-5039-87fd-34dd871685c3','95a57ddf-f147-503b-9d3b-018a7670dece'); GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G1 % delete touched % rows', tbl, n; END IF;
  -- G2: set then reset in the same transaction => 0 rows, no error
  PERFORM set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
  SELECT count(*) INTO n FROM "SpendLimit"; IF n <> 1 THEN RAISE EXCEPTION 'G2 % own-tenant count % (expected 1)', tbl, n; END IF;
  PERFORM set_config('app.tenant_id', '', true);
  SELECT count(*) INTO n FROM "SpendLimit"; IF n <> 0 THEN RAISE EXCEPTION 'G2 % saw % rows after reset', tbl, n; END IF;
  -- G3: tenant A context against tenant B rows => invisible, unwritable
  PERFORM set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
  SELECT count(*) INTO n FROM "SpendLimit" WHERE "id" = '95a57ddf-f147-503b-9d3b-018a7670dece'; IF n <> 0 THEN RAISE EXCEPTION 'G3 % B row visible to A', tbl; END IF;
  SELECT count(*) INTO n FROM "SpendLimit" WHERE "id" = '4e7f6f17-ff32-5039-87fd-34dd871685c3'; IF n <> 1 THEN RAISE EXCEPTION 'G3 % own row not visible', tbl; END IF;
  refused := false; BEGIN INSERT INTO "SpendLimit" ("id","tenantId","period","amountMicros","updatedAt") VALUES ('341b8c40-f80d-5714-a087-0f9c59023caf','0190f5a0-0000-7000-8000-00000000b0b0',(enum_range(NULL::"SpendLimitPeriod"))[1],1000,now()); EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G3 % insert for B under A context was not refused', tbl; END IF;
  INSERT INTO "SpendLimit" ("id","tenantId","period","amountMicros","updatedAt") VALUES ('59f06b91-7978-5635-be93-eaac5070bf50','0190f5a0-0000-7000-8000-00000000a0a0',(enum_range(NULL::"SpendLimitPeriod"))[1],1000,now());  -- own-tenant insert succeeds
  UPDATE "SpendLimit" SET "updatedAt" = now() WHERE "id" = '95a57ddf-f147-503b-9d3b-018a7670dece'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G3 % updated a B row', tbl; END IF;
  DELETE FROM "SpendLimit" WHERE "id" = '95a57ddf-f147-503b-9d3b-018a7670dece'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G3 % deleted a B row', tbl; END IF;
  refused := false; BEGIN UPDATE "SpendLimit" SET "tenantId" = '0190f5a0-0000-7000-8000-00000000b0b0' WHERE "id" = '4e7f6f17-ff32-5039-87fd-34dd871685c3'; EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G3 % moving an A row to B was not refused', tbl; END IF;
  UPDATE "SpendLimit" SET "updatedAt" = now() WHERE "id" = '4e7f6f17-ff32-5039-87fd-34dd871685c3'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'G3 % own update touched %', tbl, n; END IF;
  RAISE NOTICE 'RLS_GATES_OK %', tbl;
  tbl := 'VelocityLimit';
  -- G1: no context => 0 rows, writes refused / affect nothing
  PERFORM set_config('app.tenant_id', '', true);
  SELECT count(*) INTO n FROM "VelocityLimit"; IF n <> 0 THEN RAISE EXCEPTION 'G1 % saw % rows without context', tbl, n; END IF;
  refused := false; BEGIN INSERT INTO "VelocityLimit" ("id","tenantId","metric","limit","updatedAt") VALUES ('89c39204-6904-597b-be4a-18e4730abed5','0190f5a0-0000-7000-8000-00000000a0a0',(enum_range(NULL::"VelocityMetric"))[1],10,now()); EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G1 % insert without context was not refused', tbl; END IF;
  UPDATE "VelocityLimit" SET "updatedAt" = now() WHERE "id" IN ('79078d1c-9719-5528-8c53-d962fd6a77e9','613aeee5-f0be-5a26-a4fd-3b8bc72f6d0b'); GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G1 % update touched % rows', tbl, n; END IF;
  DELETE FROM "VelocityLimit" WHERE "id" IN ('79078d1c-9719-5528-8c53-d962fd6a77e9','613aeee5-f0be-5a26-a4fd-3b8bc72f6d0b'); GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G1 % delete touched % rows', tbl, n; END IF;
  -- G2: set then reset in the same transaction => 0 rows, no error
  PERFORM set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
  SELECT count(*) INTO n FROM "VelocityLimit"; IF n <> 1 THEN RAISE EXCEPTION 'G2 % own-tenant count % (expected 1)', tbl, n; END IF;
  PERFORM set_config('app.tenant_id', '', true);
  SELECT count(*) INTO n FROM "VelocityLimit"; IF n <> 0 THEN RAISE EXCEPTION 'G2 % saw % rows after reset', tbl, n; END IF;
  -- G3: tenant A context against tenant B rows => invisible, unwritable
  PERFORM set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
  SELECT count(*) INTO n FROM "VelocityLimit" WHERE "id" = '613aeee5-f0be-5a26-a4fd-3b8bc72f6d0b'; IF n <> 0 THEN RAISE EXCEPTION 'G3 % B row visible to A', tbl; END IF;
  SELECT count(*) INTO n FROM "VelocityLimit" WHERE "id" = '79078d1c-9719-5528-8c53-d962fd6a77e9'; IF n <> 1 THEN RAISE EXCEPTION 'G3 % own row not visible', tbl; END IF;
  refused := false; BEGIN INSERT INTO "VelocityLimit" ("id","tenantId","metric","limit","updatedAt") VALUES ('9668df16-b450-56be-80d8-1f296a09f11c','0190f5a0-0000-7000-8000-00000000b0b0',(enum_range(NULL::"VelocityMetric"))[1],10,now()); EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G3 % insert for B under A context was not refused', tbl; END IF;
  INSERT INTO "VelocityLimit" ("id","tenantId","metric","limit","updatedAt") VALUES ('89c39204-6904-597b-be4a-18e4730abed5','0190f5a0-0000-7000-8000-00000000a0a0',(enum_range(NULL::"VelocityMetric"))[1],10,now());  -- own-tenant insert succeeds
  UPDATE "VelocityLimit" SET "updatedAt" = now() WHERE "id" = '613aeee5-f0be-5a26-a4fd-3b8bc72f6d0b'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G3 % updated a B row', tbl; END IF;
  DELETE FROM "VelocityLimit" WHERE "id" = '613aeee5-f0be-5a26-a4fd-3b8bc72f6d0b'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G3 % deleted a B row', tbl; END IF;
  refused := false; BEGIN UPDATE "VelocityLimit" SET "tenantId" = '0190f5a0-0000-7000-8000-00000000b0b0' WHERE "id" = '79078d1c-9719-5528-8c53-d962fd6a77e9'; EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G3 % moving an A row to B was not refused', tbl; END IF;
  UPDATE "VelocityLimit" SET "updatedAt" = now() WHERE "id" = '79078d1c-9719-5528-8c53-d962fd6a77e9'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'G3 % own update touched %', tbl, n; END IF;
  RAISE NOTICE 'RLS_GATES_OK %', tbl;
  tbl := 'DestinationRule';
  -- G1: no context => 0 rows, writes refused / affect nothing
  PERFORM set_config('app.tenant_id', '', true);
  SELECT count(*) INTO n FROM "DestinationRule"; IF n <> 0 THEN RAISE EXCEPTION 'G1 % saw % rows without context', tbl, n; END IF;
  refused := false; BEGIN INSERT INTO "DestinationRule" ("id","tenantId","matchType","matchValue","action","updatedAt") VALUES ('db993ab5-0932-5b2e-9b41-7df2b7e2ee07','0190f5a0-0000-7000-8000-00000000a0a0',(enum_range(NULL::"DestinationMatchType"))[1],'rls-g1',(enum_range(NULL::"DestinationAction"))[1],now()); EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G1 % insert without context was not refused', tbl; END IF;
  UPDATE "DestinationRule" SET "updatedAt" = now() WHERE "id" IN ('751926ce-1be6-5f4f-a002-e56a8414f99d','3bd671e5-c608-5380-86c3-cbc9d4714656'); GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G1 % update touched % rows', tbl, n; END IF;
  DELETE FROM "DestinationRule" WHERE "id" IN ('751926ce-1be6-5f4f-a002-e56a8414f99d','3bd671e5-c608-5380-86c3-cbc9d4714656'); GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G1 % delete touched % rows', tbl, n; END IF;
  -- G2: set then reset in the same transaction => 0 rows, no error
  PERFORM set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
  SELECT count(*) INTO n FROM "DestinationRule"; IF n <> 1 THEN RAISE EXCEPTION 'G2 % own-tenant count % (expected 1)', tbl, n; END IF;
  PERFORM set_config('app.tenant_id', '', true);
  SELECT count(*) INTO n FROM "DestinationRule"; IF n <> 0 THEN RAISE EXCEPTION 'G2 % saw % rows after reset', tbl, n; END IF;
  -- G3: tenant A context against tenant B rows => invisible, unwritable
  PERFORM set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
  SELECT count(*) INTO n FROM "DestinationRule" WHERE "id" = '3bd671e5-c608-5380-86c3-cbc9d4714656'; IF n <> 0 THEN RAISE EXCEPTION 'G3 % B row visible to A', tbl; END IF;
  SELECT count(*) INTO n FROM "DestinationRule" WHERE "id" = '751926ce-1be6-5f4f-a002-e56a8414f99d'; IF n <> 1 THEN RAISE EXCEPTION 'G3 % own row not visible', tbl; END IF;
  refused := false; BEGIN INSERT INTO "DestinationRule" ("id","tenantId","matchType","matchValue","action","updatedAt") VALUES ('abfee058-8ed5-5032-9e7c-dada07cb559d','0190f5a0-0000-7000-8000-00000000b0b0',(enum_range(NULL::"DestinationMatchType"))[1],'rls-g3',(enum_range(NULL::"DestinationAction"))[1],now()); EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G3 % insert for B under A context was not refused', tbl; END IF;
  INSERT INTO "DestinationRule" ("id","tenantId","matchType","matchValue","action","updatedAt") VALUES ('db993ab5-0932-5b2e-9b41-7df2b7e2ee07','0190f5a0-0000-7000-8000-00000000a0a0',(enum_range(NULL::"DestinationMatchType"))[1],'rls-g3own',(enum_range(NULL::"DestinationAction"))[1],now());  -- own-tenant insert succeeds
  UPDATE "DestinationRule" SET "updatedAt" = now() WHERE "id" = '3bd671e5-c608-5380-86c3-cbc9d4714656'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G3 % updated a B row', tbl; END IF;
  DELETE FROM "DestinationRule" WHERE "id" = '3bd671e5-c608-5380-86c3-cbc9d4714656'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G3 % deleted a B row', tbl; END IF;
  refused := false; BEGIN UPDATE "DestinationRule" SET "tenantId" = '0190f5a0-0000-7000-8000-00000000b0b0' WHERE "id" = '751926ce-1be6-5f4f-a002-e56a8414f99d'; EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G3 % moving an A row to B was not refused', tbl; END IF;
  UPDATE "DestinationRule" SET "updatedAt" = now() WHERE "id" = '751926ce-1be6-5f4f-a002-e56a8414f99d'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'G3 % own update touched %', tbl, n; END IF;
  RAISE NOTICE 'RLS_GATES_OK %', tbl;
  tbl := 'SpendReservation';
  -- G1: no context => 0 rows, writes refused / affect nothing
  PERFORM set_config('app.tenant_id', '', true);
  SELECT count(*) INTO n FROM "SpendReservation"; IF n <> 0 THEN RAISE EXCEPTION 'G1 % saw % rows without context', tbl, n; END IF;
  refused := false; BEGIN INSERT INTO "SpendReservation" ("id","tenantId","idempotencyKey","amountMicros","expiresAt","updatedAt") VALUES ('b020458d-028b-582f-af16-7e10eca2d87c','0190f5a0-0000-7000-8000-00000000a0a0','rls-g1',1000,now()+interval '1 hour',now()); EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G1 % insert without context was not refused', tbl; END IF;
  UPDATE "SpendReservation" SET "updatedAt" = now() WHERE "id" IN ('74d19446-a1d8-52b6-afd1-f1beadf062cb','16296424-3b09-5346-833b-1fa6c8fcabd1'); GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G1 % update touched % rows', tbl, n; END IF;
  DELETE FROM "SpendReservation" WHERE "id" IN ('74d19446-a1d8-52b6-afd1-f1beadf062cb','16296424-3b09-5346-833b-1fa6c8fcabd1'); GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G1 % delete touched % rows', tbl, n; END IF;
  -- G2: set then reset in the same transaction => 0 rows, no error
  PERFORM set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
  SELECT count(*) INTO n FROM "SpendReservation"; IF n <> 1 THEN RAISE EXCEPTION 'G2 % own-tenant count % (expected 1)', tbl, n; END IF;
  PERFORM set_config('app.tenant_id', '', true);
  SELECT count(*) INTO n FROM "SpendReservation"; IF n <> 0 THEN RAISE EXCEPTION 'G2 % saw % rows after reset', tbl, n; END IF;
  -- G3: tenant A context against tenant B rows => invisible, unwritable
  PERFORM set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
  SELECT count(*) INTO n FROM "SpendReservation" WHERE "id" = '16296424-3b09-5346-833b-1fa6c8fcabd1'; IF n <> 0 THEN RAISE EXCEPTION 'G3 % B row visible to A', tbl; END IF;
  SELECT count(*) INTO n FROM "SpendReservation" WHERE "id" = '74d19446-a1d8-52b6-afd1-f1beadf062cb'; IF n <> 1 THEN RAISE EXCEPTION 'G3 % own row not visible', tbl; END IF;
  refused := false; BEGIN INSERT INTO "SpendReservation" ("id","tenantId","idempotencyKey","amountMicros","expiresAt","updatedAt") VALUES ('83ce0bf0-1642-5c10-85b2-ad2f79b0e34b','0190f5a0-0000-7000-8000-00000000b0b0','rls-g3',1000,now()+interval '1 hour',now()); EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G3 % insert for B under A context was not refused', tbl; END IF;
  INSERT INTO "SpendReservation" ("id","tenantId","idempotencyKey","amountMicros","expiresAt","updatedAt") VALUES ('b020458d-028b-582f-af16-7e10eca2d87c','0190f5a0-0000-7000-8000-00000000a0a0','rls-g3own',1000,now()+interval '1 hour',now());  -- own-tenant insert succeeds
  UPDATE "SpendReservation" SET "updatedAt" = now() WHERE "id" = '16296424-3b09-5346-833b-1fa6c8fcabd1'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G3 % updated a B row', tbl; END IF;
  DELETE FROM "SpendReservation" WHERE "id" = '16296424-3b09-5346-833b-1fa6c8fcabd1'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 0 THEN RAISE EXCEPTION 'G3 % deleted a B row', tbl; END IF;
  refused := false; BEGIN UPDATE "SpendReservation" SET "tenantId" = '0190f5a0-0000-7000-8000-00000000b0b0' WHERE "id" = '74d19446-a1d8-52b6-afd1-f1beadf062cb'; EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G3 % moving an A row to B was not refused', tbl; END IF;
  UPDATE "SpendReservation" SET "updatedAt" = now() WHERE "id" = '74d19446-a1d8-52b6-afd1-f1beadf062cb'; GET DIAGNOSTICS n = ROW_COUNT; IF n <> 1 THEN RAISE EXCEPTION 'G3 % own update touched %', tbl, n; END IF;
  RAISE NOTICE 'RLS_GATES_OK %', tbl;
  tbl := 'FraudEvent';
  -- G1: no context => 0 rows, writes refused / affect nothing
  PERFORM set_config('app.tenant_id', '', true);
  SELECT count(*) INTO n FROM "FraudEvent"; IF n <> 0 THEN RAISE EXCEPTION 'G1 % saw % rows without context', tbl, n; END IF;
  refused := false; BEGIN INSERT INTO "FraudEvent" ("id","tenantId","type","source","code") VALUES ('69210ec8-dcb3-5486-8c8f-f83cd4104fa7','0190f5a0-0000-7000-8000-00000000a0a0',(enum_range(NULL::"FraudEventType"))[1],'rls-gate','RLS_g1'); EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G1 % insert without context was not refused', tbl; END IF;
  -- G2: set then reset in the same transaction => 0 rows, no error
  PERFORM set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
  SELECT count(*) INTO n FROM "FraudEvent"; IF n <> 1 THEN RAISE EXCEPTION 'G2 % own-tenant count % (expected 1)', tbl, n; END IF;
  PERFORM set_config('app.tenant_id', '', true);
  SELECT count(*) INTO n FROM "FraudEvent"; IF n <> 0 THEN RAISE EXCEPTION 'G2 % saw % rows after reset', tbl, n; END IF;
  -- G3: tenant A context against tenant B rows => invisible, unwritable
  PERFORM set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
  SELECT count(*) INTO n FROM "FraudEvent" WHERE "id" = '651b9622-9e94-5c67-9c1b-523641123c13'; IF n <> 0 THEN RAISE EXCEPTION 'G3 % B row visible to A', tbl; END IF;
  SELECT count(*) INTO n FROM "FraudEvent" WHERE "id" = '05d29fe0-287a-5ba3-8743-fcf8b756050c'; IF n <> 1 THEN RAISE EXCEPTION 'G3 % own row not visible', tbl; END IF;
  refused := false; BEGIN INSERT INTO "FraudEvent" ("id","tenantId","type","source","code") VALUES ('17985856-979a-52bd-b16e-af3472988b8f','0190f5a0-0000-7000-8000-00000000b0b0',(enum_range(NULL::"FraudEventType"))[1],'rls-gate','RLS_g3'); EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G3 % insert for B under A context was not refused', tbl; END IF;
  INSERT INTO "FraudEvent" ("id","tenantId","type","source","code") VALUES ('69210ec8-dcb3-5486-8c8f-f83cd4104fa7','0190f5a0-0000-7000-8000-00000000a0a0',(enum_range(NULL::"FraudEventType"))[1],'rls-gate','RLS_g3own');  -- own-tenant insert succeeds
  refused := false; BEGIN UPDATE "FraudEvent" SET "code" = 'x' WHERE "id" = '05d29fe0-287a-5ba3-8743-fcf8b756050c'; EXCEPTION WHEN insufficient_privilege THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'G3 % append-only table accepted an UPDATE', tbl; END IF;
  RAISE NOTICE 'RLS_GATES_OK %', tbl;
  -- malformed context fails loudly (never silently widens)
  refused := false; BEGIN PERFORM set_config('app.tenant_id', 'not-a-uuid', true); SELECT count(*) INTO n FROM "SpendLimit";
  EXCEPTION WHEN invalid_text_representation THEN refused := true; END;
  IF NOT refused THEN RAISE EXCEPTION 'malformed app.tenant_id did not raise'; END IF;
  RAISE NOTICE 'RLS_MALFORMED_CONTEXT_REFUSED_OK';
END $gates$;

-- plan shape: the context is an InitPlan (evaluated once) and the tenantId index stays usable
SELECT set_config('app.tenant_id', '0190f5a0-0000-7000-8000-00000000a0a0', true);
EXPLAIN (COSTS OFF) SELECT * FROM "SpendLimit" WHERE "deletedAt" IS NULL;
EXPLAIN (COSTS OFF) SELECT * FROM "SipTrunk" WHERE "id" = '78efb14b-e13d-555f-9b2b-09f664496126';
RESET ROLE;
-- invariants (pinned for the future drift / privilege checks)
SELECT 'login_roles_with_bypassrls=' || count(*) FROM pg_roles WHERE rolcanlogin AND (rolbypassrls OR rolsuper) AND rolname LIKE 'telvyn%' AND rolname <> 'telvyn';
SELECT 'using_true_policies=' || count(*) FROM pg_policies WHERE qual = 'true' OR with_check = 'true';
SELECT 'protected_tables_rls_forced=' || count(*) FROM pg_class WHERE relrowsecurity AND relforcerowsecurity AND relname IN ('SipTrunk','RoutingProfile','LcrPolicy','SpendLimit','VelocityLimit','DestinationRule','SpendReservation','FraudEvent');
SELECT 'policies=' || count(*) FROM pg_policies WHERE schemaname = 'public';
