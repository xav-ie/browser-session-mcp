---
default: minor
---

# Wait for the page after an action, and sessions that say where they went

- `click`, `tap` and `press_key` take `waitFor` (`{ text }`, `{ selector, state }`
  or `{ networkIdle: true }`) and return once the page has settled, instead of
  a fixed pause before reading it. A wait that runs out is reported in the
  result, not an error, since the action already happened.
- `wait_for` takes `state` with `selector`: `visible` waits for a match that
  shows, `hidden` until none shows (a spinner or a dialog gone).
- `list_browser_sessions` gives each session's `name`, `createdAt` and
  `lastUsedAt`.
- A call on a session that is gone says why: closed by the idle reaper (and
  when), lost from Chrome, or unknown.
- The reaper saves a named session's login under its name before closing it,
  so the next `open_browser_session` with that name gets it back.
