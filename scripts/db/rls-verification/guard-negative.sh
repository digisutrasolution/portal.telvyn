#!/usr/bin/env bash
# Step 13 RLS verification lane — EXECUTABLE negative tests for PR #74 review findings
# M-1 (cluster dedication of the cluster-wide role / membership changes) and L-1 (no
# passwordless login, no escalation from a restricted login). VERIFICATION ONLY.
#
# Runs ONLY on a GitHub Actions runner (job `guard-negative` of
# .github/workflows/rls-verification.yml). It starts its OWN throwaway Docker PostgreSQL 18
# clusters (same image as the lane's service), published on 127.0.0.1:55441..55444 of the
# runner (boot: 55445), and talks to nothing else: never a protected port, never a developer machine, never
# the lane's own service. Nothing here is a migration or touches any long-lived database.
#
# Clusters (all disposable, removed by `cleanup`):
#   good     dedicated PGDATA, scram-sha-256 for local AND host (initdb), sole database.
#            Negative cases G1-G4, then the POSITIVE control, then the migrator and L-1 probes.
#   pgdata   image-default PGDATA (/var/lib/postgresql/18/docker) and image-default pg_hba —
#            the shape of a Launch Control / local cluster. Case P (+ residual R, L-1 TCP).
#   extradb  dedicated PGDATA but a second database exists. Case X.
#   port     dedicated PGDATA, server port 5439 (not the designated instance). Case N, then
#            case W (marker set by hand: every later script refuses on its own port check),
#            then case I's forged-marker probes, then case B (server-identity guard (d) of the
#            shared scripts/db/ci-bootstrap-roles.sql).
#   boot     dedicated PGDATA, scram, sole database, NEVER bootstrapped by `prime`: case I
#            (S13 bootstrap identity) - the server-identity declaration of BOTH role bootstraps
#            (ci-bootstrap-roles.sql, trust-roles-bootstrap.sql) refused before any role exists,
#            then the positive controls, then non-administrator attempts.
#
# Every refusal case: snapshot (roles + attributes, memberships, databases, database-level
# settings incl. the marker, and the schemas / relations / ACLs / policies / functions / row
# counts of telvyn_rls_verify AND of the database the probe connects to, when that is another
# one - review L2) before and after, assert non-zero psql exit, the expected ABORT text, and
# identical snapshots. Any unexpected success fails the job.
#
# Usage: bash scripts/db/rls-verification/guard-negative.sh <command> [args]
set -euo pipefail

if [ "${GITHUB_ACTIONS:-}" != "true" ] || [ -z "${RUNNER_TEMP:-}" ]; then
  echo "guard-negative: refusing - GitHub Actions runner only (throwaway Docker clusters)."
  exit 1
fi

IMAGE="${GN_IMAGE:-postgres:18-alpine}"
DEDICATED=/var/lib/postgresql/telvyn-ci-rls-ephemeral
ADMIN_PW=telvyn_dev # public dev credential of the throwaway clusters (same as the lane service)
DB=telvyn_rls_verify
SQL=scripts/db/rls-verification
STATE="$RUNNER_TEMP/gn"
EV="${GN_EVIDENCE_DIR:-guard-negative-evidence}"
RESULTS="$EV/results.tsv"
mkdir -p "$STATE" "$EV"
export PGCONNECT_TIMEOUT=10

host_port() {
  case "$1" in
    good) echo 55441 ;; pgdata) echo 55442 ;; extradb) echo 55443 ;; port) echo 55444 ;; boot) echo 55445 ;;
    *) echo "guard-negative: unknown cluster '$1'" >&2; exit 2 ;;
  esac
}
container_port() { if [ "$1" = port ]; then echo 5439; else echo 5432; fi; }
assert_port_safe() {
  case "$1" in
    5432|5433|5434|6379|6380|6381) echo "guard-negative: refusing protected port $1"; exit 1 ;;
    5544[1-5]) ;;
    *) echo "guard-negative: refusing unexpected port $1"; exit 1 ;;
  esac
}

admin_url() { local p; p=$(host_port "$1"); assert_port_safe "$p"; echo "postgresql://telvyn:${ADMIN_PW}@127.0.0.1:${p}/${2:-$DB}"; }
get_pw() { grep "^$2=" "$STATE/$1.pw" | tail -1 | cut -d= -f2; }
role_url() { local p; p=$(host_port "$1"); assert_port_safe "$p"; echo "postgresql://$2:$(get_pw "$1" "$2")@127.0.0.1:${p}/${3:-$DB}"; }
login_url() { if [ "$2" = admin ]; then admin_url "$1" "$3"; else role_url "$1" "$2" "$3"; fi; }
apsql() { local c=$1; shift; psql "$(admin_url "$c")" -X -v ON_ERROR_STOP=1 -q "$@"; }

set_pw() {
  local c=$1 r=$2 p
  p=$(openssl rand -hex 24)
  echo "::add-mask::$p"
  apsql "$c" -c "ALTER ROLE $r PASSWORD '$p'" > /dev/null
  echo "$r=$p" >> "$STATE/$c.pw"
  chmod 600 "$STATE/$c.pw"
}

# Setup command: output to a log; shown only on failure.
setup() {
  local label=$1; shift
  if ! "$@" >> "$EV/setup.log" 2>&1; then
    echo "SETUP FAILED: $label"; tail -n 60 "$EV/setup.log"; exit 1
  fi
  echo "SETUP ok: $label"
}

record() { printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$@" >> "$RESULTS"; }

write_snapshot_sql() {
  cat > "$STATE/snap-cluster.sql" <<'SQL'
SELECT concat_ws('|', 'role', rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin,
                 rolreplication, rolbypassrls, rolconnlimit, coalesce(rolvaliduntil::text, '-'),
                 (rolpassword IS NOT NULL))
  FROM pg_authid ORDER BY rolname;
SELECT concat_ws('|', 'member', g.rolname, m.rolname, gr.rolname, a.admin_option, a.inherit_option, a.set_option)
  FROM pg_auth_members a JOIN pg_roles g ON g.oid = a.roleid JOIN pg_roles m ON m.oid = a.member
  JOIN pg_roles gr ON gr.oid = a.grantor ORDER BY 1;
SELECT concat_ws('|', 'db', datname, pg_get_userbyid(datdba), datallowconn, datconnlimit, coalesce(datacl::text, '-'))
  FROM pg_database ORDER BY datname;
SELECT concat_ws('|', 'dbset', coalesce(d.datname, '*'), coalesce(r.rolname, '*'), array_to_string(s.setconfig, ','))
  FROM pg_db_role_setting s LEFT JOIN pg_database d ON d.oid = s.setdatabase
  LEFT JOIN pg_roles r ON r.oid = s.setrole ORDER BY 1;
SQL
  cat > "$STATE/snap-db.sql" <<'SQL'
SELECT concat_ws('|', 'nsp', nspname, pg_get_userbyid(nspowner), coalesce(nspacl::text, '-'))
  FROM pg_namespace WHERE nspname NOT LIKE 'pg\_%' AND nspname <> 'information_schema' ORDER BY 1;
SELECT concat_ws('|', 'rel', n.nspname || '.' || c.relname, c.relkind, pg_get_userbyid(c.relowner),
                 c.relrowsecurity, c.relforcerowsecurity, coalesce(c.relacl::text, '-'))
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') ORDER BY 1;
SELECT concat_ws('|', 'colacl', c.oid::regclass::text, a.attname, a.attacl::text)
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE a.attacl IS NOT NULL AND n.nspname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1;
SELECT concat_ws('|', 'pol', schemaname || '.' || tablename, policyname, cmd, array_to_string(roles, ','),
                 coalesce(qual, '-'), coalesce(with_check, '-'))
  FROM pg_policies ORDER BY 1;
SELECT concat_ws('|', 'fn', n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
                 pg_get_userbyid(p.proowner), p.prosecdef, coalesce(p.proacl::text, '-'))
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1;
SELECT concat_ws('|', 'defacl', pg_get_userbyid(defaclrole), defaclnamespace::regnamespace::text, defaclobjtype, defaclacl::text)
  FROM pg_default_acl ORDER BY 1;
SELECT concat_ws('|', 'rows', n.nspname || '.' || c.relname,
                 (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text)
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') ORDER BY 1;
SQL
}
write_snapshot_sql

snap_cluster() { psql "$(admin_url "$1")" -X -At -v ON_ERROR_STOP=1 -f "$STATE/snap-cluster.sql"; }
snap_db() { psql "$(admin_url "$1" "$2")" -X -At -v ON_ERROR_STOP=1 -f "$STATE/snap-db.sql"; }
# snap CLUSTER FILE [CONNECTED_DB]: cluster-wide state, telvyn_rls_verify, and (review L2) the
# database the probe connected to when it is another one (e.g. postgres in G1).
snap() {
  {
    snap_cluster "$1"
    snap_db "$1" "$DB"
    if [ -n "${3:-}" ] && [ "$3" != "$DB" ]; then echo "== database $3"; snap_db "$1" "$3"; fi
  } > "$2"
}

# refuse GROUP ID CLUSTER LOGIN DBNAME EXPECTED_SUBSTRING -- psql args (-f script | -c sql ...)
# Asserts: non-zero exit, the expected refusal text, identical before/after state.
refuse() {
  local group=$1 id=$2 c=$3 login=$4 db=$5 expect=$6; shift 7
  local url rc probe="$*"
  url=$(login_url "$c" "$login" "$db")
  snap "$c" "$EV/$id.before" "$db"
  set +e
  psql "$url" -X -v ON_ERROR_STOP=1 "$@" > "$EV/$id.out" 2>&1
  rc=$?
  set -e
  snap "$c" "$EV/$id.after" "$db"
  if [ "$rc" -eq 0 ]; then
    record "$group" "$id" "$c" "$login" "$probe" "$expect" "$rc" "FAIL(unexpected success)"
    echo "FAIL $id: UNEXPECTED SUCCESS"; cat "$EV/$id.out"; exit 1
  fi
  if ! grep -qF -- "$expect" "$EV/$id.out"; then
    record "$group" "$id" "$c" "$login" "$probe" "$expect" "$rc" "FAIL(other error)"
    echo "FAIL $id: refused for an unexpected reason (wanted: $expect)"; cat "$EV/$id.out"; exit 1
  fi
  if ! diff -u "$EV/$id.before" "$EV/$id.after" > "$EV/$id.diff"; then
    record "$group" "$id" "$c" "$login" "$probe" "$expect" "$rc" "FAIL(state changed)"
    echo "FAIL $id: state changed"; cat "$EV/$id.diff"; exit 1
  fi
  rm -f "$EV/$id.diff"
  record "$group" "$id" "$c" "$login" "$probe" "$expect" "$rc" "PASS"
  echo "PASS $id [$c as $login on $db] exit=$rc: $(grep -m1 -F -- "$expect" "$EV/$id.out" | sed 's/^.*\(ERROR\|FATAL\|error\)/\1/')"
}

# succeed GROUP ID CLUSTER LOGIN DBNAME TOKEN MODE -- psql args. MODE: changed | unchanged | cluster-unchanged
succeed() {
  local group=$1 id=$2 c=$3 login=$4 db=$5 token=$6 mode=$7; shift 8
  local url rc probe="$*"
  url=$(login_url "$c" "$login" "$db")
  snap "$c" "$EV/$id.before" "$db"; snap_cluster "$c" > "$EV/$id.cluster.before"
  set +e
  psql "$url" -X -v ON_ERROR_STOP=1 "$@" > "$EV/$id.out" 2>&1
  rc=$?
  set -e
  snap "$c" "$EV/$id.after" "$db"; snap_cluster "$c" > "$EV/$id.cluster.after"
  local why=""
  [ "$rc" -eq 0 ] || why="exit $rc"
  [ -n "$why" ] || grep -qF -- "$token" "$EV/$id.out" || why="token $token missing"
  if [ -z "$why" ]; then
    case "$mode" in
      changed) diff -q "$EV/$id.before" "$EV/$id.after" > /dev/null && why="state did not change" ;;
      unchanged) diff -u "$EV/$id.before" "$EV/$id.after" || why="state changed" ;;
      cluster-unchanged)
        diff -u "$EV/$id.cluster.before" "$EV/$id.cluster.after" || why="cluster-wide state changed"
        diff -q "$EV/$id.before" "$EV/$id.after" > /dev/null && why="database state did not change" ;;
    esac
  fi
  if [ -n "$why" ]; then
    record "$group" "$id" "$c" "$login" "$probe" "$token" "$rc" "FAIL($why)"
    echo "FAIL $id: $why"; cat "$EV/$id.out"; exit 1
  fi
  record "$group" "$id" "$c" "$login" "$probe" "$token ($mode)" "$rc" "PASS"
  echo "PASS $id [$c as $login] exit=0: $(grep -m1 -F -- "$token" "$EV/$id.out")"
}

# Connection precondition for TCP login probes (GOV-AUTH-001): the server must see this runner's
# connections from a non-loopback address, and no trust rule may match a non-loopback client.
# Otherwise no login is attempted.
assert_tcp_not_trusted() {
  local c=$1 bad
  bad=$(apsql "$c" -At -c "
    SELECT (inet_client_addr() IS NULL OR host(inet_client_addr()) IN ('127.0.0.1', '::1'))::int
         + (SELECT count(*) FROM pg_hba_file_rules
             WHERE auth_method = 'trust' AND type <> 'local'
               AND NOT (address IN ('127.0.0.1', '::1') AND netmask IN ('255.255.255.255', 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')))
         + (SELECT count(*) FROM pg_hba_file_rules WHERE error IS NOT NULL)")
  if [ "$bad" != "0" ]; then
    record L-1 "$c-tcp-precondition" "$c" admin "hba/client-address" "no trust path for runner TCP" "-" "NOT ATTEMPTED"
    echo "TCP login probes NOT ATTEMPTED on $c: a trust rule could match the runner's connection"; exit 1
  fi
  echo "precondition ok on $c: runner TCP connections arrive from $(apsql "$c" -At -c 'SELECT inet_client_addr()'), no trust rule matches them"
}

# login_refused GROUP ID CLUSTER ROLE MODE EXPECTED
login_refused() {
  local group=$1 id=$2 c=$3 role=$4 mode=$5 expect=$6 rc hp
  hp=$(host_port "$c"); assert_port_safe "$hp"
  snap "$c" "$EV/$id.before"
  set +e
  case "$mode" in
    tcp-nopw)
      env -u PGPASSWORD PGPASSFILE=/dev/null psql -X -w "host=127.0.0.1 port=$hp dbname=$DB user=$role" -c 'SELECT 1' > "$EV/$id.out" 2>&1 ;;
    tcp-wrongpw)
      env -u PGPASSWORD PGPASSFILE=/dev/null psql -X -w "host=127.0.0.1 port=$hp dbname=$DB user=$role password=$(openssl rand -hex 16)" -c 'SELECT 1' > "$EV/$id.out" 2>&1 ;;
    tcp-apppw)
      env -u PGPASSWORD PGPASSFILE=/dev/null psql -X -w "host=127.0.0.1 port=$hp dbname=$DB user=$role password=$(get_pw "$c" telvyn_app)" -c 'SELECT 1' > "$EV/$id.out" 2>&1 ;;
    sock-nopw)
      docker exec "gn-$c" env -u PGPASSWORD PGPASSFILE=/dev/null psql -X -w -U "$role" -d "$DB" -c 'SELECT 1' > "$EV/$id.out" 2>&1 ;;
    loop-nopw)
      docker exec "gn-$c" env -u PGPASSWORD PGPASSFILE=/dev/null psql -X -w -h 127.0.0.1 -U "$role" -d "$DB" -c 'SELECT 1' > "$EV/$id.out" 2>&1 ;;
    *) echo "unknown mode $mode"; exit 2 ;;
  esac
  rc=$?
  set -e
  snap "$c" "$EV/$id.after"
  if [ "$rc" -eq 0 ]; then
    record "$group" "$id" "$c" "$role" "$mode" "$expect" "$rc" "FAIL(login succeeded)"
    echo "FAIL $id: LOGIN SUCCEEDED for $role ($mode)"; exit 1
  fi
  if ! grep -qF -- "$expect" "$EV/$id.out"; then
    record "$group" "$id" "$c" "$role" "$mode" "$expect" "$rc" "FAIL(other error)"
    echo "FAIL $id: unexpected error (wanted: $expect)"; cat "$EV/$id.out"; exit 1
  fi
  if ! diff -u "$EV/$id.before" "$EV/$id.after" > /dev/null; then
    record "$group" "$id" "$c" "$role" "$mode" "$expect" "$rc" "FAIL(state changed)"; exit 1
  fi
  record "$group" "$id" "$c" "$role" "$mode" "$expect" "$rc" "PASS"
  echo "PASS $id [$c $role $mode] exit=$rc: $(grep -m1 -F -- "$expect" "$EV/$id.out" | sed 's/^.*\(fe_sendauth\|FATAL\)/\1/')"
}

login_roles() { apsql "$1" -At -c "SELECT rolname FROM pg_roles WHERE rolcanlogin ORDER BY rolname"; }
# Review L3: a failed or empty role query must not let a login loop pass with zero cases.
EXPECTED_LOGIN_ROLES=6
require_roles() {
  if [ "${#roles[@]}" -ne "$EXPECTED_LOGIN_ROLES" ]; then
    echo "FAIL: expected $EXPECTED_LOGIN_ROLES LOGIN roles on $1, got ${#roles[@]} (${roles[*]:-none})"; exit 1
  fi
}

# --- setup helpers (admin, throwaway clusters; simulate an otherwise-valid state) ---------
admin_set_marker() { apsql "$1" -c "ALTER DATABASE $DB SET telvyn.e2e_instance = '$2'"; }
admin_create_rls_roles() {
  apsql "$1" -c "CREATE ROLE telvyn_schema_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT" \
             -c "CREATE ROLE telvyn_rls_definer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT" \
             -c "CREATE ROLE telvyn_fixture LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT" \
             -c "GRANT CONNECT ON DATABASE $DB TO telvyn_fixture" \
             -c "GRANT USAGE ON SCHEMA public TO telvyn_schema_owner, telvyn_rls_definer, telvyn_fixture"
}
admin_close_window() {
  apsql "$1" -c "REVOKE telvyn_schema_owner FROM telvyn_migrator" \
             -c "REVOKE telvyn_rls_definer FROM telvyn_migrator" \
             -c "REVOKE CREATE ON DATABASE $DB FROM telvyn_schema_owner" \
             -c "REVOKE CREATE ON SCHEMA public FROM telvyn_schema_owner"
}
admin_open_window() {
  apsql "$1" -c "GRANT CREATE ON DATABASE $DB TO telvyn_schema_owner" \
             -c "GRANT CREATE ON SCHEMA public TO telvyn_schema_owner" \
             -c "GRANT telvyn_schema_owner TO telvyn_migrator WITH ADMIN FALSE, INHERIT FALSE, SET TRUE" \
             -c "GRANT telvyn_rls_definer TO telvyn_migrator WITH ADMIN FALSE, INHERIT FALSE, SET TRUE"
}

ABORT_DB='ABORT: not the marked ci-rls verification database; refusing'
CHECK_DB='CI_RLS_CHECK: not the marked ci-rls verification database'
ABORT_DIR='ABORT: not the dedicated ephemeral ci-rls cluster (data_directory); refusing'
MARK_DIR='ci-rls marker: not the dedicated ephemeral ci-rls cluster (data_directory); refusing'
CHECK_DIR='CI_RLS_CHECK: not the dedicated ephemeral ci-rls cluster (data_directory)'
ABORT_XDB='ABORT: the cluster holds another database (a dedicated ephemeral cluster is required); refusing'
MARK_XDB='ci-rls marker: the cluster holds another database (a dedicated ephemeral cluster is required); refusing'
CHECK_XDB='CI_RLS_CHECK: the cluster holds another database (a dedicated ephemeral cluster is required)'
ABORT_WINDOW='ABORT: the deployment window is not open as SET-only'
ABORT_PORT='ABORT: not the designated ci-rls server port; refusing'
CHECK_PORT='CI_RLS_CHECK: not the designated ci-rls server port'
BOOT_FOREIGN='ABORT: the cluster holds a non-Telvyn database (gn_foreign_project); refusing CI bootstrap on a shared cluster.'
BOOT=scripts/db/ci-bootstrap-roles.sql
BOOT_TR=scripts/db/trust-roles-bootstrap.sql
ID_P='ABORT: bootstrap identity:'
CLUSTERS='good pgdata extradb port boot'

# S13 bootstrap identity: run BOTH role bootstraps with the same server-identity declaration and
# assert each refuses (text, non-zero exit, identical state).
# Args: GROUP ID CLUSTER LOGIN DECLARED_DB EXPECTED -- declaration args
id_both() {
  local g=$1 id=$2 c=$3 login=$4 dbdecl=$5 expect=$6; shift 7
  refuse "$g" "$id-cb" "$c" "$login" "$DB" "$expect" -- -v ci_ephemeral=1 -v "db_name=$dbdecl" "$@" -f "$BOOT"
  refuse "$g" "$id-tr" "$c" "$login" "$DB" "$expect" -- -v confirm_target=1 -v "db_name=$dbdecl" "$@" -f "$BOOT_TR"
}
set_identity() { apsql "$1" -c "ALTER DATABASE ${3:-$DB} SET telvyn.env_identity = '$2'"; }
sysid() { apsql "$1" -At -c "SELECT system_identifier FROM pg_control_system()"; }

# Six scripts that require the marker, each with the refusal text expected when the marker /
# database identity is wrong. Args: GROUP PREFIX CLUSTER DBNAME
marker_scripts_refuse() {
  local g=$1 p=$2 c=$3 db=$4
  refuse "$g" "$p-roles"       "$c" admin           "$db" "$ABORT_DB" -- -f "$SQL/ci-rls-roles.sql"
  refuse "$g" "$p-window-pre"  "$c" admin           "$db" "$ABORT_DB" -- -f "$SQL/ci-rls-window-pre.sql"
  refuse "$g" "$p-window-post" "$c" admin           "$db" "$ABORT_DB" -- -f "$SQL/ci-rls-window-post.sql"
  refuse "$g" "$p-fixtures"    "$c" admin           "$db" "$ABORT_DB" -- -1 -f "$SQL/ci-rls-fixtures.sql"
  refuse "$g" "$p-checks"      "$c" admin           "$db" "$CHECK_DB" -- -f "$SQL/ci-rls-checks.sql"
  refuse "$g" "$p-apply"       "$c" telvyn_migrator "$db" "$ABORT_DB" -- -1 -f "$SQL/ci-rls-apply.sql"
}

cmd=${1:-}
shift || true
case "$cmd" in
  start)
    for c in $CLUSTERS; do
      hp=$(host_port "$c"); assert_port_safe "$hp"
      args=(-d --name "gn-$c" -e POSTGRES_USER=telvyn -e "POSTGRES_PASSWORD=$ADMIN_PW" -e "POSTGRES_DB=$DB"
            -p "127.0.0.1:$hp:$(container_port "$c")")
      if [ "$c" != pgdata ]; then
        args+=(-e "PGDATA=$DEDICATED" -e "POSTGRES_INITDB_ARGS=--auth-local=scram-sha-256 --auth-host=scram-sha-256")
      fi
      if [ "$c" = port ]; then args+=(-e PGPORT=5439); fi
      docker run "${args[@]}" "$IMAGE" > /dev/null
    done
    for c in $CLUSTERS; do
      ok=0
      for _ in $(seq 1 60); do
        if psql "$(admin_url "$c")" -X -Atqc 'SELECT 1' > /dev/null 2>&1; then ok=1; break; fi
        sleep 2
      done
      if [ "$ok" != 1 ]; then docker logs "gn-$c" | tail -n 40; echo "cluster $c did not start"; exit 1; fi
      echo "$c: $(apsql "$c" -At -c "SELECT 'PostgreSQL ' || current_setting('server_version') || ', data_directory=' || current_setting('data_directory') || ', port=' || current_setting('port') || ', databases=' || (SELECT string_agg(datname, ',' ORDER BY datname) FROM pg_database)")"
      dir=$(apsql "$c" -At -c "SELECT current_setting('data_directory')")
      if { [ "$c" = pgdata ] && [ "$dir" = "$DEDICATED" ]; } || { [ "$c" != pgdata ] && [ "$dir" != "$DEDICATED" ]; }; then
        echo "cluster $c has an unexpected data_directory: $dir"; exit 1
      fi
    done
    printf 'group\tid\tcluster\tlogin\tprobe\texpected\texit\tresult\n' > "$RESULTS"
    ;;

  prime)
    # SETUP, not a test: the restricted role model and the 54 migrations exactly as the
    # rls-gates job runs them (bootstrap roles, ledger window, migrate as telvyn_migrator).
    c=$1; depth=${2:-full}
    A=$(admin_url "$c")
    if [ "$c" = boot ]; then echo "prime: the boot cluster is never primed (case I)"; exit 2; fi
    # S13 bootstrap identity: designate the database, then declare it to both bootstraps.
    setup "$c: server-identity marker" set_identity "$c" "ci/gn-$c"
    ID=(-v "env_identity=ci/gn-$c" -v "server_port=$(container_port "$c")")
    setup "$c: ci-bootstrap-roles" psql "$A" -X -v ON_ERROR_STOP=1 -v ci_ephemeral=1 -v db_name=$DB "${ID[@]}" -f scripts/db/ci-bootstrap-roles.sql
    setup "$c: trust-roles-bootstrap" psql "$A" -X -v ON_ERROR_STOP=1 -v confirm_target=1 -v db_name=$DB "${ID[@]}" -f scripts/db/trust-roles-bootstrap.sql
    : > "$STATE/$c.pw"
    for r in telvyn_migrator telvyn_app telvyn_authn telvyn_finance; do set_pw "$c" "$r"; done
    if [ "$depth" != light ]; then
      setup "$c: ledger window pre" psql "$A" -X -v ON_ERROR_STOP=1 -v db_name=$DB -v allow_ci=1 -f scripts/db/ledger-migration-pre.sql
      setup "$c: prisma migrate deploy (telvyn_migrator)" env DATABASE_URL="$(role_url "$c" telvyn_migrator)" pnpm --filter @telvyn/api exec prisma migrate deploy
      if [ "$depth" = seed ]; then
        setup "$c: prisma db seed (telvyn_migrator)" env DATABASE_URL="$(role_url "$c" telvyn_migrator)" pnpm --filter @telvyn/api exec prisma db seed
      fi
      setup "$c: ledger window post" psql "$A" -X -v ON_ERROR_STOP=1 -v db_name=$DB -v allow_ci=1 -f scripts/db/ledger-migration-post.sql
      setup "$c: runtime grants" psql "$A" -X -v ON_ERROR_STOP=1 -v ci_ephemeral=1 -v db_name=$DB -f scripts/db/ci-bootstrap-grants.sql
      echo "$c: $(apsql "$c" -At -c 'SELECT count(*) FROM public."_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL') migrations applied"
    fi
    ;;

  case-wrong-db)
    # G1: the right cluster, the WRONG database (postgres), even carrying a forged ci-rls marker.
    apsql good -c "ALTER DATABASE postgres SET telvyn.e2e_instance = 'telvyn-e2e/ci-rls'"
    echo "SETUP: forged marker telvyn-e2e/ci-rls on database postgres"
    refuse M-1/G1 G1-mark good admin postgres 'ci-rls marker: connected database is not telvyn_rls_verify; refusing' -- -v ci_rls=1 -f "$SQL/ci-rls-mark-instance.sql"
    marker_scripts_refuse M-1/G1 G1 good postgres
    apsql good -c "ALTER DATABASE postgres RESET telvyn.e2e_instance"
    ;;

  case-marker-missing)
    # G2: the right cluster and database, no ci-rls marker.
    marker_scripts_refuse M-1/G2 G2 good "$DB"
    ;;

  case-marker-wrong)
    # G3: the right cluster and database, marker of another profile.
    admin_set_marker good 'telvyn-e2e/ci-ephemeral'
    echo "SETUP: marker telvyn-e2e/ci-ephemeral on $DB"
    marker_scripts_refuse M-1/G3 G3 good "$DB"
    apsql good -c "ALTER DATABASE $DB RESET telvyn.e2e_instance"
    ;;

  case-mark-flag)
    # G4: mark-instance without the explicit lane flag (missing / 0 / not 1).
    refuse M-1/G4 G4-mark-noflag good admin "$DB" 'ci-rls marker: requires -v ci_rls=1' -- -f "$SQL/ci-rls-mark-instance.sql"
    refuse M-1/G4 G4-mark-flag0  good admin "$DB" 'ci-rls marker: requires -v ci_rls=1' -- -v ci_rls=0 -f "$SQL/ci-rls-mark-instance.sql"
    refuse M-1/G4 G4-mark-flagx  good admin "$DB" 'ci-rls marker: requires -v ci_rls=1' -- -v ci_rls=yes -f "$SQL/ci-rls-mark-instance.sql"
    ;;

  case-pgdata)
    # P: right database name, right marker (set by hand), but NOT the dedicated data directory.
    # State is primed so every refused script WOULD have changed something.
    refuse M-1/P P-mark pgdata admin "$DB" "$MARK_DIR" -- -v ci_rls=1 -f "$SQL/ci-rls-mark-instance.sql"
    admin_set_marker pgdata 'telvyn-e2e/ci-rls'; echo "SETUP: marker set by hand (mark-instance refused)"
    refuse M-1/P P-roles pgdata admin "$DB" "$ABORT_DIR" -- -f "$SQL/ci-rls-roles.sql"
    admin_create_rls_roles pgdata; echo "SETUP: RLS roles created by hand (roles script refused)"
    refuse M-1/P P-window-pre pgdata admin "$DB" "$ABORT_DIR" -- -f "$SQL/ci-rls-window-pre.sql"
    # The migrator cannot read data_directory; with the window refused it cannot proceed.
    refuse M-1/P P-apply-window-closed pgdata telvyn_migrator "$DB" "$ABORT_WINDOW" -- -1 -f "$SQL/ci-rls-apply.sql"
    admin_open_window pgdata; echo "SETUP: window memberships granted by hand (window-pre refused)"
    refuse M-1/P P-window-post pgdata admin "$DB" "$ABORT_DIR" -- -f "$SQL/ci-rls-window-post.sql"
    refuse M-1/P P-fixtures pgdata admin "$DB" "$ABORT_DIR" -- -1 -f "$SQL/ci-rls-fixtures.sql"
    refuse M-1/P P-checks pgdata admin "$DB" "$CHECK_DIR" -- -f "$SQL/ci-rls-checks.sql"
    ;;

  case-residual)
    # R: documented residual of the migrator-run apply (it cannot read data_directory). With the
    # window forced open BY HAND on a non-dedicated cluster (bypassing window-pre), the apply runs —
    # and changes only objects inside that one database: roles, memberships, databases and
    # database settings (cluster-wide state) are byte-identical before and after.
    succeed M-1/R R-apply-forced-window pgdata telvyn_migrator "$DB" CI_RLS_APPLY_OK cluster-unchanged -- -1 -f "$SQL/ci-rls-apply.sql"
    ;;

  case-extradb)
    # X: dedicated data directory, marker set, but another database exists in the cluster.
    apsql extradb -c "CREATE DATABASE telvyn_gn_other"; echo "SETUP: extra database telvyn_gn_other"
    refuse M-1/X X-mark extradb admin "$DB" "$MARK_XDB" -- -v ci_rls=1 -f "$SQL/ci-rls-mark-instance.sql"
    admin_set_marker extradb 'telvyn-e2e/ci-rls'; echo "SETUP: marker set by hand"
    refuse M-1/X X-roles extradb admin "$DB" "$ABORT_XDB" -- -f "$SQL/ci-rls-roles.sql"
    admin_create_rls_roles extradb; echo "SETUP: RLS roles created by hand"
    refuse M-1/X X-window-pre extradb admin "$DB" "$ABORT_XDB" -- -f "$SQL/ci-rls-window-pre.sql"
    admin_open_window extradb; echo "SETUP: window memberships granted by hand"
    # The apply's own cluster guard fires even with the window open.
    refuse M-1/X X-apply-window-open extradb telvyn_migrator "$DB" "$ABORT_XDB" -- -1 -f "$SQL/ci-rls-apply.sql"
    refuse M-1/X X-window-post extradb admin "$DB" "$ABORT_XDB" -- -f "$SQL/ci-rls-window-post.sql"
    refuse M-1/X X-fixtures extradb admin "$DB" "$ABORT_XDB" -- -1 -f "$SQL/ci-rls-fixtures.sql"
    refuse M-1/X X-checks extradb admin "$DB" "$CHECK_XDB" -- -f "$SQL/ci-rls-checks.sql"
    ;;

  case-not-designated)
    # N: dedicated data directory, sole database, but the server is not the designated instance
    # (port 5439 inside its container, not the lane service's 5432). mark-instance refuses, so
    # the instance is never marked and every downstream script refuses on the missing marker.
    refuse M-1/N N-mark port admin "$DB" 'ci-rls marker: unexpected server port; refusing' -- -v ci_rls=1 -f "$SQL/ci-rls-mark-instance.sql"
    marker_scripts_refuse M-1/N N port "$DB"
    ;;

  case-wrong-port)
    # W (PR #74 follow-up): dedicated data directory, sole database, the ci-rls marker set BY
    # HAND (mark-instance refused it in case N), but server port 5439. Every later script now
    # refuses on its own port check - not on a missing marker. The window is opened by hand so
    # the apply's port check is what refuses; it is closed and the marker reset afterwards.
    admin_set_marker port 'telvyn-e2e/ci-rls'; echo "SETUP: marker telvyn-e2e/ci-rls set by hand on the port-5439 cluster"
    refuse M-1/W W-roles port admin "$DB" "$ABORT_PORT" -- -f "$SQL/ci-rls-roles.sql"
    admin_create_rls_roles port; echo "SETUP: RLS roles created by hand (roles script refused)"
    refuse M-1/W W-window-pre port admin "$DB" "$ABORT_PORT" -- -f "$SQL/ci-rls-window-pre.sql"
    admin_open_window port; echo "SETUP: window memberships granted by hand (window-pre refused)"
    refuse M-1/W W-apply-window-open port telvyn_migrator "$DB" "$ABORT_PORT" -- -1 -f "$SQL/ci-rls-apply.sql"
    refuse M-1/W W-window-post port admin "$DB" "$ABORT_PORT" -- -f "$SQL/ci-rls-window-post.sql"
    refuse M-1/W W-fixtures port admin "$DB" "$ABORT_PORT" -- -1 -f "$SQL/ci-rls-fixtures.sql"
    refuse M-1/W W-checks port admin "$DB" "$CHECK_PORT" -- -f "$SQL/ci-rls-checks.sql"
    admin_close_window port
    apsql port -c "ALTER DATABASE $DB RESET telvyn.e2e_instance"
    echo "SETUP: window closed and marker reset by hand"
    ;;

  case-bootstrap-server)
    # B (PR #74 follow-up): server-identity guard (d) of the SHARED scripts/db/ci-bootstrap-roles.sql
    # (also run by ci.yml, web-acceptance.yml, ws-env.ps1 and the local verification runbooks).
    # Positive: a cluster holding only telvyn* databases (the shape of verify-clean with its
    # scratch databases) is accepted. Negative: once a non-Telvyn database exists, the script
    # refuses - on a fresh database and on a re-run - before any role, grant or ACL change.
    apsql port -c "CREATE DATABASE telvyn_gn_scratch"; echo "SETUP: database telvyn_gn_scratch"
    set_identity port ci/gn-scratch telvyn_gn_scratch; echo "SETUP: server-identity marker ci/gn-scratch on telvyn_gn_scratch"
    succeed BOOT/B B-telvyn-only-cluster port admin telvyn_gn_scratch GRANT changed -- -v ci_ephemeral=1 -v db_name=telvyn_gn_scratch \
      -v env_identity=ci/gn-scratch -v server_port=5439 -v other_dbs=telvyn_rls_verify -f "$BOOT"
    apsql port -c "CREATE DATABASE gn_foreign_project" -c "CREATE DATABASE telvyn_gn_scratch2"
    echo "SETUP: non-Telvyn database gn_foreign_project + fresh database telvyn_gn_scratch2"
    refuse BOOT/B B-foreign-db-fresh port admin telvyn_gn_scratch2 "$BOOT_FOREIGN" -- -v ci_ephemeral=1 -v db_name=telvyn_gn_scratch2 -f "$BOOT"
    refuse BOOT/B B-foreign-db-rerun port admin telvyn_gn_scratch "$BOOT_FOREIGN" -- -v ci_ephemeral=1 -v db_name=telvyn_gn_scratch -f "$BOOT"
    ;;

  case-bootstrap-identity)
    # I (S13 bootstrap identity): the server-identity declaration of BOTH role bootstraps.
    # On the never-bootstrapped `boot` cluster every refusal happens while NO telvyn role exists,
    # so a refused run that got past the guard would have created roles (the snapshot would differ).
    G=BOOT/I
    BOOT_PORT=$(container_port boot) # the designated server port of the boot cluster
    OK=(-v env_identity=ci/gn-boot -v "server_port=$BOOT_PORT")
    if [ "$(apsql boot -At -c "SELECT count(*) FROM pg_roles WHERE rolname LIKE 'telvyn\_%'")" != 0 ]; then
      echo "FAIL: the boot cluster already holds telvyn_* roles"; exit 1
    fi
    id_both $G I-no-declaration boot admin "$DB" "$ID_P declare -v env_identity=<class>/<name> and -v server_port=<port>; refusing." --
    id_both $G I-port-not-declared boot admin "$DB" "$ID_P declare -v env_identity=<class>/<name> and -v server_port=<port>; refusing." -- -v env_identity=ci/gn-boot
    id_both $G I-unknown-class boot admin "$DB" "$ID_P env_identity prod/gn-boot is not ci|launch|verify|env/<name>; refusing." -- -v env_identity=prod/gn-boot -v "server_port=$BOOT_PORT"
    id_both $G I-marker-missing boot admin "$DB" "$ID_P database marker telvyn.env_identity is <missing>, declared ci/gn-boot; refusing." -- "${OK[@]}"
    set_identity boot ci/gn-boot; echo "SETUP: boot designated (marker ci/gn-boot on $DB)"
    id_both $G I-marker-wrong boot admin "$DB" "$ID_P database marker telvyn.env_identity is ci/gn-boot, declared ci/gn-other; refusing." -- -v env_identity=ci/gn-other -v "server_port=$BOOT_PORT"
    id_both $G I-wrong-db boot admin telvyn_gn_other "ABORT: connected to $DB, expected telvyn_gn_other." -- "${OK[@]}"
    id_both $G I-wrong-port boot admin "$DB" "$ID_P server port 5432 is not the declared 5439; refusing." -- -v env_identity=ci/gn-boot -v server_port=5439
    apsql boot -c "CREATE DATABASE telvyn_gn_extra"; echo "SETUP: extra database telvyn_gn_extra"
    id_both $G I-extra-db boot admin "$DB" "$ID_P the cluster holds undeclared database(s) telvyn_gn_extra; refusing." -- "${OK[@]}"
    id_both $G I-declared-db-absent boot admin "$DB" "$ID_P declared database(s) telvyn_gn_absent not on this server; refusing." -- "${OK[@]}" -v other_dbs=telvyn_gn_extra,telvyn_gn_absent
    id_both $G I-env-no-system-id boot admin "$DB" "$ID_P class env requires -v system_id=<recorded system identifier>; refusing." -- -v env_identity=env/gn-stage -v "server_port=$BOOT_PORT" -v other_dbs=telvyn_gn_extra
    GOOD_ID=$(sysid good); BOOT_ID=$(sysid boot)
    [ -n "$GOOD_ID" ] && [ -n "$BOOT_ID" ] && [ "$GOOD_ID" != "$BOOT_ID" ] || { echo "FAIL: system identifiers unusable ($GOOD_ID / $BOOT_ID)"; exit 1; }
    id_both $G I-other-instance-system-id boot admin "$DB" "$ID_P system identifier is not the declared one; refusing." -- "${OK[@]}" -v other_dbs=telvyn_gn_extra -v "system_id=$GOOD_ID"
    if [ "$(apsql boot -At -c "SELECT count(*) FROM pg_roles WHERE rolname LIKE 'telvyn\_%'")" != 0 ]; then
      echo "FAIL: a refused bootstrap created a telvyn_* role"; exit 1
    fi
    # Positive controls: the correct declaration runs both bootstraps (roles created), then an
    # env-class re-run with the recorded system identifier (the deploy shape) changes nothing.
    succeed $G I-positive-cb boot admin "$DB" BOOTSTRAP_IDENTITY_OK changed -- -v ci_ephemeral=1 -v db_name=$DB "${OK[@]}" -v other_dbs=telvyn_gn_extra -f "$BOOT"
    succeed $G I-positive-tr boot admin "$DB" BOOTSTRAP_IDENTITY_OK changed -- -v confirm_target=1 -v db_name=$DB "${OK[@]}" -v other_dbs=telvyn_gn_extra -f "$BOOT_TR"
    set_identity boot env/gn-stage; echo "SETUP: boot re-designated as env/gn-stage (deploy-class marker)"
    ENV_OK=(-v env_identity=env/gn-stage -v "server_port=$BOOT_PORT" -v other_dbs=telvyn_gn_extra)
    succeed $G I-positive-env-cb boot admin "$DB" BOOTSTRAP_IDENTITY_OK unchanged -- -v ci_ephemeral=1 -v db_name=$DB "${ENV_OK[@]}" -v "system_id=$BOOT_ID" -f "$BOOT"
    succeed $G I-positive-env-tr boot admin "$DB" BOOTSTRAP_IDENTITY_OK unchanged -- -v confirm_target=1 -v db_name=$DB "${ENV_OK[@]}" -v "system_id=$BOOT_ID" -f "$BOOT_TR"
    id_both $G I-env-other-instance-system-id boot admin "$DB" "$ID_P system identifier is not the declared one; refusing." -- "${ENV_OK[@]}" -v "system_id=$GOOD_ID"
    # Role mutation attempts by a non-administrator login with an otherwise correct declaration.
    : > "$STATE/boot.pw"; set_pw boot telvyn_migrator; set_pw boot telvyn_app
    for r in telvyn_migrator telvyn_app; do
      id_both $G "I-non-admin-$r" boot "$r" "$DB" "$ID_P $r is not the bootstrap administrator (SUPERUSER or CREATEROLE); refusing." -- "${ENV_OK[@]}" -v "system_id=$BOOT_ID"
    done
    # OBSERVED (not counted): can a non-superuser login read the system identifier? Decides
    # whether a managed provider's CREATEROLE administrator can use the env-class check.
    set +e
    o=$(psql "$(role_url boot telvyn_migrator)" -X -At -c "SELECT system_identifier FROM pg_control_system()" 2>&1); rc=$?
    set -e
    if [ "$rc" -eq 0 ]; then obs="readable by a non-superuser login"; else obs="NOT readable by a non-superuser login: $(echo "$o" | head -1)"; fi
    record $G I-observe-system-id-nonsuperuser boot telvyn_migrator "pg_control_system()" "recorded (OBSERVED)" "$rc" "OBSERVED $obs"
    echo "OBSERVED: pg_control_system() $obs"
    # Forged marker on a NON-designated instance (`port`: server port 5439, roles present): the
    # marker of the designated instance set by hand is refused on the port, and with the port
    # declared correctly, on the system identifier of the designated instance.
    set_identity port ci/gn-boot; echo "SETUP: forged marker ci/gn-boot set by hand on the port-5439 cluster"
    id_both $G I-forged-marker-port port admin "$DB" "$ID_P server port 5439 is not the declared 5432; refusing." -- "${OK[@]}"
    set_identity port env/gn-stage; echo "SETUP: forged marker env/gn-stage set by hand on the port-5439 cluster"
    id_both $G I-forged-marker-system-id port admin "$DB" "$ID_P system identifier is not the declared one; refusing." -- -v env_identity=env/gn-stage -v server_port=5439 -v "system_id=$BOOT_ID"
    set_identity port ci/gn-port; echo "SETUP: port cluster marker restored to ci/gn-port"
    ;;

  positive)
    # Positive control on the dedicated cluster: the same scripts succeed, in lane order.
    succeed M-1/POS POS-mark good admin "$DB" CI_RLS_INSTANCE_MARKER_OK changed -- -v ci_rls=1 -f "$SQL/ci-rls-mark-instance.sql"
    succeed M-1/POS POS-roles good admin "$DB" CI_RLS_ROLES_OK changed -- -f "$SQL/ci-rls-roles.sql"
    set_pw good telvyn_fixture
    succeed M-1/POS POS-window-pre good admin "$DB" CI_RLS_WINDOW_OPEN changed -- -f "$SQL/ci-rls-window-pre.sql"
    succeed M-1/POS POS-apply good telvyn_migrator "$DB" CI_RLS_APPLY_OK changed -- -1 -f "$SQL/ci-rls-apply.sql"
    succeed M-1/POS POS-window-post good admin "$DB" 'CI_RLS_WINDOW_CLOSED members=0' changed -- -f "$SQL/ci-rls-window-post.sql"
    succeed M-1/POS POS-fixtures good admin "$DB" CI_RLS_FIXTURES_OK changed -- -1 -f "$SQL/ci-rls-fixtures.sql"
    succeed M-1/POS POS-checks good admin "$DB" CI_RLS_CHECK_OK unchanged -- -f "$SQL/ci-rls-checks.sql"
    ;;

  apply-paths)
    # ci-rls-apply.sql refusal paths after the positive run (window closed again).
    refuse M-1/A A-apply-window-closed good telvyn_migrator "$DB" "$ABORT_WINDOW" -- -1 -f "$SQL/ci-rls-apply.sql"
    refuse M-1/A A-apply-as-app good telvyn_app "$DB" 'ABORT: must run as the telvyn_migrator login' -- -1 -f "$SQL/ci-rls-apply.sql"
    refuse M-1/A A-apply-as-superuser good admin "$DB" 'ABORT: must run as the telvyn_migrator login' -- -1 -f "$SQL/ci-rls-apply.sql"
    ;;

  migrator-privileges)
    # Even with every guard bypassed, the migrator login cannot change cluster-wide state.
    m=telvyn_migrator
    refuse M-1/MIG MIG-create-role good $m "$DB" 'permission denied to create role' -- -c "CREATE ROLE telvyn_gn_probe LOGIN"
    refuse M-1/MIG MIG-drop-role good $m "$DB" 'permission denied to drop role' -- -c "DROP ROLE telvyn_fixture"
    refuse M-1/MIG MIG-alter-self-createrole good $m "$DB" 'permission denied to alter role' -- -c "ALTER ROLE telvyn_migrator CREATEROLE"
    refuse M-1/MIG MIG-alter-app-bypassrls good $m "$DB" 'permission denied to alter role' -- -c "ALTER ROLE telvyn_app BYPASSRLS"
    refuse M-1/MIG MIG-grant-owner-to-self good $m "$DB" 'permission denied to grant role' -- -c "GRANT telvyn_schema_owner TO telvyn_migrator"
    refuse M-1/MIG MIG-grant-definer-to-app good $m "$DB" 'permission denied to grant role' -- -c "GRANT telvyn_rls_definer TO telvyn_app"
    refuse M-1/MIG MIG-create-database good $m "$DB" 'permission denied to create database' -- -c "CREATE DATABASE telvyn_gn_probe"
    refuse M-1/MIG MIG-forge-marker good $m "$DB" 'must be owner of database' -- -c "ALTER DATABASE telvyn_rls_verify SET telvyn.e2e_instance = 'telvyn-e2e/ci-rls'"
    refuse M-1/MIG MIG-forge-marker-postgres good $m "$DB" 'must be owner of database' -- -c "ALTER DATABASE postgres SET telvyn.e2e_instance = 'telvyn-e2e/ci-rls'"
    refuse M-1/MIG MIG-set-role-owner good $m "$DB" 'permission denied to set role' -- -c "SET ROLE telvyn_schema_owner"
    refuse M-1/MIG MIG-read-data-directory good $m "$DB" 'to examine "data_directory"' -- -c "SELECT current_setting('data_directory')"
    ;;

  hba)
    # L-1: the scram cluster has no trust rule at all (initdb --auth-local/--auth-host=scram-sha-256).
    apsql good -c "SELECT line_number, type, database, user_name, address, netmask, auth_method, error FROM pg_hba_file_rules ORDER BY line_number" | tee "$EV/hba-good.txt"
    n=$(apsql good -At -c "SELECT count(*) FROM pg_hba_file_rules WHERE auth_method = 'trust' OR error IS NOT NULL")
    l=$(apsql good -At -c "SELECT count(*) FROM pg_hba_file_rules WHERE type = 'local' AND auth_method = 'scram-sha-256'")
    if [ "$n" != 0 ] || [ "$l" -lt 1 ]; then
      record L-1 H-hba-good good admin pg_hba_file_rules "0 trust, local scram" "-" "FAIL(trust=$n local_scram=$l)"
      echo "FAIL: trust rules ($n) or no local scram rule ($l); local logins will NOT be attempted"; exit 1
    fi
    record L-1 H-hba-good good admin pg_hba_file_rules "0 trust, local scram" 0 PASS
    echo "PASS H-hba-good: 0 trust rules, $l local scram-sha-256 rule(s)"
    ;;

  login-tcp)
    c=${1:-good}
    assert_tcp_not_trusted "$c"
    mapfile -t roles < <(login_roles "$c")
    require_roles "$c"
    echo "LOGIN roles on $c: ${roles[*]}"
    for r in "${roles[@]}"; do
      login_refused L-1 "T-$c-nopw-$r" "$c" "$r" tcp-nopw 'fe_sendauth: no password supplied'
      login_refused L-1 "T-$c-wrongpw-$r" "$c" "$r" tcp-wrongpw "password authentication failed for user \"$r\""
    done
    ;;

  login-local)
    # Only after `hba` proved there is no trust rule on this cluster.
    n=$(apsql good -At -c "SELECT count(*) FROM pg_hba_file_rules WHERE auth_method = 'trust' OR error IS NOT NULL")
    if [ "$n" != 0 ]; then
      record L-1 S-precondition good admin pg_hba_file_rules "0 trust" "-" "NOT ATTEMPTED"
      echo "local-socket logins NOT ATTEMPTED: trust rules present"; exit 1
    fi
    mapfile -t roles < <(login_roles good)
    require_roles good
    for r in "${roles[@]}"; do
      login_refused L-1 "S-sock-nopw-$r" good "$r" sock-nopw 'fe_sendauth: no password supplied'
      login_refused L-1 "S-loop-nopw-$r" good "$r" loop-nopw 'fe_sendauth: no password supplied'
    done
    ;;

  escalation)
    # L-1: a restricted runtime login cannot become the migrator, an owner role or the superuser.
    for r in telvyn_app telvyn_authn telvyn_finance telvyn_fixture; do
      for t in telvyn_migrator telvyn_schema_owner telvyn_rls_definer telvyn_ledger_fn telvyn; do
        refuse L-1/E "E-$r-set-role-$t" good "$r" "$DB" 'permission denied to set role' -- -c "SET ROLE $t"
      done
      for t in telvyn_migrator telvyn; do
        refuse L-1/E "E-$r-set-session-auth-$t" good "$r" "$DB" 'permission denied to set session authorization' -- -c "SET SESSION AUTHORIZATION $t"
      done
      for t in telvyn_migrator telvyn_schema_owner; do
        refuse L-1/E "E-$r-grant-$t-to-self" good "$r" "$DB" 'permission denied to grant role' -- -c "GRANT $t TO $r"
      done
      refuse L-1/E "E-$r-alter-self-superuser" good "$r" "$DB" 'permission denied to alter role' -- -c "ALTER ROLE $r SUPERUSER"
      refuse L-1/E "E-$r-alter-self-bypassrls" good "$r" "$DB" 'permission denied to alter role' -- -c "ALTER ROLE $r BYPASSRLS"
      refuse L-1/E "E-$r-create-role" good "$r" "$DB" 'permission denied to create role' -- -c "CREATE ROLE telvyn_gn_probe"
    done
    # The deploy login cannot become the superuser either.
    refuse L-1/E E-telvyn_migrator-set-role-telvyn good telvyn_migrator "$DB" 'permission denied to set role' -- -c "SET ROLE telvyn"
    refuse L-1/E E-telvyn_migrator-set-session-auth-telvyn good telvyn_migrator "$DB" 'permission denied to set session authorization' -- -c "SET SESSION AUTHORIZATION telvyn"
    ;;

  impersonation)
    # L-1: the app credential cannot authenticate as the migrator or the bootstrap superuser.
    assert_tcp_not_trusted good
    login_refused L-1 I-app-pw-as-migrator good telvyn_migrator tcp-apppw 'password authentication failed for user "telvyn_migrator"'
    login_refused L-1 I-app-pw-as-superuser good telvyn tcp-apppw 'password authentication failed for user "telvyn"'
    ;;

  hba-default)
    # The image-default pg_hba (the stock postgres image; Launch Control clusters before
    # WS-ENV-HBA hardening; the rls-gates service no longer uses it - it is initialised with
    # scram-sha-256 and asserted in that job): record it. It holds trust rules for the container's local socket and
    # loopback, so NO local or in-container loopback login is attempted there. Runner TCP
    # connections arrive through the port mapping from a non-loopback address; prove that
    # path requires a password for every LOGIN role (after asserting no trust rule matches it).
    apsql pgdata -c "SELECT line_number, type, database, user_name, address, netmask, auth_method, error FROM pg_hba_file_rules ORDER BY line_number" | tee "$EV/hba-pgdata.txt"
    t=$(apsql pgdata -At -c "SELECT count(*) FROM pg_hba_file_rules WHERE auth_method = 'trust'")
    record L-1 H-hba-default pgdata admin pg_hba_file_rules "recorded (OBSERVED)" "-" "OBSERVED trust_rules=$t; local/loopback logins NOT ATTEMPTED"
    echo "OBSERVED: image-default pg_hba holds $t trust rule(s) (container socket / loopback); no local login attempted"
    bash "$0" login-tcp pgdata
    ;;

  summary)
    pass=$(awk -F'\t' 'NR > 1 && $8 == "PASS"' "$RESULTS" | wc -l)
    fail=$(awk -F'\t' 'NR > 1 && $8 ~ /^FAIL/' "$RESULTS" | wc -l)
    other=$(awk -F'\t' 'NR > 1 && $8 != "PASS" && $8 !~ /^FAIL/' "$RESULTS" | wc -l)
    {
      echo "## M-1 / L-1 executable negative tests (throwaway clusters on the runner)"
      echo
      echo "PASS: $pass, FAIL: $fail, other (OBSERVED / NOT ATTEMPTED): $other"
      echo
      echo "| group | cases | pass |"
      echo "|---|---|---|"
      awk -F'\t' 'NR > 1 { n[$1]++; if ($8 == "PASS") p[$1]++ } END { for (g in n) printf "| %s | %d | %d |\n", g, n[g], p[g] }' "$RESULTS" | sort
      echo
      echo "<details><summary>All cases</summary>"
      echo
      echo "| group | id | cluster | login | expected | exit | result |"
      echo "|---|---|---|---|---|---|---|"
      awk -F'\t' 'NR > 1 { gsub(/\|/, "\\|", $6); printf "| %s | %s | %s | %s | %s | %s | %s |\n", $1, $2, $3, $4, $6, $7, $8 }' "$RESULTS"
      echo
      echo "</details>"
    } >> "${GITHUB_STEP_SUMMARY:-/dev/stdout}"
    echo "PASS=$pass FAIL=$fail OTHER=$other"
    # Review L3: the expected total is pinned, so a silently skipped group fails the job.
    # 154 (PR #74) + 6 (case W) + 3 (case B) = 163; + 36 (case I: 18 per bootstrap) = 199.
    if [ "$fail" -ne 0 ] || [ "$pass" -ne "${EXPECTED_PASS:-199}" ]; then
      echo "FAIL: expected PASS=${EXPECTED_PASS:-199} FAIL=0"; exit 1
    fi
    ;;

  cleanup)
    for c in $CLUSTERS; do docker rm -f "gn-$c" > /dev/null 2>&1 || true; done
    rm -f "$STATE"/*.pw
    ;;

  *)
    echo "usage: $0 start|prime <cluster> [full|seed|light]|case-*|positive|apply-paths|migrator-privileges|hba|login-tcp [cluster]|login-local|escalation|impersonation|hba-default|summary|cleanup"
    exit 2
    ;;
esac
