# BitCorn Operator Runbook

Operational procedures for treasury operators running BitCorn Lightning installations. Sections are appended as new operator concerns surface in releases; each section is self-contained and references its design source. Operator-facing procedures that span the application + Worker + Cloudflare surfaces live here; per-feature operator setup (e.g., Coinbase Auto-Buy wiring) continues to live in its own dedicated guide under `docs/`.

**Member records lost or damaged?** Follow [RESTORE_TREASURY.md](RESTORE_TREASURY.md). Never uninstall the app.

---

## Cloudflare Tunnel — Production Operation (Stage 4 / v1.16.0+)

**Applies from:** v1.16.0 onward.
**Design source:** `bitcorn-research/specs/2026-05-16-cloudflare-tunnel-hardening.md`; `bitcorn-research/investigations/2026-05-15-worker-rendezvous-reachability-gap.md`.

### Overview

Before v1.16.0, the treasury's `api_url` (the URL members fetch JWT tokens from) was published as the tailnet-private IP of the treasury host. Members on the same Tailscale network as the treasury reached it fine. Members on a *different* tailnet — which is most real-world members, since each Bitcorn member runs their own Umbrel on their own tailnet — fetched the `api_url` from the Cloudflare Worker successfully but then couldn't connect to it. Their `tokenRefresh` polled, hit transport-error, polled again, hit the same error, and never recovered.

v1.16.0 fixes this by exposing the treasury's API through a **named Cloudflare Tunnel** with a stable DNS name on the operator's domain. The published `api_url` becomes `https://treasury.<your-domain>` (or whatever subdomain you pick). Cross-tailnet members hit a Cloudflare-edge address, which routes through the tunnel to your treasury, regardless of where the member sits on the public internet.

**What changes for the operator:**
- A new `cloudflared` container runs alongside the existing Bitcorn services.
- You need a Cloudflare account and a domain whose DNS is hosted on Cloudflare (free tier suffices).
- You publish the new `https://treasury.<your-domain>` URL to the Worker as `TREASURY_API_URL`.
- One new environment variable: `TUNNEL_TOKEN`.

**What does not change for members:**
- No member-side action is required. Members already running v1.15.x self-heal automatically once the Worker's `TREASURY_API_URL` updates — their cached value refreshes on the next 12-hour tick, or sooner if the old URL has stopped responding.

---

### First-time setup

These steps stand up Phase 4 from scratch. Allow about 30 minutes if you're new to Cloudflare Tunnel; under 15 minutes if you've used it before.

**Prerequisites you arrange out-of-band:**
- A Cloudflare account (sign up at `dash.cloudflare.com` if needed — free tier is fine).
- A domain whose authoritative nameservers point at Cloudflare. The domain can be registered through any registrar; what matters is that Cloudflare is the DNS provider. If you're new to Cloudflare, the dashboard walks you through adding the domain and switching nameservers; allow up to 24 hours for nameserver propagation if you're starting from scratch.

#### 1. Create the tunnel

In the Cloudflare dashboard:

1. Navigate to **Zero Trust → Networks → Tunnels → Create a tunnel**.
2. Choose **Cloudflared** as the connector type.
3. Name the tunnel `bitcorn-treasury` (or whatever convention you prefer — see "Multi-treasury operators" below if you run more than one).
4. Save and continue. The next screen shows the tunnel's `TUNNEL_TOKEN` (a long base64-encoded string starting with `eyJ...`).

#### 2. Copy the `TUNNEL_TOKEN`

Copy the full token string. You'll paste it into the Bitcorn environment file in the next step. Don't worry about which CLI install instructions Cloudflare shows you on this screen — the Bitcorn app supplies its own cloudflared container; you only need the token.

#### 3. Add `TUNNEL_TOKEN` to your environment

Open the Bitcorn environment file (the same file holding, on the treasury, `DAYBREAK_EDITOR_SECRET`, etc. — on Umbrel this lives at `~/umbrel/app-data/bitcorn-lightning-node/.env`) and add:

```
TUNNEL_TOKEN=eyJh...<long string from step 2>...
COMPOSE_PROFILES=tunnel
```

The `COMPOSE_PROFILES=tunnel` line activates the cloudflared sidecar; without it, the sidecar stays off and the rest of the stack runs unchanged. Paste the token with **no surrounding quotes** and **no trailing whitespace** — a stray trailing newline will corrupt the token and cloudflared will fail to authenticate.

#### 4. Configure the tunnel's public hostname

Back in the Cloudflare dashboard, on the tunnel's configuration screen:

1. Click the **Public Hostname** tab.
2. Click **Add a public hostname**.
3. Fill in the subdomain (e.g., `treasury`) and select your domain from the dropdown. The full hostname becomes `treasury.<your-domain>`.
4. Set **Type** to `HTTP`.
5. Set **URL** to `bitcorn-lightning-node_api_1:3101`. **This is the gotcha** — see Troubleshooting → "Full container name gotcha" below. Use the full container name (project-prefixed), not just the service name.
6. Save.

Cloudflare automatically creates a CNAME record on the DNS side pointing `treasury.<your-domain>` at the tunnel's internal address. If your zone is configured correctly, this propagates in seconds.

#### 5. Restrict the public hostname to the three member paths (required)

**Do not skip this step.** The tunnel forwards every path to the API, and port 3101 has no caller authentication. Members call exactly three paths through the tunnel, so the public hostname must answer those three and nothing else. Two layers hold that:

- **The app, the source of truth.** The API refuses anything else that arrives by a public name with `421 {"error":"host_not_served"}` (`PUBLIC_NAME_ROUTES` in `app/api/src/index.ts`; `docs/API.md` § Requests by a public name). It needs no setup and covers a new or renamed hostname at once. It is in every release after v1.18.50; on an older one, the rule below is the only layer.
- **This Cloudflare rule, its mirror.** It stops the same requests at the edge, before they reach the node. It lives only in the Cloudflare dashboard — no repo, config file or container carries it — so a new, recreated or renamed tunnel hostname lacks it until you add it. When the app's list changes, change the rule to match, never the other way round.

In the Cloudflare dashboard, for your zone:

1. Go to **Security → Security rules → Custom rules → Create rule**.
2. Name it `treasury-3101-allowlist`.
3. Choose **Edit expression** and paste, with your hostname in place of `treasury.<your-domain>`:

   ```
   (http.host eq "treasury.<your-domain>" and not http.request.uri.path in {"/api/subscription/token" "/api/subscription/status" "/api/subscription/payments"})
   ```

4. Set the action to **Block**, and deploy.

The paths are exact on purpose: members append nothing to the path (the query string is not part of `http.request.uri.path`), and `in {…}` works on the free plan, where regex `matches` does not. Running more than one treasury? Each hostname needs its own rule, or its own `http.host` clause.

You verify the rule in step 8, once the tunnel serves traffic.

#### 6. Start the Bitcorn stack with the tunnel profile

Bring the stack up with the tunnel profile enabled:

```
docker compose --profile tunnel up -d
```

If you set `COMPOSE_PROFILES=tunnel` in step 3, plain `docker compose up -d` works too — the env-var picks up the profile automatically. The `tunnel` profile gates the `cloudflared` service. Without the profile, the cloudflared container does not start — operators who don't want Phase 4 (e.g., domain-less operators, or operators staying on Phase 1) leave `COMPOSE_PROFILES` unset and get the same shape as v1.15.x.

If you run the Bitcorn stack via the Umbrel app store rather than direct `docker compose`, consult the Umbrel-app integration documentation for how to enable the tunnel profile — that wiring is out of scope for this runbook.

#### 7. Verify the tunnel is connecting

Check the cloudflared container logs:

```
docker compose logs cloudflared
```

Within ~30 seconds of startup, you should see lines like:

```
INF Connection registered connIndex=0 ip=<cloudflare-edge-ip> ...
INF Registered tunnel connection connIndex=1 ...
```

If you see authentication errors, the `TUNNEL_TOKEN` is wrong — re-copy from the dashboard and try again. If you see no connection-registered messages and no errors, check your outbound HTTPS connectivity to Cloudflare.

#### 8. Verify the tunnel serves traffic

From an internet-connected machine **that is not on the treasury's tailnet or LAN** (turn Tailscale off on your laptop, or use a phone hotspot or a cloud VM), so the only way to the node is the tunnel. Each check below proves one side of the step 5 rule:

```
# 1. The control on the controls: the node is NOT reachable off the tunnel from here.
curl -s -o /dev/null -w '%{http_code}\n' --max-time 5 http://<treasury-tailnet-ip>:3101/api/node
# expect 000 (no connection). Anything else: this machine can reach the node directly, and the checks below prove nothing.

# 2. Member paths reach the app (the app's own JSON refusal, not a Cloudflare page).
curl -s -w '\n%{http_code}\n' https://treasury.<your-domain>/api/subscription/status
# expect 401 with {"error":"missing",...}: the app answered, and refused the request for carrying no token.

# 3. Every other path is blocked at the edge.
curl -s -o /dev/null -w '%{http_code}\n' https://treasury.<your-domain>/api/admin/members
# expect 403 (a Cloudflare block page). 421 {"error":"host_not_served"} means the app refused it and the rule is missing or names the wrong hostname: fix step 5 before going on. A 200 means neither layer stopped it: stop the tunnel (docker compose stop cloudflared) and report it.

# 4. A dot-segment path does not slip past the rule.
curl -s -w '\n%{http_code}\n' --path-as-is https://treasury.<your-domain>/api/network/payments/../../subscription/status
# expect 403 from the edge, or 421 {"error":"host_not_served"} from the app. A 200 with a JSON list is the treasury's payment ledger: stop and report it.
```

The Worker's `api_url` still points at the *old* URL (whatever it is currently serving — likely your previous Phase 1 ephemeral URL or a tailnet-private IP); that's expected and will be fixed in step 9.

If `curl` returns a Cloudflare error page (e.g., "Argo Tunnel error 1033"), the tunnel isn't routing yet — go back and check steps 4 and 7.

#### 9. Update the Worker `TREASURY_API_URL` secret

Now that you've confirmed the tunnel works, point the Worker at it:

```
cd cloudflare-worker
npm ci
npx --no-install wrangler secret put TREASURY_API_URL
# When prompted, paste:
# https://treasury.<your-domain>
npx --no-install wrangler deploy
```

#### 10. Verify the Worker is publishing the new URL

```
curl https://<your-worker-url>/treasury-info
```

The `api_url` field should now show `https://treasury.<your-domain>`. If it still shows the old URL, the Worker hasn't re-deployed cleanly — re-run `npx --no-install wrangler deploy` and check `npx --no-install wrangler tail` for errors.

#### 11. Restart the treasury to confirm sync

```
docker compose restart api
```

Watch for `[SUBSCRIPTION_KEYPAIR_SYNC] in sync` in the treasury logs (this is the same sync-check log the 5a.1 setup uses; the underlying mechanism is unchanged).

#### 12. Cross-tailnet verification

This is the critical end-to-end test that earlier verification gates can't catch — see the "Verification-discovers-bugs" two-gate policy in `BITCORN_CONTEXT.md` §4. Confirm a real member node on a different tailnet can reach the treasury:

- Have a test member node on a different Tailscale network than the treasury (or any non-treasury network position — a cloud VM works too).
- Confirm the member's Membership panel renders the actual current tier (not "couldn't reach the treasury" — see Troubleshooting → "Members on different tailnets can't reach the treasury" if it does).
- Tail the member's logs and confirm `workerFetch` calls succeed with 200 responses, and `tokenRefresh` completes successfully.

If this works, Phase 4 is live. The remaining cleanup (stopping any Phase 1 ephemeral tunnel you had running) is covered in the Migration section.

---

### Migration from Phase 1 (ephemeral `trycloudflare.com`)

If you've been running the Phase 1 ephemeral tunnel — an unauthenticated `cloudflared tunnel --url ...` process producing a rotating `trycloudflare.com` URL — migrate to Phase 4 with these steps. **Set up Phase 4 in parallel first; only tear down Phase 1 after Phase 4 is verified working.** This keeps member service intact throughout the transition.

#### 1. Complete first-time setup steps 1–8

Set up the named tunnel, path rule included, without yet updating the Worker secret. After step 8, the named tunnel is serving alongside your existing ephemeral one. The Worker still points at the ephemeral URL.

#### 2. Independently verify the named tunnel works

The four checks in first-time setup step 8 should give their expected results. If they don't, debug Phase 4 before going further — your existing members are still being served by Phase 1, so there's no rush.

#### 3. Cut over the Worker secret

`npx --no-install wrangler secret put TREASURY_API_URL` + `npx --no-install wrangler deploy` per first-time setup step 9.

#### 4. Watch members self-heal

Members' cached `api_url` values refresh on the normal 12-hour tick, or sooner if the old ephemeral URL has stopped responding (which it will, once you tear down Phase 1). No member-side operator action is required.

You can confirm self-heal is happening by tailing the member node logs (if you operate one or have a test member) and watching for `tokenRefresh` calls to start hitting the new URL.

#### 5. Wait for safety margin (optional)

Give it 30–60 minutes after the Worker re-deploy. Long enough that any active members have at least one tokenRefresh cycle on the new URL; short enough that you don't forget you have an ephemeral tunnel still running.

#### 6. Tear down Phase 1

Stop the manual `cloudflared tunnel --url ...` process. If you had it running under `systemd`, `tmux`, or similar, terminate it. The named tunnel keeps serving; members are unaffected.

#### 7. Verify cleanup

Run `ps aux | grep cloudflared` (or equivalent for your OS) on the treasury host. The only cloudflared process you should see is the one running inside the Bitcorn docker-compose `cloudflared` service's container (named `bitcorn-tunnel`). If you see a separate process (the old Phase 1 ephemeral), kill it.

---

### Health monitoring

#### Where to look for tunnel health

**cloudflared container logs.** Steady-state look:

```
docker compose logs --tail 50 cloudflared
```

A healthy tunnel logs `Connection registered` for each connector once at startup and then is mostly silent (occasional heartbeats). Repeated `Connection lost` / `Reconnecting` messages indicate trouble.

**Cloudflare dashboard tunnel status.** Zero Trust → Networks → Tunnels → your tunnel. The status column shows `HEALTHY`, `DEGRADED`, or `DOWN`. Click the tunnel for per-connector status and recent connection events.

**End-to-end smoke test.** From any internet-connected machine:

```
curl -s -w '\n%{http_code}\n' https://treasury.<your-domain>/api/subscription/status
curl -s -o /dev/null -w '%{http_code}\n' https://treasury.<your-domain>/api/admin/members
```

The first answering `401` with the app's JSON `{"error":"missing",...}` confirms the full path from public internet → Cloudflare edge → tunnel → treasury API works. The second answering `403` confirms the step 5 path rule still stands; a `421` means the rule is gone or no longer matches the hostname and only the app's own check is refusing — re-add the rule. A `200` means neither layer is refusing: stop the tunnel first.

Any other path, `/health` included, answers `403` or `421` through the tunnel. An uptime check on the public hostname must use `/api/subscription/status` and expect `401`.

#### Common failure signatures

| Symptom | Likely cause | Where to look |
| --- | --- | --- |
| `curl` returns `Cloudflare error 1033` | Tunnel is offline (cloudflared not running or not connected) | cloudflared container logs; Cloudflare dashboard tunnel status |
| `curl` returns `Cloudflare error 502` or similar 5xx | Tunnel is up but can't reach the target (wrong Public Hostname routing target, or the api container is down) | Cloudflare dashboard Public Hostname config; `docker compose ps api` |
| The smoke test's status check returns the app's `401` but member panel shows "Couldn't reach the treasury" | Worker `TREASURY_API_URL` still pointing at the old URL, or member's cached value hasn't refreshed yet | `curl https://<your-worker-url>/treasury-info` and check the `api_url` field; check member's `tokenRefresh` logs |
| cloudflared logs show authentication errors | `TUNNEL_TOKEN` is wrong or has been rotated | Re-copy `TUNNEL_TOKEN` from the Cloudflare dashboard, update environment file, restart cloudflared |
| cloudflared logs show `dial tcp: lookup bitcorn-lightning-node_api_1: no such host` | Routing target uses a name cloudflared can't resolve | Public Hostname target — see Troubleshooting → "Full container name gotcha" below |

---

### Rollback procedures

If Phase 4 deploys badly — named tunnel can't be created, DNS doesn't resolve, traffic isn't routing — you can revert to a Phase 1 ephemeral tunnel in under 10 minutes. This restores member service while you debug the Phase 4 setup at leisure.

#### Fast rollback to Phase 1

1. **Stop the Phase 4 cloudflared container:**

   ```
   docker compose stop cloudflared
   ```

2. **Start an ephemeral tunnel manually:**

   ```
   cloudflared tunnel --url http://bitcorn-lightning-node_api_1:3101
   ```

   This requires cloudflared installed on the host (outside docker). Cloudflare will return a new `<random>.trycloudflare.com` URL in the output.

3. **Update the Worker secret to the ephemeral URL:**

   ```
   cd cloudflare-worker
   npm ci
   npx --no-install wrangler secret put TREASURY_API_URL
   # Paste the new https://<random>.trycloudflare.com URL
   npx --no-install wrangler deploy
   ```

4. **Wait for member self-heal.** Cached `api_url` values refresh within 12 hours or sooner on transport-error.

5. **Diagnose Phase 4 at leisure.** Member service is restored on Phase 1; you have time to figure out what went wrong with the named tunnel before re-attempting.

#### Recovery from a deleted tunnel (worst case)

If the named tunnel is deleted from the Cloudflare dashboard (e.g., by accident, or by a colleague who didn't know it was load-bearing), recovery takes about 20 minutes:

1. Recreate the tunnel in the dashboard with the same name.
2. Copy the new `TUNNEL_TOKEN`.
3. Update the environment file with the new token.
4. Re-add the Public Hostname routing rule (same hostname, same `bitcorn-lightning-node_api_1:3101` target).
   - The step 5 WAF rule `treasury-3101-allowlist` belongs to the zone, not the tunnel, so it survives the deletion. Confirm it still exists and still names this hostname; if you changed the subdomain, edit its `http.host` before the restart below.
5. Re-create or verify the DNS CNAME record (the dashboard usually offers this with one click).
6. Restart the cloudflared container: `docker compose restart cloudflared`.
7. If you kept the same subdomain (e.g., `treasury.<your-domain>`), no Worker secret update is needed.

If you need member service back faster than the 20-minute recovery, use the Phase 1 fallback above (~10 minutes) and recreate the named tunnel afterward.

---

### Troubleshooting

#### Members on different tailnets can't reach the treasury

This is the bug Phase 4 was designed to fix. If you're seeing it after a v1.16.0 deploy, it means Phase 4 isn't fully active.

**Diagnostic checklist:**

1. **Is the Worker publishing the new URL?**
   ```
   curl https://<your-worker-url>/treasury-info
   ```
   Check the `api_url` field. If it's the old URL, run first-time setup step 9.

2. **Is the named tunnel serving?**
   ```
   curl -s -w '\n%{http_code}\n' https://treasury.<your-domain>/api/subscription/status
   ```
   Should return `401` with the app's JSON `{"error":"missing",...}`. A Cloudflare `403` block page here means the step 5 rule does not list `/api/subscription/status` exactly; a `421` means the app's own list does not (`PUBLIC_NAME_ROUTES`); anything else, check tunnel health (above).

3. **Are members getting the new URL on token refresh?** Check a member's `tokenRefresh` logs. The HTTP request should go to `https://treasury.<your-domain>`, not to the old URL. If members are still hitting the old URL, their cached `api_url` hasn't refreshed yet — wait ~12 hours (the natural refresh cadence) or force-refresh via the panel's "Refresh now" button.

#### Full container name gotcha for Public Hostname routing

When you configure the tunnel's Public Hostname in the Cloudflare dashboard, the "URL" field — what cloudflared forwards traffic to — needs to be the **full container name** of the api service's container, not the short service name.

The short service name (`api`) might resolve inside Docker if cloudflared and the api service share a default network. But the bitcorn-lightning-node compose setup joins Umbrel's shared `umbrel_main_network`, where other Umbrel apps may also register a service alias called `api` — that collision risk is what makes the full container name (`bitcorn-lightning-node_api_1`) the safe target. Same discipline as the existing `LOOP_GRPC_HOST: bitcorn-lightning-node_loopd_1` setting in the compose file.

**Wrong (may resolve to the wrong container on Umbrel's shared network, or fail with `dial tcp: lookup ... no such host`):**

```
URL: api:3101
```

**Right:**

```
URL: bitcorn-lightning-node_api_1:3101
```

If you see `dial tcp` errors in cloudflared logs, or if you see `502` responses from Cloudflare with traffic clearly reaching the tunnel, this is almost certainly the cause. Update the Public Hostname URL in the dashboard, save, and re-test.

#### cloudflared container restarts cause brief outage

A `docker compose restart cloudflared` takes about 10–30 seconds for the tunnel to fully re-establish. During this window, in-flight member requests fail with the panel's `transport_unreachable` view. Members self-heal automatically once the tunnel is back; no operator action needed.

If you're doing maintenance and want to avoid this window, you can run a Phase 1 ephemeral tunnel as a backup during the maintenance — but this is overkill for normal cloudflared updates.

#### `TUNNEL_TOKEN` ended up in a git commit

The `TUNNEL_TOKEN` is a credential. If you committed it to a public (or worse, mirrored) repository:

1. Rotate the token immediately: in the Cloudflare dashboard, delete the tunnel and create a new one. (Cloudflare does not provide token-rotation-in-place for tunnels; the rotation is "delete + recreate.")
2. Update `TUNNEL_TOKEN` in the environment file.
3. Update the Public Hostname routing on the new tunnel.
4. Restart cloudflared.
5. Remove the credential from git history per your operational security practice.

Threat-model note: a leaked `TUNNEL_TOKEN` lets an attacker run their own cloudflared and intercept the routing. They cannot, however, forge JWTs (those are signed by the treasury's Ed25519 key) or impersonate the treasury's identity. The blast radius is "MITM the connection between Cloudflare and the operator's network position" — bad, but bounded.

#### Operator wants to verify the tunnel works without disrupting members

The two-line `curl` smoke test under Health monitoring is non-disruptive — two unauthenticated reads, one refused by the app and one by the edge. Run it whenever you want a quick health check. The Cloudflare dashboard's status column is also a good non-invasive indicator.

For deeper diagnostics, the cloudflared container logs are detailed but verbose; consider `docker compose logs --tail 50 cloudflared` rather than tailing live unless you're actively debugging.

---

### Multi-treasury operators

Operators running multiple treasuries (e.g., dev + prod, or per-customer-deployment) need a tunnel naming convention. The recommended pattern:

- **One named tunnel per treasury.** Each treasury's docker-compose has its own `TUNNEL_TOKEN`. No shared tunnel state.
- **Subdomain convention:** `treasury-prod.<your-domain>`, `treasury-dev.<your-domain>`, etc. Each gets its own Cloudflare-side tunnel, its own Public Hostname routing rule, its own DNS CNAME, and its own `http.host` clause in the step 5 WAF path rule.
- **Worker secret naming:** unchanged. Each Worker deployment has its own `TREASURY_API_URL` pointing at that deployment's tunnel.

Per-deployment tunnels keep failures isolated — a problem with one treasury doesn't affect the other. The cost is one `TUNNEL_TOKEN` per treasury; the benefit is independent operation.

---

### What this section doesn't cover

These items are explicitly out of scope for the v1.16.0 runbook:

- **Operators without a Cloudflare-managed domain.** Continue running the Phase 1 ephemeral `trycloudflare.com` URL manually as before; Phase 4 is not available without a managed domain.
- **Cloudflare Access** (per-request auth on top of the tunnel). Not configured: members' nodes call the treasury with no Access credential. This is why the app and step 5's rule both limit the public hostname to three paths: Bitcorn's JWTs authenticate the three member paths only, and every other route on port 3101 has no caller authentication.
- **Tunnel-credential rotation automation.** Manual operator action only — see "TUNNEL_TOKEN ended up in a git commit" above for the procedure when rotation is actually needed.
- **Sync-state visibility in the admin UI.** Continuous Worker-sync-status display is Stage 5b scope; until then, the cloudflared logs and the Cloudflare dashboard are the diagnostic surfaces.

---

*End of v1.16.0 runbook content. Subsequent sub-stages or release work that touches operator concerns will produce additional sections via the same handoff pattern.*

---

## Write Requests From the Shell — JSON Content-Type Required

**Applies from:** the first release after v1.18.18.
**Reference:** `docs/API.md` § Write Requests.

Every write to the API — every `POST`, `PATCH` and `DELETE`, **including ones with no body** — must carry `-H 'Content-Type: application/json'`. Without it the API answers **415 `{"error":"unsupported_content_type"}`** and does nothing. The routes an operator runs by hand, with no dashboard button:

```bash
curl -sS -X POST http://localhost:3101/lnd/sync \
  -H 'Content-Type: application/json'

curl -sS -X POST http://localhost:3101/api/admin/subscription/acknowledge-first-run \
  -H 'Content-Type: application/json'
```

Two `curl` habits now fail: `curl -X POST <url>` alone sends no Content-Type, and `curl -d '…' <url>` alone sends `application/x-www-form-urlencoded`. Add the header to both.

**Cross-site browser writes are refused** with **403 `{"error":"cross_site_refused"}`**: a write whose `Origin` header names another address than the one the node was called at, or one that is not a private address, `localhost` or a `.local` name. `curl` and server-to-server calls send no `Origin` and are unaffected; so is the dashboard, which calls the node at the address it was opened at. If the dashboard's writes start failing with 403 after you reach it through a new hostname (for example a Tailscale MagicDNS `*.ts.net` name), that hostname is not private — use the node's IP or `umbrel.local` instead. Writes from such a hostname already failed the CORS preflight before this change.

**By such a hostname, reads are refused too**, in every release after v1.18.50: anything but the three member paths, asked for by a name that is not an IP address, `localhost` or `.local`, gets **421 `{"error":"host_not_served"}`**. That includes `curl` from a script. Use the node's IP or `umbrel.local`.

Why: a web page on any site could otherwise make your browser send a `text/plain` or form-encoded write to the node without a CORS preflight — including bodiless routes that move funds. The JSON Content-Type cannot be sent cross-site without a preflight, and the preflight only succeeds for the node's own page.

---

## A new member can't get in

The treasury lets in a limited number of nodes an hour that it has never seen
(`app/api/src/subscription/signUpLimit.ts`). Somebody who comes when the places are used up
reads on their Membership panel that BitCorn is taking on a lot of new members, and their node
asks again every 10 minutes. The treasury's log says
`a new node was told to wait: this hour's sign-ups are used up`, and its dashboard shows
"New members had to wait" for a day.

To let one person in at once, however many others are asking: add their Node ID to **Contacts**
on the treasury. Their node gets in the next time it asks.

## Counting a payment by hand

**Applies from:** the first release with migration 096. **Where:** the treasury's Umbrel, in an SSH shell.

The treasury alert **"Membership payment not counted"** means bitcoin arrived at a member's address, but less than the price. The member got no time for it and hasn't been told. A payment at the old price counts by itself for 48 hours after a raise, so what is left is a late one, a wrong amount, or one from before this version.

**1. See what is waiting.** This changes nothing.

```bash
C="sudo docker exec bitcorn-lightning-node_api_1 node dist/cli/count-payment.js"
$C
```

Each payment has a number, `<txid>:<vout>`, then the amount, the member and the date.

**2. Look at one.** Check the name and the amount: a counted payment can't be taken back. This changes nothing either, and says how many days the amount buys at today's price.

```bash
$C <txid>:<vout>
```

**3. Decide.** Count it, with the number of days you want to give (1 to 366):

```bash
$C <txid>:<vout> --days 30
```

The days run from when the payment confirmed, or from the end of what the member has already paid for. It answers with the new date. If that date has passed too, the member is still lapsed.

Or leave it uncounted, if you settled it another way:

```bash
$C <txid>:<vout> --leave
```

Either way the alert ends. A payment you left can still be counted later. Running a command twice, or while the treasury is scanning, does no harm: a payment counts once.

**Then tell the member.** Nothing in the app does.

## Putting a missing member back

**Applies from:** the first release with `put-back-member.js`. **For the helper, not for the reader of the restore guide.** Tried on test records only so far, not on an Umbrel.

After the treasury's records were restored ([RESTORE_TREASURY.md](RESTORE_TREASURY.md)), a member who joined after the copy is missing, and so is what they paid. This gives the treasury their address back, and the treasury counts the payment itself, once and with the right date. Never write a date by hand: the payment would be added to it. **Best before step 9 of the guide,** while members are kept out: after it, the member's node is given a new address.

**1. Get their node ID and their own payment address.** The address is in the list from step 7 of the guide, and in the member's wallet as the one they paid to. **Ask the member how much they paid and when**: with a wrong address, one member gets another's payment, or yours.

**2. Look.** This changes nothing. Compare the amounts and dates it shows with what the member said.

```bash
P="sudo docker exec bitcorn-lightning-node_api_1 node dist/cli/put-back-member.js"
$P <node ID> <address>
```

**3. Do it,** and after a minute run step 2 again: it then says until when they are paid.

```bash
$P <node ID> <address> --put-back
```

It refuses an address the treasury's wallet didn't make, one that belongs to another member, one with no confirmed payment, and a member whose payments are in the records already. If money has arrived at a newer address of the same member, or another member's payment isn't counted yet, it says so and does nothing.

## A counted payment is gone

**Applies from:** the first release with migration 108.

A membership payment counts at its first confirmation. Now and then the network drops the newest block or two for others, and a payment in one can drop out with it. The treasury looks for each new payment at every block until it has 6 confirmations. The alert **"A counted membership payment is gone"** means that it wasn't there at two blocks in a row. The member keeps the membership time.

1. **Wait an hour.** Most such payments confirm again by themselves, and the alert ends.
2. **Still there? Look the transaction up** on mempool.space; its number is in the alert's data (`GET /api/treasury/alerts`, `data.payments[].outpoint`, the part before the colon). "Unconfirmed" means it is waiting again. "Not found", or replaced by another, means that the bitcoin went elsewhere.
3. **Then ask the member to pay again, or leave it.** At stake is what that one payment bought. A new payment counts by itself and adds its own days to those already given. No command takes the time back; the alert ends when it has passed.

---

## Sync Timing Lines in the API Log

**Applies from:** v1.18.8 onward.
**Reference:** `app/api/src/lightning/syncTiming.ts`.

Every 15 seconds the API reads the node's state from LND, and each read (a tick) logs one line, on every node and with no setup:

```
[lnd-timing] tick=412ms getLndInfo=35ms persistPeers=48ms persistChannels=61ms …
```

- `tick` is the whole read. The other figures are its steps, in the order they ran.
- A step's figure includes its database writes, so it is the most LND can have taken, not LND's own time.
- A tick that failed is logged too. The last step shown is the one that failed; the `[lnd]` line beside it says why.
- A `tick` near or above 15000ms means the reads are taking as long as the gap between them. A single step at several seconds points at the LND call to look into.

**How much is logged is the same for every node, and changes only with a release.** `LND_SYNC_TIMING_LEVEL` takes `calls` (the default: the line above), `tick` (the total only) or `off`; anything else counts as `calls`. To change it, change the default in `syncTiming.ts`, or set the variable in `bitcorn-lightning-node/docker-compose.yml`, and ship it. Never ask a member to set it on their node.
