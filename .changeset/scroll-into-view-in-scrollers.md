---
default: patch
---

# Clicks reach elements below the fold of a scrolling box

An element clipped by an `overflow: auto` box (a list, chat pane, dropdown
or sidebar) was taken as already in view and refused as "cut off". Click,
tap, type, hover and the like now scroll it into view inside every
scrolling box around it, through shadow roots and same-origin frames, and
refuse only a section that is really collapsed or a closed `<details>`,
saying to open it first.
