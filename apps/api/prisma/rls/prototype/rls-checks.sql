-- ADR-0030 prototype: RLS invariants (read-only, admin). ADDITIVE to the existing drift and
-- privilege checks, which are neither changed nor disabled. Fails (RAISE) on any violation and
-- prints RLS_CHECK_OK plus the policy checksum.
\set ON_ERROR_STOP 1
DO $$
DECLARE
  rls_tables constant text[] := ARRAY['SipTrunk','RoutingProfile','LcrPolicy','SpendLimit','VelocityLimit','DestinationRule','SpendReservation','FraudEvent'];
  n integer;
BEGIN
  IF current_setting('telvyn.e2e_instance', true) IS DISTINCT FROM 'telvyn-launch/ws-e' THEN
    RAISE EXCEPTION 'rls-checks.sql: not profile ws-e';
  END IF;

  -- RLS enabled on exactly the 8 step-1 tables (and nowhere else), owned by telvyn_migrator.
  SELECT count(*) INTO n FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
   WHERE s.nspname = 'public' AND c.relname = ANY (rls_tables) AND c.relrowsecurity AND pg_get_userbyid(c.relowner) = 'telvyn_migrator';
  IF n <> 8 THEN RAISE EXCEPTION 'RLS_CHECK: % of 8 tables have RLS enabled and the expected owner', n; END IF;
  SELECT count(*) INTO n FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
   WHERE c.relrowsecurity AND NOT (s.nspname = 'public' AND c.relname = ANY (rls_tables));
  IF n <> 0 THEN RAISE EXCEPTION 'RLS_CHECK: RLS enabled on % table(s) outside the approved scope', n; END IF;

  -- No runtime login role can bypass RLS or owns a protected table.
  SELECT count(*) INTO n FROM pg_roles WHERE rolname IN ('telvyn_app','telvyn_authn','telvyn_finance') AND (rolbypassrls OR rolsuper);
  IF n <> 0 THEN RAISE EXCEPTION 'RLS_CHECK: a runtime role has BYPASSRLS / SUPERUSER'; END IF;
  SELECT count(*) INTO n FROM pg_class c WHERE c.relname = ANY (rls_tables) AND pg_get_userbyid(c.relowner) IN ('telvyn_app','telvyn_authn','telvyn_finance');
  IF n <> 0 THEN RAISE EXCEPTION 'RLS_CHECK: a runtime role owns a protected table'; END IF;

  -- Every telvyn_app policy is keyed on the context helper; any USING(true) policy belongs to a NOLOGIN role.
  SELECT count(*) INTO n FROM pg_policies p
   WHERE p.schemaname = 'public' AND p.tablename = ANY (rls_tables) AND 'telvyn_app' = ANY (p.roles)
     AND NOT (coalesce(p.qual, '') || coalesce(p.with_check, '')) LIKE '%telvyn_rls.tenant_id()%';
  IF n <> 0 THEN RAISE EXCEPTION 'RLS_CHECK: % telvyn_app policy(ies) not keyed on telvyn_rls.tenant_id()', n; END IF;
  SELECT count(*) INTO n FROM pg_policy pol, unnest(pol.polroles) r(oid) JOIN pg_roles ro ON ro.oid = r.oid
   WHERE (pg_get_expr(pol.polqual, pol.polrelid) = 'true' OR pg_get_expr(pol.polwithcheck, pol.polrelid) = 'true')
     AND (ro.rolcanlogin OR r.oid = 0);
  IF n <> 0 THEN RAISE EXCEPTION 'RLS_CHECK: % USING(true) policy(ies) reachable by a LOGIN role or PUBLIC', n; END IF;
  SELECT count(*) INTO n FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY (rls_tables);
  IF n <> 33 THEN RAISE EXCEPTION 'RLS_CHECK: expected 33 policies, found %', n; END IF;
  SELECT count(*) INTO n FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY (rls_tables) AND 'telvyn_app' <> ALL (roles) AND 'telvyn_rls_definer' <> ALL (roles);
  IF n <> 0 THEN RAISE EXCEPTION 'RLS_CHECK: % policy(ies) for an unexpected role', n; END IF;

  -- The definer role is NOLOGIN, cannot bypass, and has no LOGIN member.
  SELECT count(*) INTO n FROM pg_roles WHERE rolname = 'telvyn_rls_definer' AND NOT rolcanlogin AND NOT rolbypassrls AND NOT rolsuper;
  IF n <> 1 THEN RAISE EXCEPTION 'RLS_CHECK: telvyn_rls_definer missing or not a restricted NOLOGIN role'; END IF;
  SELECT count(*) INTO n FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE g.rolname = 'telvyn_rls_definer';
  IF n <> 0 THEN RAISE EXCEPTION 'RLS_CHECK: telvyn_rls_definer has % member(s)', n; END IF;
  IF has_schema_privilege('telvyn_rls_definer', 'telvyn_rls', 'CREATE') OR has_schema_privilege('telvyn_rls_definer', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'RLS_CHECK: telvyn_rls_definer holds CREATE on a schema (ownership-transfer grant not revoked)';
  END IF;

  -- Definer functions: SECURITY DEFINER, owned by the NOLOGIN role, pinned search_path, no PUBLIC EXECUTE.
  SELECT count(*) INTO n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
   WHERE s.nspname = 'telvyn_rls' AND p.prosecdef
     AND pg_get_userbyid(p.proowner) = 'telvyn_rls_definer'
     AND p.proconfig @> ARRAY['search_path=pg_catalog, public']
     AND NOT has_function_privilege('public', p.oid, 'EXECUTE');
  IF n <> 4 THEN RAISE EXCEPTION 'RLS_CHECK: expected 4 hardened definer functions, found %', n; END IF;
  SELECT count(*) INTO n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
   WHERE s.nspname = 'telvyn_rls' AND p.prosecdef AND has_function_privilege('telvyn_authn', p.oid, 'EXECUTE');
  IF n <> 0 THEN RAISE EXCEPTION 'RLS_CHECK: telvyn_authn can execute a definer function'; END IF;
  SELECT count(*) INTO n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
   WHERE s.nspname = 'telvyn_rls' AND p.prosecdef AND has_function_privilege('telvyn_finance', p.oid, 'EXECUTE');
  IF n <> 0 THEN RAISE EXCEPTION 'RLS_CHECK: telvyn_finance can execute a definer function'; END IF;
  IF has_function_privilege('telvyn_app', 'telvyn_rls.is_platform_actor()', 'EXECUTE') THEN
    RAISE EXCEPTION 'RLS_CHECK: telvyn_app can call the internal is_platform_actor() helper directly';
  END IF;

  -- telvyn_authn / telvyn_finance have no privilege on the protected tables (compatibility: unaffected).
  SELECT count(*) INTO n FROM information_schema.role_table_grants
   WHERE table_schema = 'public' AND table_name = ANY (rls_tables) AND grantee IN ('telvyn_authn','telvyn_finance');
  IF n <> 0 THEN RAISE EXCEPTION 'RLS_CHECK: authn/finance hold % grant(s) on protected tables', n; END IF;
END $$;

SELECT 'RLS_CHECK_OK policy_md5=' || md5(string_agg(
         tablename || '|' || policyname || '|' || cmd || '|' || array_to_string(roles, ',') || '|' ||
         coalesce(qual, '') || '|' || coalesce(with_check, ''), E'\n' ORDER BY tablename, policyname))
  FROM pg_policies WHERE schemaname = 'public';
SELECT 'RLS_FUNCTIONS_md5=' || md5(string_agg(p.proname || '|' || pg_get_functiondef(p.oid), E'\n' ORDER BY p.proname))
  FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname = 'telvyn_rls';
