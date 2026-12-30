# Discovery TLS — remote validation report (fork.4)

**Date:** 2026-11-23 · **Host:** `rocky@100.123.76.106` (Tailscale; vmd208443.contaboserver.net) · **Runtime:** rootless Podman 5.8.2 (uid 1000)
**Deployed:** `1.0.1-fork.4` — api digest `0cea79eb…879a`, dashboard `9de2585a…4bb9`, edge `53d07698…f6a0` (host network :80/:443, public origin `185.182.184.116`, Tailscale `100.123.76.106`)
**Scope:** the PR #26 fixes (vhost TLS drift detection & repair, wildcard stopped-requester gate, Configure TLS UI) against live Cloudflare (`containerpub.com` / `b2f04038fb95e595498567547ffe748a`, credential ref `cred_4tFBS7OSEMW759xB`).
**Method:** repository-derived API routes (`apps/api/src/modules/discovery/discovery.routes.ts`), labels (`packages/core/src/discovery-config.ts`), and the procedures in `openship-tls-fork3-recap.md`. No local Openship/Podman, no code changes, no deploys during testing. Tokens were read server-side from the operator config and never printed; the dashboard was never given credentials.

## 1. Baseline — PASS

| Check | Result |
|---|---|
| Deployed version | `1.0.1-fork.4` on all three containers (reviewed UI + drift fixes **are** deployed — nothing blocked) |
| API health | `GET /api/health` → `{"status":"ok"…}`; operator Bearer auth working |
| Discovery | enabled, sweep 60 s, last scan clean, 1 pre-existing service (`id:discovery-demo`, retained 503, LE YE2 exp 2027-02-13) |
| Edge | `openresty -t` successful; dashboard via CF 307; demo retained page 503 + `Cache-Control: no-store` |
| Server TLS default | `letsencrypt` (preserved; flip-tested in §2 and restored) |
| DNS | `tls-a/tls-b/tls-defer.sites.tests.dev.containerpub.com` resolve via the proxied wildcard (CF 188.114.x); `test.dev.containerpub.com` has its exact proxied record |
| CLI context | local `openship` CLI context **`kahuna`** verified (`openship status` → Health ok, self-hosted); discovery has no CLI subcommands, so testing used the API routes directly |

## 2. Results table

| # | Case | Result | Key evidence |
|---|---|---|---|
| 1 | Baseline (versions, auth, edge, defaults) | **PASS** | table above |
| 2 | Discovery TLS UI | **PARTIAL** — API contract + deployed bundle PASS; interactive GUI **NOT TESTED** (no dashboard login credentials this session) | bundle `6122-d4bb4117…js` contains `Configure TLS` ×2, `Save configuration`, `Ensure certificate`, `Retry certificate work`; `defaultProvider` chunks present. API behaviors the drawer drives: policy GET shows desired/installed provider, state, expiry, `cloudflare{credentialId,zoneId,zoneName,validityDays}`; service GET shows declared wildcard + port/network (`published-port 9742/9743`); invalid PUTs → `400 VALIDATION_ERROR` (missing cloudflare block) and `502 CLOUDFLARE_API_ERROR` "Could not route to …/zones/deadbeef…" (bogus zone) with **policy untouched** in both; server default `letsencrypt→cloudflare-origin-ca→letsencrypt` both 200, restored |
| 3 | Let's Encrypt exact (re-enrolled `test.dev.containerpub.com`, retained material) | **PASS** | ensure → `200 skipped/already_valid/exact` (zero new certbot orders); origin curl **without `-k`** → `HTTP 200` + body, openssl `verify return 0` against system roots; LE YE1 serial `05E46A43…3274D`, fp `67:E2:C3:55…3F:43:2F`, exp 2027-02-19; op `dtop_Yd_hAdG6` complete (reconciler auto-enqueued, reused) |
| 4 | Cloudflare Origin CA exact (switch on the same host) | **PASS** (origin) / **FAIL (public, known environment gap)** | PUT 200 (preflight verified zoneName `containerpub.com`), ensure `202 queued` `dtop_i3Utl6C` → complete, `activeProvider` advanced only after activation; origin: chain verified with repo-pinned CF Origin CA roots (`verify return 0`), SAN `DNS:test.dev.containerpub.com`, serial `18064FEE…00A28` **==** inventory `certificate_id` hex, fp `84:02:66:3D…CB:91:75` **==** inventory fingerprint, exp 2027-11-23; repeat ensure → `200 skipped`; public HTTPS via CF → **TLS alert 40** (Universal SSL covers only `containerpub.com`+`*.containerpub.com`; `*.dev.containerpub.com`-depth has no edge cert) — unchanged known Cloudflare prerequisite, NOT an Openship defect; no `-k` used anywhere |
| 5 | Shared wildcard reuse (`tls-a`, `tls-b` under `*.sites.tests.dev.containerpub.com`) | **PASS** | one shared issuance row (cert id `5512157479…5344`); both consumers `PUT`+`ensure` → ops `dtop_EntiOacX`, `dtop_UlAAvN8` complete via **reuse**, issuance rows stayed 4 (zero new certs); both vhosts select `/etc/letsencrypt/live/*.sites.tests…/` (never bootstrap — fork.4 route registration resolves inherited material at write time); both origins serve **identical** cert (serial `608D5E76…8FB820`, fp `6C:DD:21:EB…83:59:64` = inventory); new consumers' vhosts were **born on the pattern** — the bootstrap-vhost window only exists when the pattern material is absent at first apply (reproduced historically on fork.3) |
| 6a | Stopped consumer: retained page + valid TLS (`tls-b` stopped) | **PASS** | after one sweep: `containerRunning: false`, route retained; origin → `HTTP 503` + `Cache-Control: no-store` + unbranded "Application temporarily unavailable" page (comment-stripped body has no product name); HTTPS cert unchanged (serial `608D5E76…`); ensure while stopped (valid material) → `200 skipped`; issuance rows unchanged |
| 6b | Certificate work defers while backend stopped (`tls-defer`, exact LE, created stopped, no material) | **PASS** | ensure → `202 deferred` op `dtop_yS3JOWi`, reason "…not running; certificate work waits for a running backend."; on start: auto-resumed (`202 already_queued`, same durable lineage), LE issued YE1 `CN=tls-defer.sites.tests…`, exp 2027-02-21, op complete — one new LE cert consumed for this proof (bounded, recorded) |
| 6c | Route recovery on restart | **PASS** | `tls-a` + `tls-b` restarted → both `run: true / apply: applied / ssl: active`, both origins again on shared serial `608D5E76…` |
| 6d | Stopped original requester + running sibling (fork.4 gate fix) | **PARTIAL** | ensure-level: stopped requester with valid material correctly `skipped` (no work exists); **worker-level** sibling selection proven in case 7b (audit-enqueued op for the STOPPED `tls-a` completed in 1 attempt while `tls-b` ran). The queue-race variant (requester stops between queueing and claim) was not deterministically reproducible via the public API without inducing real issuance — see Remaining steps |
| 7a | Drift repair via explicit Ensure (running `tls-b`; vhost rewritten to the `test.dev.containerpub.com` LE pair — wrong-cert serving state) | **PASS** | ensure → `202 queued` (not skipped — the fork.4 vhost-selection probe detected drift); after backoff retry op `dtop_fN9LDEp2` attempts **2** → complete; vhost back on `/etc/letsencrypt/live/*.sites.tests…/`; served serial back to `608D5E76…`; **issuance rows still 4 — zero new certificates** |
| 7b | Drift repair via periodic audit + worker sibling selection (`tls-a` **stopped**, vhost drifted, no ensure called) | **PASS** — the fork.3-deadlock scenario now self-heals | a NEW op `dtop_H7YG08j` appeared on its own (audit-enqueued, hostname = stopped `tls-a`, wildcard, attempts 1, complete); worker selected the running sibling (`tls-b`) and repaired the stopped host's retained vhost to the pattern; zero issuance. On fork.3 this op deferred forever |
| — | Due renewal / rotation firing, crash recovery mid-install, failed-reload rollback, policy-change races | **NOT TESTED** | cannot be safely forced on shared infrastructure without changing the clock, expiring real certificates, or injecting reload failures; do not treat unit tests as live evidence |

**Totals this run:** 9 durable operations, all `complete` (2 with retries: `dtop_fN9LDEp2` ×2, others ×1). New certificates: 1× CF Origin CA (exact, test.dev) + 1× LE (tls-defer) + 1× LE (restore of test.dev — switch-back requires a fresh order because the switch replaced the lineage files). Everything else was reuse.

## 3. Bugs found

None in Openship. Two environment/tooling items, both documented so nobody chases them:

### 3.1 Cloudflare edge-certificate prerequisite (pre-existing; blocks public HTTPS for deep test hosts)

**What:** a visitor browser connecting to `https://test.dev.containerpub.com/` (or any
`*.<x>.containerpub.com` name with two+ labels below the apex) fails **inside Cloudflare**
before reaching our origin:

```text
TLS alert 40 (handshake_failure)
curl: (35) LibreSSL/3.3.6: error:1404B410:SSL routines:ST_CONNECT:sslv3 alert handshake failure
```

**Why:** the TLS path is two independent connections — `browser → Cloudflare edge` and
`Cloudflare → Openship origin`. Cloudflare's free **Universal SSL** certificate covers only
`containerpub.com` + `*.containerpub.com` (ONE label below the apex). It is presented for
`containerpub.com`/`www.containerpub.com` (verified: Google Trust Services WE1), but for
SNI `test.dev.containerpub.com` Cloudflare holds **no matching certificate at all** and kills
the handshake (alert 40) — this is not even a “-k would fix it” situation; there is nothing
to verify against.

**What still works despite it (observed):** plain HTTP through Cloudflare (`:80` → 301), and
`/.well-known/acme-challenge/*` passthrough (502 = forwarded to origin) — which is why
Let's Encrypt HTTP-01 issuance works fine for these hostnames. The **origin side is always
valid**: direct SNI connections to `185.182.184.116` / `100.123.76.106` serve trusted LE or
verified Origin CA certificates (all §3–§7 origin results). A valid Origin CA certificate is
by design trusted only by Cloudflare, never by browsers — the two segments must be judged
separately.

**Scope of impact:** every test hostname at `*.dev.containerpub.com` or
`*.sites.tests.dev.containerpub.com` depth; also any future `*.sites.containerpub.com`-style
platform suffix (still two+ labels). Production one-label names (`foo.containerpub.com`) are
covered by Universal SSL and unaffected.

**Fix (Cloudflare-side, operator decision — not an Openship change):**
- **Advanced Certificate Manager (ACM, ~$10/month/zone):** order an edge certificate that
  explicitly lists the needed deep names, e.g. `dev.containerpub.com`,
  `*.dev.containerpub.com`, `*.sites.tests.dev.containerpub.com`. Cloudflare handles DCV for
  zone-hosted names automatically; issuance is minutes. This is the targeted fix.
- **Total TLS** (~$10/month/zone): zone-wide automation alternative — check current
  Cloudflare docs for multi-level depth coverage before relying on it; ACM is the safe choice
  for our deep suffixes.
- A custom uploaded edge certificate (Business+ plans) also works.

Once the edge cert exists, no Openship-side change is needed: proxied wildcard DNS, Full
(strict), and valid Origin CA origin material are all already in place — public HTTPS
starts working immediately.

### 3.2 Local `openssl` fingerprint corruption with combined flags (tooling, not product)

**Corrected attribution:** this is **Homebrew OpenSSL 4.1.0** (`/opt/homebrew/bin/openssl`,
which shadows `openssl` on PATH) — *not* LibreSSL as first reported in the fork.3 notes
(the “LibreSSL/3.3.6” string seen earlier belongs to macOS `curl`'s TLS backend and is
unrelated to this CLI bug).

**Symptom:** when `-ext` is combined with `-fingerprint` in ONE `openssl x509` invocation,
OpenSSL 4.1.0 prints a **wrong SHA-256 fingerprint** while the serial stays correct. Two
occurrences during validation produced false “served ≠ inventory” mismatches; clean reads
always matched the database exactly (the product data was never wrong).

**Reproduced at will** (same certificate, serial `06D45760…` from the dashboard vhost):

| Binary | Invocation | Fingerprint |
|---|---|---|
| VPS OpenSSL 3.5.8 (cert on disk — ground truth) | `-serial -fingerprint -sha256` | `AE:CB:11:86…F0:B6:23:F5:0E` ✓ |
| local LibreSSL 3.3.6 (`/usr/bin/openssl`) | `-serial -fingerprint -sha256` | `AE:CB:11:86…` ✓ (`-ext` unsupported → usage error) |
| local OpenSSL **3.6.1** (`openssl@3`) | `-serial -fingerprint -sha256 -ext subjectAltName` | `AE:CB:11:86…` ✓ + SAN ✓ |
| local OpenSSL **4.1.0** (`openssl` on PATH) | `-serial -fingerprint -sha256` | `AE:CB:11:86…` ✓ |
| local OpenSSL **4.1.0** | `-serial -fingerprint -sha256` **`-ext subjectAltName`** | `08:96:98:93…` ✗ **corrupt** |

**Workaround / protocol:** never combine `-ext` with `-fingerprint` in one invocation — run
separate single-purpose reads (`openssl x509 -noout -fingerprint -sha256` and
`openssl x509 -noout -ext subjectAltName`), or use `openssl@3`, or read the PEM on the VPS.
Cross-check with the certificate serial (it stayed truthful in every corrupted read).
Consider filing the OpenSSL 4.1.0 `x509` multi-option issue upstream.

## 4. Cleanup status — DONE

- All 4 test services forgotten via `DELETE` (default forget; certificates retained by design): `{"forgotten":true}` ×4; final rescan clean; discovery back to just `id:discovery-demo`.
- Containers `osc-val-{exact,wilda,wildb,defer}`, network `osc-val-net`, temp files, vhost snapshots (`/tmp/osc-tls-{a,b}.conf.bak` via sudo), and the token helper removed. No production vhosts, certificates, or defaults touched.
- `test.dev.containerpub.com` restored to **letsencrypt** (active; fresh YE2 serial `063C7846…157`, exp 2027-02-21). Its two retired CF Origin CA certificates (ids `7208040996…2759` and `1371565458…5880`) are marked `retired` — the sweep cleanup revokes replaced certificates (validated flow); confirm in the Cloudflare dashboard if desired.
- Shared wildcards `*.sites.tests.dev.containerpub.com` (`5512157479…`) and `*.canary2.sites.tests.dev.containerpub.com` (`3367171456…`) remain **active at Cloudflare** as intentional shared test material (expires 2027-11); revoke manually at Cloudflare if no longer wanted.
- Server TLS default restored to `letsencrypt`; unrelated domains verified unchanged after every phase (containerpub sites `200`, dashboard `307`, demo cert byte-identical).

## 5. Remaining validation steps

1. **Interactive UI pass** (needs dashboard login credentials): open Discovery → service menu → *Configure TLS*; confirm desired/installed provider, expiry, wildcard source, port/network render; Save vs Ensure/Retry as separate actions; invalid preflight keeps the draft; completed work clears transition messaging without reopening; background updates preserve unsaved edits. Server-default control was verified at the API level only.
2. **Queue-race sibling gate**: queue a wildcard op and stop the requester before the worker claims it (needs scripted timing or a test hook); current live evidence is the audit-driven variant (7b).
3. **Due renewal/rotation**, **crash recovery mid-install**, **failed-reload rollback**: still untested live by design (unsafe to force on shared infra); unit coverage exists in-repo.
4. Optional hardening check: confirm the two `retired` test.dev CF certificates show as revoked in Cloudflare.
