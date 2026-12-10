# SPK-INT3 — Runtime Sandbox, argv Command Policy, Egress, Secret Redaction, Fail-Safe Pause

| Field | Value |
|---|---|
| Status | **DONE** — macOS Seatbelt run 2026-12-07 (12/12); **container run 2026-12-08** (8/8 + negative control) |
| Wave | 3 |
| Depends on | SPK-R2, SPK-DF4 |
| Source requirement | V2.0 §16, §23.3 · V2.1 §33.1-33.8, §32.5-32.6 (pause on meter failure) |
| LLM spend | $0 |
| Evidence | `evidence/SPK-INT3/prototype/` (spike prototype, disposable — D-002), `evidence/SPK-INT3/01-int3-tests.log` (Seatbelt), `evidence/SPK-INT3/02-container-tests.log` (container; re-run with `run-container.sh`) |

## 1. Questions

1. Can company-factory run commands as **executable + argv** under an allowlist, with no shell (V2.1 §33.4; GAP-031)?
2. Can a sandbox restrict writes to the workspace, hide secret directories, and limit egress to an allowlist (§33.2-33.3)?
3. Does the workspace check catch traversal and symlink escape, including in the last path component (§33.6; DF4 F7)?
4. Are timeouts, process-tree termination, output limits and environment isolation enforceable?
5. Do secret redaction, the security hold and the meter fail-safe behave as required (§33.5, §33.7, §32.6)?
6. What are the macOS limits? (The user asked for these to be logged during INT3.)

## 2. Method

- **Prototype** (Node 22, no dependencies), five modules:
  - `src/command.mjs`: argv policy + runner
  - `src/workspace.mjs`: workspace boundary check
  - `src/egress-proxy.mjs`: domain allowlist proxy with DNS pinning
  - `src/redact.mjs`: secret redaction
  - `src/incident.mjs`: hold / pause state
- **Sandbox:** the Docker daemon was not running, so the macOS **Seatbelt** sandbox (`/usr/bin/sandbox-exec`) stood in for the container. A profile is generated per run (`seatbeltProfile`) and does three things:
  - denies every outbound connection except to the egress proxy's localhost port
  - denies writes outside the workspace and a dedicated temp directory
  - denies reads of the listed secret directories
- **Tests:** 12 `node:test` tests mapped to V2.1 §33.8. Fixtures live only in a fresh temp directory. Network use is loopback only: a local upstream server stands in for an allowlisted domain.
- **Negative control:** the same write/read/connect probes, run without the sandbox, all succeed. That proves the blocks seen in the tests come from the sandbox, not from the test setup.

- **Container run (added 2026-12-08, after the user started Docker):** `containerRunArgv` builds the `docker run` argv from the **same** policy and validator; the sandbox is a throw-away container instead of Seatbelt. Hardened flags: read-only root FS, `/tmp` as a 16 MiB `noexec` tmpfs, uid 1000, `--cap-drop ALL`, `no-new-privileges`, `--pids-limit 64`, `--memory 128m` (no swap), `--cpus 0.5`, the workspace as the only read-write mount, and `--entrypoint` set to the executable. Network: the sandbox sits on an **internal** network whose only other member is the egress proxy container; the proxy also sits on a second internal network with an upstream container (the stand-in for an allowlisted service). Image `node:22-alpine` pinned by digest. 8 `node:test` tests in `container/container.test.mjs`; probes run inside the container (`container/probes.mjs`) and report observations as JSON.
- **Container negative control:** the same probes in a default container (root, writable root FS, no limits, default bridge + the upstream network). Its only outside traffic is one TCP connect to `1.1.1.1:443` (no data) and one DNS lookup of `example.com`.

**Transparency:** the first negative-control script deadlocked. `execFileSync` blocked the event loop of the same process that served the upstream. It was killed and rewritten with async `execFile`; the log contains only the corrected run. The first container run failed 1 of 8 tests (environment): see F11. The fix was in the runner, not in the test's expectation.

## 3. Findings

| # | Finding | Evidence |
|---|---|---|
| F1 | **The argv policy holds where DF's regex guard failed** (DF4 F4).<br>Allowed: an allowlisted executable + subcommand + option allowlist (exact or regex). The executable is pinned by real path, re-checked before each run.<br>Refused: `bash -c`; global git options (`git -c core.pager=…`); non-allowlisted subcommands (`push`) and options (`--output=`); path arguments outside the workspace; interpreter options (`node -e`); scripts outside the workspace; NUL bytes. No shell is involved at any point. | TEST 1 |
| F2 | The workspace check resolves **every** path component, including a final symlink and dangling links. It refuses:<br>• `..` traversal and absolute paths outside the workspace<br>• `escape-link.txt` (→ outside) and `escape-dir/new.txt`<br>• sensitive files: `.git/config`, `.env*`, `.work/<job>/job.json`, `.claude/settings*.json` | TEST 2 |
| F3 | Under Seatbelt, writes outside the workspace/temp fail with `EPERM` and the file is not created. Reads of a denied secret directory also fail with `EPERM`. Without the sandbox, the same probes succeed (negative control). | TEST 3-4; control |
| F4 | Egress: a direct TCP connect to a local service fails with `EPERM`, and DNS lookup fails (the resolver socket is blocked). Only the proxy port is reachable. | TEST 5; control |
| F5 | The egress proxy allows an allowlisted domain with GET/HEAD. It returns **403** for a non-allowlisted domain, an IP literal, a domain resolving to a private address (`10.0.0.5`) or to a metadata address (`169.254.169.254`), and **405** for POST. It connects to the exact address it checked (DNS pinning against rebinding) and logs every decision. For HTTPS (CONNECT) it sees only host and port, so it cannot control the method; it enforces only the domain and port 443. | TEST 6 |
| F6 | Environment isolation: the child sees only `HOME` (= workspace), `LANG`, `PATH` and `TMPDIR`; a secret in the parent environment is not inherited. | TEST 7 |
| F7 | A timeout kills the **whole process group**: a grandchild `sleep 30` was gone 300 ms after the timeout. The 1 MiB output limit truncates the output and kills the process. | TEST 8-9 |
| F8 | Execution runs as non-root (uid 502). In a container this means `USER` plus a read-only root filesystem; that run is pending. | TEST 10 |
| F9 | Redaction covers exact secret values and their base64 / URL / hex encodings, plus known patterns: `sk-ant-`, OpenAI, GitHub, AWS, private-key blocks, JWT, `Bearer`, and credentials in URLs. It applies to log text, telemetry objects and error responses (`redactDeep`). | TEST 11 |
| F10 | A security incident stops tools, sets `SECURITY_HOLD`, records the revoked credentials and writes a frozen audit entry. Automatic resume is refused; resume needs a verified `security.clearance`. A meter failure sets `PAUSED`, and resume then needs a healthy meter. | TEST 12 |
| F11 | **Container run, defect found and fixed:** `node:22-alpine` has a `/bin/sh` entrypoint script (`docker-entrypoint.sh`), so a shell ran in front of every command even though the policy passes executable + argv; it showed up as `PWD`/`SHLVL` in the child's environment. There is no injection (the script passes `"$@"`), but it breaks the no-shell rule (§33.4). `containerRunArgv` now sets `--entrypoint` to the executable. Disallowed commands (`sh -c`, `node -e`, a script outside the workspace) are refused by the validator and never reach `docker` | TEST container 1, 7 |
| F12 | Container privileges: uid 1000, `CapEff` 0, `NoNewPrivs` 1. Control: uid 0, `CapEff` `a80425fb` | TEST container 2 |
| F13 | Container file system: only `/workspace` and `/tmp` are writable; the root FS and read-only mounts give `EROFS`; a script in `/tmp` cannot run (`EACCES`, `noexec`); a 64 MiB write to `/tmp` fails with `ENOSPC`; the host file system is not visible (resolves **L3**). Control: all of these succeed | TEST container 3 |
| F14 | Container egress: direct connections to the upstream and to the internet fail (`ENETUNREACH`), external DNS fails (`EAI_AGAIN`); only the proxy is reachable, and its decisions are the same 6 as under Seatbelt (F5). Control: connects directly and resolves DNS | TEST container 4-5 |
| F15 | Resource limits (resolves **L2**): `cpu.max` `50000 100000`; `memory.max` 128 MiB, and a child touching 512 MiB is killed (`SIGKILL`, OOM); `pids.max` 64, and 147 of 200 process starts fail with `EAGAIN`; killing a hung command's container removes its whole process tree. Control: no limits, 512 MiB allocated, 0 failed starts. The child also sees the image's own `ENV` (`NODE_VERSION`, `YARN_VERSION`), so the product image must keep secrets out of `ENV` | TEST container 6-8 |

### 3.1 macOS limits (logged as requested)

| # | Limit | Consequence |
|---|---|---|
| L1 | Apple has deprecated Seatbelt (`sandbox-exec`), but it still works on macOS 26.4.1 | Fine for a developer machine; production uses containers |
| L2 | No CPU, memory, disk or process-count limits (no cgroups); `ulimit` covers only part of this | **Resolved in the container run** (F15) |
| L3 | Reads use `allow default` except for the listed directories, so the sandboxed process can read the rest of the host file system (e.g. `/etc/hosts`). A deny-by-default read profile for Node is possible but brittle | **Resolved in the container run** (F13): only the workspace is mounted |
| L4 | Network rules work on IP/port, not domain names — hence the proxy | Same design in a container: egress only via the proxy / network policy |

## 4. Gaps

| Gap | Change |
|---|---|
| GAP-031 | **Resolved for company-factory's own commands (proposal):** argv policy (F1). DF's own regex guard remains DF's concern (upstream proposal) |
| GAP-044 | **Resolved (proposal):** inside the sandbox, HOME = the workspace (or a disposable directory) (F6). `$HOME/.claude/helpers` does not exist there, so the R1 F7 fallback finds nothing |
| GAP-046 | **Resolved (proposal):** egress only via the allowlist proxy; direct and DNS egress are blocked (F4-F5). The R2 endpoints (`funnel.ruv.io`, `registry.npmjs.org`) are not on the allowlist |
| GAP-047 | **Resolved (proposal):** the sandbox denies writes outside the workspace/temp, so `~/.claude/settings.json` and `~/.ruflo` cannot be written (F3) |
| GAP-048 | **Proposed:** helpers read-only + a hash check; the sandbox blocks writes to the real `~/.claude/helpers` (F3) |
| GAP-055, 056 | **Proposed:** Ruflo's MCP `terminal_*` tools are not exposed. Any command that follows from Ruflo's advice runs through this argv policy, and redaction applies to Ruflo state before export (F1, F9) |
| GAP-059 | **Resolved for company-factory's own checks (proposal):** final-component symlink resolution (F2). The upstream fix in DF's write-guard remains a proposal |
| GAP-060 | **Partly addressed:** per-tenant isolation = one sandbox (container) per tenant + repo; on macOS, one Seatbelt profile per run |
| GAP-062 | **RESOLVED (2026-12-08):** container run passed (F11-F15); the policy layer carried over unchanged, one runner defect fixed (F11) |

## 5. Feature-flag decision

| Flag | Decision |
|---|---|
| `factory.sandbox.enforced` | stays `false` (= execution refused). The sandbox condition is met (container run F11-F15); what remains is product work: the runtime must start every agent command through `containerRunArgv` |
| (new, guardrail) `factory.command.shell_allowed` | `false` (**immutable**): company-factory never runs a shell string; executable + argv only |
| (new, guardrail) `factory.egress.default_action` | `deny` (**immutable**); each project's allowlist goes through the proxy |

## 6. Open questions / next step

- Done 2026-12-08: the container run (was a user action: Docker started).
- Per-project egress allowlists (which registries and APIs each repo needs) are defined when the first real project is onboarded.

## 7. Promotion to the product (slice S3, 2026-12-08)

The prototype was promoted to `src/security/` (see `docs/SKELETON-PLAN.md`, S3). Reviewing it for promotion found defects in the prototype. The prototype under `evidence/` is left as it was (it is the evidence of the spike); the defects are fixed in the product code, and each has a regression test (`tests/security/*`). "Reproduced" means a probe against the prototype showed the defect; "code reading" means it follows directly from the code and the product test covers it.

| # | Prototype defect | How established | Product fix |
|---|---|---|---|
| P1 | Allowlist lookups used inherited properties: `git constructor` and `git __proto__` passed validation | Reproduced | Own-property lookups only (`Object.hasOwn`) |
| P2 | Path arguments were normalised lexically before symlinks were followed: `esc/../secret.txt` (with `esc` → outside) passed. Not exploitable with the two allowlisted executables (git and node also normalise lexically), but the check's meaning differed from the OS's | Reproduced (passes validation) | `..` segments refused; path arguments must be relative; git pathspec magic (`:…`) refused |
| P3 | Sensitive-file patterns were case-sensitive; APFS is case-insensitive, so `.GIT/CONFIG` and `.Env` passed | Reproduced | Case-insensitive patterns; all of `.git/`, plus `.envrc`, `.npmrc`, `.netrc`, `.gitconfig` |
| P4 | Private-address check missed `::ffff:7f00:1`, `::ffff:172.16.0.1`, `::ffff:100.64.0.1`, `::`, `0:0:0:0:0:0:0:1`, `64:ff9b::a00:1` (NAT64), `198.18.0.1`, `224.0.0.1`, `255.255.255.255` | Reproduced (10 of 10 not blocked) | `net.BlockList` over the IANA special-purpose ranges; IPv6 allowed only inside global unicast `2000::/3` (minus documentation, 6to4, Teredo, ORCHID) |
| P5 | Proxy forwarded `Proxy-Authorization` and hop-by-hop headers, any URL scheme (`ftp://` sent as HTTP) and any port | Code reading | Headers filtered; `http:` only; port lists (`httpPorts`, `connectPorts`, default 80 / 443) |
| P6 | Bytes sent together with `CONNECT` were dropped | Code reading | Forwarded |
| P7 | A client reset during the domain check crashed the proxy process (uncaught `ECONNRESET`): any sandboxed command could stop egress for everyone | Reproduced (exit 1) | Error handlers on every socket; nothing is opened upstream for a client that already left |
| P8 | Allowlist entries were not validated (`''`, `.`, `.com`, `*.x` accepted) | Code reading | Entries validated; a suffix needs at least two labels |
| P9 | Redaction missed a secret inside a longer base64 value (e.g. Basic auth `user:secret`), upper-case hex and lower-case `bearer` | Reproduced | base64 fragments at all three alignments (checked by an independent decode oracle); upper-case hex; case-insensitive auth schemes; more token patterns; `key=value` secrets |
| P10 | `redactDeep` dropped `Error` messages (`{}`) and overflowed the stack on cyclic data | Reproduced | `Error` name/message/cause kept and redacted; cycles become `[Circular]` |
| P11 | **Git ran programs named in the agent-writable repository config**: `core.fsmonitor` (via `git status`), `diff.external` (`git diff`), a clean filter with a `.gitattributes` entry (`git diff --stat`, even with `-c` overrides), and the same through `include.path`. That is a shell behind the argv policy (still inside the sandbox) | Reproduced, git 2.50.1; each test has a negative control (git outside the runner runs the program) | Fixed `-c` overrides + `--no-ext-diff --no-textconv`, global/system config off, and a fail-closed preflight: repository config keys outside an allowlist refuse the command (`GIT_CONFIG_REFUSED`) |
| P12 | The incident hold lived in memory: a restart would have resumed a held execution | Code reading | Durable on Postgres (migration 003); clearance bound to the latest incident and used once; meter pause and security hold are separate latches |
| P13 | A spawn failure (`error` event) had no handler | Code reading | `SANDBOX_UNAVAILABLE`, settled exactly once |

Also found while building the product (before it was finished): the first product proxy still opened the upstream connection when the client had left during the check. The test then used a public address (`93.184.216.34:443`) as the stand-in upstream, so **one outbound TCP connection attempt left the machine** (no data was sent). The test now uses a local server, and a negative control (guard removed → 1 upstream connection, guard present → 0) confirmed the fix.

### 7.1 Independent review of the product code (2026-12-08)

An independent security review (a separate reviewer agent, given the code and the threat model, not these notes) checked `src/security/`. Each finding was first turned into a test and, where noted, shown to fail on the code as it was; then fixed. Full suite after the fixes: 97/97 (`evidence/SKELETON-S3/03-tests-full-after-review.log`).

| # | Finding | Before the fix | Fix |
|---|---|---|---|
| R1 | Seatbelt profile allowed every read except listed directories (`~/.ssh`, other projects …); the mDNS resolver service stayed reachable | Code reading (known as L3) | File contents under the home directory unreadable except workspace, tmp and executable prefixes (metadata stays readable — node needs it); mDNSResponder lookup denied. Remaining limits stated below (L3, L5) |
| R2 | A relative symlink inside a symlinked directory was resolved against the unresolved parent: `ws/rel → /T`, `/T/up → ../secret.txt` was judged `ws/secret.txt` | Test failed | Component-by-component walk like `realpath(3)` |
| R3 | `key=value` secrets with `_`/`-` in the key (`DB_PASSWORD=`, `access_token=`) and JSON form (`"password":"…"`) were not redacted | Test failed | Key may contain `_`/`-`; quote before `:`; more key words; numbers next to token-like keys (`input_tokens=1500`) are kept |
| R4 | A private key without its END line (e.g. cut by the output limit) was not redacted; repeated BEGIN lines made the scan quadratic | Test failed | Linear BEGIN/END scan, redacted to the end when END is missing; bounded quantifiers everywhere; ~1-2 MB adversarial inputs per pattern under 2 s |
| R5 | An upstream reply with an invalid status line (`HTTP/1.1 099`) threw inside the response callback and killed the proxy | Reproduced by the reviewer; the new test hung the old code's run | Status checked, 502 instead; every handler catches its own errors |
| R6 | A destroyed upstream (timeout, reset, `close()`) did not end the client side of a CONNECT tunnel; no idle timeout; no connection cap | Test hung on the old code | Client side ended on upstream close; `close()` ends all sockets; `tunnelIdleMs` (default 5 min); `maxConnections` (default 256) |
| R7 | An incident detail with a NUL byte (jsonb rejects it) or a BigInt rolled back `raiseIncident`, so the hold was not set; the hold row could be deleted | Reasoned (Postgres rejects `\u0000` in jsonb; `JSON.stringify` throws on BigInt); test added together with the fix | NUL replaced, BigInt as string, serialisation fallback; `execution_safety` refuses DELETE/TRUNCATE |
| R8 | The incident gate was checked once; a command could still start after an incident raised during the git preflight, and `abortExecution` could not reach a command that had not spawned yet | Reasoned; tests added | Cancel token registered before the first await; gate re-checked right before the command starts |
| R9 | A nested repository (gitlink in the agent-writable index) is inspected by a child git that reads the nested repository's own config — its clean filter ran even with the hardening; plus a concurrent command could change `.git/config` between preflight and call | Reproduced (status and diff --stat; negative control in the test) | `--ignore-submodules=all` on status/diff; one command at a time per Runner (workspace) |
| R10 | A background child holding the output pipes kept `run()` waiting until the timeout (a finished command was reported as timed out) | Reasoned; test added | Result on process exit; pipes closed from this side after a 2 s grace |
| R11 | Smaller: preflight stderr returned unredacted; pooled upstream sockets collected listeners; lower-case percent-encoding missed; `redactDeep` had no depth limit and kept keys | Mixed | stderr redacted; `agent: false`; lower-case variant; depth limit 64 and keys redacted. Script arguments after the script name stay unchecked by design (documented in `argv.ts`); suffix allowlist entries remain a DNS-name exfiltration channel (documented in `egress.ts`) |

Limits after the review (added to §3.1):

| ID | Limit | Consequence |
|---|---|---|
| L3 (updated) | Seatbelt: reads outside the home directory and other mach services stay allowed (allow-default profile) | The container backend (default `factory.sandbox.backend = container`) is the product backend; Seatbelt is the macOS fallback |
| L5 | Seatbelt: a child that leaves the process group (`setsid` / `detached`) survives the group kill | A test documents it; the container backend kills everything in the container |
