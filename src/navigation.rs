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
                        anyhow!("{url} didn't answer within {}ms", cap.as_millis())
                    } else {
                        e
                    }
                })?;
            if let Some(err) = r
                .get("errorText")
                .and_then(Value::as_str)
                .filter(|e| !e.is_empty())
            {
                bail!("Page.navigate: {err}");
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
