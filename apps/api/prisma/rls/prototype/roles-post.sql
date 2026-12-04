-- ADR-0030 prototype: admin step AFTER `migrate` (always). No LOGIN role stays a member of
-- telvyn_rls_definer at runtime.
\set ON_ERROR_STOP 1
REVOKE telvyn_rls_definer FROM telvyn_migrator;
SELECT 'RLS_ROLES_POST_OK members=' || count(*) FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE g.rolname = 'telvyn_rls_definer';
