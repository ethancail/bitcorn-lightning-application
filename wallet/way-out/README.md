# Getting your money out without BitCorn

For the day when `wallet.bitcornlightning.com` is gone and doesn't come back. While that page works, use it: it is easier, and it costs you nothing.

**You need**

- the paper with your **12 words**
- a computer
- a little **ETH on the Base network**: about a dollar's worth is far more than enough. It pays the network, because BitCorn isn't there to do it
- **the address your money should go to.** It has to take **USDC on Base**, like your USDC address on Base at Coinbase

**A wallet made before 2027 with a second device and no words can't be opened this way.** Nothing can open it without BitCorn's page.

> **Your 12 words are your money.** Type them only into this script, on a computer you trust. Nobody who helps you needs to see them.
> Pages and people that offer to "recover" a wallet want your words. Don't use them.

**If you type the words into MetaMask it shows $0. Your money isn't gone.** The words are the key to your BitCorn wallet, and the wallet has an address of its own. MetaMask shows the key's address, and that one is empty.

## The steps

1. **Install Node.js,** the free program that runs this script, from `nodejs.org`. Take the version it recommends.
2. **Make a new, empty folder,** and open a command window in it. In Windows: open the folder, click its address line, type `cmd` and press Enter. On a Mac: right-click the folder, "New Terminal at Folder".
3. **Fetch the script.** Copy this line into the command window and press Enter:
   ```
   curl -fO https://raw.githubusercontent.com/ethancail/bitcorn-lightning-application/main/wallet/way-out/way-out.mjs
   ```
   If that doesn't work, open the same address, from `https` on, in a browser. The script shows as plain text. Save it into the folder with Ctrl+S (on a Mac Cmd+S) as `way-out.mjs`, with no `.txt` after it.
4. Do the same with this line. It fetches one free package from its public home:
   ```
   npm install viem@2.58.10
   ```
5. Type this and press Enter:
   ```
   node way-out.mjs
   ```
6. **Type your 12 words** when it asks, all on one line, with a space between them. They don't show while you type. It then shows your wallet's address and how much is in it.
7. **Paste the address** the money should go to.
8. **The first time it stops, and says how much ETH is missing and which address to send it to.** It asks for twice what it needs, so that it's still enough if the price goes up. Send that much ETH there, on the Base network, from Coinbase for instance. Send only ETH to that address, never your USDC. Wait until it has arrived, and start again with step 5.
9. **Compare the amount and every letter of the address,** then type `YES`. It moves all of your USDC and tells you when it's there.
10. Look at the place you sent it to. When the money is there, you're done.

**When it says that it can't tell whether it went:** wait a few minutes and start again with step 5. If your wallet is empty then, it went.

**When it can't reach the network:** another way to the Base network may work. Look for a "public RPC for Base mainnet" and give its address before you start:

- Windows: `set BASE_RPC=https://…` and then `node way-out.mjs`
- Mac or Linux: `BASE_RPC=https://… node way-out.mjs`

Such a place sees the wallet's address and what is sent. It never gets your words.

## For whoever helps

The wallet is Coinbase's Smart Wallet v1.1. The 12 words (BIP-39, no passphrase, path `m/44'/60'/0'/0/0`) make a plain key, which is the wallet's first owner.
The wallet's address is `getAddress([owner as 32 bytes], 0)` of the factory `0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842`. The owner may call the wallet directly, and pays the network for it in ETH:
`execute(USDC, 0, transfer(to, amount))`, with USDC on Base at `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`. That is all the script does, and any software that can call a contract can do the same.
