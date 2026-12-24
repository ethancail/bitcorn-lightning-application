// Capture theme probe: a Playwright MCP init script (--init-script) for capture sessions.
// It writes one line, "capture-probe scheme=… data-theme=… body-bg=…", into an element that is
// clipped out of sight but stays in the accessibility tree, so browser_snapshot shows it and
// screenshots do not. It reads what browser_evaluate would (denied in ~/.claude/settings.json).
// No role and no aria-live: it must never be announced. Refreshed on DOMContentLoaded, load, a
// prefers-color-scheme change and a data-theme change. The origin guard matches setup-done.js.
// docs/dev-setup.md § Captures; proof: scripts/capture/prove-color-scheme.mjs.
(() => {
  if (!/^http:\/\/localhost:517[345]$/.test(location.origin)) return;
  const ID = "__capture_probe";
  const STYLE = "position:fixed;top:0;left:0;width:1px;height:1px;margin:-1px;padding:0;border:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;pointer-events:none";
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const write = () => {
    if (!document.body) return;
    let el = document.getElementById(ID);
    if (!el) {
      el = document.createElement("div");
      el.id = ID;
      // Not setAttribute("style"): a page policy without inline styles blocks that, and the text shows.
      el.style.cssText = STYLE;
      document.body.appendChild(el);
    }
    const theme = document.documentElement.dataset.theme ?? "unset";
    const bg = getComputedStyle(document.body).backgroundColor;
    el.textContent = `capture-probe scheme=${mq.matches ? "dark" : "light"} data-theme=${theme} body-bg=${bg}`;
  };
  // An init script runs before the parser creates <html>, so document.documentElement is null
  // here: the data-theme observer starts at DOMContentLoaded, whose write() covers any earlier change.
  document.addEventListener("DOMContentLoaded", () => {
    new MutationObserver(write).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    write();
  });
  window.addEventListener("load", write);
  mq.addEventListener("change", write);
})();
