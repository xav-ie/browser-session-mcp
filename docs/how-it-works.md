# How it works

_[← Back to README](../README.md) · [Docs index](README.md)_

- [Sessions are a tool argument](#sessions-are-a-tool-argument)
- [Architecture](#architecture)
- [Anti-detection (stealth)](#anti-detection-stealth)
- [Storage layout](#storage-layout)

## Sessions are a tool argument

Most Chrome-over-MCP servers tie a "session" to the transport (an SSE session,
a WebSocket, a streamable-http id). Transports reconnect constantly, and when
they do the browser goes with them — you lose cookies, tabs, and any state the
agent was building.

This server inverts that: **the session is a tool argument.** An agent calls
`open_browser_session` once, gets back a `sessionId`, and passes that id into
every subsequent call. Under the hood `sessionId` *is* a Chrome
`BrowserContextId` — an incognito-style isolated profile (own cookies, storage,
tabs). The session lives as long as the Chrome process does: reconnect the
transport or restart the MCP subprocess and the context is still there, found
again by id. (It does not survive a *Chrome* restart — see
[Operational notes](deployment.md#operational-notes).)

<!-- diagram:sessions -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="diagrams/sessions-dark.svg">
  <img src="diagrams/sessions.svg" alt="Sequence: the agent calls open_browser_session, the mcp server creates an isolated context in Chrome and returns sessionId a1b2. The agent navigates and logs in. Then the MCP connection drops and the server process restarts, but the context lives on in Chrome. The agent calls take_snapshot with a1b2, the restarted server finds the context again, and the agent gets the same tabs, still logged in">
</picture>
<!-- /diagram:sessions -->

Contexts are cheap; one Chrome holds many. Two agents in parallel → two
sessions → two contexts → zero shared state.

## Architecture

Four processes cooperate around one Chrome. Three are long-running daemons; the
MCP server itself is a stdio subprocess that can be killed and respawned freely.

<!-- diagram:architecture -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="diagrams/architecture-dark.svg">
  <img src="diagrams/architecture.svg" alt="Your AI agent sends MCP tool calls with a sessionId to the mcp role. The browser-session binary runs as four roles that share one state dir: mcp drives pages, listener watches every tab and records console messages and requests per visit, reaper closes idle sessions on a timer, and takeover serves the page a person opens to log in, with a live view and input to Chrome. All four talk to one Chrome over the DevTools Protocol on port 9222, which holds every session as its own isolated context with its own cookies, storage and tabs">
</picture>
<!-- /diagram:architecture -->

All four roles are the one `browser-session` binary invoked with a different
first argument:

- **`browser-session mcp`** — the MCP server (stdio, or streamable HTTP with `MCP_HTTP_BIND`). Connects to Chrome
  lazily, hands out contexts, drives navigation/interaction, and reads the
  on-disk event logs back. Stateless beyond Chrome + the shared state dir, so
  mcp-proxy churn or cache eviction can restart it at will.
- **`browser-session listener`** — long-running CDP listener. The single source
  of truth for console + network capture: it attaches to every target and
  writes per-visit NDJSON. Decoupled from the MCP subprocess on purpose — run it
  with `Restart=always` so the capture gap during a crash is seconds.
- **`browser-session reaper`** — one-shot sweeper (run on a timer). Disposes
  contexts idle longer than `MAX_IDLE_HOURS` and closes orphan tabs that belong
  to no tracked session, then prunes the state file and stale logs. A named
  session's login is saved under its name first, and each closed session is
  noted in `$STATE_DIR/reaped.log`, so a later call on it says it was reaped.
  Each sweep first checks that Chrome can still open a session (a throwaway
  context and tab); when it can't, the reaper skips the sweep and exits 3, so
  a supervisor can restart a Chrome that hung instead of exiting (the NixOS
  module's `reaper.restartChromeOnHang`). When a browser wide command times
  out, tool errors likewise say Chrome is stuck and needs a restart, not a
  retry.
- **`browser-session takeover`** — tiny HTTP daemon serving the human-takeover
  UI (a static [Astro app](../frontend)). It never touches Chrome; the page's JS
  talks CDP straight to the browser. See [Human takeover](workflows.md#human-takeover).

## Anti-detection (stealth)

This stack is meant to drive real sites without tripping bot gates, so it
removes the common headless/automation tells:

- **No `Runtime.enable`.** The [chromiumoxide fork](https://github.com/xav-ie/chromiumoxide) never sends
  `Runtime.enable` — the primary CDP automation tell systems like Cloudflare
  watch for. The MCP evaluates JS in an on-demand isolated world (or the main
  world, see below) instead.
- **User-Agent + Client Hints override.** Every target gets a coherent UA and
  matching `Sec-CH-UA-*` metadata so `HeadlessChrome` never leaks. Default is
  Chrome-on-Linux desktop; `useMobileUA: true` switches to Chrome-on-Android
  (Pixel 8). The version is read live from the real Chrome so hints stay
  consistent, and the GREASE brand is derived from it the way Chrome does.
- **New tabs are masked before their first request.** The listener holds a
  browser-wide auto-attach that creates every new tab paused, applies its
  session's UA override (and any throttling and init scripts), then resumes
  it, so popups and
  `target=_blank` links never send `HeadlessChrome`. (A `target=_blank`
  link's first client hints are computed before the tab exists, so that one
  request's `Sec-CH-UA*` headers are rewritten via `Fetch` interception.) If the
  listener dies, Chrome releases held tabs; only a listener that hangs while
  alive would stall new tabs.
- **No JS patching.** Nothing is injected into pages unless the agent adds
  its own init script: redefined `navigator`
  getters and fake plugin arrays are themselves what bot managers (e.g.
  Akamai) flag. The JS-visible surface comes from the browser itself, so run
  branded Google Chrome in `--headless` mode: it has the real PDF plugins,
  `window.chrome`, consistent notification permissions, and (with
  `--disable-blink-features=AutomationControlled`) no `navigator.webdriver`.
  WebGL is deliberately *not* spoofed either; Chrome renders on a real GPU.
- **Loopback firewall.** `Network.setBlockedURLs` blocks in-page requests to
  `localhost`/`127.0.0.1`/`::1`/`0.0.0.0` on every target, so a page can't
  port-scan the DevTools port, the takeover daemon, or any other local service.
- **Trusted input.** `click`/`type`/`press_key`/`scroll`/`move_mouse` dispatch
  real CDP input events (not synthetic JS), which fire handlers reliably and
  grant user activation (can open popups). A button held down reports a real
  mouse's pressure, a capital or `!` is typed with Shift held, and
  `select_option` chooses a native `<select>`'s option with a click and the
  keyboard, so the page sees trusted `input` and `change` events (it falls
  back to setting the value, and says so, when that doesn't take).
- **A consistent window.** Each session's window is the page plus a
  toolbar's height, placed on a common screen size that holds it (1920x1080
  for the default 1280x800 page), so `screen` >= `outerWidth/Height` >=
  `innerWidth/Height` and `screenX/Y` fall inside the screen; a phone's
  window fills its screen. Set through `Browser.setWindowBounds`, so on a
  Chrome with a visible window it moves and resizes that window.

### Humanized input

Bot detection also watches how input moves, so by default it moves like a
person's (`humanize: false` on `open_browser_session` or `configure_session` turns
it off, for speed on sites that don't care):

- **The mouse travels.** A click moves the cursor from where it last was (or
  from the edge of the screen nearest the target) along a curved path timed
  by Fitts' law (120 to 450 ms), with minimum-jerk speed, a point every 7 to
  17 ms, a little jitter and a settle; it overshoots a small far target and
  corrects. It aims around the element's center, not at it, re-measures the
  element before arriving, pauses before pressing and holds the button about
  85 ms. The cursor is saved per session, so a new MCP process moves on from
  there.
- **Typing has a rhythm.** Keys are held about 95 ms with gaps of about
  110 ms, longer now and then after a space or punctuation, the next key
  going down before the last comes up when the gap is short. Text over 60
  characters is pasted (Control, V and the text inserted; the V carries no
  key code, so Chrome doesn't paste its own clipboard, which every session
  shares). A field is focused by the click that lands in it.
- **The wheel scrolls.** An element out of view is scrolled to with wheel
  notches until it is in the middle of the screen; one in a scrolling box or
  a frame, or one the wheel doesn't bring closer, is scrolled to directly.
  An element already in full view isn't scrolled at all.
- **Fingers keep an uneven pace.** On a phone, taps and swipes get the same
  pauses and holds, with no cursor.

A click takes about half a second more than with humanize off, and typing
20 characters about two seconds.

### The stealth toggle

Sessions open in stealth: the listener never turns on the CDP `Runtime`
domain in their tabs, so pages never see the `Runtime.enable` tell some bot
detection (Kasada) looks for. Its only cost is console capture, which
`stealth: false` (on `open_browser_session` or `configure_session`) turns on:

| | console capture | `evaluate` runs in | CDP `Runtime.enable` tell |
|---|---|---|---|
| stealth **on** (default) | ❌ off (`list_console_messages` says so) | main world (reads `window.dataLayer`, `__NEXT_DATA__`, …) | absent |
| stealth **off** | ✅ on, from about 2 s after it's set | main world | present |

`evaluate` is a plain `Runtime.evaluate`, which needs no `Runtime.enable`, so it
adds no tell either way. Network logs are recorded in both.

## Throttling and init scripts

`configure_session`'s throttling and init scripts save to the session's record, and the
listener's attach guard applies them, because Chrome drops these overrides
when the CDP session that set them detaches and the guard is the one holding
a session to every tab for its lifetime. It applies them while a new tab is
paused, so throttling covers the first request and an init script runs before
any page script, and it checks the record every 250ms for tabs already open.
After every open tab has acknowledged a change it writes the record's
revision to `emulation-applied/<sessionId>`, and the tool returns once that
revision is reached, so a `navigate` right after it is already throttled.
CPU throttling and network conditions take effect at once; an init script
runs from the tab's next document. Without the listener `configure_session`
saves the change and then fails after 5 seconds, since nothing would apply it.

## Storage layout

All daemons share one state dir (default `/var/lib/browser-session-mcp`),
typically a volume mounted into the MCP container and visible to the host
daemons — the processes coordinate purely through files in it.

```
/var/lib/browser-session-mcp/
├── sessions/<sessionId>.json         # per session: lastUsedAt, UA, viewport,
│                                     #   throttling, init scripts (reaper,
│                                     #   listener; one file each so concurrent
│                                     #   MCP processes can't clobber)
├── emulation-applied/<sessionId>     # last throttling revision every tab has
├── logs/
│   └── <sessionId>/
│       ├── 00001-<targetId>.ndjson   # per-visit event log
│       └── ...
├── states/                           # saved cookies (dir 0700)
│   └── github.json                   #   each file 0600
└── takeover/                         # human-takeover IPC
    ├── tokens/<token>.json           # ticket: sessionId + targetId + expiry
    ├── claims/<token>                # first-claimant secret
    ├── released/<token>              # presence = handed back, person watching
    ├── done/<token>                  # presence = link ended
    ├── stealth/<sessionId>           # presence = stealth on for that session
    ├── humanize-off/<sessionId>      # presence = humanized input off
    ├── cursor/<sessionId>            # where the session's mouse cursor is
    └── guest/                        # guest grants (see workflows.md)
        ├── grants/<token>.json       # what was asked: purpose, URL patterns, expiry
        ├── status/<token>            # "active" or "paused" while the extension is connected
        ├── ended/<token>             # why it ended (revoked, expired, the guest ended it)
        └── relay.sock                # the takeover daemon's socket for the mcp role
```

A **visit** is one top-level navigation in one tab — the boundary is CDP
`Page.frameNavigated` on the main frame. Each visit gets its own NDJSON
(newline-delimited JSON) file whose first line is a
`{"kind":"visit",seq,targetId,url,openedAt}` header, followed by one line per
console + network event. The document request that triggered a visit fires
*before* `frameNavigated`, so it's retroactively reassigned to the new visit.

---

**Next:** [Deployment](deployment.md) — run the daemons in production.
