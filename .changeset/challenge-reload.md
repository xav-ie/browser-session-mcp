---
default: minor
---

# A 403 bot check gets one reload

- `navigate` loads a page once more when it is a bot check refused with
  HTTP 403 that didn't clear by itself, as Akamai's first visit is: that
  visit sets the cookies (`_abck`, `bm_sz`) its next request needs. It
  pauses briefly first, keeps time back for the reload within `timeout`,
  never reloads more than once per call, and says in its result that it
  did, whether the page then passed or is still reported
  `blocked: "challenge"`. A 429 is not reloaded, as that asks for less
  traffic.
