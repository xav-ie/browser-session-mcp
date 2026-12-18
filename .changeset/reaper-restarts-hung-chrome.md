---
default: minor
---

# The reaper restarts a Chrome that stopped answering

Each reaper sweep first opens and closes a throwaway tab. When Chrome doesn't
answer within `HEALTH_TIMEOUT_SECS` (20 s by default), as when it runs out of
threads and hangs instead of exiting, the reaper skips the sweep and exits 3.
The NixOS module's `reaper.restartChromeOnHang` restarts Chrome on that exit,
and `reaper.healthTimeoutSecs` sets the timeout. Tools whose browser wide
calls time out now say Chrome isn't responding and needs a restart, instead
of a bare timeout that agents retry.
