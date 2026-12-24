// guards: trust
// catches: the window listening to, or answering, any page but the private one that asked
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkAsker, createChannel, decode, encode, fromTab, VERSION, type Request } from "../src/conversation.ts";

const NODE = "http://192.168.1.20:3200";
const hello = { v: VERSION, type: "hello" };
const open = { v: VERSION, type: "open", id: "a" };
const PUBLIC = [
  "https://bitcornlightning.com", "http://10.attacker.example", "http://192.168.1.20.attacker.example", "http://umbrel.local.attacker.example",
  "http://100.128.0.1", "http://8.8.8.8", "null",
];

function setup() {
  const sent: string[] = [];
  const heard: Request[] = [];
  const opener = { postMessage: (_: unknown, to: string) => { sent.push(to); } };
  const channel = createChannel(opener, () => {}, (r) => { heard.push(r); });
  return { sent, heard, opener, channel };
}

test("hears the private page that opened it, and answers only that exact page", () => {
  for (const origin of [NODE, "http://umbrel.local:3200", "http://100.90.172.18:3200", "http://[fd7a:115c:a1e0::1]:3200"]) {
    const { sent, heard, opener, channel } = setup();
    channel.receive({ source: opener, origin, data: hello });
    channel.receive({ source: opener, origin, data: open });
    // The same window, now showing another private page.
    channel.receive({ source: opener, origin: "http://192.168.1.21:3200", data: { ...open, id: "b" } });
    channel.answer("a", { type: "cancelled" });
    assert.deepEqual([heard.map((r) => r.id), sent], [["a"], [origin, origin]]);
  }
});

test("ignores public pages, other windows, and anything not exactly a request", () => {
  const { sent, heard, opener, channel } = setup();
  for (const origin of PUBLIC) channel.receive({ source: opener, origin, data: open });
  channel.receive({ source: {}, origin: NODE, data: open });
  channel.receive({ source: opener, origin: NODE, data: { ...open, label: "Pay Bob $5" } });
  assert.deepEqual([heard, sent], [[], []]);
});

test("same tab: goes by the browser's word for who asked, and answers only there", () => {
  const ask = (over = {}) => `#ask=${encode({ ...open, back: "/stablecoin", ...over })}`;
  const url = fromTab(ask(), `${NODE}/`)!.answerUrl({ type: "cancelled" });
  assert.ok(url.startsWith(`${NODE}/stablecoin#wallet=`));
  assert.deepEqual(decode(url.split("#wallet=")[1]), { v: VERSION, id: "a", type: "cancelled" });
  for (const referrer of ["", ...PUBLIC.map((o) => `${o}/`)]) assert.equal(fromTab(ask(), referrer), null, referrer);
  // An address that would leave the page's own site.
  for (const back of ["//attacker.example", "/\\attacker.example", ".attacker.example", "/a?b", "/a#b"]) assert.equal(fromTab(ask({ back }), `${NODE}/`), null, back);
});

// catches: a public site's request shown as the node's own, because the browser still names the private page the member left
test("same tab: a request counts only once the page named has confirmed it, with the code it was given", () => {
  const kept = new Map<string, string>();
  const store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) } as unknown as Storage;
  const arrives = (over = {}, from = NODE) => checkAsker(fromTab(`#ask=${encode({ ...open, back: "/stablecoin", ...over })}`, `${from}/`)!, store, () => "code-1");
  // The first time, wherever it came from: go and ask the page. It is told the code and the id, not what was asked.
  const { ask } = arrives() as { ask: string };
  assert.ok(ask.startsWith(`${NODE}/stablecoin#wallet=`));
  assert.deepEqual(decode(ask.split("#wallet=")[1]), { v: VERSION, id: "a", type: "confirm", code: "code-1" });
  assert.equal(arrives({ code: "code-1" }), "confirmed");
  assert.equal(arrives({ code: "code-1" }), null); // once
  for (const [over, from] of [[{ code: "guessed" }, NODE], [{ code: "code-1", id: "b" }, NODE], [{ code: "code-1" }, "http://192.168.1.21:3200"]] as const) {
    arrives();
    assert.equal(arrives(over, from), null);
  }
});
