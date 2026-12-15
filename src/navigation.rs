//! Loading a URL (or the page again) in a tab, and what the page turned out
//! to be.
//!
//! `Page.navigate` and `Page.reload` go over [`crate::frames`]' own
//! connection rather than chromiumoxide's `goto`: its navigation tracker
//! never sees a same-document navigation end (a hash change took 30 s to
//! time out), and a navigation it is still tracking holds the next one in
//! the tab until its deadline. Here the wait is the main frame's own
//! lifecycle events, so subframes that never finish don't hold it either.
use anyhow::{Context, Result, anyhow, bail};
use chromiumoxide::Page;
use chromiumoxide::cdp::browser_protocol::page::EventLifecycleEvent;
use futures::StreamExt;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::Instant;

/// What to load.
pub enum Target<'a> {
    Url(&'a str),
    Reload,
}

/// Which of the main frame's lifecycle events ends the wait.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Until {
    DomContentLoaded,
    Load,
}

impl Until {
    fn event(self) -> &'static str {
        match self {
            Until::DomContentLoaded => "DOMContentLoaded",
            Until::Load => "load",
        }
    }
}

/// How a load went.
pub struct Loaded {
    /// The URL only changed its fragment: no new document was loaded.
    pub same_document: bool,
    /// The page was showing but hadn't reached the event waited for when
    /// the time ran out.
    pub still_loading: bool,
}

/// Load `target` in `page` and wait for its main frame's `until` event, at
/// most `cap` in all. Fails when the site doesn't answer within `cap` or
/// Chrome can't load it (its net error, e.g. net::ERR_NAME_NOT_RESOLVED);
/// once the new page is showing, running out of time is not a failure but
/// [`Loaded::still_loading`].
pub async fn load(page: &Page, target: Target<'_>, until: Until, cap: Duration) -> Result<Loaded> {
    let deadline = Instant::now() + cap;
    // Listened to from before the command, so no event is missed.
    let mut events = page
        .event_listener::<EventLifecycleEvent>()
        .await
        .context("listening for the page's load")?;
    let (frame, mut loader) = match target {
        Target::Url(url) => {
            let r = crate::frames::page_command(page, "Page.navigate", json!({ "url": url }), cap)
                .await
                .map_err(|e| {
                    if e.to_string().ends_with("timed out") {
                        anyhow!(
                            "{url} didn't answer within {}ms; the site may be down or slow, so check the URL or pass a longer `timeout`",
                            cap.as_millis()
                        )
                    } else {
                        e
                    }
                })?;
            if let Some(err) = r
                .get("errorText")
                .and_then(Value::as_str)
                .filter(|e| !e.is_empty())
            {
                bail!("{}", net_error(url, err));
            }
            let frame = r
                .get("frameId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            match r.get("loaderId").and_then(Value::as_str) {
                Some(l) => (frame, Some(l.to_string())),
                // No new document: the URL differs only in its fragment.
                None => {
                    return Ok(Loaded {
                        same_document: true,
                        still_loading: false,
                    });
                }
            }
        }
        Target::Reload => {
            let frame = page
                .mainframe()
                .await?
                .ok_or_else(|| anyhow!("the tab has no page to reload"))?
                .as_ref()
                .to_string();
            crate::frames::page_command(page, "Page.reload", json!({}), cap).await?;
            // The new document's loader shows in its first lifecycle event.
            (frame, None)
        }
    };
    loop {
        let next = tokio::time::timeout_at(deadline, events.next()).await;
        let Ok(Some(ev)) = next else {
            return Ok(Loaded {
                same_document: false,
                still_loading: true,
            });
        };
        if ev.frame_id.as_ref() != frame {
            continue;
        }
        let ev_loader = ev.loader_id.as_ref();
        match &loader {
            None if ev.name == "init" => loader = Some(ev_loader.to_string()),
            Some(l) if l == ev_loader && ev.name == until.event() => {
                return Ok(Loaded {
                    same_document: false,
                    still_loading: false,
                });
            }
            _ => {}
        }
    }
}

/// Chrome's error for a load that failed (`net::ERR_...`), said plainly with
/// what to do about it. The code stays in, for callers that look for it.
pub fn net_error(url: &str, err: &str) -> String {
    let code = err.trim_start_matches("net::");
    let why = match code {
        "ERR_NAME_NOT_RESOLVED" => {
            "its host name doesn't exist (a typo, or a name only another network knows); check the URL"
        }
        "ERR_CONNECTION_REFUSED" => {
            "nothing accepts connections there (a server that isn't running, or the wrong port); \
             start it or fix the URL"
        }
        "ERR_CONNECTION_TIMED_OUT" | "ERR_TIMED_OUT" => {
            "the host didn't answer (it is down, or a firewall drops the connection); check the URL \
             or try again later"
        }
        "ERR_CONNECTION_RESET" | "ERR_CONNECTION_CLOSED" | "ERR_EMPTY_RESPONSE" => {
            "the server dropped the connection; try again, and if it keeps happening the site may \
             refuse automated browsers"
        }
        "ERR_ADDRESS_UNREACHABLE" | "ERR_NETWORK_ACCESS_DENIED" => {
            "Chrome's machine can't reach that address (a private network address, or one a \
             firewall blocks)"
        }
        "ERR_INTERNET_DISCONNECTED" => {
            "Chrome has no network; if configure_session set `network` to offline, set it back"
        }
        "ERR_TOO_MANY_REDIRECTS" => {
            "the site redirects in a loop, often over a login cookie; clear the session's cookies \
             or sign in first"
        }
        "ERR_UNSAFE_PORT" => {
            "Chrome never loads that port, which other protocols use; serve the page on another port"
        }
        "ERR_BLOCKED_BY_CLIENT" => {
            "something in Chrome blocked the request (an extension or policy)"
        }
        "ERR_BLOCKED_BY_RESPONSE" => {
            "the site refuses to be shown this way (its headers forbid it); open its own URL instead"
        }
        "ERR_INVALID_URL" | "ERR_UNKNOWN_URL_SCHEME" | "ERR_DISALLOWED_URL_SCHEME" => {
            "it isn't a URL Chrome can load; pass a full one such as https://example.com/"
        }
        c if c.starts_with("ERR_CERT_") || c.starts_with("ERR_SSL_") => {
            "its HTTPS certificate isn't trusted (expired, self signed, or for another name), so \
             Chrome won't load it"
        }
        _ => "Chrome couldn't load it",
    };
    format!("{url} didn't load ({err}): {why}")
}

/// What the page is, read after a load: its title, the HTTP status of its
/// document, and whether it is a bot check or a sign-in form rather than
/// the content asked for.
pub const REPORT_FN: &str = r#"function() {
  var nav = performance.getEntriesByType('navigation')[0];
  var status = (nav && nav.responseStatus) || 0;
  var title = String(document.title || '');
  var text = document.body ? String(document.body.innerText || '') : '';
  var head = title + '\n' + text.slice(0, 600);
  var WALL = /just a moment|attention required|verify(ing)? (that )?you are (a )?human|are you a robot|pardon our interruption|access (to this page )?(has been )?denied|access restricted|you('ve| have) been blocked|request (was )?blocked|unusual traffic|security check|press (&|and) hold|checking (if the site connection is secure|your browser)|enable javascript and cookies to continue/i;
  var frames = Array.prototype.map.call(document.querySelectorAll('iframe'), function(f) { return f.src || ''; }).join(' ');
  var CAPTCHA = /captcha-delivery\.com|challenges\.cloudflare\.com|hcaptcha\.com\/captcha|arkoselabs|funcaptcha|perimeterx|px-captcha/i;
  var blocked = null;
  // Akamai's first-visit 403 ("Error Page") and Kasada's 429 are near-empty
  // pages that run a script and then let the browser through, if it passes.
  var REFUSED = status === 403 || status === 429 || status === 503;
  var BARE = text.trim().length < 200 || /^(error page|access denied)?$/i.test(title.trim());
  if (WALL.test(title) || (text.length < 2000 && WALL.test(head)) || (CAPTCHA.test(frames) && text.length < 1000) || (REFUSED && BARE)) {
    blocked = 'challenge';
  } else {
    var pw = Array.prototype.some.call(document.querySelectorAll('input[type="password"]'), function(e) { return e.getClientRects().length > 0; });
    if (pw && /log.?in|sign.?in|auth|sso/i.test(location.pathname + ' ' + title)) blocked = 'login';
  }
  return { url: String(location.href), status: status, title: title, blocked: blocked };
}"#;

/// [`REPORT_FN`]'s answer.
#[derive(Default)]
pub struct Report {
    /// The page's own location, current even right after a same-document
    /// navigation, which chromiumoxide's record of the URL can lag.
    pub url: Option<String>,
    pub title: String,
    pub status: Option<u16>,
    pub blocked: Option<String>,
}

impl Report {
    pub fn from_value(v: &Value) -> Self {
        Report {
            url: v.get("url").and_then(Value::as_str).map(str::to_string),
            title: v
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            status: v
                .get("status")
                .and_then(Value::as_u64)
                .filter(|s| *s > 0)
                .map(|s| s as u16),
            blocked: v.get("blocked").and_then(Value::as_str).map(str::to_string),
        }
    }

    /// The sentence a navigate result adds about the page.
    pub fn describe(&self) -> String {
        let mut s = String::new();
        if !self.title.is_empty() {
            s.push_str(&format!(" \"{}\"", self.title));
        }
        if let Some(code) = self.status.filter(|c| *c >= 400) {
            s.push_str(&format!(" (HTTP {code})"));
        }
        s.push('.');
        match self.blocked.as_deref() {
            Some("challenge") => s.push_str(
                " It looks like a bot check rather than the site's content; a person can pass it through request_human_takeover.",
            ),
            Some("login") => s.push_str(
                " It shows a sign-in form; a person can sign in through request_human_takeover, or load a saved login.",
            ),
            _ => {}
        }
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn net_errors_say_what_to_do() {
        let e = net_error("http://localhost:9/", "net::ERR_CONNECTION_REFUSED");
        assert!(
            e.contains("ERR_CONNECTION_REFUSED") && e.contains("isn't running"),
            "{e}"
        );
        let e = net_error("https://x.invalid/", "net::ERR_NAME_NOT_RESOLVED");
        assert!(e.contains("check the URL"), "{e}");
        let e = net_error("https://x.test/", "net::ERR_CERT_DATE_INVALID");
        assert!(e.contains("certificate"), "{e}");
        let e = net_error("https://x.test/", "net::ERR_SOMETHING_NEW");
        assert!(e.contains("(net::ERR_SOMETHING_NEW)"), "{e}");
    }

    #[test]
    fn report_reads_the_answer() {
        let r =
            Report::from_value(&json!({ "status": 404, "title": "Not Found", "blocked": null }));
        assert_eq!(r.status, Some(404));
        assert_eq!(r.describe(), " \"Not Found\" (HTTP 404).");
        let r = Report::from_value(&json!({ "status": 0, "title": "", "blocked": "challenge" }));
        assert_eq!(r.status, None);
        assert!(r.describe().starts_with(". It looks like a bot check"));
        let ok = Report::from_value(&json!({ "status": 200, "title": "Home" }));
        assert_eq!(ok.describe(), " \"Home\".");
    }
}
