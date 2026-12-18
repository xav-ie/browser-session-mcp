---
default: patch
---

# Tool errors say what happened and what to do next

Arguments are checked against each tool's schema before anything runs, so a
selector passed as an object, a string `timeout` or a misspelled argument
name (with a "did you mean" hint) fails at once instead of after the whole
timeout. XPath and invalid CSS are refused up front. Missed waits name the
part of the selector that does match, similar ids on the page, why an
element counts as hidden, and whether the page is still loading. Chrome's
network errors are explained, a URL without a scheme is refused, and
`take_snapshot` with a selector such as `main` no longer fails with a DOM
error.
