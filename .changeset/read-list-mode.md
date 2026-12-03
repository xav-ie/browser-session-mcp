---
default: minor
---

# A list mode for read

- `read({ sessionId, items: true })` returns the page's repeated items (search
  results, product cards, comments, listings) as `items`, each with its text,
  link, price and image alt, found without naming selectors: the largest group
  of look-alike siblings with links and text, outside menus, headers, footers
  and sidebars, or the content's links when there is none.
- Redirect links from DuckDuckGo, Google, Bing, Facebook and Reddit come back
  decoded to their real targets.
- `itemSelector` names the group picked; pass `selector` to choose another,
  and `maxItems` (default 50) for more.
