# Auto-Buy — Operator Setup Guide

A checklist for wiring up Auto-Buy on a BitCorn Lightning node: on Coinbase (Steps 1–5 below), or on Kraken ([§ Kraken](#kraken)).

**Active work: ~30 minutes.** Two waiting periods land in between: Coinbase's hold on a new address (48 hours) and the first sweep after a buy (72h). The hands-on steps fit in one sitting.

## Prerequisites

- Verified **coinbase.com** account (KYC complete) with a USD or USDC balance ≥ $10
- Operator access to the BitCorn Lightning dashboard with the **Treasury** role
- Phone or hardware key registered for Coinbase 2FA
- BitCorn Lightning app installed and running on Umbrel

## Step 1 — Create a CDP API Key

1. Go to **portal.cdp.coinbase.com** and sign in with your normal Coinbase login. *No separate developer account is required* — same credentials, same KYC.
2. Click **Create API key**.
3. Nickname it `BitcornAutoBuy`. Project: `Primary` is fine.
4. **CRITICAL — Advanced Settings → Signature algorithm**: select **ECDSA**, *not* the default Ed25519. The BitCorn scheduler signs with ECDSA only; Ed25519 keys won't save. (Coinbase's own dialog flags this for Advanced Trade users.)
5. **API restrictions** — enable all three:
   - **View** (read balances)
   - **Trade** (place buy orders)
   - **Transfer** (withdraw BTC)

   A key missing **Transfer** passes save-time verification but fails at the sweep step, 72h or more after the buy (the sweep runs only on its weekday). Auto-Buy shows an alert when it does, and the bitcoin stays on Coinbase. Auto-Buy uses Transfer only to send your bitcoin to your node's own address; [Step 3](#step-3--whitelist-the-deposit-address-on-coinbase) adds that address to Coinbase's withdrawal allowlist.
6. **IP allowlist** — optional. If you have a static home IP, add it (`curl ifconfig.me` from your Umbrel host). Most residential ISPs rotate; leave blank for unattended operation. JWT signing is the real auth boundary.
7. Click **Create**. Coinbase downloads a JSON file. Keep it — you can't re-download it.

## Step 2 — Connect the Key in BitCorn

1. Dashboard → **Auto-Buy** in the sidebar.
2. The Coinbase Integration card shows "Disconnected" with a textarea.
3. Open the downloaded JSON, copy the entire contents (including braces), paste into the textarea.
4. Click **Save & Connect**. Card flips to "Connected, not whitelisted" and shows your dedicated deposit address (`bc1q...`).

## Step 3 — Whitelist the Deposit Address on Coinbase

The address in the BitCorn card has to be on Coinbase's withdrawal allowlist. **This entire step happens on coinbase.com, not in our UI** — the "I've whitelisted this in Coinbase" button only flips a local flag.

1. Sign into **coinbase.com** → your profile → **Settings**.
2. Select **Allow list**.
3. If allowlisting is off, turn it on: select **Enable Allowlisting** and follow the prompts. Coinbase asks for your 2FA; there's no API path around it.
4. Select **Add address**, choose **Bitcoin (BTC)** and paste the BitCorn deposit address.
5. Select **Add address** again and confirm.
6. **Coinbase holds a new address for 48 hours before it can send to it** ([Coinbase's page](https://help.coinbase.com/en/coinbase/managing-my-account/other/address-book-allowlist)). Its **Date added** column shows when the address is ready. This activation hold runs in parallel with the rest of setup; nothing else blocks on it.
7. Back in BitCorn → click **I've whitelisted this in Coinbase**. Card flips to "Connected & Whitelisted".

## Step 4 — Configure Strategy

Still on the Auto-Buy page, open the **DCA Strategy** tab. The **Strategy** panel sets the pace of buying:

- **Base unit (USD)** — amount per buy. Use `$2` for the first smoke test.
- **Frequency** — `Daily` for testing.
- **Currency** — which balance the buy spends, where the exchange offers a choice.

Click **Save Strategy**.

**How each buy's amount is chosen (fixed).** At each due buy the node takes Coinbase's BTC spot price (it must have been fetched within the last 15 minutes), divides it by the power-law fair value for that UTC date, and picks a fixed multiplier for the ratio: below 0.5 → 3×, 0.5 to 0.7 → 2×, 0.7 to 1.4 → 1×, 1.4 to 2.0 → 0.5×, 2.0 to 3.0 → 0.25×, 3.0 or above → no buy. The buy is base × multiplier. The tiers are not editable: the backtest covers only these. Because 3× can last for months, keep up to 3 × base available for each buy; when you save, the page warns if 3× at your frequency would run into a safety cap.

**When the funds are short: partial buys.** If the balance can't cover the buy, Auto-Buy buys what it can instead of skipping. The order is the balance less room for the exchange's fee (Kraken 0.80%; Coinbase 1.20%, provisional until checked on a real account), rounded down to the cent, and never more than base × multiplier. So a full buy needs a little more than the buy itself: about $100.80 on Kraken or $101.20 on Coinbase for a $100 buy. A partial is placed only if it reaches the exchange's minimum (Coinbase's is read from Coinbase, $1.00 if it can't be read; Kraken's from Kraken, and if Kraken's can't be read no partial is placed). Below the minimum, or with nothing to spend, the buy is skipped (**LOW FUNDS** in the history) with an "insufficient funds" alert. Each partial raises a "Partial buy" alert, "bought $X of $Y; $Z short", which stays until a full buy goes through; the history keeps the intended amount, shows the filled amount, and gives the reason "Partial buy: $X ordered". The safety caps weigh the full amount: a buy over a cap is skipped, even if a partial would fit. Catching up missed buys is never partial: short of funds (fee room included), it is refused.

**When a due buy does not happen.** When the membership has lapsed the buy is skipped and recorded, with an alert. When the node can't tell (it was off for a day, or can't reach the treasury) the buy waits, with one alert, and is made once the membership is confirmed again. Without a spot price fetched in the last 15 minutes the buy waits and is retried every 15 minutes, with one alert for the outage; a buy that waits past its own next date is still made once, at that day's price, and the dates it passed over are recorded as missed and can be bought later from the missed-buys block.

**The safety caps are not configurable.** The single-buy, rolling 7-day and rolling 30-day caps are fixed code defaults in this release; `app/api/src/config/env.ts` is the source of truth for their values. They cannot be changed from the UI or from the Umbrel `.env` — the node's `docker-compose.yml` does not pass them into the API container, so a value set in `.env` has no effect. What you control is the pace above: base unit and frequency. For a small first test, keep the base unit small.

**To turn auto-buy off**, click **Pause** in the master control at the top of the Auto-Buy page; it is there on every tab. That stops the scheduler from placing new buys until you click **Enable** again. If the node doesn't answer, the page looks for itself whether Auto-Buy is paused, and says so if it can't tell. Editing `.env` does not turn it off: `AUTOBUY_ENABLED` is set to the literal `"true"` in the node's `docker-compose.yml`, not read from `.env`.

## Step 5 — Enable & First Buy

1. **Check that the address was added in Step 3.** Its 48-hour hold ends before the first sweep, which comes 72 hours or more after the buy. If the address isn't on the allowlist, or was added later than that allows, the buy still succeeds but Coinbase rejects the sweep.
2. On the **DCA Strategy** tab, click **Enable** in the master control at the top of the page. With changes you haven't saved, nothing starts and the page asks you to save first.
3. Click **Execute Now** and confirm. It places your next scheduled buy now, and the schedule restarts from it. It is refused while Auto-Buy is paused, while a tick is running, while a buy's outcome is being checked, and when the scheduled buy you pressed for has already run. Just before the buy the page asks the node for its plan: with changes you haven't saved, a plan changed elsewhere, or no answer, nothing is bought. If your node's answer doesn't arrive, the page finds out what happened before the button works again.
4. Watch the Purchase History row walk through the states:

   ```
   PLACED → FILLED → AWAITING-WITHDRAW → (T+72h) SWEEP → WITHDRAWING → WITHDRAWN
   ```

5. Live debug from Umbrel:

   ```bash
   sudo docker logs -f bitcorn-lightning-node_api_1 | grep autobuy
   ```

## Common Failure Modes

| Symptom | Cause | Fix |
|---|---|---|
| "That isn't a Coinbase key Auto-Buy can use" on Save | Ed25519 key (default), or the JSON was cut short. Nothing was saved | Recreate as ECDSA, and paste the whole file |
| `verification_failed` on Save | Missing View permission, or wrong key type | Regenerate key with View + Trade + Transfer, ECDSA |
| `failed_buy` row in history | Missing Trade permission | Check permissions |
| "Partial buy" alert, "bought $X of $Y; $Z short" | The balance covered only part of the buy (fee room included) | Deposit USD (or USDC) via coinbase.com |
| "Low funds on Coinbase" | What your next buys may use (USD, USDC, or both, as set under Strategy) covers fewer than 2 of them at the current tier. The node looks about every 15 minutes while Auto-Buy is on | Deposit USD (or USDC) via coinbase.com. Dismissed, the notice stays away until the balance has recovered |
| **LOW FUNDS** row and "insufficient funds" alert | Not even the exchange's minimum was affordable | Deposit USD (or USDC) via coinbase.com |
| `failed_withdraw` ~72h after a buy | Address not on Coinbase allowlist, or activation hold still active; or what the notice names (your two-factor limit, an identity check) | Re-verify Step 3, wait the hold, or do what Coinbase asks. If Auto-Buy paused for the address, turn it back on: until then, what comes free waits at Coinbase. Auto-Buy doesn't send the refused bitcoin again: send it from Coinbase to your node's address yourself, then dismiss its notice |
| "Withdrawal failed" or "Withdrawal outcome unknown" notices that stay | Each failed withdrawal keeps its own notice, with its amount and date, until you dismiss it. A later good withdrawal doesn't move that bitcoin | Look in Coinbase first; send what is still there to your node's address yourself, then dismiss the notice |
| "Withdrawal waits: not enough bitcoin at Coinbase" | The Coinbase account has less bitcoin than Auto-Buy bought, for example because some was moved or sold by hand. Nothing was sent | Nothing, if you moved it yourself. Otherwise look in Coinbase where it went. If it is still short on the next withdrawal day, Auto-Buy gives these buys up and tells you |
| "A withdrawal can't be checked at Coinbase" | For a day Coinbase has given your node no answer about a withdrawal under way, or the key was removed meanwhile | Look at your Bitcoin transactions in Coinbase. The node keeps asking, and the notice ends with the next answer |
| "Auto-Buy paused — Coinbase credentials rejected" | Coinbase refused the key: deleted, changed, or limited to an IP address your node no longer has | Paste a new key, then turn Auto-Buy back on |
| "No bitcoin account found at Coinbase" | The key sees no bitcoin account other than a vault | Check in Coinbase that the key is for the portfolio that holds your bitcoin |
| "Bitcoin left in your old account" or "Check your old account …" | You connected a key of another Coinbase account while buys or a withdrawal of the old one were under way | Look in the old account, and send the bitcoin to your node's address yourself |
| "Auto-Buy stopped: your node's wallet doesn't have the withdrawal address any more" | The node has a new wallet, or its wallet was restored from its recovery words, which finds only addresses that were used | Do Step 3 again with the address now shown, remove the old one at the exchange if it's a different one, and turn Auto-Buy back on |
| `paused_reason: no_credentials` or `credentials_corrupted` | DB row missing; or the stored key can't be decrypted (`master.key` rotated) | Re-paste the CDP JSON |
| Scheduler auto-paused after repeated fails (the master control names the threshold, 3 by default) | `AUTOBUY_FAILURE_PAUSE_THRESHOLD` tripped | Diagnose underlying error, re-enable |
| `paused_reason=invalid_limit:<NAME>` | That limit was set to zero, a negative or something that is not a plain number. It is never read as "no limit", so nothing is bought; bitcoin already bought is still sent to your node. Can't happen on a stock node, which sets none of them | Correct or remove the value, restart the app, click **Enable** |

## Kraken

Auto-Buy can buy on **Kraken** instead of Coinbase. One exchange is active at a time; the **Exchange** panel at the top of the DCA Strategy tab shows which one and switches between them. Switching pauses Auto-Buy, and you can't switch while a buy or withdrawal is in progress, including a buy whose outcome is still being checked. **Switching to Kraken removes your stored Coinbase key**; if you switch back to Coinbase, reconnect it ([Step 2](#step-2--connect-the-key-in-bitcorn)). Switching back to Coinbase keeps your Kraken key.

This section is also the exact setup a farm follows for its Kraken API key. Kraken's own pages are linked at each step (all read 2026-11-24).

### What's different on Kraken

- **USD only.** Kraken buys are paid from USD. USDC on Kraken is shown on the Kraken card but never used, so the strategy panel offers no currency choice on Kraken; it says "Kraken buys are paid from your USD balance. USDC on Kraken is never spent."
- **A 7-day hold** before each buy is swept to your node, matching the hold Kraken puts on ACH deposits. The history shows "Kraken 7-day hold ends …".
- **Minimums.** A buy below Kraken's minimum is skipped (badge **BELOW MIN**) and an alert says so; it is never rounded up. Kraken won't send less than its minimum withdrawal (read live; it was 0.000224 BTC in December 2026), so small buys wait on Kraken and go to your node together once they add up: a sweep below the minimum waits for the next sweep day. The node reads both minimums from Kraken at runtime.
- **A low-funds warning** when your USD balance covers fewer than 2 of your next buys at the current tier. While Auto-Buy is enabled, the node reads the Kraken balance once per scheduler tick (about every 15 minutes).
- **Withdrawals can wait for approval** (see [below](#withdrawals-waiting-for-approval)).

### Before you start — the account must be able to withdraw bitcoin

Every buy ends with a withdrawal to your node, so the Kraken account must be approved for bitcoin withdrawals. In Kraken, open **Withdraw** → **Bitcoin** and check it offers **BTC - Bitcoin**. If it doesn't, finish whatever verification Kraken asks for first. Until then, connecting the key is refused: "Your Kraken account can't withdraw bitcoin yet. … Nothing was saved."

### Step K1 — Unlock Kraken's Global Settings Lock, if it's on

The lock blocks adding API keys and withdrawal addresses. Without a Master Key, unlocking takes 1 to 29 days (3 by default), and Kraken Support can't shorten it, so start it first. [What is the Global Settings Lock?](https://support.kraken.com/articles/201396877-what-is-the-global-settings-lock-gsl-)

### Step K2 — Choose Kraken and copy your node's address

1. Dashboard → **Auto-Buy** → **DCA Strategy**. In the **Exchange** panel, click **Switch to Kraken**.
2. The **Kraken** panel shows your node's withdrawal address (`bc1q...`). Copy it.

### Step K3 — Save your node's address in Kraken

Save the address before you create the key, so connecting the key finds it in one go. The node can't add the address itself (it never holds Add Withdrawal Addresses), so you save it in Kraken:

1. In Kraken: **Withdraw** → **Bitcoin** → **BTC - Bitcoin** (not Custody Transfer or Lightning) → **Add new withdrawal address**.
2. Paste the address from the Kraken panel and give it a unique label.
3. Confirm it. From a device Kraken doesn't trust, Kraken emails a confirmation link that is valid for one hour. [Adding and confirming a withdrawal address](https://support.kraken.com/articles/360000672863-adding-and-confirming-a-new-cryptocurrency-withdrawal-address)

Keep the address under one Bitcoin withdrawal method only; if it is saved under more than one, the node refuses rather than guess.

### Step K4 — Create the API key

In Kraken: account menu → **Settings** → **API** → **Create API key**. [How to create an API key](https://support.kraken.com/articles/how-to-create-an-api-key-on-kraken-pro)

Grant **exactly these five permissions**:

- **Query Funds**
- **Withdraw Funds**
- **Query Open Orders & Trades**
- **Query Closed Orders & Trades**
- **Create & Modify Orders** (called **Modify Orders** on some screens)

**Never grant Add Withdrawal Addresses or Update Withdrawal Addresses** (the second appears only on Organization keys). The node refuses a key that holds either, or that lacks any of the five: the node must never be able to change where a withdrawal goes. [Withdrawal addresses API permission](https://support.kraken.com/articles/withdrawal-addresses-api-permission) **Withdraw Funds** lets Auto-Buy send your bitcoin to your node, and only to the address you saved in [Step K3](#step-k3--save-your-nodes-address-in-kraken).

On the same screen:

- **Don't add 2FA to the key.** The node can't enter a code.
- **Leave Key Expiration unset**, or the key stops working on its date.
- **Leave the nonce window unset.** The node sends every request from one serialized nonce, so it needs no window. [Authentication](https://docs.kraken.com/exchange/guides/rest/authentication)
- **IP address restriction only if your node has a static IP.** If the node's IP changes, the key stops working.

### Step K5 — Connect the key in BitCorn

1. In the **Kraken** panel, paste the **API key** and the **private key** from Kraken, then click **Connect Kraken**. The node checks the key's permissions with Kraken before it stores anything, then looks your node's address up among the addresses saved in Kraken.
2. It should say "Connected. Your node's address is saved and verified on Kraken." If it says the address isn't saved or isn't verified yet, finish [Step K3](#step-k3--save-your-nodes-address-in-kraken), then press **Verify**.
3. If you unlocked the Global Settings Lock in [Step K1](#step-k1--unlock-krakens-global-settings-lock-if-its-on), turn it back on now. To replace the key later, unlock it first (it blocks adding API keys).

### Step K6 — Keep USD in the account

Keep USD in your Kraken account: enough for a full interval of buys at the highest tier, 3×, plus a margin — for example, weekly $100 base buys means at least $300 a week. The Kraken panel shows about how many buys your USD covers, and a low-funds warning appears when it covers fewer than 2. (Ethan, 2026-12-14: no recurring-ACH step, as in the LongView guide.)

- **Kraken holds deposited money for seven days before it can be withdrawn**, and the hold covers BTC bought with that money, up to the deposit's amount. Auto-Buy's 7-day hold counts from each buy, which comes after the deposit, so it outlasts Kraken's.

### Step K7 — Pick a base buy that clears Kraken's minimum

Kraken's minimum order changes without notice, so the node reads it live. When you save a key or press Verify, the Kraken panel warns if your smallest buy (base × 0.25, the smallest tier that buys) is below the minimum at today's spot price. As a starting point, a **base buy of at least $50** keeps the smallest buy (0.25×) at about $12.50. [Minimum order sizes](https://support.kraken.com/articles/205893708-minimum-order-size-volume-for-trading), [Cost minimum](https://support.kraken.com/articles/12425041458708-cost-minimum-for-trading)

Then set the frequency as in [Step 4](#step-4--configure-strategy), and click **Enable** in the master control.

### Withdrawals waiting for approval

On a Kraken **Organization** account with an approval policy, each withdrawal waits until a member approves it. Auto-Buy then shows a warning, "Withdrawal waiting for approval", and keeps checking: once the withdrawal is approved it completes as normal; if it's rejected, the BTC stays on Kraken and the sweep is marked failed. [Organization service users](https://support.kraken.com/articles/organization-service-users)

### Kraken failure modes

| Symptom | Cause | Fix |
|---|---|---|
| "Your Kraken account can't withdraw bitcoin yet" on Connect, or "… right now" on Verify | Kraken lists no bitcoin withdrawal method for the account (not approved for bitcoin withdrawals yet). Nothing is saved; on Verify, the address match is cleared | In Kraken, open Withdraw → Bitcoin and finish what it asks ([Before you start](#before-you-start--the-account-must-be-able-to-withdraw-bitcoin)), then connect again or press Verify |
| "Kraken can't withdraw bitcoin right now" alert, and Auto-Buy paused | A sweep found no bitcoin withdrawal method on the account. Nothing was sent; the bitcoin stays on Kraken | The same, then press **Verify** and turn Auto-Buy back on |
| "This key has permissions it must not have" on Connect | Add or Update Withdrawal Addresses granted | Create a new key with only the five (Step K4) |
| "This key is missing: …" on Connect | One of the five not granted | Create a new key with all five |
| "Save your node's address … then press Verify here." | The address isn't saved in Kraken yet | Step K3, then press Verify |
| "… saved on Kraken but not verified yet" | Kraken's confirmation not done | Confirm it in Kraken, then press Verify |
| **BELOW MIN** rows and "Buy skipped: below Kraken's minimum" | Base × the tier's multiplier under Kraken's minimum | Raise the base buy (Step K7) |
| "Partial buy" alert, or **LOW FUNDS** rows | USD covered only part of the buy, or not even Kraken's minimum ([partial buys](#step-4--configure-strategy)) | Add USD (Step K6) |
| "Low funds on Kraken" | USD covers fewer than 2 next buys | Add USD (Step K6) |
| **CHECKING** row; the master control says "Checking a buy whose outcome is unknown"; Execute Now and "Buy missed intervals" greyed out | Kraken didn't answer a buy, and it wasn't found right after. Its decision is kept; every tick looks it up first: found, it is recorded as placed; not found, it is placed once under the same order id; while Kraken can't be asked, it stays held (each try counts toward the auto-pause) | Nothing; it resolves on its own. Don't place the same buy by hand in Kraken |
| "Your node's address is saved on Kraken, but your Kraken account can't withdraw bitcoin right now" | The withdrawals pause above: the address is still saved, but Auto-Buy won't use it until a Verify finds a withdrawal method | The same as the row above, then press **Verify** |
| History says "waiting: withdrawals paused" | Withdrawals are paused (or the exchange was switched), so no sweep date can be promised | Resolve the pause; the BTC goes to your node on the next sweep day after |
| "Auto-Buy paused: Kraken key refused" | Key deleted, changed, or used by another app | Create a new key and connect it |
| "Paused: exchange switched" | The exchange was switched | Set up the new exchange, then turn Auto-Buy back on |
| "Withdrawal waits: your bitcoin is still on hold at Kraken" | Kraken doesn't release the bitcoin yet, usually because the deposit it was bought with is still on hold. Nothing was sent | Nothing. Auto-Buy tries again on each withdrawal day. If it lasts longer than two weeks, ask Kraken what holds it (an open order or a loan can, too) |
| "Withdrawal given up: not enough bitcoin on Kraken" | The account has less bitcoin than Auto-Buy bought, for example because some was moved by hand | Nothing, if you moved it. Otherwise withdraw what is left to your node's saved address yourself |
| "Withdrawal failed: your BTC is safe on Kraken" | Kraken didn't send the sweep (for example, a review hold) | Withdraw by hand in Kraken to your node's saved address; Auto-Buy won't retry it |
| "Withdrawal outcome unknown" | Kraken didn't confirm the sweep | Check Withdrawals in Kraken **before** withdrawing anything by hand |

## Reference

- `docs/COINBASE_INTEGRATION.md` — Cloudflare Worker + Onramp architecture
- `docs/AUTOBUY_HANDOFF.md` — how it works inside: the limits, and the states of a buy
- `app/api/src/autoBuy/scheduler.ts` — 5-step state machine
