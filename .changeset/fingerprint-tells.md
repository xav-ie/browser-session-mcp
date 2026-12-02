---
default: patch
---

# Fewer headless tells

- The NixOS module starts Chrome with a mouse: headless Chrome reported no
  pointing device (`(pointer: fine)` and `(hover: hover)` false), which no
  desktop browser does. DataDome's check (Etsy search) blocked every headless
  session for it, and passes them with the mouse set.
- Cross-site iframes get the session's User-Agent and client hints too. A bot
  check running in its own frame saw empty `bitness` and `fullVersionList`.
- Client hints report `bitness`, `wow64` and the full version as real Chrome
  does; the full version was dropped on the way to Chrome and read as empty.
