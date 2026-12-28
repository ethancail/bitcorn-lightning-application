// The node page's side of the conversation with the wallet window. The app has a
// copy of this file (README.md); local/node-page uses it from here. The page is plain HTTP, so nothing here needs what
// browsers keep for secure pages (crypto.subtle, crypto.randomUUID, the clipboard).
//
// A phone goes to the wallet in the same tab and comes back; a computer opens a window.
// Each falls back to the other: a blocked window becomes the same tab at once, and a trip
// in the same tab that came back with no answer makes the next one a window.
import { decode, encode, VERSION, type Answer, type NoTicket, type Request } from "../src/conversation.ts";

type WithoutId<R> = R extends unknown ? Omit<R, "id" | "ticket" | "noTicket"> : never;
/** With an `id`: the very request that was asked before, for a send or a collect, which nothing else tells apart. The wallet then says what became of it, and never sends it twice. */
export type Ask = WithoutId<Request> & { id?: string };
type Way = "window" | "tab";
/** `handed`: the wallet has been given it, so from then on it can leave. Until then it certainly hasn't. `maybe`: it may have left, for all this page knows. */
interface Pending { ask: Ask; id: string; way: Way; handed: boolean; maybe: boolean }

export interface Options {
  /** https://wallet.bitcornlightning.com, with no slash at the end. */
  walletOrigin: string;
  /** Where the same-tab trip comes back to on this site: a plain path. */
  back: string;
  /**
   * A ticket for this request, from the member's node: BitCorn pays only for members. Asked for right after the tap, while the
   * wallet opens. It goes to the wallet and nowhere else: not into this browser's storage, not into an address. With none the
   * request still goes, and the wallet says what BitCorn won't pay for. undefined means: not a member. For anything else say why
   * (throwing is `unchecked`): the wallet then doesn't put it down to the membership.
   * Not asked for a link, which costs BitCorn nothing.
   */
  ticket?(ask: Exclude<Ask, { type: "link" }>, id: string): Promise<string | undefined | { none: NoTicket }>;
  /**
   * Can this browser read the network at all? Asked in one tab only, right before this page is left, and only when nobody could be asked for a ticket (`unchecked`).
   * When that fails too (false, or throwing) there is no internet: the wallet's page couldn't load, and the member would come back from the browser's own error page to a payment that
   * may have gone. So the page stays, and `onNotLeft` is told. Both have to fail, so that one service that is down never stands between a member and their wallet. Answer within a few
   * seconds: the member is waiting. Only this one answer counts: what comes later sends nothing.
   */
  reachable?(): Promise<boolean>;
  /** `id`: this one request's, new for every ask() that doesn't bring its own. The same payment can be asked for more than once, and one answer is about one of them. "" when nothing was asked: `busy`. */
  onAnswer(answer: Answer, ask: Ask, id: string): void;
  /**
   * The member came back, or closed the window, or this page was loaded again, with no answer; or the browser brought this page back from
   * memory, and a page after it has had the answer. `maybeSent`: a payment may have left. Show it as unknown and check; never as "not paid". If the window is still open, its answer can still follow.
   * False: this window was never given the request, or said that nothing had left and then was closed. That speaks for this one request, and for no other for the same payment.
   * `given`: false when the wallet never got this request at all. Only the page that asked can know that: one loaded again, or a copy of its tab, always says "maybe".
   */
  onSilence(ask: Ask, maybeSent: boolean, id: string, given: boolean): void;
  /** This page wasn't left (`reachable`): the wallet never got this one request, and never will. It says nothing about an earlier one for the same money. */
  onNotLeft?(ask: Ask, id: string): void;
}

const KEY = "bitcorn-wallet-asked";
const isMoney = (ask: Ask) => ask.type === "pay" || ask.type === "send" || ask.type === "collect";
const isPhone = () => matchMedia("(hover: none) and (pointer: coarse)").matches;

export function createWalletClient(o: Options) {
  let win: Window | null = null;
  let pending: Pending | null = null;
  /** Asked before this page was loaded again. The window may still be open, and answer. */
  let earlier: Pending | null = null;
  let nextWay: Way | null = null;
  /** What this page went to the wallet with, in this tab, until it has heard of it or has said that it hasn't. */
  let left: Pending | null = null;

  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
  const end = () => { pending = null; sessionStorage.removeItem(KEY); };
  /** Written down before it is handed over, so that a page loaded again knows too. In one tab that is as far as this page can see: whether the wallet's page ever loaded, it can't. */
  const handOver = (mine: Pending) => { mine.handed = true; mine.maybe = isMoney(mine.ask); sessionStorage.setItem(KEY, JSON.stringify(mine)); };

  /** Call it straight from a tap: browsers block a window opened later than that. */
  function ask(what: Ask, way: Way = nextWay ?? (isPhone() ? "tab" : "window")): void {
    // One at a time. Letting a second request replace the first would lose the first one's answer, a payment's included.
    if (pending) {
      win?.focus();
      return o.onAnswer({ type: "busy" }, what, "");
    }
    nextWay = null;
    const id = what.id ?? newId();
    const mine: Pending = { ask: what, id, way, handed: false, maybe: false };
    const withTicket = async (): Promise<Record<string, unknown>> => {
      if (what.type === "link" || !o.ticket) return what;
      try {
        const got = await o.ticket(what, id);
        return typeof got === "object" ? { ...what, noTicket: got.none } : got ? { ...what, ticket: got } : what;
      } catch {
        return { ...what, noTicket: "unchecked" };
      }
    };
    if (way === "window") {
      if (win && !win.closed) win.focus();
      else win = window.open(`${o.walletOrigin}/`, "bitcorn-wallet", "popup,width=460,height=760");
      if (!win) return ask(what, "tab");
      sessionStorage.setItem(KEY, JSON.stringify(mine));
      pending = mine;
      return knock(mine, win, withTicket());
    }
    pending = mine;
    void withTicket().then(async (request) => {
      if (request.noTicket === "unchecked" && o.reachable && o.onNotLeft && !(await o.reachable().catch(() => false))) {
        if (pending !== mine) return; // a window from before this page was loaded again has answered for this very request meanwhile
        pending = null;
        return o.onNotLeft(what, id);
      }
      leave(mine, request);
    });
  }

  /** To the wallet in this tab. A form, because browsers put this page's own name on one, and nobody else can (see fromTab in conversation.ts). */
  function leave(mine: Pending, request: object): void {
    handOver(mine);
    pending = null; // from here on it is resume() that hears of it
    left = mine;
    const form = document.createElement("form");
    form.method = "POST";
    form.action = `${o.walletOrigin}/`;
    const field = document.createElement("input");
    field.type = "hidden";
    field.name = "ask";
    field.value = encode({ v: VERSION, id: mine.id, back: o.back, ...request });
    form.append(field);
    document.body.append(form);
    form.submit();
  }

  /** Say hello until the window has loaded and says it is ready, and notice if it is closed. */
  function knock(mine: Pending, w: Window, request: Promise<object>): void {
    let closed = false;
    const timer = setInterval(() => {
      if (pending !== mine) return clearInterval(timer);
      if (w.closed) {
        // Once more round: what it said right before it was closed can still be on its way here.
        if (!closed) return void (closed = true);
        clearInterval(timer);
        end();
        return o.onSilence(mine.ask, mine.maybe, mine.id, mine.handed);
      }
      if (!greeted) w.postMessage({ v: VERSION, type: "hello" }, o.walletOrigin);
    }, 300);
    let greeted = false;
    ready = () => {
      if (greeted) return;
      greeted = true;
      void request.then((it) => {
        if (pending !== mine) return;
        handOver(mine);
        w.postMessage({ v: VERSION, id: mine.id, ...it }, o.walletOrigin);
      });
    };
  }
  let ready: () => void = () => {};

  addEventListener("message", (e: MessageEvent) => {
    if (e.origin !== o.walletOrigin || e.data?.v !== VERSION) return;
    if (e.data.type === "ready") return void (e.source === win && ready());
    const mine = [pending, earlier].find((x) => x?.id === e.data.id);
    if (!mine) return;
    const { v: _, id: __, ...answer } = e.data;
    mine.handed = true;
    if (answer.type === "unsent") return void (mine.maybe = false);
    if (answer.type === "went") return o.onAnswer(answer as Answer, mine.ask, mine.id); // about others: this one goes on
    if (answer.type === "sending") mine.maybe = true;
    else if (mine === pending) end();
    else earlier = null;
    o.onAnswer(answer as Answer, mine.ask, mine.id);
  });

  /**
   * Call once, when the page has loaded: picks up a same-tab trip that came back, and what was asked of a window before this
   * page was loaded again.
   *
   * It also runs by itself when the browser brings the page back from memory, as it was left. The answer went to a page loaded after it, which
   * has taken the note in sessionStorage with it; some browsers still show this page its own old copy. With or without it this page
   * can only say that it hasn't heard, once.
   */
  function resume(): void {
    if (pending?.way === "tab") return; // it hasn't left yet: its ticket is still on the way here
    const asked = pending ?? left; // a window's answer, too, can have come while nobody was listening
    pending = left = null;
    const kept = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    const mine = kept ? (JSON.parse(kept) as Pending) : asked;
    const back = location.hash.startsWith("#wallet=") ? (decode(location.hash.slice(8)) as { v?: string; id?: string } | null) : null;
    if (location.hash.startsWith("#wallet=")) history.replaceState(null, "", location.pathname + location.search);
    if (!mine) return; // nobody here asked: whatever the address says is ignored
    if (back?.v === VERSION && back.id === mine.id) {
      const { v: _, id: __, ...answer } = back;
      return o.onAnswer(answer as Answer, mine.ask, mine.id);
    }
    if (mine.way === "window") earlier = mine;
    else if (kept) nextWay = "window";
    // What the window said before this page was put aside ("nothing has left") doesn't count any more: it can have gone since.
    // Nor does a note that it was never handed over: the page that wrote it can have done that since, and still be open, when this one is a copy of its tab.
    const given = asked?.id !== mine.id || asked.handed || mine.handed;
    o.onSilence(mine.ask, given && isMoney(mine.ask), mine.id, given);
  }
  addEventListener("pageshow", (e) => { if (e.persisted) resume(); });

  return { ask, resume };
}
