// Records what a page copies during a takeover, so the takeover page can put
// it on the person's own clipboard: a page's Copy button writes to the remote
// Chrome's clipboard, which the person never sees.
//
// Runs inside the remote page's main world (stringified into CDP), so it must
// stay self-contained: no imports, no outside names. Plain JavaScript, so the
// scenarios (tests/scenarios/run.mjs) run this same code. `op` is one of:
//   install     wrap Clipboard writeText and write, and listen for copy and
//               cut events, to record the text of each; idempotent
//   arm         install, and for the next ARM_MS let a write the remote
//               Chrome refuses (it may have no clipboard or focus of its own)
//               resolve anyway, as the copy lands on the person's device. The
//               takeover page arms on each press it forwards, so pages the
//               agent drives after a hand back see Chrome's own answer.
//   take        resolve to the text recorded since FRESH_MS before the call,
//               waiting up to `wait` ms for it, and forget it. With
//               `selection`, fall back to the selected text when there is none.
// Same-origin frames record into the top window; cross-origin frames don't.
/**
 * @param {"install" | "arm" | "take"} op
 * @param {number} [wait]
 * @param {boolean} [selection]
 * @returns {unknown}
 */
export function copyHook(op, wait = 0, selection = false) {
  const KEY = Symbol.for("browser-session.copy");
  const ARM_MS = 10000;
  const FRESH_MS = 2000;
  /** @param {any} w */
  const state = (w) => {
    if (!w[KEY])
      Object.defineProperty(w, KEY, {
        value: { until: 0, text: null, at: 0, hooked: false },
      });
    return w[KEY];
  };
  // The top window's state when this frame may reach it, else its own.
  const shared = () => {
    try {
      return state(window.top);
    } catch {
      return state(window);
    }
  };
  const armed = () => Date.now() < shared().until;
  /** @param {unknown} t */
  const record = (t) => {
    if (typeof t !== "string" || !t) return;
    const s = shared();
    s.text = t;
    s.at = Date.now();
  };
  const selected = () => {
    /** @type {any} */
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement)
      a = a.shadowRoot.activeElement;
    if (
      a &&
      (a.tagName === "TEXTAREA" ||
        (a.tagName === "INPUT" && a.type !== "password")) &&
      typeof a.selectionStart === "number"
    )
      return a.value.slice(a.selectionStart, a.selectionEnd);
    return String(getSelection() || "");
  };

  const own = state(window);
  if (!own.hooked && (op === "install" || op === "arm")) {
    own.hooked = true;
    const proto = window.Clipboard && Clipboard.prototype;
    /**
     * @param {"writeText" | "write"} name
     * @param {(args: any[]) => boolean} seen records the write; false when it has no text
     */
    const wrap = (name, seen) => {
      const d = proto && Object.getOwnPropertyDescriptor(proto, name);
      if (!d || typeof d.value !== "function") return;
      // A Proxy keeps the method's name and length.
      d.value = new Proxy(d.value, {
        apply(f, self, args) {
          if (!seen(args) || !armed()) return Reflect.apply(f, self, args);
          return Promise.resolve(Reflect.apply(f, self, args)).then(
            () => undefined,
            () => undefined,
          );
        },
      });
      Object.defineProperty(proto, name, d);
    };
    wrap("writeText", (args) => {
      if (!args.length) return false;
      record(String(args[0]));
      return true;
    });
    wrap("write", (args) => {
      let any = false;
      for (const item of Array.from(args[0] || [])) {
        if (!item || !Array.from(item.types || []).includes("text/plain"))
          continue;
        any = true;
        Promise.resolve(item.getType("text/plain"))
          .then((b) => b.text())
          .then(record, () => {});
      }
      return any;
    });
    // At the window in the bubble phase, after the page's own handlers: a
    // handler that cancels the event puts its own data on the clipboard,
    // otherwise the browser copies the selection.
    /** @param {Event} e */
    const onCopy = (e) => {
      const data = /** @type {ClipboardEvent} */ (e).clipboardData;
      record(
        e.defaultPrevented ? data && data.getData("text/plain") : selected(),
      );
    };
    window.addEventListener("copy", onCopy);
    window.addEventListener("cut", onCopy);
  }

  if (op === "arm") {
    const s = shared();
    s.until = Date.now() + ARM_MS;
    return true;
  }
  if (op === "take") {
    const s = shared();
    const t0 = Date.now();
    const fresh = () => s.text !== null && s.at >= t0 - FRESH_MS;
    return new Promise((resolve) => {
      const poll = () => {
        if (!fresh() && Date.now() - t0 < wait) {
          setTimeout(poll, 40);
          return;
        }
        const t = (fresh() && s.text) || (selection ? selected() : "");
        s.text = null;
        resolve(t);
      };
      poll();
    });
  }
  return true;
}
