---
default: patch
---

# Copy in a takeover lands on the person's clipboard

A site's Copy button clicked in a takeover, and ⌘C / Ctrl+C (or ⌘X /
Ctrl+X) on a selection, now put the text on the clipboard of the person's
own device, with a "copied" toast. Before, the text went to the remote
Chrome's clipboard and the button seemed to do nothing. While the person has
control, the takeover page keeps a small hook in the tab that records what
the page copies; copies inside cross-origin frames aren't caught.
