# Operating the distroless images without a shell — Telvyn DID Portal PROMAX

> Status: **PROPOSED with IMG-DL-001** (branch `feat/ws-f-distroless-runtime`). The distroless runtime
> is an owner-authorized implementation direction and is **NOT accepted for production**. Nothing here
> is deployed. Hosting is still undecided (ADR-0031 Proposed), so commands are given for Docker / Docker
> Compose (the only runtime that exists today, `docker-compose.isolation.yml`) and for Kubernetes as the
> generic orchestrator form. Companion: `IMAGES.md`, `IMAGE_REVIEW.md` §IMG-DL-001,
> `RUNBOOK_DEPLOY_ROLLBACK.md`.

## 1. What is (and is not) in the running image

| Present | Absent |
|---|---|
| `node` at `/nodejs/bin/node` (on `PATH`), the application under `/app` | `sh`, `bash`, busybox, coreutils (`ls`, `cat`, `ps`, `id`, `env`) |
| glibc, `libssl3t64` (system OpenSSL 3, used by the Prisma engine), `libstdc++`, `zlib`, `libzstd` | `apt`, `dpkg`, `npm`, `npx`, `corepack`, `yarn` |
| `ca-certificates` (`/etc/ssl/certs/ca-certificates.crt`, `SSL_CERT_FILE` set), `tzdata`, `netbase`, `/etc/nsswitch.conf` | `curl`, `wget`, `openssl` CLI, `nc`, `ping`, `dig`, `strace`, `gdb` |
| `/tmp` (mount a tmpfs; the root filesystem is read-only) | `perl`, `gzip`, `util-linux`, `ncurses`, `systemd` libraries, `sqlite` |

The process runs as uid:gid **1000:1000** (no `/etc/passwd` entry; see `IMAGE_REVIEW.md` §IMG-DL-001 for the
UID decision). `docker exec <c> sh` therefore fails with `exec: "sh": executable file not found`. That is
intended: an attacker who gains code execution has no shell or tools either.

## 2. Rules (all environments)

1. **Never ship or deploy a `:debug` / `:debug-nonroot` image as a service.** Debug images are used only as a
   separate, short-lived sidecar (§4) and are never tagged as `telvyn-*`.
2. **Never change the running service to get a shell**: no `docker exec -u 0`, no `docker commit`, no
   copying a static shell into the container, no redeploy from another base "to look around".
3. **Never print secret values.** `/run/secrets/*`, `process.env` values and connection strings stay unread.
   Every probe below prints names, counts or status codes only.
4. **Production:** diagnostics on a production container require an open incident (or change) record and
   on-call approval, as for any production access (`RUNBOOK_DEPLOY_ROLLBACK.md` §0). Write every command run
   into the record. Debug containers (§4) additionally need the security owner's approval because they add
   tools to the pod's namespaces.
5. Prefer read-only, out-of-container signals first (§3.1); go inside only when they are not enough.

## 3. Diagnostics without a shell

### 3.1 From outside the container (no access to its namespaces)

```bash
docker ps --filter name=telvyn                                   # state, uptime
docker inspect --format '{{json .State.Health}}' telvyn-isolation-api-1   # last 5 healthcheck results + output
docker inspect --format '{{.State.ExitCode}} {{.State.OOMKilled}} {{.RestartCount}}' telvyn-isolation-api-1
docker logs --since 15m telvyn-isolation-api-1                   # stdout/stderr (no secret values are logged)
docker stats --no-stream telvyn-isolation-api-1                  # CPU / memory / PIDs
docker cp telvyn-isolation-api-1:/app/apps/api/package.json ./   # copy a file OUT (read-only; never into)
```

Kubernetes equivalents: `kubectl describe pod`, `kubectl logs [--previous]`, `kubectl top pod`,
`kubectl cp <pod>:/app/apps/api/package.json ./package.json -c <container>` (needs `tar` in the image, so it
does **not** work on distroless — use the debug container of §4 or `docker cp` on Docker).

### 3.2 In-process probes with the image's own `node`

`docker exec` runs a **new** `node` process inside the container (same uid, same namespaces, same read-only
filesystem). It cannot change the server process. Copy-paste forms (Docker; Kubernetes: replace
`docker exec C` with `kubectl exec <pod> -c <container> --`):

| Question | Command (`C` = container name, e.g. `telvyn-isolation-api-1`) |
|---|---|
| Health from inside | `docker exec C node -e "fetch('http://127.0.0.1:3311/healthz').then(r=>console.log(r.status))"` (authn `:3312/readyz`, finance `:3313/readyz`, web `:3211/`) |
| Runtime identity | `docker exec C node -e "console.log(process.version, process.getuid()+':'+process.getgid(), process.versions.openssl)"` |
| Which variables are set (names only) | `docker exec C node -e "console.log(Object.keys(process.env).sort().join(' '))"` |
| DNS resolution | `docker exec C node -e "require('dns').promises.lookup('authn').then(a=>console.log(a),e=>console.log(e.code))"` |
| TCP reachability (no data sent) | `docker exec C node -e "const s=require('net').connect(5432,'db-host');s.setTimeout(3000);s.on('connect',()=>{console.log('open');s.destroy()}).on('timeout',()=>{console.log('timeout');s.destroy()}).on('error',e=>console.log(e.code))"` |
| TLS handshake + chain against the system CA bundle (no data sent) | `docker exec C node -e "const t=require('tls').connect({host:'db-host',port:443,servername:'db-host',ca:require('fs').readFileSync('/etc/ssl/certs/ca-certificates.crt')},()=>{console.log('authorized',t.authorized);t.end()});t.on('error',e=>console.log(e.code))"` |
| Server process: memory, threads, open files | `docker exec C node -e "const fs=require('fs');for(const p of fs.readdirSync('/proc').filter(x=>/^\d+$/.test(x))){let c='';try{c=fs.readFileSync('/proc/'+p+'/cmdline','utf8')}catch{continue}if(!/main\.js|server\.js/.test(c))continue;const s=fs.readFileSync('/proc/'+p+'/status','utf8');console.log(p,c.replace(/\0/g,' '),s.match(/VmRSS.*|Threads.*/g).join(' '),'fds',fs.readdirSync('/proc/'+p+'/fd').length)}"` |
| Prisma engine and system OpenSSL actually loaded (authn / finance / api) | `docker exec C node -e "const fs=require('fs');for(const p of fs.readdirSync('/proc').filter(x=>/^\d+$/.test(x))){let c='';try{c=fs.readFileSync('/proc/'+p+'/cmdline','utf8')}catch{continue}if(!/main\.js/.test(c))continue;console.log(p,[...new Set(fs.readFileSync('/proc/'+p+'/maps','utf8').split('\n').map(l=>l.trim().split(/\s+/)[5]).filter(x=>/libquery_engine|libssl|libcrypto/.test(x||'')))])}"` |
| Time zone / ICU | `docker exec C node -e "console.log(Intl.DateTimeFormat().resolvedOptions().timeZone, process.versions.icu, process.versions.tz)"` |
| Listening sockets | `docker exec C node -e "console.log(require('fs').readFileSync('/proc/net/tcp','utf8').split('\n').filter(l=>/ 0A /.test(l)).map(l=>parseInt(l.trim().split(/\s+/)[1].split(':')[1],16)))"` |

The image smoke test (`scripts/deploy/image-smoke.ps1`) runs these same kinds of probes in CI, so they are known to work on
the shipped image.

### 3.3 What is NOT available in place (and what to do instead)

| Need | Distroless answer |
|---|---|
| Interactive shell, `ps`, `top`, `netstat`, `ls` | Ephemeral debug container sharing the namespaces (§4) |
| Packet capture | Capture on the host / node (`tcpdump -i <veth>`), or a debug container with `NET_RAW` in **non-production** only |
| Heap snapshot / CPU profile of the running server | Not possible without a restart: the images do not enable `--inspect` or `--heapsnapshot-signal`. In **non-production**, restart the service with `NODE_OPTIONS=--heapsnapshot-signal=SIGUSR2 --diagnostic-dir=/tmp` (tmpfs), send `SIGUSR2`, then `docker cp` the `.heapsnapshot` out. Never enable `--inspect` on a network-reachable address. |
| Editing a file to test a fix | Not allowed. Build a new image through CI (`image-build-scan.yml`) and roll out by digest |

## 4. Emergency debugging: ephemeral debug container (never shipped)

The debug image is the distroless **`debug-nonroot`** variant from the **same distroless build** as the pinned
runtime (same Debian 13 packages and Node.js release, plus a busybox shell). It is pulled by digest and runs
**beside** the service, never instead of it:

`gcr.io/distroless/nodejs22-debian13:debug-nonroot@sha256:6c7e6c1a147316be9a157ccfbf50c6553bfd99600a1c62a9f2413b955cc4cd4b`
(tag → digest resolved 2026-12-15 from the gcr.io registry API; uploaded in the same 2026-12-09 batch as
the pinned `nonroot` digest. Verify its signature before use with the same `cosign verify` identity as in
`image-build-scan.yml`. Refresh it whenever the runtime digest is bumped.)

**Docker / Compose** — share the target's PID and network namespaces, same uid, no capabilities, no
secrets, read-only, removed on exit:

```bash
DEBUG_IMAGE='gcr.io/distroless/nodejs22-debian13:debug-nonroot@sha256:6c7e6c1a147316be9a157ccfbf50c6553bfd99600a1c62a9f2413b955cc4cd4b'
docker run --rm -it --name telvyn-debug-$(date -u +%Y%m%dT%H%M%SZ) \
  --pid=container:telvyn-isolation-api-1 --network=container:telvyn-isolation-api-1 \
  --user 1000:1000 --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  --entrypoint /busybox/sh "$DEBUG_IMAGE"
# inside: ps; netstat -tln; ls /proc/<server-pid>/root/app/apps/api ; wget -qO- http://127.0.0.1:3311/healthz
```

The service's filesystem is visible read-only through `/proc/<pid>/root/` (same uid). Do **not** read
`/proc/<pid>/root/run/secrets` or `/proc/<pid>/environ`.

> **Status: NOT RUN.** Neither the Docker nor the Kubernetes debug procedure below has been executed
> yet (no environment exists; the CI smoke only runs the in-process probes of §3.2). Rehearse both in
> staging before relying on them.

The debug container **must run as uid:gid 1000:1000**, the service's uid. The `debug-nonroot` image
defaults to uid 65532, and a process with another uid cannot read `/proc/<pid>/root`, `/proc/<pid>/fd`
or `/proc/<pid>/maps` of the uid-1000 service (ptrace access check). The Docker form sets it with
`--user 1000:1000` (above).

**Kubernetes** (ephemeral containers). `kubectl debug --profile=restricted` alone is **not enough**: it
enforces `runAsNonRoot` and drops capabilities but keeps the image's uid 65532. Add a custom security
context (`--custom`, kubectl ≥ 1.31) that sets uid/gid 1000 on top of the restricted profile:

```bash
cat > telvyn-debug-uid1000.json <<'JSON'
{ "securityContext": { "runAsUser": 1000, "runAsGroup": 1000, "runAsNonRoot": true,
    "allowPrivilegeEscalation": false, "readOnlyRootFilesystem": true,
    "capabilities": { "drop": ["ALL"] }, "seccompProfile": { "type": "RuntimeDefault" } } }
JSON
kubectl debug -it <pod> -c telvyn-debug --target=<container> --profile=restricted \
  --custom=telvyn-debug-uid1000.json \
  --image='gcr.io/distroless/nodejs22-debian13:debug-nonroot@sha256:6c7e6c1a147316be9a157ccfbf50c6553bfd99600a1c62a9f2413b955cc4cd4b' \
  -- /busybox/sh
# inside: id -u must print 1000 before you continue
```

If the cluster's kubectl or admission policy rejects `--custom`, stop and escalate; do **not** fall back
to a privileged profile (`sysadmin`) or a root security context to get access.

Ephemeral containers cannot be removed from a pod until the pod is replaced: after a production debug
session, **replace the pod** (rolling restart) so no debug container lingers, and note it in the record.

Never:
- deploy `debug` / `debug-nonroot` as the service image, or tag it `telvyn-*`;
- add `--privileged`, `--cap-add`, `-u 0`, `--pid=host` or a secret mount to the debug container;
- keep a debug container running after the session.

## 5. Patching and rollback (pointers)

- **OS / Node.js patches** arrive only through a new distroless digest; there is no `apt-get upgrade`. Cadence
  and procedure: `IMAGE_REVIEW.md` §IMG-DL-001 "Refresh cadence".
- **Rollback to the Debian 12 images** is an image-only rollback by digest (`RUNBOOK_DEPLOY_ROLLBACK.md` §7);
  procedure and caveats: `IMAGE_REVIEW.md` §IMG-DL-001 "Rollback".
