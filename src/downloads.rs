//! Files a session's pages download.
//!
//! Each session's browser context saves downloads into a folder of its own,
//! `<downloads>/<sessionId>/`, under the name the site suggests (Chrome adds
//! " (1)" to a name already taken). The tools that act on a page (click,
//! tap, press_key, navigate) report the downloads that began since the
//! session's last report, so a file a click started is never missed, even
//! when it finishes after that call.
//!
//! Chrome writes the files, so they land on Chrome's filesystem.
//! `CHROME_DOWNLOADS_DIR` is that folder as Chrome sees it, and
//! `$STATE_DIR/downloads` as this server sees it; they are the same folder
//! unless Chrome runs in a container, which then has to mount one on the
//! other. A file this server can't see is still reported, by Chrome's path.
//!
//! Chrome sends download events to the connection that last set a context's
//! download behavior, so it is set again on each call that uses a tab (see
//! [`Downloads::ensure`]): with several server processes on one Chrome, the
//! one acting on a session hears its downloads.
use anyhow::{Context, Result};
use chromiumoxide::Browser;
use chromiumoxide::cdp::browser_protocol::browser::{
    BrowserContextId, DownloadProgressState, EventDownloadProgress, EventDownloadWillBegin,
    SetDownloadBehaviorBehavior, SetDownloadBehaviorParams,
};
use futures::StreamExt;
use schemars::JsonSchema;
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::{Notify, OnceCell};
use tokio::time::Instant;

/// The downloads folder as this server sees it.
pub fn downloads_dir() -> PathBuf {
    crate::state_dir().join("downloads")
}

/// The downloads folder as Chrome sees it.
fn chrome_downloads_dir() -> PathBuf {
    std::env::var_os("CHROME_DOWNLOADS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(downloads_dir)
}

/// How long an action's result waits for a download it started to finish
/// before reporting it in progress.
pub const FINISH_WAIT: Duration = Duration::from_secs(5);

/// A download, as a tool result reports it.
#[derive(Debug, Clone, Serialize, JsonSchema, PartialEq)]
pub struct DownloadOut {
    /// Where the file is: on this server's filesystem when it can see the
    /// downloads folder, else Chrome's own path.
    pub path: String,
    /// The file's name.
    pub name: String,
    /// Its size so far, in bytes.
    pub bytes: u64,
    /// "completed", "in progress" or "canceled".
    pub state: String,
}

#[derive(Debug, Clone)]
struct Download {
    guid: String,
    /// The frame that started it: a tab's main frame has the tab's id.
    frame: String,
    name: String,
    state: DownloadProgressState,
    received: u64,
    /// Chrome's path, once it finished.
    chrome_path: Option<String>,
    reported: bool,
}

impl Download {
    /// Whether it belongs to `session`, whose tabs are `tabs`: started in one
    /// of its tabs, or saved into its folder.
    fn of(&self, session: &str, tabs: &HashSet<String>) -> bool {
        tabs.contains(&self.frame)
            || self.chrome_path.as_deref().is_some_and(|p| {
                Path::new(p)
                    .parent()
                    .and_then(Path::file_name)
                    .is_some_and(|d| d == session)
            })
    }

    fn done(&self) -> bool {
        !matches!(self.state, DownloadProgressState::InProgress)
    }

    fn out(&self) -> DownloadOut {
        let (path, bytes) = match &self.chrome_path {
            Some(p) => local_path(Path::new(p)),
            None => (String::new(), self.received),
        };
        let bytes = if bytes == 0 { self.received } else { bytes };
        DownloadOut {
            path,
            name: self.name.clone(),
            bytes,
            state: match self.state {
                DownloadProgressState::Completed => "completed",
                DownloadProgressState::Canceled => "canceled",
                DownloadProgressState::InProgress => "in progress",
            }
            .to_string(),
        }
    }
}

/// Rename a finished download Chrome saved as `chrome` (its guid) to the
/// site's `name` in the same folder, numbered when the name is taken
/// ("receipt (1).csv"). Returns the new path as Chrome sees it; `None` when
/// this server can't see the file, which then keeps its guid name.
fn rename_to(chrome: &Path, name: &str) -> Option<PathBuf> {
    let rel = chrome.strip_prefix(chrome_downloads_dir()).ok()?;
    let local = downloads_dir().join(rel);
    let dir = local.parent()?;
    // A name from the site: its last part only, never a path.
    let name = Path::new(name).file_name()?.to_string_lossy().into_owned();
    let free = free_name(&name, |n| dir.join(n).exists());
    std::fs::rename(&local, dir.join(&free)).ok()?;
    Some(chrome.with_file_name(free))
}

/// `name`, or the first of "stem (1).ext", "stem (2).ext"… not `taken`.
fn free_name(name: &str, taken: impl Fn(&str) -> bool) -> String {
    if !taken(name) {
        return name.to_string();
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s, format!(".{e}")),
        _ => (name, String::new()),
    };
    (1..)
        .map(|i| format!("{stem} ({i}){ext}"))
        .find(|n| !taken(n))
        .expect("a free name")
}

/// Chrome's path of a downloaded file as this server sees it, and its size,
/// when the server can see it; Chrome's path and 0 otherwise.
fn local_path(chrome: &Path) -> (String, u64) {
    let local = chrome
        .strip_prefix(chrome_downloads_dir())
        .ok()
        .map(|rel| downloads_dir().join(rel));
    match local.and_then(|l| std::fs::metadata(&l).ok().map(|m| (l, m.len()))) {
        Some((l, len)) => (l.display().to_string(), len),
        None => (chrome.display().to_string(), 0),
    }
}

/// The downloads one connection to Chrome hears about.
#[derive(Default)]
pub struct Downloads {
    list: Mutex<Vec<Download>>,
    changed: Notify,
    listening: OnceCell<()>,
}

impl Downloads {
    /// Save the session's downloads into its folder, reporting them to this
    /// connection, and start listening if this is the first time.
    pub async fn ensure(
        self: &std::sync::Arc<Self>,
        browser: &Browser,
        session: &str,
    ) -> Result<()> {
        self.listening
            .get_or_try_init(|| async {
                let mut begun = browser
                    .event_listener::<EventDownloadWillBegin>()
                    .await
                    .context("listening for downloads")?;
                let mut progress = browser
                    .event_listener::<EventDownloadProgress>()
                    .await
                    .context("listening for downloads")?;
                let me = self.clone();
                tokio::spawn(async move {
                    while let Some(ev) = begun.next().await {
                        me.begin(&ev);
                    }
                });
                let me = self.clone();
                tokio::spawn(async move {
                    while let Some(ev) = progress.next().await {
                        me.progress(&ev);
                    }
                });
                Ok::<(), anyhow::Error>(())
            })
            .await?;
        let local = crate::logs::session_dir(&downloads_dir(), session)?;
        // Made here too, so a shared folder exists before Chrome writes.
        let _ = tokio::fs::create_dir_all(&local).await;
        let chrome = crate::logs::session_dir(&chrome_downloads_dir(), session)?;
        browser
            .execute(
                SetDownloadBehaviorParams::builder()
                    .behavior(SetDownloadBehaviorBehavior::AllowAndName)
                    .browser_context_id(BrowserContextId::new(session))
                    .download_path(chrome.display().to_string())
                    .events_enabled(true)
                    .build()
                    .map_err(anyhow::Error::msg)?,
            )
            .await
            .context("Browser.setDownloadBehavior")?;
        Ok(())
    }

    fn begin(&self, ev: &EventDownloadWillBegin) {
        if let Ok(mut list) = self.list.lock() {
            list.push(Download {
                guid: ev.guid.clone(),
                frame: ev.frame_id.as_ref().to_string(),
                name: ev.suggested_filename.clone(),
                state: DownloadProgressState::InProgress,
                received: 0,
                chrome_path: None,
                reported: false,
            });
        }
        self.changed.notify_waiters();
    }

    fn progress(&self, ev: &EventDownloadProgress) {
        if let Ok(mut list) = self.list.lock() {
            if let Some(d) = list.iter_mut().find(|d| d.guid == ev.guid) {
                d.state = ev.state.clone();
                d.received = ev.received_bytes.max(0.0) as u64;
                if let Some(p) = &ev.file_path {
                    d.chrome_path = Some(p.clone());
                }
                // Chrome saves it under its guid; give it the site's name.
                if matches!(d.state, DownloadProgressState::Completed) {
                    if let Some(p) = d.chrome_path.clone() {
                        if let Some(named) = rename_to(Path::new(&p), &d.name) {
                            d.chrome_path = Some(named.display().to_string());
                            if let Some(n) = named.file_name() {
                                d.name = n.to_string_lossy().into_owned();
                            }
                        }
                    }
                }
            }
        }
        self.changed.notify_waiters();
    }

    /// How many of the session's downloads haven't been reported yet, and
    /// how many of those are unfinished.
    fn pending(&self, session: &str, tabs: &HashSet<String>) -> (usize, usize) {
        let list = self.list.lock().expect("unpoisoned");
        let mine = list.iter().filter(|d| !d.reported && d.of(session, tabs));
        mine.fold((0, 0), |(n, open), d| {
            (n + 1, open + usize::from(!d.done()))
        })
    }

    /// Wait, up to `timeout`, until the session has an unreported download
    /// (when `begin`) and none of its unreported ones is unfinished.
    pub async fn wait(
        &self,
        session: &str,
        tabs: &HashSet<String>,
        begin: bool,
        timeout: Duration,
    ) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            let notified = self.changed.notified();
            let (n, open) = self.pending(session, tabs);
            if open == 0 && (n > 0 || !begin) {
                return true;
            }
            // Events can be missed between the check and the wait; poll too.
            let tick = Instant::now() + Duration::from_millis(200);
            if tokio::time::timeout_at(deadline.min(tick), notified)
                .await
                .is_err()
                && Instant::now() >= deadline
            {
                return false;
            }
        }
    }

    /// Wait, up to `timeout`, for the session to have a download not
    /// reported yet; whether it has.
    pub async fn begun(&self, session: &str, tabs: &HashSet<String>, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while !self.any_new(session, tabs) {
            if Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        true
    }

    /// Whether the session has a download that hasn't been reported yet.
    pub fn any_new(&self, session: &str, tabs: &HashSet<String>) -> bool {
        self.pending(session, tabs).0 > 0
    }

    /// The session's downloads not reported yet, marked reported. One still
    /// in progress is reported again, as finished, once it ends.
    pub fn take(&self, session: &str, tabs: &HashSet<String>) -> Vec<DownloadOut> {
        let mut list = self.list.lock().expect("unpoisoned");
        let mut out = Vec::new();
        for d in list
            .iter_mut()
            .filter(|d| !d.reported && d.of(session, tabs))
        {
            out.push(d.out());
            d.reported = d.done();
        }
        // Finished and reported: nothing will ask about them again.
        list.retain(|d| !d.reported);
        out
    }
}

/// The sentence a result adds about downloads.
pub fn describe(downloads: &[DownloadOut]) -> String {
    downloads
        .iter()
        .map(|d| match d.state.as_str() {
            "completed" => format!(" Downloaded {} ({} bytes) to {}.", d.name, d.bytes, d.path),
            "canceled" => format!(" The download of {} was canceled.", d.name),
            _ => format!(
                " Downloading {} ({} bytes so far); the next action's result reports it finished.",
                d.name, d.bytes
            ),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dl(frame: &str, path: Option<&str>, state: DownloadProgressState) -> Download {
        Download {
            guid: "g".into(),
            frame: frame.into(),
            name: "report.pdf".into(),
            state,
            received: 10,
            chrome_path: path.map(str::to_string),
            reported: false,
        }
    }

    #[test]
    fn a_download_belongs_to_its_tab_or_folder() {
        let tabs: HashSet<String> = ["TAB1".to_string()].into();
        assert!(dl("TAB1", None, DownloadProgressState::InProgress).of("S", &tabs));
        assert!(!dl("FRAME9", None, DownloadProgressState::InProgress).of("S", &tabs));
        assert!(
            dl(
                "FRAME9",
                Some("/d/S/report.pdf"),
                DownloadProgressState::Completed
            )
            .of("S", &tabs)
        );
        assert!(
            !dl(
                "FRAME9",
                Some("/d/T/report.pdf"),
                DownloadProgressState::Completed
            )
            .of("S", &tabs)
        );
    }

    #[test]
    fn a_taken_name_gets_a_number() {
        let taken = ["receipt.csv", "receipt (1).csv", "notes"];
        let t = |n: &str| taken.contains(&n);
        assert_eq!(free_name("invoice.pdf", t), "invoice.pdf");
        assert_eq!(free_name("receipt.csv", t), "receipt (2).csv");
        assert_eq!(free_name("notes", t), "notes (1)");
    }

    #[test]
    fn in_progress_is_reported_again_once_done() {
        let d = Downloads::default();
        d.list
            .lock()
            .unwrap()
            .push(dl("TAB1", None, DownloadProgressState::InProgress));
        let tabs: HashSet<String> = ["TAB1".to_string()].into();
        assert_eq!(d.take("S", &tabs)[0].state, "in progress");
        d.list.lock().unwrap()[0].state = DownloadProgressState::Completed;
        assert_eq!(d.take("S", &tabs)[0].state, "completed");
        assert!(d.take("S", &tabs).is_empty());
    }
}
