---
default: minor
---

# Faster navigation that says what the page is, and read that never comes back empty

- `navigate` to a URL that differs only in its `#fragment` returns at once
  instead of timing out after 30 s, the same URL again loads the page again,
  and `reload: true` reloads it. A navigation that timed out no longer holds
  up the next one in the tab.
- `navigate` stops after 15 s by default. A page that is showing but still
  loading (a hung image or tracker) comes back with `stillLoading` instead of
  an error, and `waitUntil: "domcontentloaded"` returns without waiting for
  images. A failed load names the session, which stays open.
- `navigate` returns the page's `title`, the HTTP `status` of its document and
  `blocked: "challenge" | "login"` for a bot check or a sign-in form.
- `networkidle` waits no longer count requests open over 5 s (long polls,
  trackers that never answer).
- `read` returns the closest three passages with `closest: true` when none
  looks relevant, cuts a passage that doesn't fit instead of dropping it,
  waits up to 5 s for a page with no text yet, and says what it returned in a
  new `note` field.
