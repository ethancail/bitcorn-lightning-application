// Screen helpers. Text only: the page's rules (Trusted Types) make it impossible to put
// markup from a string on screen.
import { asFailure, Failure, type FailureCode } from "./failure.ts";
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
export const busy = (title: string, text: string = T.working) => show(title, el("p", { role: "status", class: "busy" }, text));

let working = false;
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
  if (slow) {
    b.disabled = true;
    setTimeout(() => { b.disabled = false; }, 800);
  }
  b.addEventListener("click", async () => {
    if (working) return;
    working = b.disabled = true;
    note.textContent = "";
    try {
      await onTap();
    } catch (err) {
      const f = asFailure(err);
      report(f);
      if (!onFailure?.(f)) note.textContent = failureText(f.code);
    } finally {
      working = b.disabled = false;
    }
  });
  return el("div", { class: "do" }, b, note);
}

export const problem = (code: FailureCode) => el("p", { class: "problem", role: "alert" }, failureText(code));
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
  el("dl", { class: "amounts" }, ...rows.map(([k, v]) => el("div", {}, el("dt", {}, k), el("dd", {}, v, " ", el("small", {}, "USDC")))));
