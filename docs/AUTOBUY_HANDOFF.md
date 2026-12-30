# Auto-Buy: how it works inside

For whoever changes the code. Setting it up is in [AUTOBUY_OPERATOR_GUIDE.md](AUTOBUY_OPERATOR_GUIDE.md), the routes in [API.md](API.md), and the Worker behind Coinbase's buy page in [COINBASE_INTEGRATION.md](COINBASE_INTEGRATION.md).

This was a handoff written on 2026-04-24. On 2026-12-30 it was cut down to what still holds.

## The flow

`app/api/src/autoBuy/scheduler.ts` runs on each node every 15 minutes, and one run at a time:

1. A buy that is due is placed on the member's own exchange account, Coinbase or Kraken, if the membership, the price, the tier, the limits and the balance allow it. The amount is the member's base amount times today's tier (`powerLaw.ts`). The node works out both; the Worker's valuation has no part in it.
2. The order is followed until it is filled.
3. The bitcoin waits out the exchange's hold (`hold.ts`).
4. Once a week, what is free goes to the node's own on-chain wallet, and that withdrawal is followed until it is confirmed.

`exchangeProvider.ts` is what the scheduler sees of an exchange; `coinbaseProvider.ts` and `krakenProvider.ts` are the two behind it. Keys are stored encrypted (`credentials.ts`).

A buy spends only the dollars or USDC already in the exchange account. Coinbase's interface can't pay for an order from a linked bank or card, and can't set up a recurring deposit; a member sets that up at Coinbase.

## The safety limits

The first five rails are **code defaults, not configurable on a node**. `app/api/src/config/env.ts` is the source of truth for their values. `bitcorn-lightning-node/docker-compose.yml` has no `${VAR:-}` line for any of them, so a value set in the Umbrel `.env` never reaches the API container. The variable names are listed only so you can find each one in `env.ts`.

**A limit is never "unlimited" (F47).** Unset, empty or only spaces: the code default. Zero, negative or malformed (`abc`, `1e3`, `$500`; a fraction for the failure threshold): rejected. While any of the five is rejected, nothing is scheduled or placed: the API logs one `[env]` line at startup, the next tick pauses Auto-Buy with `paused_reason` `invalid_limit:<NAME>[,<NAME>]`, which the page shows, and a catch-up is refused. Bitcoin already bought is still swept to the node, and a held Kraken buy is still looked up. After correcting the value and restarting the API, click **Enable**.

| Rail | Name in `env.ts` | Effect |
|---|---|---|
| Single buy | `AUTOBUY_MAX_SINGLE_BUY_USD` | `skipped_cap_hit` if intended > this |
| Rolling 7d | `AUTOBUY_MAX_7D_USD` | sums what the counted buys cost, or were ordered for |
| Rolling 30d | `AUTOBUY_MAX_30D_USD` | same |
| Base unit config max | `AUTOBUY_BASE_UNIT_MAX_USD` | UI PATCH /config rejects higher |
| Consecutive failures | `AUTOBUY_FAILURE_PAUSE_THRESHOLD` | auto-pauses, requires operator re-enable. A filled buy (since 2026-12-28), a held buy that is found or placed again, a withdrawal that arrived, and turning Auto-Buy on start the count again |
| Kill switch | `AUTOBUY_ENABLED` | scheduler refuses to schedule if false |

**Kill switch: shipped ON, and `.env` cannot change it.** `bitcorn-lightning-node/docker-compose.yml` sets `AUTOBUY_ENABLED: "true"` as a literal, not a `${VAR:-}` interpolation, so the env-level gate is always open on a node, and editing `.env` neither turns it off nor on. What decides whether the scheduler buys is the in-app flag: **Enable** and **Pause** at the top of the Auto-Buy page.

Counted by the rolling caps, on both exchanges together (`caps.ts`, `spentSince`): a filled buy (`buy_filled`, `awaiting_withdraw_hold`, `sweep_assigned`, `withdraw_placed`, `withdraw_confirmed`, and since 2026-12-28 `failed_withdraw`: its bitcoin couldn't be sent home, but the money is spent) for its `filled_usd`, from `filled_at`; and since 2026-12-28 a buy that is placed or held (`buy_placed`, `buy_outcome_unknown`) for what was ordered, from its `updated_at`. `failed_buy`, `skipped_*` and `buy_not_known` count nothing.

## The states of a buy

`scheduled` → `buy_placed` → `buy_filled` → `awaiting_withdraw_hold` → `sweep_assigned` → `withdraw_placed` → `withdraw_confirmed`

One step goes backwards: a `sweep_assigned` row still inside its provider's hold (Coinbase 72 h, Kraken 7 days; `autoBuy/hold.ts`) returns to `awaiting_withdraw_hold` on the next tick (ruling HE). An older image, which knows only Coinbase's 72 h, can leave a Kraken row assigned early; this keeps the sweep from taking it before Kraken's hold ends.

A buy whose outcome is unknown sits in `buy_outcome_unknown` (Kraken since 2026-12-14, Coinbase since 2026-12-28) from just before its order is sent until the answer, or the next tick's lookup, moves it to `buy_placed`, or settles it as a skip or `failed_buy` when it was never placed. The lookups go on while Auto-Buy is off; then nothing is placed, and a buy the exchange never got ends as `failed_buy`, `not_placed_while_paused`. A lookup that fails counts toward the pause only when the key was refused. If the key was changed since the order was sent and the new one doesn't find it, the run ends as `buy_not_known` and is never placed again: the order may be in the old key's account. See `docs/API.md` § "Auto-Buy: a buy whose outcome is unknown".

⚠ **Before going back to an image older than 1.18.56,** make sure no Coinbase run is in `buy_outcome_unknown`: an older image ignores it, sees the slot still due, and buys again.

Skip states (terminal): `skipped_not_entitled` (the membership lapsed), `skipped_missed_interval`, `skipped_zero_multiplier`, `skipped_cap_hit`, `skipped_insufficient_funds`, `skipped_below_minimum`. Older rows can hold names the code no longer writes.

Failure states (terminal but countable toward consecutive-failures threshold): `failed_buy`, `failed_withdraw`
