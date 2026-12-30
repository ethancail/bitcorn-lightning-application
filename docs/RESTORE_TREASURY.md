# Restore the treasury's member records

Use this when the treasury's records are lost or damaged: members missing, the Members page failing, or the BitCorn app not starting. The treasury may also warn "The member records may be damaged", "Member records may be missing" or "The safe copies can't be read": if that warning is still there after an hour, ask for help before you start. It puts back the last good copy the treasury made of itself. It takes about 20 minutes, and members wait meanwhile: nobody is charged and nobody is cut off.

The bitcoin and the channels are not in these records. Nothing here touches them.

**The copies are on the treasury's own disk.** They help against damage and mistakes, not when the machine or its disk is lost.

> **Nobody has run these steps on an Umbrel yet.** Every step marked ⚠ is untried there. The commands were run on a development machine, with stand-ins for Umbrel's own. If a step does not show what it should, stop there and ask for help. Waiting is safe.

**Never do these:**

- **Never uninstall BitCorn.** It deletes the records and every copy.
- **Never send "acknowledge first run"** (`/api/admin/subscription/acknowledge-first-run`). Members would get new addresses that their own nodes refuse to pay.
- **Never use Umbrel's full restore for this.** It replaces the whole machine, and the Lightning channels are not in its backup.
- **Never delete a folder** until step 10.

## The steps

Sign in to the treasury over SSH. Paste one block at a time, in the same window. **Keep that window open until step 9.** If it closes after step 4, stop and ask for help: the copies are safe in `db-copy-before-…`.

**1. Find the copies.**

```bash
A=/home/umbrel/umbrel/app-data/bitcorn-lightning-node; T=$(date +%Y%m%d-%H%M)
sudo ls -l $A/data/db-copy
```

Shows one or two files like `bitcorn-000123-2027-01-05T10-00-00Z.sqlite`. The time is UTC; the higher number is newer. Leave the small files beside them, such as `since.txt`. A name that starts with `unreadable-` is a bad copy, and step 4 passes over it. *None there?* ⚠ Umbrel's own backup has them only if somebody set it up. Look at Settings > Backups on the Umbrel. If a backup is listed, look inside it for `bitcorn-lightning-node/data/db-copy` and put its files in that folder. *No backup, or none in it?* Stop and ask for help.

**2. ⚠ Stop BitCorn.**

```bash
sudo umbreld client apps.stop.mutate --appId bitcorn-lightning-node
sudo docker ps | grep -E 'bitcorn-(lightning-node|tunnel)' || echo STOPPED
```

Shows `STOPPED`. If it lists anything, wait a minute and run the second line again. Go on only at `STOPPED`.

**3. ⚠ Keep members out while you check.**

```bash
sudo sed -i 's/^COMPOSE_PROFILES=/#COMPOSE_PROFILES=/' $A/.env
sudo grep COMPOSE_PROFILES $A/.env
```

Shows `#COMPOSE_PROFILES=tunnel`, with the `#`. This keeps out members who come in through the public address. One on your own Tailscale network can still get in.

**4. Put the newest copy in place.** The old records and the copies are moved aside, not deleted.

```bash
sudo mv $A/data/db $A/data/db-broken-$T
sudo mv $A/data/db-copy $A/data/db-copy-before-$T
sudo mkdir -m 700 $A/data/db
C=$(sudo ls $A/data/db-copy-before-$T | grep -E '^bitcorn-[0-9]{6,}-.*Z\.sqlite$' | sort | tail -1); echo "$C"
sudo cp $A/data/db-copy-before-$T/$C $A/data/db/bitcorn.sqlite
sudo chmod 600 $A/data/db/bitcorn.sqlite
sudo ls -l $A/data/db
```

Shows the copy's name, then exactly one file, `bitcorn.sqlite`. `cannot stat … data/db` is fine if the records were gone altogether. If a `-wal` or `-shm` file is beside it, stop: it would silently bring the damaged records back.

**5. ⚠ Check it, and turn auto-buy off**, so it can't repeat a buy the copy has forgotten.

```bash
S=$(date +%s)
I=$(sudo grep -m1 -oE 'ghcr\.io/ethancail/bitcorn-lightning-application/api:[^[:space:]"]+' $A/docker-compose.yml)
sudo docker run --rm -i --network none -w /app -v $A/data:/data $I node - <<'EOS'
try {
  const d = new (require("better-sqlite3"))("/data/db/bitcorn.sqlite", { fileMustExist: true });
  const n = (t) => d.prepare("SELECT COUNT(*) n FROM " + t).get().n;
  console.log("check:", d.pragma("integrity_check", { simple: true }), "| members:", n("subscription"), "| payments:", n("subscription_payment"));
  console.log("auto-buy was", d.prepare("UPDATE autobuy_config SET enabled = 0 WHERE enabled = 1").run().changes ? "ON, now off" : "off");
} catch (e) { console.log("check: BAD,", e.message); }
EOS
```

Shows `check: ok` and the number of members. Write down whether auto-buy was on. *One or two members fewer than you expect?* They can be people who joined after the copy: write down who is missing, and go on. *Many fewer?* Stop and ask for help.

*Not `check: ok`?* This copy is bad. If step 1 showed two, put the older one in place:

```bash
sudo mv $A/data/db $A/data/db-bad-copy-$T
sudo mkdir -m 700 $A/data/db
C=$(sudo ls $A/data/db-copy-before-$T | grep -E '^bitcorn-[0-9]{6,}-.*Z\.sqlite$' | sort | tail -2 | head -1); echo "$C"
sudo cp $A/data/db-copy-before-$T/$C $A/data/db/bitcorn.sqlite
sudo chmod 600 $A/data/db/bitcorn.sqlite
sudo ls -l $A/data/db
```

Then run the first block of step 5 again. *Still not `ok`, or was there only one copy?* Stop and ask for help.

**6. ⚠ Start BitCorn.** Wait two minutes.

```bash
sudo umbreld client apps.start.mutate --appId bitcorn-lightning-node
sleep 120; sudo docker logs --since "${S:?the window was closed, ask for help}" bitcorn-lightning-node_api_1 2>&1 | grep "first look for payments done"
```

Shows one line, `first look for payments done`. Until then the treasury answers no member. *Nothing shown?* The Lightning Node is locked or still catching up. Unlock it or wait, then run the second line again without the `sleep`.

**7. ⚠ Look for payments the copy doesn't know.** The treasury finds a missing payment by itself, also when it has spent those coins. This checks it, and shows money from people the copy doesn't know.

```bash
sudo docker exec -i -w /app bitcorn-lightning-node_api_1 node - "${C:?the window was closed, ask for help}" <<'EOS'
const d = new (require("better-sqlite3"))("/data/db/bitcorn.sqlite", { readonly: true });
const who = new Map(d.prepare("SELECT deposit_address a, member_pubkey m FROM subscription").all().map((r) => [r.a, r.m]));
const known = new Set(d.prepare("SELECT txid FROM subscription_payment WHERE txid IS NOT NULL UNION SELECT txid FROM subscription_pending_attribution").pluck().all());
const [, day, hour, min] = /(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)/.exec(process.argv[2]);
const since = Date.parse(day + "T" + hour + ":" + min + "Z") - 2 * 3600e3;
const lnd = require("/app/dist/lightning/lnd.js");
Promise.all([lnd.getLndChainTransactions(), lnd.getLndChainAddresses(60000)]).then(([{ transactions }, addresses]) => {
  const own = new Set(addresses), list = (l) => "\n" + l.join("\n"), to = (t) => t.output_addresses || [];
  const lost = transactions.filter((t) => t.is_confirmed && !known.has(t.id)).flatMap((t) => to(t).filter((a) => who.has(a)).map((a) => [t.created_at, who.get(a), t.id].join("  ")));
  const other = transactions.filter((t) => Date.parse(t.created_at) >= since && !t.inputs.some((i) => i.is_local)).flatMap((t) => to(t).filter((a) => own.has(a) && !who.has(a)).map((a) => [t.created_at, t.tokens + " sats", a, t.id].join("  ")));
  console.log("MEMBERS IT KNOWS:", lost.length ? "NOT CREDITED" + list(lost) : "ALL CREDITED (" + transactions.length + " wallet transactions read)");
  console.log("OTHER MONEY SINCE THE COPY:", other.length ? other.length + list(other) : "NONE");
  process.exit(0);
}).catch((e) => { console.log("COULD NOT CHECK:", e.message || JSON.stringify(e)); process.exit(1); });
EOS
```

Shows `MEMBERS IT KNOWS: ALL CREDITED` and `OTHER MONEY SINCE THE COPY: NONE`. Two lines with `DEP0123` may come first: that warning is harmless. *`COULD NOT CHECK`?* Run it again in a minute.

- *`NOT CREDITED`?* **Stop here and leave members out.** A member in that list who uses auto-pay could be charged again. Ask for help and send the list.
- *A number and a list after `OTHER MONEY`?* Bitcoin came in at an address that belongs to no member the treasury knows. It can be yours: a deposit, an auto-buy, a Loop Out, a closed channel. Or somebody joined after the copy was made and has paid. *Any line you can't explain as your own?* **Leave members out,** ask for help and send the list.

**8. Look at the Members page.** Names and paid-through dates are the ones you expect. *Somebody missing?* They joined after the copy was made, and may have paid. Leave members out and ask for help, with their name, and their node ID if you have it. Don't ask them to pay again.

**9. ⚠ Let members in, and turn auto-buy back on.**

```bash
sudo sed -i 's/^#COMPOSE_PROFILES=/COMPOSE_PROFILES=/' $A/.env
sudo umbreld client apps.restart.mutate --appId bitcorn-lightning-node
sleep 120; sudo docker ps | grep bitcorn-tunnel
```

Shows one line for `bitcorn-tunnel`. Members come back within a few minutes. If auto-buy was on in step 5, look at the exchange for the last buy first, then press **Enable** on the Auto-Buy page.

**10. After a week with everything right,** delete the folders step 4 moved aside, `db-broken-…` and `db-copy-before-…` in `/home/umbrel/umbrel/app-data/bitcorn-lightning-node/data`, and `db-bad-copy-…` if there is one. They hold members' private records. By then `db-copy` holds new copies.
