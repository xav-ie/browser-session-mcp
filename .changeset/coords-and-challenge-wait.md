---
default: minor
---

# Whole-pixel mouse, and bot checks that clear themselves

- Humanized mouse moves, presses and wheel events land on whole device
  pixels, as a real mouse's do; they used to report fractional positions,
  which a page watching input can tell from a person's.
- `navigate` waits up to 8 s (within its `timeout`) for a bot check that
  passes the browser on by itself, as DataDome's interstitial and
  Cloudflare's "Just a moment" often do, and reports the page behind it.
  One that doesn't clear is still reported `blocked: "challenge"`.
