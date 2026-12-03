---
default: minor
---

# A focused login field opens the takeover vault

When the takeover page connects, when the person takes control again, or
after the tab loads a page, a focused username, email, password or
one-time code field opens the vault at that kind's box, ready for a
password manager. It only looks at the page: nothing is typed and no
`Runtime.enable`. Nothing focused leaves it closed, and once the person
closes it, the same field doesn't open it again. If the vault would cover
the field, it moves to the other end of the screen.
