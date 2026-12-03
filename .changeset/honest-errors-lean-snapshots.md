---
default: minor
---

# Clicks that say why they missed, and leaner snapshots

- A click on an element that is hidden, has no size, is see-through or is
  clipped by a folded section says so and names what clips it, instead of
  blaming whatever sits at the point. When something covers only part of
  the target (a badge, a sticky bar), the click aims at a clear part of it.
- `take_snapshot` leaves out per-line text boxes and empty wrappers, and
  takes a `selector` to show one part of the page.
- `wait_for` and `navigate` find `text` inside open shadow roots, where web
  components such as Home Assistant's cards keep it.
- `open_browser_session` takes `stealth`, as `configure_session` does.
