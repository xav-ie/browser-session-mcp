//! browser-session-reaper — close idle Chrome BrowserContexts and orphan tabs.
//!
//! Reads the state file written by browser-session-mcp on each tool call,
//! connects to Chrome, and disposes any context whose `lastUsedAt` is older
//! than MAX_IDLE_HOURS. With REAP_ORPHAN_TABS set, it then closes every `page`
//! target in Chrome's default context — orphans opened outside the MCP that
//! otherwise accumulate and pin a CPU core via SwiftShader. That is only safe
//! on a dedicated automation Chrome with no human browsing it, so it is off by
//! default. Prunes the state file afterwards.
//!
//! Usage: invoked from a NixOS systemd timer.
//!
//! Environment:
//!   BROWSER_URL       (default: http://127.0.0.1:9222)
//!   STATE_DIR         (required; reads sessions/, prunes logs/)
//!   MAX_IDLE_HOURS    (default: 24)
//!   REAP_ORPHAN_TABS  (default: off; "1"/"true" closes default-context tabs)

use anyhow::{Context, Result, anyhow};
use chromiumoxide::cdp::browser_protocol::{
    browser::BrowserContextId,
    target::{CloseTargetParams, GetBrowserContextsParams, GetTargetsParams, TargetId},
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::chrome;
use crate::logs::{LogWriter, logs_dir};
use crate::saved_states::{SavedStateStore, states_dir};
use crate::state::{migrate_legacy, read_sessions, record_reaped, remove_session, sessions_dir};

pub async fn run() -> Result<()> {
    crate::init_tracing("browser_session_mcp=info,rmcp=warn");
    let browser_url =
        std::env::var("BROWSER_URL").unwrap_or_else(|_| "http://127.0.0.1:9222".to_string());
    let sessions_dir = sessions_dir();
    let max_idle_hours: f64 = std::env::var("MAX_IDLE_HOURS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(24.0);
    if !max_idle_hours.is_finite() || max_idle_hours <= 0.0 {
        return Err(anyhow!("invalid MAX_IDLE_HOURS: {max_idle_hours}"));
    }
    let reap_orphan_tabs = std::env::var("REAP_ORPHAN_TABS")
        .is_ok_and(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes"));

    migrate_legacy(&sessions_dir).await;
    let mut sessions = read_sessions(&sessions_dir).await?;

    let now = OffsetDateTime::now_utc();
    let cutoff_secs = (max_idle_hours * 3600.0) as i64;

    let stale: Vec<String> = sessions
        .iter()
        .filter(|(_, rec)| {
            let Ok(t) = OffsetDateTime::parse(&rec.last_used_at, &Rfc3339) else {
                return false;
            };
            (now - t).whole_seconds() > cutoff_secs
        })
        .map(|(id, _)| id.clone())
        .collect();

    println!(
        "Found {} idle session(s); connecting to Chrome…",
        stale.len()
    );

    let (browser, _handler) = chrome::connect(&browser_url).await?;
    let existing = browser
        .execute(GetBrowserContextsParams::default())
        .await
        .context("Target.getBrowserContexts")?;
    let existing_ids: std::collections::HashSet<String> = existing
        .result
        .browser_context_ids
        .iter()
        .map(|c| c.inner().to_string())
        .collect();

    let writer = LogWriter::new(logs_dir());
    let mut reaped = 0usize;
    let mut already_gone = 0usize;

    let saved_states = SavedStateStore::new(states_dir());
    for session_id in &stale {
        if !existing_ids.contains(session_id) {
            already_gone += 1;
            sessions.remove(session_id);
            let _ = remove_session(&sessions_dir, session_id).await;
            let _ = writer.close_session(session_id).await;
            continue;
        }
        // A named session's login outlives it, as when it's closed by a
        // tool: the next open under the name gets it back.
        if let Some(name) = sessions.get(session_id).and_then(|r| r.name.clone()) {
            match save_login(&browser, &saved_states, session_id, &name).await {
                Ok(n) => println!("Saved {n} cookies as \"{name}\""),
                Err(err) => eprintln!("Failed to save the login \"{name}\": {err:#}"),
            }
        }
        match browser
            .dispose_browser_context(BrowserContextId::new(session_id))
            .await
        {
            Ok(_) => {
                sessions.remove(session_id);
                let _ = remove_session(&sessions_dir, session_id).await;
                let _ = writer.close_session(session_id).await;
                let _ = crate::takeover::set_stealth(session_id, false).await;
                if let Err(err) = record_reaped(session_id).await {
                    eprintln!("Failed to note a reaped session: {err:#}");
                }
                reaped += 1;
                println!("Reaped {session_id}");
            }
            Err(err) => {
                eprintln!("Failed to close {session_id}: {err}");
            }
        }
    }

    // Sweep orphan tabs: page targets in Chrome's default context. Every MCP
    // session is a context from Target.createBrowserContext, which is exactly
    // what getBrowserContexts lists (it omits the default context), so pages in
    // a listed context are never touched here, even if the state file lost
    // track of their session. Default-context pages were opened outside the MCP
    // (stray automation, redirect chains), or by a human if this is someone's
    // own Chrome, hence the opt-in.
    let mut orphans = 0usize;
    if reap_orphan_tabs {
        let targets = browser
            .execute(GetTargetsParams::default())
            .await
            .context("Target.getTargets")?;
        for info in &targets.result.target_infos {
            if info.r#type != "page" {
                continue;
            }
            let in_session_context = info
                .browser_context_id
                .as_ref()
                .is_some_and(|id| existing_ids.contains(id.inner()));
            if in_session_context {
                continue;
            }
            let target_id = TargetId::new(info.target_id.inner());
            match browser.execute(CloseTargetParams::new(target_id)).await {
                Ok(_) => {
                    orphans += 1;
                    println!(
                        "Closed orphan tab {} ({})",
                        info.target_id.inner(),
                        info.url
                    );
                }
                Err(err) => eprintln!("Failed to close orphan {}: {err}", info.target_id.inner()),
            }
        }
    }

    println!(
        "Done. reaped={reaped} already-gone={already_gone} orphans={orphans} remaining={}",
        sessions.len()
    );
    Ok(())
}

/// Save a session's cookies under `name`, as `save_browser_state` does.
/// Returns how many were saved.
async fn save_login(
    browser: &chromiumoxide::Browser,
    store: &SavedStateStore,
    session_id: &str,
    name: &str,
) -> Result<usize> {
    use chromiumoxide::cdp::browser_protocol::storage::GetCookiesParams;
    let result = browser
        .execute(
            GetCookiesParams::builder()
                .browser_context_id(BrowserContextId::new(session_id))
                .build(),
        )
        .await
        .context("Storage.getCookies")?;
    let cookies: Vec<serde_json::Value> = result
        .result
        .cookies
        .iter()
        .map(|c| serde_json::to_value(c).unwrap_or(serde_json::Value::Null))
        .collect();
    let n = cookies.len();
    store.save(name, cookies).await?;
    Ok(n)
}
