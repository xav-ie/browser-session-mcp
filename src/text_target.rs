//! Selectors that name an element the way take_snapshot shows it: a quoted
//! name, with the role before it when wanted (`"Close cart drawer"`,
//! `menuitem "Delete Row"`), so a snapshot line pasted as a selector finds
//! its element. No model is involved.
//!
//! A quoted string is never valid CSS on its own or after a type selector,
//! so the form can't be mistaken for CSS. Matching is exact after
//! normalizing: whitespace runs collapse and case is ignored. An element
//! matches when its accessible name (aria-labelledby, aria-label, an image's
//! alt, a control's labels, a button's value, a title) or its text equals
//! the name; text split across child nodes reads as one string. A match
//! stands for the control a person would click: the closest link, button,
//! labelled control or element with a role, a label for its control; with a
//! role, the closest element that has it. Open shadow roots and same-origin
//! iframes are searched as [`crate::jev::DEEP_FIND_JS`] searches them, and
//! frames page scripts can't reach over CDP.
//!
//! Exactly one shown match is the target. Several fail naming them, with a
//! CSS selector for each; none fails naming the near misses, as soon as the
//! page has stopped changing rather than at the end of the timeout.
use anyhow::{Result, bail};
use chromiumoxide::Page;
use serde_json::Value;
use std::time::Duration;

/// Where the match is kept in the isolated world, for `jev-ref:`.
const TEXT_PICK: &str = "7e47";

/// How long the page must have been still (no DOM change, no request
/// starting or open) before a name that matches nothing fails, short of
/// the timeout. Content a page draws on a timer within this still shows up.
const SETTLED_MS: u64 = 1_500;

/// A parsed name selector.
#[derive(Debug, PartialEq, Eq)]
pub struct Target {
    /// The ARIA role wanted, normalized; `None` for any.
    pub role: Option<String>,
    /// The name, as written.
    pub name: String,
    /// The snapshot cut a long name short ("..."): match its start.
    pub prefix: bool,
    /// Only controls count (links, buttons, fields, elements with a role),
    /// not text: for plain words, which may name a heading or a question.
    pub controls_only: bool,
}

impl std::fmt::Display for Target {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.role {
            Some(r) => write!(f, "{r} \"{}\"", self.name),
            None => write!(f, "\"{}\"", self.name),
        }
    }
}

/// Snapshot roles that name no control: a line with one of these finds its
/// text by name alone.
const ANY_ROLE: &[&str] = &[
    "statictext",
    "generic",
    "labeltext",
    "paragraph",
    "inlinetextbox",
    "none",
    "presentation",
    "rootwebarea",
    "text",
];

/// A selector in the name form, or `None` for CSS. Takes a whole snapshot
/// line: indentation, and what the snapshot prints after the name (an icon
/// hint, `[value=...]`, `level=N`), are dropped.
pub fn parse(selector: &str) -> Option<Target> {
    let mut s = selector.trim();
    // What take_snapshot prints after the name, last first.
    if let Some(i) = s.rfind(" level=") {
        let n = &s[i + 7..];
        if !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()) {
            s = s[..i].trim_end();
        }
    }
    if s.ends_with(']') {
        if let Some(i) = s.rfind(" [value=") {
            s = s[..i].trim_end();
        }
    }
    if s.ends_with("\")") {
        if let Some(i) = s.rfind(" (icon \"") {
            s = s[..i].trim_end();
        }
    }
    if !s.ends_with('"') || s.len() < 2 {
        return None;
    }
    let open = s.find('"')?;
    let role = s[..open].trim();
    if !role.is_empty()
        && !(role
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            && role.starts_with(|c: char| c.is_ascii_alphabetic()))
    {
        return None;
    }
    let name = &s[open + 1..s.len() - 1];
    if open + 1 > s.len() - 1 || name.trim().is_empty() {
        return None;
    }
    let role = role.to_ascii_lowercase();
    let role = match role.as_str() {
        "" => None,
        r if ANY_ROLE.contains(&r) => None,
        "image" => Some("img".to_string()),
        "menulistoption" => Some("option".to_string()),
        "disclosuretriangle" => Some("button".to_string()),
        r => Some(r.to_string()),
    };
    // take_snapshot cuts names past 120 characters to 117 and "...".
    let prefix = name.ends_with("...") && name.chars().count() >= 120;
    let name = if prefix {
        name.trim_end_matches("...").to_string()
    } else {
        name.to_string()
    };
    Some(Target {
        role,
        name,
        prefix,
        controls_only: false,
    })
}

/// `__bsByName(name, role, prefix)` → `{ shown, hidden, quiet, hit?, desc?,
/// many?, near? }`. With exactly one shown match it is kept for `jev-ref:`.
const BY_NAME_JS: &str = r#"var __bsByName = function(text, role, prefix, controlsOnly) {
  var norm = function(s) { return String(s == null ? '' : s).replace(/[\s\u00a0\u200b\u200c\u200d\ufeff]+/g, ' ').trim().toLowerCase(); };
  var want = norm(text), wantRole = role || '';
  var eq = prefix ? function(s) { return s.indexOf(want) === 0; } : function(s) { return s === want; };
  // When the page last changed, for failing early on a still page: DOM
  // changes from when this document was first searched, and before that
  // the end of its load and of its last finished request.
  var mt = globalThis.__bsMut;
  if (!mt || mt.doc !== document) {
    var nav = performance.getEntriesByType('navigation')[0];
    var before = nav && nav.loadEventEnd ? nav.loadEventEnd : performance.now();
    performance.getEntriesByType('resource').forEach(function(r) { if (r.responseEnd > before) before = r.responseEnd; });
    mt = globalThis.__bsMut = { doc: document, last: before };
    new MutationObserver(function() { mt.last = performance.now(); })
      .observe(document, { childList: true, subtree: true, characterData: true });
  }
  var lastFetch = 0;
  performance.getEntriesByType('resource').forEach(function(r) { if (r.responseEnd > lastFetch) lastFetch = r.responseEnd; });
  var ACTION = 'a[href], button, input, select, textarea, summary, label, option, [role], [onclick], [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';
  var STRUCT = /^(none|presentation|group|list|listbox|menu|menubar|toolbar|tablist|grid|row|rowgroup|table|tree|treegrid|region|navigation|main|banner|contentinfo|complementary|form|search|dialog|alertdialog|document|application|generic|article|section)$/;
  var implicit = function(el) {
    var t = el.tagName;
    if (t === 'A' || t === 'AREA') return el.hasAttribute('href') ? 'link' : '';
    if (t === 'BUTTON' || t === 'SUMMARY') return 'button';
    if (t === 'SELECT') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (t === 'TEXTAREA') return 'textbox';
    if (t === 'OPTION') return 'option';
    if (t === 'IMG') return el.getAttribute('alt') === '' ? 'presentation' : 'img';
    if (/^H[1-6]$/.test(t)) return 'heading';
    if (t === 'LI') return 'listitem';
    if (t === 'UL' || t === 'OL') return 'list';
    if (t === 'TR') return 'row';
    if (t === 'TD') return 'cell';
    if (t === 'TH') return 'columnheader';
    if (t === 'TABLE') return 'table';
    if (t === 'NAV') return 'navigation';
    if (t === 'DIALOG') return 'dialog';
    if (t === 'FORM') return 'form';
    if (t === 'P') return 'paragraph';
    if (t === 'INPUT') {
      var ty = (el.getAttribute('type') || 'text').toLowerCase();
      if (/^(button|submit|reset|image)$/.test(ty)) return 'button';
      if (ty === 'checkbox') return 'checkbox';
      if (ty === 'radio') return 'radio';
      if (ty === 'range') return 'slider';
      if (ty === 'number') return 'spinbutton';
      if (ty === 'search') return 'searchbox';
      if (ty === 'hidden') return '';
      return 'textbox';
    }
    return '';
  };
  var roleOf = function(el) { var r = (el.getAttribute('role') || '').trim().split(/\s+/)[0].toLowerCase(); return r || implicit(el); };
  var up = function(n) { return n.parentElement || (n.parentNode && n.parentNode.host) || null; };
  var byIds = function(el, ids) {
    var root = el.getRootNode ? el.getRootNode() : el.ownerDocument;
    return ids.split(/\s+/).map(function(id) {
      var n = root.getElementById ? root.getElementById(id) : el.ownerDocument.getElementById(id);
      return n ? n.textContent : '';
    }).join(' ');
  };
  var names = function(el) {
    var out = [];
    var lb = el.getAttribute('aria-labelledby');
    if (lb) out.push(byIds(el, lb));
    if (el.hasAttribute('aria-label')) out.push(el.getAttribute('aria-label'));
    if (el.tagName === 'IMG' || (el.tagName === 'INPUT' && el.type === 'image')) out.push(el.getAttribute('alt'));
    if (el.labels && el.labels.length) out.push([].map.call(el.labels, function(l) { return l.innerText; }).join(' '));
    if (el.tagName === 'INPUT' && /^(button|submit|reset)$/i.test(el.type)) out.push(el.value);
    if (el.hasAttribute('title')) out.push(el.getAttribute('title'));
    if (el.hasAttribute('placeholder')) out.push(el.getAttribute('placeholder'));
    return out;
  };
  var shows = function(el) {
    if (!el.getClientRects().length) return false;
    for (var n = el; n && n.nodeType === 1; n = up(n)) {
      var cs = n.ownerDocument.defaultView.getComputedStyle(n);
      if (n === el && cs.visibility !== 'visible') return false;
      if (cs.opacity === '0' || n.inert || n.getAttribute('aria-hidden') === 'true') return false;
    }
    var w = el.ownerDocument.defaultView;
    while (w && w.frameElement) { if (!w.frameElement.getClientRects().length) return false; w = w.parent; }
    return true;
  };
  // The control a match stands for.
  var control = function(el) {
    if (wantRole) {
      for (var n = el; n; n = up(n)) {
        if (n.tagName === 'LABEL' && n.control && roleOf(n.control) === wantRole) return n.control;
        if (roleOf(n) === wantRole) return n;
      }
      return null;
    }
    for (var m = el; m; m = up(m)) {
      if (m.matches && m.matches(ACTION)) {
        if (m.tagName === 'LABEL' && m.control) return m.control;
        var r = (m.getAttribute('role') || '').toLowerCase();
        if (r && STRUCT.test(r) && m !== el) continue;
        return m;
      }
    }
    return el;
  };
  // Every root to search: the document, open shadow roots, same-origin
  // frames. Finding the hosts walks every element, which is cheap next to
  // reading text; the bound only stops a runaway page.
  var roots = [], walked = 0;
  var gather = function(root, depth) {
    roots.push(root);
    if (depth > 8) return;
    var all = root.querySelectorAll('*');
    walked += all.length;
    for (var a = 0; a < all.length && walked < 500000; a++) {
      var n = all[a];
      if (n.shadowRoot) gather(n.shadowRoot, depth + 1);
      if (n.tagName === 'IFRAME' || n.tagName === 'FRAME') {
        var doc = null;
        try { doc = n.contentDocument; } catch (e) {}
        if (doc && doc.documentElement) gather(doc, depth + 1);
      }
    }
  };
  gather(document, 0);
  var SKIP = /^(SCRIPT|STYLE|TEMPLATE|TITLE|HEAD|NOSCRIPT)$/;
  var matched = new Set();
  var limit = want.length * 4 + 200;
  roots.forEach(function(root) {
    // Accessible names.
    var named = root.querySelectorAll('[aria-label], [aria-labelledby], img[alt], input, select, textarea, [title]');
    for (var i = 0; i < named.length; i++) {
      var ns = names(named[i]);
      for (var k = 0; k < ns.length; k++) if (eq(norm(ns[k]))) { matched.add(named[i]); break; }
    }
    // Text: from each text node that could be part of the name, up to the
    // first element whose whole text is the name.
    var doc = root.ownerDocument || root;
    var tw = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (var t = tw.nextNode(); t; t = tw.nextNode()) {
      var s = norm(t.data);
      if (!s || (want.indexOf(s) === -1 && !(prefix && s.indexOf(want) !== -1))) continue;
      for (var n = t.parentElement; n; n = n.parentElement) {
        if (SKIP.test(n.tagName)) break;
        var tc = n.textContent;
        if (tc.length > limit) break;
        if (eq(norm(tc)) || eq(norm(n.innerText))) { matched.add(n); break; }
      }
    }
  });
  var found = [], seen = new Set();
  matched.forEach(function(el) {
    var c = control(el);
    if (c && !seen.has(c)) { seen.add(c); found.push(c); }
  });
  // A control around another one that matches is the same name found
  // twice (a card and its button): keep the inner one.
  var outer = new Set();
  found.forEach(function(el) {
    if (!(el.matches && el.matches(ACTION))) return;
    for (var n = up(el); n; n = up(n)) if (seen.has(n)) outer.add(n);
  });
  found = found.filter(function(el) { return !outer.has(el); });
  // A label tied to no field (its `for` names nothing) is text, not a control.
  if (controlsOnly) found = found.filter(function(el) { return el.matches && el.matches(ACTION) && !(el.tagName === 'LABEL' && !el.control); });
  var shown = found.filter(shows);
  var hidden = found.length - shown.length;
  // Text that is no control (a heading over the button that reads the
  // same) gives way to a control.
  if (!wantRole) {
    var acts = shown.filter(function(el) { return el.matches && el.matches(ACTION); });
    if (acts.length) shown = acts;
  }
  // A CSS selector for an element, from the nearest id within its root.
  var path = function(el) {
    var parts = [];
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n.id && /^[A-Za-z][\w-]*$/.test(n.id)) { parts.unshift('#' + n.id); break; }
      var t = n.tagName.toLowerCase(), i = 1;
      for (var s = n.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === n.tagName) i++;
      var only = i === 1 && !(function() { for (var s = n.nextElementSibling; s; s = s.nextElementSibling) if (s.tagName === n.tagName) return true; return false; })();
      parts.unshift(only ? t : t + ':nth-of-type(' + i + ')');
      if (t === 'body') break;
    }
    return parts.join(' > ');
  };
  var CONTEXT = 'tr, li, [role=row], [role=listitem], article, fieldset, form, [role=dialog], dialog, section';
  var desc = function(el) {
    var d = __bsDesc(el), r = roleOf(el);
    if (r) d += ' [' + r + ']';
    var c = el.parentElement && el.parentElement.closest(CONTEXT);
    if (c) {
      var ct = String(c.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (ct && norm(ct) !== want) d += ' in ' + c.tagName.toLowerCase() + ' "' + ct + '"';
    }
    return d;
  };
  var res = { shown: shown.length, hidden: hidden, quiet: performance.now() - Math.max(mt.last, lastFetch) };
  if (shown.length === 1) {
    var store = globalThis.__bsPicks || (globalThis.__bsPicks = { order: [] });
    store['@@KEY@@'] = [shown[0]];
    res.hit = true;
    res.desc = desc(shown[0]);
  } else if (shown.length > 1) {
    res.many = shown.slice(0, 8).map(function(el) { return desc(el) + ' (css: ' + path(el) + ')'; });
    res.roles = shown.map(roleOf).filter(function(r, i, a) { return a.indexOf(r) === i; });
  } else {
    // Shown controls whose name contains the words, or a word of them.
    var near = [], words = want.split(' ').filter(function(w) { return w.length > 2; });
    for (var r = 0; r < roots.length && near.length < 5; r++) {
      var all = roots[r].querySelectorAll(ACTION);
      for (var a = 0; a < all.length && near.length < 5; a++) {
        var el = all[a], s = norm(el.innerText || names(el).join(' '));
        if (!s || s.length > 80 || s === want) continue;
        var close = s.indexOf(want) !== -1 || words.some(function(w) { return s.indexOf(w) !== -1; });
        if (close && shows(el)) near.push(desc(el));
      }
    }
    res.near = near;
  }
  return res;
};"#;

/// One search of one document.
struct Search {
    shown: u64,
    hidden: u64,
    /// Milliseconds since the document last changed.
    quiet: f64,
    hit: Option<String>,
    many: Vec<String>,
    /// The roles of the shown matches, each once.
    roles: Vec<String>,
    near: Vec<String>,
}

fn parse_search(v: &Value) -> Search {
    let strs = |k: &str| -> Vec<String> {
        v[k].as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|s| s.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default()
    };
    Search {
        shown: v["shown"].as_u64().unwrap_or(0),
        hidden: v["hidden"].as_u64().unwrap_or(0),
        quiet: v["quiet"].as_f64().unwrap_or(0.0),
        hit: (v["hit"].as_bool() == Some(true))
            .then(|| v["desc"].as_str().unwrap_or("the match").to_string()),
        many: strs("many"),
        roles: strs("roles"),
        near: strs("near"),
    }
}

fn search_js(target: &Target) -> String {
    format!(
        "function() {{ {desc} {by} return __bsByName({t}, {r}, {p}, {c}); }}",
        desc = crate::server::DESCRIBE_JS,
        by = BY_NAME_JS.replace("@@KEY@@", TEXT_PICK),
        t = serde_json::to_string(&target.name).unwrap_or_default(),
        r = serde_json::to_string(&target.role).unwrap_or_default(),
        p = target.prefix,
        c = target.controls_only,
    )
}

/// Search the top document, then each frame page scripts can't reach until
/// one has a match. Leaves the call working in the frame that matched.
async fn search(page: &Page, decl: &str) -> Result<Search> {
    crate::frames::set_current(None);
    let top = parse_search(&crate::server::iso_eval_top(page, decl).await?);
    if top.shown > 0 {
        return Ok(top);
    }
    for frame in crate::frames::closed(page).await {
        if let Ok(v) = crate::frames::eval(&frame, decl).await {
            let s = parse_search(&v);
            if s.shown > 0 {
                crate::frames::set_current(Some(frame));
                return Ok(s);
            }
        }
    }
    Ok(top)
}

/// What a wait for a name found.
pub enum Found {
    /// The one shown match: its `jev-ref:` and what it is.
    One(String, String),
    /// Several show: why none was used, and how to pick one.
    Many(String),
    /// None shows by the deadline or once the page stopped changing: why.
    None(String),
}

/// Resolve a name selector to a `jev-ref:` the action helpers take (see
/// [`find`]). Returns the reference and what was found.
pub async fn resolve(page: &Page, target: &Target, timeout_ms: u64) -> Result<(String, String)> {
    match find(page, target, timeout_ms).await? {
        Found::One(css, desc) => Ok((css, desc)),
        Found::Many(why) => bail!(why),
        Found::None(why) => bail!("{why}. take_snapshot shows each element's role and name"),
    }
}

/// Wait up to `timeout_ms` for `target` to show, or less once the page has
/// stopped changing.
pub async fn find(page: &Page, target: &Target, timeout_ms: u64) -> Result<Found> {
    let decl = search_js(target);
    let net = crate::server::InFlight::watch(page).await.ok();
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        let s = search(page, &decl).await?;
        if let Some(mut desc) = s.hit {
            if s.hidden > 0 {
                desc.push_str(&format!(", passing over {} hidden match(es)", s.hidden));
            }
            return Ok(Found::One(format!("jev-ref:{TEXT_PICK}:0"), desc));
        }
        if s.shown > 1 {
            let roles: Vec<&String> = s.roles.iter().filter(|r| !r.is_empty()).collect();
            let how = if target.role.is_none() && roles.len() > 1 {
                format!(
                    "put the role first, as take_snapshot shows it (`{} \"{}\"`), or pass one's CSS selector as given",
                    roles[0], target.name
                )
            } else {
                "pass the CSS selector of the one you mean, as given".to_string()
            };
            return Ok(Found::Many(format!(
                "{} shown elements match {target}, so none was used: {}. To pick one, {how}",
                s.shown,
                s.many.join("; "),
            )));
        }
        let settled =
            s.quiet >= SETTLED_MS as f64 && net.as_ref().is_none_or(|n| n.quiet_for(SETTLED_MS));
        if tokio::time::Instant::now() >= deadline || settled {
            let mut msg = format!(
                "nothing shown matches {target} (exact name or text, case and spacing ignored)"
            );
            if s.hidden > 0 {
                msg.push_str(&format!("; {} hidden element(s) do", s.hidden));
            }
            if !s.near.is_empty() {
                msg.push_str(&format!("; close: {}", s.near.join("; ")));
            }
            if settled {
                msg.push_str(", and the page has stopped changing");
            }
            return Ok(Found::None(msg));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// For waits: how many matches show, and how many there are in all.
pub async fn count(page: &Page, target: &Target) -> Result<(u64, u64)> {
    let s = search(page, &search_js(target)).await?;
    Ok((s.shown, s.shown + s.hidden))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(role: Option<&str>, name: &str) -> Option<Target> {
        Some(Target {
            role: role.map(String::from),
            name: name.to_string(),
            prefix: false,
            controls_only: false,
        })
    }

    #[test]
    fn snapshot_lines_parse_as_names() {
        assert_eq!(parse("\"Close cart drawer\""), t(None, "Close cart drawer"));
        assert_eq!(
            parse("  menuitem \"Delete Row\""),
            t(Some("menuitem"), "Delete Row")
        );
        assert_eq!(
            parse("heading \"Cart\" level=2"),
            t(Some("heading"), "Cart")
        );
        assert_eq!(
            parse("button \"\u{d7}\" (icon \"close\")"),
            t(Some("button"), "\u{d7}")
        );
        assert_eq!(
            parse("textbox \"Email\" [value=\"a@b.c\"]"),
            t(Some("textbox"), "Email")
        );
        assert_eq!(parse("StaticText \"Total\""), t(None, "Total"));
        assert_eq!(parse("image \"Blue Mug\""), t(Some("img"), "Blue Mug"));
        assert_eq!(
            parse("button \"Say \"hi\"\""),
            t(Some("button"), "Say \"hi\"")
        );
        let long = format!("link \"{}...\"", "a".repeat(117));
        assert!(parse(&long).is_some_and(|t| t.prefix && t.name.len() == 117));
    }

    #[test]
    fn css_stays_css() {
        for css in [
            "#submit",
            "button.primary",
            "a[title=\"Home\"]",
            "input[name='q']",
            "[aria-label=\"Close\"]",
            "\"\"",
            "div > \"x\"",
            "Save",
            "the login button",
        ] {
            assert_eq!(parse(css), None, "{css}");
        }
    }
}
