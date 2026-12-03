---
default: minor
---

# A takeover link holds the session only while its page is open

- Calls on a session are held only while the person has the takeover page
  open, not from the moment a link is issued. A link nobody has opened yet,
  or whose page was closed, leaves the session to the agent.
- While the page is open, `take_screenshot`, `take_snapshot` and
  `list_pages` still work, so the agent can see how far the person got.
- `close_browser_session` ends a takeover link still out on the session, so
  a leaked session can be closed once nobody has its page open. While the
  page is open it waits like any call that acts, so the agent can never pull
  the session out from under the person.
- `await_human_takeover` returns `opened`, false until someone loads the
  link, and the page's current `url` and `title` on every call, not only
  once the person is done.
