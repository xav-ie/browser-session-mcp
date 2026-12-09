---
default: patch
---

# Plain-word selectors try the exact name first, wait, and refuse near misses

Words that match nothing as CSS are first looked for as one shown
control's exact name or text, with no Jev call, so `selector: "Delete Row"`
is as sure as `"Delete Row"` quoted. Only words that name nothing go to Jev,
on the page once it has stopped changing (or at the `timeout`), and Jev is
asked again while the page offers nothing to pick instead of failing at
once. When the words read as a name, a Jev pick whose label is a near
miss of them ("Archive all" for "Archive", or "Delete" for "Delete Row")
needs confidence 0.95 and is refused outright when it reads as a click
that can't be undone; any other such pick needs 0.9. Archive now counts as one, for `act`'s
`confirmIrreversible` too.
