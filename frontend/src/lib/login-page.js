// Finds, focuses and locates a login step's fields and buttons for the
// takeover page's vault, which types the values itself (Input.insertText and
// key events); this never carries a value.
//
// Runs inside the remote page (stringified into Runtime.evaluate), so it must
// stay self-contained: no imports, no outside names. Plain JavaScript, so the
// scenarios (tests/scenarios/run.mjs) run this same code. `op` is one of:
//   reset         forget the fields filled by an earlier run
//   scan          the login step showing: each kind's field as "empty",
//                 "full" or "locked" (disabled or read-only) or absent; the
//                 submit button's state ("ready", "busy", "captcha" or
//                 "none"); any error the page shows; and a signature that
//                 changes when the page moves on (new address, different
//                 fields, or the filled fields gone)
//   fill <kind>   focus, select and remember that field; true if it can take text
//   submit <kind> the button that submits that field's step: its center
//                 { x, y } in viewport pixels once it's ready, else
//                 { wait: "busy" | "captcha" }, or null if there is none
//   stop          whether the focused element is worth stopping a Tab on: a
//                 text field, a submit button, or a frame we can't see into
//   focused       the kind of the focused field, if it is one that can take
//                 text: { kind, key, rect }, with a key naming that field on
//                 this page and its box in viewport pixels; else null. Only
//                 looks: it moves, scrolls and remembers nothing.
/**
 * @param {string} op
 * @param {string | null} [kind]
 * @returns {unknown}
 */
export function loginPage(op, kind) {
  const OTP_RE =
    /one.?time|otp|totp|2fa|mfa|two.?factor|verification|security.?code|auth\w*.?code|passcode|^code$/i;
  const USER_RE =
    /user|e-?mail|login|account|identifier|phone|online.?id|^id$/i;
  const SUBMIT_RE =
    /^\s*(log\s*-?\s*(in|on)|sign\s*-?\s*(in|on)|continue|next|submit|verify|confirm|done|ok|go)\b/i;
  const NOT_SUBMIT_RE =
    /\bwith\b|google|apple|facebook|microsoft|github|passkey|sso|sign\s*-?\s*up|register|create|forgot|reset|cancel|back/i;
  const BUSY_TEXT_RE =
    /^\s*(loading|please wait|signing|logging|verifying|checking|submitting)/i;
  const SPINNER_RE =
    /^(spinner|loader|loading|spin|animate-spin|[\w-]*-spinner|spinner-[\w-]*)$/i;
  const BUSY_CLASS_RE = /^(is-)?(loading|busy|disabled|submitting)$/i;
  const CAPTCHA =
    "[name=cf-turnstile-response], [name=g-recaptcha-response], [name=h-captcha-response]";
  const TEXT_TYPES = ["", "text", "email", "tel", "number", "password", "url"];
  const MARK = Symbol.for("browser-session.autofill");
  /** @type {any} */
  const w = window;
  if (op === "reset") {
    w[MARK] = [];
    return true;
  }
  /** @type {WeakRef<Element>[]} */
  const marks = w[MARK] || [];

  // Elements in document order, through open shadow roots.
  /** @param {string} sel */
  const all = (sel) => {
    /** @type {any[]} */
    const out = [];
    /** @param {Document | ShadowRoot} root */
    const walk = (root) => {
      root.querySelectorAll("*").forEach((el) => {
        if (el.matches(sel)) out.push(el);
        if (el.shadowRoot) walk(el.shadowRoot);
      });
    };
    walk(document);
    return out;
  };
  /** @param {Element} el */
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return (
      r.width > 2 &&
      r.height > 2 &&
      s.visibility !== "hidden" &&
      s.display !== "none" &&
      Number(s.opacity) > 0.05
    );
  };
  /** @param {Element} el */
  const classes = (el) =>
    (el.getAttribute("class") || "").split(/\s+/).filter(Boolean);
  /** @param {any} el */
  const hint = (el) => {
    const labels = Array.from(el.labels || [])
      .map((/** @type {any} */ l) => l.textContent)
      .join(" ");
    return [
      el.name,
      el.id,
      el.placeholder,
      el.getAttribute("aria-label"),
      el.autocomplete,
      labels,
    ]
      .join(" ")
      .trim();
  };
  /** @param {Element} el */
  const textInput = (el) =>
    el.tagName === "TEXTAREA" ||
    (el.tagName === "INPUT" &&
      TEXT_TYPES.includes((el.getAttribute("type") || "").toLowerCase()));
  /** @param {any} el */
  const locked = (el) => el.disabled || el.readOnly;
  /** @param {Element} el */
  const textField = (el) => textInput(el) && !locked(el);
  /** @param {any} el */
  const label = (el) =>
    (el.value && el.tagName === "INPUT"
      ? el.value
      : el.textContent || el.getAttribute("aria-label") || ""
    ).trim();
  // A button that submits, whether or not it's usable yet.
  /** @param {any} el */
  const isSubmit = (el) => {
    if (!visible(el)) return false;
    const text = label(el);
    if (NOT_SUBMIT_RE.test(text)) return false;
    const type = (el.getAttribute("type") || "").toLowerCase();
    const formSubmit =
      (el.tagName === "BUTTON" && (type === "" || type === "submit")) ||
      (el.tagName === "INPUT" && (type === "submit" || type === "image"));
    return (
      (formSubmit && !!el.form) ||
      SUBMIT_RE.test(text) ||
      BUSY_TEXT_RE.test(text)
    );
  };
  // Disabled, marked busy, showing a spinner or a "Signing in…" label: a
  // click now would be lost.
  /** @param {any} b */
  const busy = (b) =>
    b.disabled ||
    b.getAttribute("aria-disabled") === "true" ||
    !!b.closest("[aria-busy=true]") ||
    getComputedStyle(b).pointerEvents === "none" ||
    classes(b).some((c) => BUSY_CLASS_RE.test(c)) ||
    BUSY_TEXT_RE.test(label(b)) ||
    Array.from(b.querySelectorAll("*")).some(
      (/** @type {any} */ d) =>
        (d.getAttribute("role") === "progressbar" ||
          classes(d).some((c) => SPINNER_RE.test(c))) &&
        visible(d),
    );

  const fields = all("input, textarea").filter(
    (el) => textInput(el) && visible(el),
  );
  /** @param {any} el */
  const isOtp = (el) =>
    el.autocomplete === "one-time-code" ||
    OTP_RE.test(hint(el)) ||
    // Split code boxes: one digit each.
    el.maxLength === 1;
  // Each kind's field, as find and focused both tell them.
  /** @param {any} el */
  const isPass = (el) => el.type === "password" && !isOtp(el);
  /** @param {any} el */
  const isCode = (el) => isOtp(el) && el.getAttribute("type") !== "password";
  /** @param {any} el */
  const maybeUser = (el) =>
    el.type !== "password" &&
    el.tagName === "INPUT" &&
    !isOtp(el) &&
    !/search/i.test(hint(el));
  /** @param {any} el */
  const namedUser = (el) =>
    /username|email/.test(el.autocomplete) ||
    el.type === "email" ||
    USER_RE.test(hint(el));
  /** @param {string | null | undefined} k */
  const find = (k) => {
    const pass = fields.find(isPass);
    if (k === "pass") return pass;
    if (k === "otp") return fields.find(isCode);
    if (k !== "user") return undefined;
    const users = fields.filter(maybeUser);
    const named = users.find(namedUser);
    if (named) return named;
    // Otherwise the text field just before the password one.
    if (pass) {
      const before = users.filter(
        (el) =>
          el.compareDocumentPosition(pass) & Node.DOCUMENT_POSITION_FOLLOWING,
      );
      return before[before.length - 1];
    }
    return undefined;
  };
  // The focused element, through open shadow roots.
  const focus = () => {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement)
      a = a.shadowRoot.activeElement;
    return a;
  };

  /** @param {any} anchor */
  const submitButton = (anchor) => {
    const form = anchor?.form;
    const inForm = form
      ? all("button, input[type=submit], input[type=image]").filter(
          (el) => el.form === form && isSubmit(el),
        )
      : [];
    return (
      inForm.find(
        (el) => SUBMIT_RE.test(label(el)) || BUSY_TEXT_RE.test(label(el)),
      ) ||
      inForm[0] ||
      all("button, [role=button], input[type=button], input[type=submit]").find(
        (el) =>
          isSubmit(el) &&
          (SUBMIT_RE.test(label(el)) || BUSY_TEXT_RE.test(label(el))),
      )
    );
  };
  // A captcha whose answer isn't in yet, in the form or on the page.
  /** @param {any} anchor */
  const captchaPending = (anchor) =>
    Array.from((anchor?.form || document).querySelectorAll(CAPTCHA)).some(
      (/** @type {any} */ el) => !el.value,
    );
  /** @param {any} anchor */
  const buttonState = (anchor) => {
    const btn = submitButton(anchor);
    if (!btn) return "none";
    if (busy(btn)) return "busy";
    if (captchaPending(anchor)) return "captcha";
    return "ready";
  };
  const errorText = () => {
    /** @type {string[]} */
    const texts = [];
    for (const el of all(
      "[role=alert], [aria-live=assertive], [aria-invalid=true]",
    )) {
      let t = "";
      if (el.getAttribute("aria-invalid") === "true") {
        const ids = (el.getAttribute("aria-describedby") || "").split(/\s+/);
        t = ids
          .map(
            (/** @type {string} */ id) =>
              (id && document.getElementById(id)?.textContent) || "",
          )
          .join(" ");
        if (!t.trim()) t = "a field was marked invalid";
      } else if (visible(el)) t = el.textContent || "";
      t = t.replace(/\s+/g, " ").trim();
      if (t && t.length < 200 && !BUSY_TEXT_RE.test(t)) texts.push(t);
    }
    return texts.join(" · ").slice(0, 160);
  };
  /** @param {any} el */
  const state = (el) =>
    !el ? undefined : locked(el) ? "locked" : el.value ? "full" : "empty";

  if (op === "scan") {
    const f = { user: find("user"), pass: find("pass"), otp: find("otp") };
    const anchor = f.otp || f.pass || f.user;
    const alive = marks.filter((r) => {
      const e = r.deref();
      return e && e.isConnected && visible(e);
    }).length;
    return {
      user: state(f.user),
      pass: state(f.pass),
      otp: state(f.otp),
      button: buttonState(anchor),
      error: errorText(),
      sig: [location.href, !!f.user, !!f.pass, !!f.otp, alive].join("|"),
    };
  }

  if (op === "fill") {
    const el = find(kind);
    if (!el || locked(el)) return false;
    el.scrollIntoView({ block: "center" });
    el.focus();
    try {
      el.select();
    } catch {
      // Not every input type supports a selection.
    }
    if (!marks.some((r) => r.deref() === el)) marks.push(new WeakRef(el));
    w[MARK] = marks;
    return true;
  }

  if (op === "submit") {
    const anchor = find(kind);
    const btn = submitButton(anchor);
    if (!btn) return null;
    if (busy(btn)) return { wait: "busy" };
    if (captchaPending(anchor)) return { wait: "captcha" };
    btn.scrollIntoView({ block: "center" });
    const r = btn.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  if (op === "stop") {
    const a = focus();
    if (!a || a === document.body) return false;
    if (a.tagName === "IFRAME" || a.tagName === "SELECT") return true;
    return textField(a) || (isSubmit(a) && !busy(a));
  }

  if (op === "focused") {
    /** @type {any} */
    const a = focus();
    if (!a || !fields.includes(a) || locked(a)) return null;
    // A username only where the vault's own fill would look for one: named
    // so, or the field before the password.
    const k = isPass(a)
      ? "pass"
      : isCode(a)
        ? "otp"
        : maybeUser(a) && (namedUser(a) || a === find("user"))
          ? "user"
          : null;
    if (!k) return null;
    const r = a.getBoundingClientRect();
    return {
      kind: k,
      key: [location.origin + location.pathname, k, a.name, a.id].join("|"),
      rect: { x: r.left, y: r.top, width: r.width, height: r.height },
    };
  }
  return undefined;
}
