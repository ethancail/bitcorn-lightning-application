// The node page's side of the conversation with the wallet window. Part 2 uses this from
// the app; local/node-page uses it now. The page is plain HTTP, so nothing here needs what
// browsers keep for secure pages (crypto.subtle, crypto.randomUUID, the clipboard).
//
// A phone goes to the wallet in the same tab and comes back; a computer opens a window.
// Each falls back to the other: a blocked window becomes the same tab at once, and a trip
// in the same tab that came back with no answer makes the next one a window.
import { decode, encode, VERSION, type Answer, type Request } from "../src/conversation.ts";

type WithoutId<R> = R extends unknown ? Omit<R, "id"> : never;
export type Ask = WithoutId<Request>;
type Way = "window" | "tab";
interface Pending { ask: Ask; id: string; way: Way; sending: boolean }

export interface Options {
  /** https://wallet.bitcornlightning.com, with no slash at the end. */
  walletOrigin: string;
  /** Where the same-tab trip comes back to on this site: a plain path. */
  back: string;
  onAnswer(answer: Answer, ask: Ask): void;
  /**
   * The member came back, or closed the window, with no answer. `maybeSent`: a payment may
   * have left. Show it as unknown and check the chain; never as "not paid".
   */
  onSilence(ask: Ask, maybeSent: boolean): void;
}

const KEY = "bitcorn-wallet-asked";
const isPhone = () => matchMedia("(hover: none) and (pointer: coarse)").matches;

export function createWalletClient(o: Options) {
  let win: Window | null = null;
  let pending: Pending | null = null;
  let nextWay: Way | null = null;

  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
  const end = () => { pending = null; };

  /** Call it straight from a tap: browsers block a window opened later than that. */
  function ask(what: Ask, way: Way = nextWay ?? (isPhone() ? "tab" : "window")): void {
    // One at a time. Letting a second request replace the first would lose the first one's answer, a payment's included.
    if (pending) {
      win?.focus();
      return o.onAnswer({ type: "busy" }, what);
    }
    nextWay = null;
    const id = newId();
    if (way === "window") {
      if (win && !win.closed) win.focus();
      else win = window.open(`${o.walletOrigin}/`, "bitcorn-wallet", "popup,width=460,height=760");
      if (!win) return ask(what, "tab");
      pending = { ask: what, id, way, sending: false };
      return knock(pending, win);
    }
    sessionStorage.setItem(KEY, JSON.stringify({ ask: what, id, way, sending: false } satisfies Pending));
    location.assign(`${o.walletOrigin}/#ask=${encode({ v: VERSION, id, back: o.back, ...what })}`);
  }

  /** Say hello until the window has loaded and says it is ready, and notice if it is closed. */
  function knock(mine: Pending, w: Window): void {
    const timer = setInterval(() => {
      if (pending !== mine) return clearInterval(timer);
      if (w.closed) {
        clearInterval(timer);
        end();
        return o.onSilence(mine.ask, mine.sending);
      }
      if (!greeted) w.postMessage({ v: VERSION, type: "hello" }, o.walletOrigin);
    }, 300);
    let greeted = false;
    ready = () => {
      if (greeted) return;
      greeted = true;
      w.postMessage({ v: VERSION, id: mine.id, ...mine.ask }, o.walletOrigin);
    };
  }
  let ready: () => void = () => {};

  addEventListener("message", (e: MessageEvent) => {
    if (e.origin !== o.walletOrigin || e.source !== win || e.data?.v !== VERSION) return;
    if (e.data.type === "ready") return ready();
    if (!pending || e.data.id !== pending.id) return;
    const { v: _, id: __, ...answer } = e.data;
    if (answer.type === "sending") pending.sending = true;
    const { ask: asked } = pending;
    if (answer.type !== "sending") end();
    o.onAnswer(answer as Answer, asked);
  });

  /**
   * Call once, first thing when the page has loaded: picks up a same-tab trip that came back. The first time back the wallet only
   * asks whether this page really sent the member. If it did, this goes straight on to the wallet, before the member does anything.
   */
  function resume(): void {
    const kept = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    const mine = kept ? (JSON.parse(kept) as Pending) : null;
    const back = location.hash.startsWith("#wallet=") ? (decode(location.hash.slice(8)) as { v?: string; id?: string; type?: string; code?: unknown } | null) : null;
    if (location.hash.startsWith("#wallet=")) history.replaceState(null, "", location.pathname + location.search);
    if (!mine) return; // nobody here asked: whatever the address says is ignored
    if (back?.v === VERSION && back.id === mine.id) {
      if (back.type === "confirm") {
        sessionStorage.setItem(KEY, kept!);
        // What was asked comes from this page's own memory, never from the address it was opened with.
        return location.replace(`${o.walletOrigin}/#ask=${encode({ v: VERSION, id: mine.id, back: o.back, code: back.code, ...mine.ask })}`);
      }
      const { v: _, id: __, ...answer } = back;
      return o.onAnswer(answer as Answer, mine.ask);
    }
    nextWay = "window";
    o.onSilence(mine.ask, mine.ask.type === "pay" || mine.ask.type === "send");
  }
  // Coming back with the browser's Back button can show the page as it was left, without loading it again.
  addEventListener("pageshow", (e) => { if (e.persisted) resume(); });

  return { ask, resume };
}
