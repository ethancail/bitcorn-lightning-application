// Screen helpers. Text only: the page's rules (Trusted Types) make it impossible to put
// markup from a string on screen.
import { asFailure, Failure, type FailureCode, type WordsFound } from "./failure.ts";
import { cents, formatUsdc, isWholeCents } from "./money.ts";
import { failureText, T } from "./words.ts";

export type Child = Node | string | false | null;
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...children.filter((c): c is Node | string => c !== false && c !== null));
  return e;
}

const main = document.querySelector("main")!;
/** Put up a screen. The heading takes the focus, so a screen reader starts there. */
export function show(title: string, ...children: Child[]): void {
  const h = el("h1", { tabindex: "-1" }, title);
  main.replaceChildren(h, ...children.filter((c): c is Node | string => c !== false && c !== null));
  h.focus();
  scrollTo(0, 0);
}
export const p = (text: string) => el("p", {}, text);
export const hint = (text: string) => el("p", { class: "hint" }, text);
const LONG_MS = 15_000;
/** `long`: what it says instead when it goes on for so long that a member wonders. */
export function busy(title: string, text: string = T.working, long?: string): void {
  const said = el("p", { role: "status", class: "busy" }, text);
  show(title, said);
  if (long) setTimeout(() => { said.textContent = long; }, LONG_MS);
}

// Every failure is said through here, on a screen of its own or under a button. Many of them say that nothing was sent, and for a payment another
// window can make that untrue, before or after it is said. So the window sets how a failure is said for what it has open (sayFor in window.ts), and it
// is said anew whenever another window has changed what this browser knows.
type Say = (code: FailureCode, found?: WordsFound) => string;
const plainly: Say = (code, found) => failureText(code, undefined, found);
let say = plainly;
export function speak(how: Say = plainly): void { say = how; sayAgain(); }
/** Which of the 12 words was wrong goes with the element that says it, and nowhere else. */
const foundIn = new WeakMap<HTMLElement, WordsFound>();
function write(e: HTMLElement, code: FailureCode, found = foundIn.get(e)): HTMLElement {
  e.dataset.code = code;
  if (found) foundIn.set(e, found);
  const text = say(code, found);
  if (e.textContent !== text) e.textContent = text;
  return e;
}
export const sayAgain = (): void => { for (const e of main.querySelectorAll<HTMLElement>("[data-code]")) write(e, e.dataset.code as FailureCode); };
addEventListener("storage", sayAgain);
addEventListener("pageshow", sayAgain); // a page the browser had put aside heard nothing meanwhile

let working = false;
/** After this long a tap that nothing came of yet looks lost. */
const SLOW_MS = 500;
let doing: string = T.working;
let tapped: HTMLElement | null = null;
const sayDoing = (text: string) => { doing = text; if (tapped?.textContent) tapped.textContent = text; };
/** While this is waited for, the hint under the tapped button says `text`, and not only that it takes a moment. */
export async function whileWaiting<R>(text: string, what: Promise<R>): Promise<R> {
  sayDoing(text);
  try { return await what; } finally { sayDoing(T.working); }
}
interface ButtonOptions {
  look?: "main" | "plain" | "quiet";
  /** Wakes after a moment, so a tap meant for whatever was on screen before can't land on it. */
  slow?: boolean;
  /** Return true when the failure has its own screen; otherwise it is shown under the button. */
  onFailure?(f: Failure): boolean;
}
export function button(id: string, label: string, onTap: () => Promise<void> | void, { look = "main", slow = false, onFailure }: ButtonOptions = {}): HTMLElement {
  const b = el("button", { id, type: "button", class: look }, label);
  const note = el("p", { class: "problem", role: "alert" });
  const wait = el("p", { class: "hint", role: "status" });
  if (slow) {
    b.disabled = true;
    setTimeout(() => { b.disabled = false; }, 800);
  }
  b.addEventListener("click", async () => {
    if (working) return;
    working = b.disabled = true;
    // One at a time: a tap on any other button does nothing now, Cancel's too. So none of them looks as if it would. Not `disabled`: a slow one wakes by a timer of its own.
    main.classList.add("working");
    tapped = wait;
    const late = setTimeout(() => { wait.textContent = doing; }, SLOW_MS);
    note.textContent = "";
    delete note.dataset.code;
    foundIn.delete(note);
    try {
      await onTap();
    } catch (err) {
      const f = asFailure(err);
      report(f);
      if (!onFailure?.(f)) write(note, f.code, f.found);
    } finally {
      clearTimeout(late);
      wait.textContent = "";
      tapped = null;
      main.classList.remove("working");
      working = b.disabled = false;
    }
  });
  return el("div", { class: "do" }, b, wait, note);
}

export const problem = (code: FailureCode) => write(el("p", { class: "problem", role: "alert" }), code);
/** The detail behind a failure, for whoever helps the member. It never holds a key or a word. */
export const report = (f: Failure) => console.info(`[wallet] ${f.code}`, f.code === "bug" || f.code === "offline" ? (f.cause as Error | undefined)?.name ?? "" : "");

export function input(id: string, label: string, attrs: Record<string, string> = {}) {
  const field = el("input", { id, name: id, autocomplete: "off", autocapitalize: "none", autocorrect: "off", spellcheck: "false", ...attrs });
  return { field, row: el("div", { class: "field" }, el("label", { for: id }, label), field) };
}

/** A full address in fours, so two can be compared by eye. */
export const address = (a: string) =>
  el("div", { class: "address", role: "img", "aria-label": a }, ...["0x", ...a.slice(2).match(/.{4}/g)!].map((x) => el("span", {}, x)));
export const labelled = (label: string, value: Node | string) =>
  el("div", { class: "field" }, el("div", { class: "label" }, label), typeof value === "string" ? el("div", { class: "value" }, value) : value);
export const amounts = (...rows: [string, string][]) =>
  el("dl", { class: "amounts" }, ...rows.map(([k, v]) => el("div", {}, el("dt", {}, k), el("dd", {}, v))));
/** In whole cents, and never more than there is. */
export const dollars = (units: bigint) => `$${cents(units)}`;
/** Beside `dollars`, when that isn't all of it. */
export const exactly = (units: bigint) => !isWholeCents(units) && hint(T.exactly(formatUsdc(units)));
/** What this browser remembers, good or to look out for. The word says it, not the colour. */
export const mark = (good: boolean, text: string) => el("p", { class: good ? "mark" : "mark warn" }, el("span", { "aria-hidden": "true" }, good ? "✓" : "⚠"), el("span", {}, text));
