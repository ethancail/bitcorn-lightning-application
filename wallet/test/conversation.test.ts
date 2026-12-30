// guards: trust
// catches: the window listening to, or answering, any page but the private one that asked
import assert from "node:assert/strict";
import { test } from "node:test";
import { createChannel, decode, encode, fromTab, VERSION, withAsk, type Request } from "../src/conversation.ts";

const NODE = "http://192.168.1.20:3200";
const hello = { v: VERSION, type: "hello" };
const open = { v: VERSION, type: "open", id: "a" };
const [ONE, TWO] = [`0x${"11".repeat(20)}`, `0x${"22".repeat(20)}`];
const PUBLIC = [
  "https://bitcornlightning.com", "http://10.attacker.example", "http://192.168.1.20.attacker.example", "http://umbrel.local.attacker.example",
  "http://100.128.0.1", "http://8.8.8.8", "null",
];

function setup() {
  const sent: string[] = [];
  const heard: Request[] = [];
  const opener = { postMessage: (_: unknown, to: string) => { sent.push(to); } };
  const steps: string[] = [];
  const channel = createChannel(opener, (page) => { steps.push(page); }, (r) => { heard.push(r); steps.push(r.type); });
  return { sent, heard, opener, channel, steps };
}

test("hears the private page that opened it, and answers only that exact page", () => {
  for (const origin of [NODE, "http://umbrel.local:3200", "http://100.101.102.103:3200", "http://[fd7a:115c:a1e0::1]:3200"]) {
    const { sent, heard, opener, channel } = setup();
    channel.receive({ source: opener, origin, data: hello });
    channel.receive({ source: opener, origin, data: open });
    // The same window, now showing another private page.
    channel.receive({ source: opener, origin: "http://192.168.1.21:3200", data: { ...open, id: "b" } });
    channel.answer("a", { type: "cancelled" });
    assert.deepEqual([heard.map((r) => r.id), sent], [["a"], [origin, origin]]);
  }
});

// catches: a page that leaves out its greeting, so that its request is shown with nobody named
test("the page is named before its request is heard, greeting or not", () => {
  for (const first of [[hello], []]) {
    const { opener, channel, steps } = setup();
    for (const data of [...first, open]) channel.receive({ source: opener, origin: NODE, data });
    assert.deepEqual(steps, [NODE, "open"]);
  }
});

test("ignores public pages, other windows, and anything not exactly a request", () => {
  const { sent, heard, opener, channel } = setup();
  for (const origin of PUBLIC) channel.receive({ source: opener, origin, data: open });
  channel.receive({ source: {}, origin: NODE, data: open });
  for (const extra of [{ label: "Pay Bob $5" }, { noTicket: "a sentence of the page's own" }]) channel.receive({ source: opener, origin: NODE, data: { ...open, ...extra } });
  // The node's hint that it was paid before: figures, and no words of its own.
  const pay = { v: VERSION, type: "pay", id: "p", address: ONE, recipient: TWO, amount: "5", tradeRef: `0x${"01".repeat(32)}` };
  const alike = { amount: "5", at: 1, read: true };
  for (const bad of ["paid", { ...alike, note: "Call 555-0100" }, { ...alike, amount: "$5" }, { ...alike, at: "today" }, { ...alike, read: "yes" }]) channel.receive({ source: opener, origin: NODE, data: { ...pay, alike: bad } });
  assert.deepEqual([heard, sent], [[], []]);
  channel.receive({ source: opener, origin: NODE, data: { ...pay, alike } });
  assert.deepEqual(heard.map((r) => r.id), ["p"]);
});

// catches: a name that reads like another one, or like an address, reaching the approve screen
test("a payment's name is plain letters, numbers and a few signs, or it is no request", () => {
  const { heard, opener, channel } = setup();
  const pay = (name: string, id: string) => channel.receive({ source: opener, origin: NODE, data: { v: VERSION, type: "pay", id, address: ONE, recipient: TWO, amount: "5", tradeRef: `0x${"01".repeat(32)}`, name } });
  ["Dave's Elevator", "Müller & Sons #2", "Oxford Seed", "Ox5 Ranch", "OX4 Cattle", "Oxbow2 Farms", "Oxbow Farms 2", "Ox5 Beef", "Ox-Bow 40", "Oxfield Co 2", "10x20 Storage"].forEach((name, i) => pay(name, `ok${i}`));
  ["", " Dave", "D\u0430ve", "Da\u200bve", "D\u0336ave", "\u202eevaD", "0x90F7 9bf6", "a".repeat(41), "Dave\nPaid", "$5", "Cedar Creek Seed 0x90F7...b906", "Ox90F7...b906", "Seed OxFaCe12", "Ox9OF7", "OxA1l2", "Ox90.F7", "Ox90F 7b3C"].forEach((name, i) => pay(name, `no${i}`));
  assert.deepEqual(heard.map((r) => r.id), Array.from({ length: 11 }, (_, i) => `ok${i}`));
});

test("same tab: goes by the browser's word for who posted, and answers only there", () => {
  const posted = (over = {}, origin: string | null = NODE) => /content="([\w-]+)"/.exec(withAsk("</head>", origin, encode({ ...open, back: "/stablecoin", ...over })))![1];
  const tab = fromTab(posted())!;
  const url = tab.answerUrl({ type: "cancelled" });
  assert.ok(tab.origin === NODE && url.startsWith(`${NODE}/stablecoin#wallet=`));
  assert.deepEqual(decode(url.split("#wallet=")[1]), { v: VERSION, id: "a", type: "cancelled" });
  for (const back of ["/", "/a/b-c/", "/a/b"]) assert.ok(fromTab(posted({ back })), back);
  for (const origin of [null, ...PUBLIC]) assert.equal(fromTab(posted({}, origin)), null, String(origin));
  // An address that would leave the page's own site, or that takes for ever to look at.
  const started = performance.now();
  for (const back of ["//attacker.example", "/\\attacker.example", ".attacker.example", "/a?b", "/a#b", `/${"a".repeat(32)}!`, `/${"a/".repeat(5000)}`]) assert.equal(fromTab(posted({ back })), null, back);
  assert.ok(performance.now() - started < 500);
});
