//! `read`'s list mode: the page's repeated items (search results, product
//! cards, comments, a list of links) as rows, without the agent naming
//! selectors.
//!
//! In the logs agents wrote a `querySelectorAll(...).map(...)` scraper for
//! nearly every results page, each site's own (Amazon's
//! `[data-component-type="s-search-result"]`, eBay's `li.s-card`), and
//! decoded redirect links by hand. Here the page script finds the largest
//! group of sibling elements that look alike (same tag and classes), each
//! with a link and some text, outside navigation, headers, footers and
//! sidebars; with none, the content's links stand in. Rust then cleans each
//! row: redirect wrappers decoded, a price picked out of the text.
use anyhow::{Context, Result};
use chromiumoxide::Page;
use once_cell::sync::Lazy;
use serde::Serialize;
use serde_json::Value;

/// Characters of an item's text kept.
const TEXT_CHARS: usize = 300;

/// One repeated item, as `read` returns it.
#[derive(Debug, Clone, Serialize, schemars::JsonSchema, PartialEq)]
pub struct Item {
    /// Its visible text, whitespace collapsed, up to 300 characters.
    pub text: String,
    /// Its main link, absolute, with redirect wrappers (DuckDuckGo, Google,
    /// Bing, Facebook, Reddit) decoded to the real target.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub href: Option<String>,
    /// The first price in its text, as written ("$12.99", "€1.299,00").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price: Option<String>,
    /// Its first image's alt text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
}

/// What [`read_items`] found.
pub struct Items {
    pub items: Vec<Item>,
    /// How many there were before `max_items` cut them.
    pub total: usize,
    /// A CSS selector for the items, to pass back as `selector` (to narrow
    /// it, or when the guess picked the wrong group).
    pub selector: String,
    /// "group" (a repeated group was found), "selector" (the caller's), or
    /// "links" (no group: the content's links).
    pub mode: String,
    pub url: String,
    pub title: String,
}

/// The page script: finds the items (or takes `sel`'s) and returns each
/// one's text, main link and image alt.
const ITEMS_FN: &str = r#"function(sel, max) {
  var norm = function(s) { return String(s || '').replace(/\s+/g, ' ').trim(); };
  var CHROME = 'nav, header, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"], [aria-hidden="true"]';
  var shows = function(el) { return el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'; };
  var inChrome = function(el) { return !!(el.closest && el.closest(CHROME)); };
  var cls = function(el) {
    return [].filter.call(el.classList || [], function(c) { return !/\d{3,}/.test(c) && c.length < 40; }).slice(0, 2);
  };
  var sig = function(el) {
    var c = cls(el);
    return el.tagName.toLowerCase() + (c.length ? '.' + c.map(function(x) { return CSS.escape(x); }).join('.') : '');
  };
  // The item's main link: one wrapping a heading, else the item itself, else
  // the link with the most text.
  var mainLink = function(el) {
    if (el.tagName === 'A' && el.href) return el;
    var links = [].filter.call(el.querySelectorAll('a[href]'), function(a) { return a.href && !/^javascript:/i.test(a.getAttribute('href')); });
    if (!links.length) return null;
    var headed = links.filter(function(a) { return a.querySelector('h1, h2, h3, h4, h5, h6') || (a.closest('h1, h2, h3, h4, h5, h6') && el.contains(a.closest('h1, h2, h3, h4, h5, h6'))); });
    if (headed.length) return headed[0];
    return links.slice().sort(function(a, b) { return norm(b.innerText).length - norm(a.innerText).length; })[0];
  };
  var row = function(el) {
    var a = mainLink(el);
    var img = el.querySelector('img[alt]');
    return { text: norm(el.innerText), href: a ? a.href : null, image: img ? norm(img.getAttribute('alt')) || null : null };
  };
  var out = function(els, mode, selector) {
    var rows = els.map(row).filter(function(r) { return r.text; });
    return { mode: mode, selector: selector, total: rows.length, items: rows.slice(0, max), url: String(location.href), title: String(document.title) };
  };
  if (sel) return out([].filter.call(document.querySelectorAll(sel), shows), 'selector', sel);
  // Groups of siblings that look alike, each with a link and some text.
  var groups = new Map();
  var all = document.body ? document.body.querySelectorAll('*') : [];
  for (var i = 0; i < all.length && i < 60000; i++) {
    var p = all[i];
    if (p.children.length < 3 || inChrome(p)) continue;
    var bySig = new Map();
    for (var j = 0; j < p.children.length; j++) {
      var c = p.children[j];
      if (/^(SCRIPT|STYLE|TEMPLATE|BR|HR)$/.test(c.tagName)) continue;
      var s = sig(c);
      if (!bySig.has(s)) bySig.set(s, []);
      bySig.get(s).push(c);
    }
    bySig.forEach(function(els, s) {
      var good = els.filter(function(e) { return shows(e) && mainLink(e) && norm(e.innerText).length >= 10; });
      if (good.length < 3) return;
      var chars = good.reduce(function(n, e) { return n + Math.min(norm(e.innerText).length, 400); }, 0);
      var links = good.reduce(function(n, e) { return n + e.querySelectorAll('a[href]').length; }, 0) / good.length;
      // Many items, with real text: a list of one-word links (a menu) loses
      // to a few cards with titles and prices. An item holding dozens of
      // links is a section around the items, not one of them.
      var score = good.length * Math.min(chars / good.length, 200) / (links > 6 ? links : 1);
      var key = s + '@' + i;
      groups.set(key, { els: good, sig: s, parent: p, score: score });
    });
  }
  var best = null;
  groups.forEach(function(g) { if (!best || g.score > best.score) best = g; });
  if (best) {
    var pid = best.parent.id ? '#' + CSS.escape(best.parent.id) + ' > ' : '';
    return out(best.els, 'group', pid + best.sig);
  }
  // No group: the content's links, once each.
  var seen = new Set();
  var links = [].filter.call(document.querySelectorAll('a[href]'), function(a) {
    if (!a.href || /^javascript:/i.test(a.getAttribute('href')) || inChrome(a) || !shows(a)) return false;
    if (norm(a.innerText).length < 3 || seen.has(a.href)) return false;
    seen.add(a.href);
    return true;
  });
  return out(links, 'links', 'a[href]');
}"#;

/// Find the page's repeated items (or `selector`'s), up to `max_items`.
pub async fn read_items(page: &Page, selector: Option<&str>, max_items: usize) -> Result<Items> {
    let call = format!(
        "function() {{ return ({ITEMS_FN})({}, {max_items}); }}",
        serde_json::to_string(&selector).unwrap_or_else(|_| "null".into())
    );
    let v = crate::server::iso_eval_function(page, &call)
        .await
        .context("finding the page's items")?;
    let s = |k: &str| {
        v.get(k)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let items = v
        .get("items")
        .and_then(Value::as_array)
        .map(|a| a.iter().map(clean).collect())
        .unwrap_or_default();
    Ok(Items {
        items,
        total: v.get("total").and_then(Value::as_u64).unwrap_or(0) as usize,
        selector: s("selector"),
        mode: s("mode"),
        url: s("url"),
        title: s("title"),
    })
}

/// One row from the page script, cleaned.
fn clean(v: &Value) -> Item {
    let text = v.get("text").and_then(Value::as_str).unwrap_or_default();
    Item {
        text: cut(text, TEXT_CHARS),
        href: v
            .get("href")
            .and_then(Value::as_str)
            .map(|h| unwrap_redirect(h).unwrap_or_else(|| h.to_string())),
        price: find_price(text),
        image: v
            .get("image")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
    }
}

/// `s` cut to `max` characters, with "…" when cut.
fn cut(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let kept: String = s.chars().take(max.saturating_sub(1)).collect();
    format!("{}…", kept.trim_end())
}

/// The target of a known redirect wrapper: DuckDuckGo's `/l/?uddg=`,
/// Google's `/url?q=`, Bing's `/ck/a?u=a1<base64>`, Facebook's
/// `l.php?u=` and Reddit's `out.reddit.com?url=`. None for any other link.
pub fn unwrap_redirect(href: &str) -> Option<String> {
    let u = url::Url::parse(href).ok()?;
    let host = u.host_str()?.trim_start_matches("www.");
    let param = |name: &str| {
        u.query_pairs()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    };
    let target = if host.ends_with("duckduckgo.com") && u.path().starts_with("/l/") {
        param("uddg")
    } else if host.starts_with("google.") && u.path() == "/url" {
        param("q").or_else(|| param("url"))
    } else if host.ends_with("bing.com") && u.path() == "/ck/a" {
        param("u").and_then(|v| {
            use base64::Engine;
            let b64 = v.strip_prefix("a1")?;
            let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(b64.trim_end_matches('='))
                .ok()?;
            String::from_utf8(bytes).ok()
        })
    } else if matches!(host, "l.facebook.com" | "lm.facebook.com") && u.path() == "/l.php" {
        param("u")
    } else if host == "out.reddit.com" {
        param("url")
    } else {
        None
    }?;
    target.starts_with("http").then_some(target)
}

/// The first price in `text`: a currency symbol or code next to a number
/// ("$12.99", "12,99 €", "USD 1,299", "£5").
pub fn find_price(text: &str) -> Option<String> {
    static PRICE: Lazy<regex::Regex> = Lazy::new(|| {
        regex::Regex::new(
            r"(?:[$€£¥₹]|US\$|USD|EUR|GBP|CAD|AUD)\s?\d[\d,.\s]*\d|(?:[$€£¥₹]|US\$)\s?\d|\d[\d,.]*\s?(?:[€£]|EUR|USD)",
        )
        .expect("price pattern")
    });
    PRICE
        .find(text)
        .map(|m| m.as_str().trim().trim_end_matches([',', '.']).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redirects_are_unwrapped() {
        assert_eq!(
            unwrap_redirect(
                "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fdoc.rust-lang.org%2Fbook%2F&rut=abc"
            )
            .as_deref(),
            Some("https://doc.rust-lang.org/book/")
        );
        assert_eq!(
            unwrap_redirect("https://www.google.com/url?q=https://example.com/a&sa=U").as_deref(),
            Some("https://example.com/a")
        );
        assert_eq!(
            unwrap_redirect(
                "https://www.bing.com/ck/a?!&&p=x&u=a1aHR0cHM6Ly9leGFtcGxlLmNvbS9i&ntb=1"
            )
            .as_deref(),
            Some("https://example.com/b")
        );
        assert_eq!(
            unwrap_redirect("https://l.facebook.com/l.php?u=https%3A%2F%2Fexample.org%2F")
                .as_deref(),
            Some("https://example.org/")
        );
        assert_eq!(unwrap_redirect("https://example.com/l/?uddg=x"), None);
        assert_eq!(
            unwrap_redirect("https://www.google.com/url?q=javascript:alert(1)"),
            None
        );
        assert_eq!(unwrap_redirect("not a url"), None);
    }

    #[test]
    fn prices_are_found() {
        assert_eq!(
            find_price("Wool rug, 2x3 ft $59.00 Free shipping").as_deref(),
            Some("$59.00")
        );
        assert_eq!(
            find_price("Now 1.299,00 € incl. VAT").as_deref(),
            Some("1.299,00 €")
        );
        assert_eq!(
            find_price("USD 1,299 or less").as_deref(),
            Some("USD 1,299")
        );
        assert_eq!(find_price("Only £5 today").as_deref(), Some("£5"));
        assert_eq!(find_price("Rated 4.5 of 5, 1,203 reviews"), None);
    }

    #[test]
    fn long_text_is_cut() {
        assert_eq!(cut("short", 10), "short");
        let c = cut(&"word ".repeat(100), 20);
        assert!(c.chars().count() <= 20 && c.ends_with('…'));
    }
}
