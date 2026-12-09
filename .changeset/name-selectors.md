---
default: minor
---

# Selectors take a take_snapshot line

Every tool that takes a `selector` now also takes an element's line from
take_snapshot, pasted as is: `menuitem "Delete Row"`, `textbox "Email"`, or
just the quoted name, `"Close cart drawer"`. It finds the one shown element
whose accessible name or text is exactly that, ignoring case and spacing,
with that role when one is given, inside open shadow roots and frames too,
with no model involved. When several shown elements match it fails listing
each with a CSS selector to pick one by; when none does it fails naming the
near misses ("Archive all" for "Archive") as soon as the page has stopped
changing, while still waiting for content that renders late. Plain words
with no Jev key configured now fail at once, suggesting the quoted form.
