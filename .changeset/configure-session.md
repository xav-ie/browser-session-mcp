---
default: major
---

# One configure_session tool for a session's settings

Breaking: five tools are now one, `configure_session`, so there are 39 tools
instead of 44. Called with only `sessionId` it returns every setting; with any
other field it applies just those and returns the settings that result. Every
field is checked first, so a bad value changes nothing and the error names it.
It also takes `humanize`, to switch humanized input on or off after
`open_browser_session`.

| Old | New |
|---|---|
| `set_stealth({ sessionId, enabled })` | `configure_session({ sessionId, stealth })` |
| `get_stealth({ sessionId })` | `configure_session({ sessionId })`, read `stealth` |
| `set_emulation({ sessionId, cpuThrottlingRate?, network? })` | `configure_session({ sessionId, cpuThrottlingRate?, network? })` |
| `get_emulation({ sessionId })` | `configure_session({ sessionId })` |
| `add_init_script({ sessionId, source })` → `{ id }` | `configure_session({ sessionId, addInitScripts: [{ source }] })` → `{ addedInitScripts: [id] }` |
| `remove_init_script({ sessionId, id })` | `configure_session({ sessionId, removeInitScripts: [id] })` |
