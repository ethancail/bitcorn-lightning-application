// A stand-in for the app's page, to try the wallet window against. It keeps only the
// wallet's address; everything else about the wallet is on the chain.
import { createWalletClient } from "../../client/node-client.ts";

type Hex = `0x${string}`;
const $ = <E extends HTMLElement>(id: string) => document.getElementById(id) as E;
const log = (t: string) => { const text = `${t}\n`; sessionStorage.setItem("log", (sessionStorage.getItem("log") ?? "") + text); $("log").textContent += text; };
const saved = () => JSON.parse(localStorage.getItem("node") ?? "null") as { address: Hex; linked: boolean } | null;
const save = (n: { address: Hex; linked: boolean } | null) => { localStorage.setItem("node", JSON.stringify(n)); $("wallet").textContent = n ? `${n.address}${n.linked ? " (linked)" : ""}` : "none"; };
const post = async (path: string, body: unknown) => (await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
const randomHex = () => `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("")}` as Hex;

async function start(): Promise<void> {
  $("facts").textContent = `this page: ${location.origin}\nsecure context: ${isSecureContext}   passkeys here: ${"PublicKeyCredential" in window}   crypto.subtle: ${typeof crypto.subtle}`;
  $("log").textContent = sessionStorage.getItem("log");
  save(saved());
  const { wallet } = await (await fetch("/api/config")).json();
  const client = createWalletClient({
    walletOrigin: wallet, back: "/",
    ticket: async (ask) => (await post("/api/ticket", { wallet: ask.type === "open" ? ask.address ?? null : ask.address })).ticket,
    onSilence: (ask, maybeSent) => log(`SILENCE after ${ask.type}${maybeSent ? ", and it may have been sent" : ""}`),
    async onAnswer(a, ask) {
      if (a.type === "wallet") {
        const known = saved();
        const linked = known?.address === a.address && known.linked;
        save({ address: a.address, linked });
        log(`WALLET ${a.address}`);
        if (linked) return;
        const { message } = await post("/api/challenge", { wallet_address: a.address.toLowerCase() });
        client.ask({ type: "link", address: a.address, message });
      } else if (a.type === "linked") {
        const r = await post("/api/wallet", { message: a.message, signature: a.signature });
        if (r.ok) save({ ...saved()!, linked: true });
        log(r.ok ? "LINKED" : `NOT LINKED ${r.reason} ${r.detail ?? ""}`);
      } else if (a.type === "sent") log(`SENT ${ask.type} ${a.txHash}`);
      else if (a.type !== "went") log(`${a.type.toUpperCase()}${a.type === "failed" ? ` ${a.code}` : ""}`);
    },
  });
  const units = () => { const [w, f = ""] = $<HTMLInputElement>("amount").value.split("."); return BigInt(w + f.padEnd(6, "0")).toString(); };
  const recipient = () => $<HTMLInputElement>("recipient").value as Hex;
  let tradeRef = randomHex();
  const pay = () => client.ask({ type: "pay", address: saved()!.address, recipient: recipient(), amount: units(), tradeRef });
  $("link").onclick = () => { save(null); client.ask({ type: "open" }); };
  $("open").onclick = () => client.ask({ type: "open", address: saved()!.address });
  $("pay").onclick = () => { tradeRef = randomHex(); pay(); };
  $("pay-again").onclick = pay;
  $("send").onclick = () => client.ask({ type: "send", address: saved()!.address, recipient: recipient(), amount: units() });
  client.resume();
  document.body.dataset.ready = "1";
}
void start();
