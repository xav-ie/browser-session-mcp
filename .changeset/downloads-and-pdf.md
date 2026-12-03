---
default: minor
---

# Downloads and PDFs

- Each session saves the files its pages download under
  `$STATE_DIR/downloads/<sessionId>/`, by the name the site gives them
  (numbered when taken), and keeps them after it closes. `click`, `tap`,
  `press_key` and `navigate` report the session's new downloads in
  `downloads`, each with its `path`, `name`, `bytes` and `state`.
- `navigate` to a file the site sends as an attachment succeeds and reports
  the file, instead of failing with net::ERR_ABORTED.
- `waitFor: { download: true }` on an action waits for the download it
  starts to finish.
- `take_screenshot` with `format: "pdf"` prints the page to a PDF file and
  returns its `path`.
- `CHROME_DOWNLOADS_DIR` names the downloads folder as Chrome sees it, for a
  Chrome in a container.
