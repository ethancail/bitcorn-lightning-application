# BitCorn

BitCorn is an app for farmers and grain merchants to pay each other in digital dollars and to buy and hold bitcoin. It runs on a small computer of your own, an [Umbrel](https://umbrel.com), at the farm or the office.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/stablecoin-dark.webp">
  <img src="docs/images/stablecoin-light.webp" alt="The Stablecoin page: a balance of 2,140.50 USDC, the buttons Send, Add USDC and Get paid, and a list of payments" width="830">
</picture>

*The app with made-up data.*

## What you can do with it

- **Pay and get paid in dollars.** Payments are in USDC, a digital dollar, from your own MetaMask wallet to theirs. The app calls this Stablecoin.
- **Buy bitcoin.** Buy it through Coinbase when you want to, or let Auto-Buy do it on a schedule with your own Coinbase or Kraken account. What Auto-Buy buys goes to your node once a week, after the exchange's waiting time.
- **Follow the markets.** See bitcoin, corn, soybean, wheat and gold prices, what a bitcoin is worth in bushels of corn, and Daybreak, BitCorn's short read on agriculture and bitcoin.

Lightning, a faster way to pay in bitcoin, is there too. It is optional: everything above works without it.

Before a payment goes out, you see what leaves your wallet, BitCorn's fee and what the other person gets:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/check-and-send-dark.webp">
  <img src="docs/images/check-and-send-light.webp" alt="The Check and send screen on a phone: the address, what leaves your wallet, BitCorn's fee, what they get, and MetaMask's own fee" width="300">
</picture>

## What you need

- An Umbrel with the Lightning Node app from Umbrel's own App Store. BitCorn uses that app's bitcoin wallet, even if you never make a Lightning payment.
- Some bitcoin in that wallet, for the membership. You can buy it through Coinbase from inside BitCorn, or send it from another wallet.
- To pay in dollars: [MetaMask](https://metamask.io/download), as a browser extension or phone app, and USDC in it. You can buy USDC through Coinbase from inside BitCorn.
- For Auto-Buy: an account with Coinbase or Kraken.

## Install it

1. On your Umbrel, open the **App Store**. Click the three dots at the top right, then **Community App Stores**.
2. Paste this address and click **Add**:
   ```
   https://github.com/ethancail/bitcorn-lightning-application
   ```
3. Click **Open** next to BitCorn Lightning, and install the app.
4. Open the app, go to **Settings**, and pay the membership.

Updates show up in your Umbrel's App Store. You choose when to install them.

## What it costs

- **Membership.** You pay it in bitcoin, for 30 days at a time. Settings shows the price before you pay. Paying in dollars and Auto-Buy need a paid membership.
- **Dollar payments.** BitCorn's fee is a percentage of the payment, added on top. MetaMask adds a fee of its own. The app shows both before you send.
- **Bitcoin.** Coinbase and Kraken charge their own fees, and the bitcoin network charges a fee when bitcoin moves.

## Good to know

Payments can't be undone, so check the address before you send. Prices go up and down, and you can lose money. Nothing here or in the app is financial advice.

## Help

Write to [support@bitcorn.biz](mailto:support@bitcorn.biz). Never send anyone your recovery words, a password or a key.

Want to try some ideas first, without money? In the [farm simulator](https://bitcorn-balance-sheet-sim.pages.dev) you run a corn and soybean farm for five simulated years.

---

## For developers

| Folder | What it is |
|---|---|
| `app/api` | The API on the member's node: TypeScript, SQLite, and LND through [ln-service](https://github.com/alexbosworth/ln-service) |
| `app/web` | The pages: React and Vite |
| `app/loopd` | The image of Lightning Labs' Loop, which moves bitcoin in and out of Lightning |
| `cloudflare-worker` | BitCorn's shared service: prices, Coinbase sessions, reading the Base network |
| `bitcorn-lightning-node` | What Umbrel installs |
| `wallet` | A separate wallet page on a test network. It is not switched on in the app |

**Run it.** [Local setup](docs/dev-setup.md) runs a BitCorn node and two members on your computer, with Lightning nodes on a private test network.

**Check it.** Use the Node version in `.nvmrc`. In `app/api`, `app/web` or `cloudflare-worker`:

```bash
npm ci
npm test
```

**Read more.**

| Document | What is in it |
|---|---|
| [Architecture](docs/ARCHITECTURE.md) | The parts, and how they work together |
| [Implementation](docs/IMPLEMENTATION.md) | Which file does what |
| [API](docs/API.md) | Every endpoint, and who may call it |
| [Database](docs/DATABASE.md) | Tables and migrations |
| [Auto-Buy](docs/AUTOBUY_OPERATOR_GUIDE.md) | Setting up Coinbase or Kraken, step by step |
| [Releases](docs/RELEASE.md) | How a version reaches the nodes |

## License

The code is public so that you can read it, but it is not open source. You may install and use the app for yourself or inside your own business. You may not copy, change or pass on the code. The [license](LICENSE) has the exact words.
