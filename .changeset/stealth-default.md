---
default: minor
---

# Sessions are in stealth by default

- New sessions open in stealth: the listener never turns on CDP's Runtime in
  their tabs, so pages never see the `Runtime.enable` tell. Kasada (Hyatt)
  blocked every session without it. Console capture now needs
  `stealth: false`, on `open_browser_session` or `configure_session`; it
  starts about 2 s after it's set. `list_console_messages` on a stealth
  session says capture is off instead of returning a list that reads as no
  errors. Network logs are recorded either way.
- `evaluate` and `wait_for`'s `expression` always run in the page's main
  world, so page globals such as `window.dataLayer` are readable in stealth
  sessions too. A plain `Runtime.evaluate` needs no `Runtime.enable`.
- `navigate` treats a near-empty 403, 429 or 503 page (Akamai's first-visit
  "Error Page", Kasada's 429) as a bot check: it waits up to 8 s for it to let
  the browser through, and reports it as `blocked` if it doesn't. A session
  without stealth is told stealth may pass it.
