#!/usr/bin/env node
// Scenarios: tool-level checks on local pages (pages/) that reproduce what
// agents ran into in real use: a popup or cookie banner swallowing clicks, a
// modal fading out, a focus trap, hidden and far-down targets, content that
// loads late, screenshots stuck in a sandbox, phone checks, logins lost
// between tasks, web component buttons, opaque script errors. The pages are
// served from a local HTTP server, so the runs need no network and don't
// change under us.
//
//   BROWSER_URL=http://localhost:9222 | CHROME_BIN=/path/to/chrome \
//     [TYPESAFE_API_KEY=...] [TAKEOVER_BASE_URL=...] node tests/scenarios/run.mjs [--only id,id]
//
// With CHROME_BIN instead of BROWSER_URL it starts its own headless Chrome.
// Scenarios that need takeover are skipped without it. Jev scenarios replay
// recorded answers without a key (see jev-answers.mjs), ask Jev with one, and
// record with JEV_RECORD=1 too; a question with no recorded answer fails the
// run with how to record again. MCP_BIN and STATE_DIR: see tests/mcp.mjs.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { networkInterfaces } from "node:os";
import { connect, mcpBin, stateDir } from "../mcp.mjs";
import { startJevStandIn } from "./jev-answers.mjs";
import { copyHook } from "../../frontend/src/lib/copy-hook.js";
import { loginPage } from "../../frontend/src/lib/login-page.js";

const pages = path.join(path.dirname(fileURLToPath(import.meta.url)), "pages");
// Requests per path, for the pages that count them.
const hits = {};
const server = http.createServer((req, res) => {
  const name = path.basename(new URL(req.url, "http://x").pathname) || "home.html";
  // An API answering with a token and a cookie, for the network log.
  if (name === "items") {
    res.writeHead(200, { "content-type": "application/json", "set-cookie": "sid=s3cr3t; Path=/" });
    res.end('{"items":[{"id":1},{"id":2}],"accessToken":"tok-456"}');
    return;
  }
  if (name === "upload") {
    req.resume();
    req.on("end", () => res.writeHead(204).end());
    return;
  }
  // Bot checks, as DataDome and Cloudflare answer: a 403 "Just a moment"
  // page that passes the browser on to the content by itself, and one that
  // never does.
  if (name === "check-clears" || name === "check-stays") {
    const next = name === "check-clears" ? "<script>setTimeout(() => location.replace('/home.html'), 1500)</script>" : "";
    res.writeHead(403, { "content-type": "text/html" }).end(`<title>Just a moment...</title><p>Checking if the site connection is secure</p>${next}`);
    return;
  }
  // Bare refusals that run a script and then let a browser through, as
  // Kasada's 429 and Akamai's first-visit 403 "Error Page" do: one whose
  // content arrives in place, and one that never lets it through.
  if (name === "refusal-clears") {
    res.writeHead(429, { "content-type": "text/html" }).end(
      "<title></title><script>setTimeout(() => { document.title = 'Hotels'; document.body.innerHTML = '<h1>Hotels in Boston</h1><p>' + 'Rooms with a view of the harbor, close to the waterfront and the old town. '.repeat(6) + '</p>'; }, 1500)</script>",
    );
    return;
  }
  if (name === "refusal-stays") {
    res.writeHead(403, { "content-type": "text/html" }).end("<title>Error Page</title><p>Sorry.</p>");
    return;
  }
  // Akamai's first visit: a bare 403 that sets the cookie its next request
  // needs, then the content once the cookie comes back; and one that refuses
  // every time. Each counts its requests, so a scenario can see how often
  // navigate asked.
  if (name === "cookie-check" || name === "cookie-check-stays") {
    hits[name] = (hits[name] ?? 0) + 1;
    if (name === "cookie-check" && /(^|;\s*)_abck=passed/.test(req.headers.cookie ?? "")) {
      res.writeHead(200, { "content-type": "text/html" }).end("<title>Tools</title><h1>Power tools</h1><p>Drills, saws and sanders.</p>");
      return;
    }
    res.writeHead(403, { "content-type": "text/html", "set-cookie": "_abck=passed; Path=/" }).end("<title>Error Page</title><p>Sorry.</p>");
    return;
  }
  // An image that never finishes, holding back a page's load event.
  if (name === "never.png") return;
  // A file sent as an attachment, which downloads instead of showing.
  if (name === "receipt.csv") {
    res.writeHead(200, { "content-type": "text/csv", "content-disposition": 'attachment; filename="receipt.csv"' });
    res.end("date,total\n2026-11-30,42.00\n");
    return;
  }
  // An API that takes a while, for pages that fill themselves in.
  if (name === "slow.json") {
    setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end('{"count":12}'), 800);
    return;
  }
  try {
    const body = readFileSync(path.join(pages, name.endsWith(".html") ? name : `${name}.html`));
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
});
// Every interface: the listener blocks loopback (so a page can't probe local
// ports), and its scenario reaches the pages by the machine's own address.
await new Promise((r) => server.listen(0, "0.0.0.0", r));
const SITE = `http://127.0.0.1:${server.address().port}`;
const LAN = Object.values(networkInterfaces())
  .flat()
  .find((i) => i.family === "IPv4" && !i.internal)?.address;
const LAN_SITE = LAN && `http://${LAN}:${server.address().port}`;

// A Chrome of our own, when given one to start.
let chrome;
if (!process.env.BROWSER_URL && process.env.CHROME_BIN) {
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  probe.close();
  // The flags scripts/smoke.sh starts Chrome with (it runs as root in CI).
  chrome = spawn(process.env.CHROME_BIN, [
    "--headless", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(path.join(tmpdir(), "bs-scenarios-"))}`,
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  chrome.stderr.on("data", (d) => (log = (log + d).slice(-2000)));
  process.env.BROWSER_URL = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    const up = await fetch(`${process.env.BROWSER_URL}/json/version`).then((r) => r.ok, () => false);
    if (up) break;
    if (i > 100) throw new Error(`Chrome didn't come up:\n${log}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
if (!process.env.BROWSER_URL) throw new Error("set BROWSER_URL, or CHROME_BIN to start a Chrome");

const PHONE_UA =
  "Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

// A PNG's pixel size, from its IHDR chunk.
const pngSize = (file) => {
  const b = readFileSync(file);
  if (b.toString("latin1", 1, 4) !== "PNG") throw new Error(`${file} is not a PNG`);
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
};

class Failed extends Error {}
class Skipped extends Error {}
const expect = (cond, what) => {
  if (!cond) throw new Failed(what);
};
const text = (r) => r.content?.[0]?.text ?? "";
const js = async (call, sessionId, expression) => (await call("evaluate", { sessionId, expression })).result;

// questions.html is long, and Jev is offered what's on screen first; how much
// fits depends on the machine's fonts, so its scenarios see the whole page
// and ask the same question everywhere.
const WHOLE_PAGE = { width: 1280, height: 4000 };

const SCENARIOS = [
  {
    id: "popup-covers-click",
    about: "A newsletter popup covers a swatch: the click fails naming the popup's host, and lands once it's closed",
    async run({ call, raw, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/product.html` });
      await call("wait_for", { sessionId, expression: "document.getElementById('popup-root').shadowRoot", timeout: 5000 });
      const blocked = await raw("click", { sessionId, selector: 'label[for="color-steel-grey"]' });
      expect(blocked.isError, "the covered click fails");
      expect(text(blocked).includes("(inside div#popup-root)"), `the error names the popup's host: ${text(blocked).slice(0, 200)}`);
      expect((await js(call, sessionId, "document.getElementById('color-steel-grey').checked")) === false, "the swatch wasn't picked");
      // CSS reaches into the shadow root for the close button.
      await call("click", { sessionId, selector: "button.close" });
      // It fades out; until it's gone it still covers the page.
      await call("wait_for", { sessionId, expression: "!document.getElementById('popup-root').shadowRoot.querySelector('.veil')", timeout: 3000 });
      const r = await call("click", { sessionId, selector: 'label[for="color-steel-grey"]' });
      expect(r.hit?.startsWith("label"), `the click landed on the label: ${r.hit}`);
      expect(!r.dialog, `the closed cart drawer off screen isn't an open dialog: ${r.dialog}`);
      expect((await js(call, sessionId, "document.getElementById('color-steel-grey').checked")) === true, "the swatch is picked");
    },
  },
  {
    id: "cookie-banner",
    about: "A cookie banner over a button: the click fails naming it, and lands once it's accepted",
    async run({ call, raw, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/product.html` });
      await call("wait_for", { sessionId, expression: "document.getElementById('popup-root').shadowRoot", timeout: 5000 });
      await call("evaluate", { sessionId, expression: "(document.getElementById('popup-root').remove(), 1)" });
      const blocked = await raw("click", { sessionId, selector: "#add" });
      expect(blocked.isError && text(blocked).includes("covered by div#cookie-banner"), `the error names the banner: ${text(blocked).slice(0, 160)}`);
      await call("click", { sessionId, selector: "#cookie-accept" });
      await call("click", { sessionId, selector: "#add" });
      expect((await js(call, sessionId, "document.title")) === "added", "the button was clicked");
    },
  },
  {
    id: "focus-trap",
    about: "press_key reports where focus went, so walking a modal's focus trap needs no evaluate",
    async run({ call, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/dialog.html` });
      const opened = await call("click", { sessionId, selector: "#open" });
      expect(opened.dialog?.includes("Height"), `the click reports the open dialog: ${opened.dialog}`);
      const seen = [];
      for (let i = 0; i < 4; i++) seen.push((await call("press_key", { sessionId, key: "Tab" })).focused);
      const back = (await call("press_key", { sessionId, key: "Shift+Tab" })).focused;
      expect(seen.join(" / ") === "button#apply \"Apply\" / button#close \"Close\" / input#height / button#apply \"Apply\"",
        `Tab cycles inside the dialog: ${seen.join(" / ")}`);
      expect(back === "input#height", `Shift+Tab goes back: ${back}`);
      const walk = await call("press_key", { sessionId, key: "Tab", repeat: 3 });
      expect(walk.focusTrail?.join(" / ") === "button#apply \"Apply\" / button#close \"Close\" / input#height",
        `repeat reports focus after each press: ${walk.focusTrail?.join(" / ")}`);
      const closed = await call("press_key", { sessionId, key: "Escape" });
      expect(!closed.dialog, `Escape closes it: ${closed.dialog}`);
    },
  },
  {
    id: "link-click-navigates",
    about: "A click that follows a link reports the new URL",
    async run({ call, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/home.html` });
      const r = await call("click", { sessionId, selector: 'a[href="/collection.html"]' });
      expect(r.navigated && r.url.endsWith("/collection.html") && r.title === "Collection", `the click reports the new page: ${JSON.stringify(r)}`);
    },
  },
  {
    id: "navigate-settles",
    about: "navigate can wait for a self-rendering page's requests to go quiet, or for its text",
    async run({ call, raw, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/app.html` });
      const early = await js(call, sessionId, "document.getElementById('root').textContent");
      expect(early === "", `at the load event the page is still blank: ${JSON.stringify(early)}`);
      await call("navigate", { sessionId, url: `${SITE}/app.html`, waitUntil: "networkidle" });
      expect((await js(call, sessionId, "document.getElementById('root').textContent")) === "12 products", "networkidle waits for it to fill in");
      await call("navigate", { sessionId, url: `${SITE}/app.html`, text: "12 products" });
      const missing = await raw("navigate", { sessionId, url: `${SITE}/app.html`, text: "no such text", settleTimeout: 1500 });
      expect(missing.isError && text(missing).includes("didn't appear"), `text that never shows fails: ${text(missing).slice(0, 120)}`);
    },
  },
  {
    id: "navigate-hash-reload",
    about: "A hash-only navigate returns at once, the same URL loads again, and reload: true reloads",
    async run({ call, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/hash.html` });
      const t0 = Date.now();
      const hash = await call("navigate", { sessionId, url: `${SITE}/hash.html#c=593` });
      expect(Date.now() - t0 < 3000, `a hash change doesn't wait for a load that never comes: ${Date.now() - t0}ms`);
      expect(hash.url.endsWith("#c=593"), `it reports the new hash: ${hash.url}`);
      expect((await js(call, sessionId, "document.getElementById('view').textContent")) === "view c=593", "the page routed on it");
      const first = await js(call, sessionId, "window.loadedAt");
      await call("navigate", { sessionId, url: `${SITE}/hash.html#c=593` });
      const second = await js(call, sessionId, "window.loadedAt");
      expect(second > first, "the same URL again loads the page again");
      await call("navigate", { sessionId, reload: true });
      expect((await js(call, sessionId, "window.loadedAt")) > second, "reload: true loads it again");
    },
  },
  {
    id: "navigate-stalled-load",
    about: "A page whose load event never comes returns stillLoading, and the next navigate isn't held up",
    async run({ call, session }) {
      const sessionId = await session();
      const r = await call("navigate", { sessionId, url: `${SITE}/stalls.html`, timeout: 2000 });
      expect(r.stillLoading === true && r.title === "Stalls", `the showing page comes back, still loading: ${JSON.stringify(r)}`);
      const quick = await call("navigate", { sessionId, url: `${SITE}/stalls.html`, waitUntil: "domcontentloaded" });
      expect(!quick.stillLoading, `domcontentloaded doesn't wait for the image: ${JSON.stringify(quick)}`);
      const t0 = Date.now();
      await call("navigate", { sessionId, url: `${SITE}/home.html` });
      expect(Date.now() - t0 < 3000, `the next navigate isn't held by the last: ${Date.now() - t0}ms`);
    },
  },
  {
    id: "navigate-reports-page",
    about: "navigate reports the title, an error status, a bot check and a sign-in form",
    async run({ call, raw, session }) {
      const sessionId = await session();
      const home = await call("navigate", { sessionId, url: `${SITE}/home.html` });
      expect(home.status === 200 && home.title && !home.blocked, `a plain page: ${JSON.stringify(home)}`);
      const missing = await call("navigate", { sessionId, url: `${SITE}/nope.html` });
      expect(missing.status === 404, `a missing page reports 404: ${JSON.stringify(missing)}`);
      // A check that never clears; a short timeout bounds the wait for it to.
      const wall = await call("navigate", { sessionId, url: `${SITE}/challenge.html`, timeout: 2500 });
      expect(wall.blocked === "challenge", `a bot check: ${JSON.stringify(wall)}`);
      const login = await call("navigate", { sessionId, url: `${SITE}/login.html` });
      expect(login.blocked === "login", `a sign-in form: ${JSON.stringify(login)}`);
      const bad = await raw("navigate", { sessionId, url: "http://nonexistent.invalid/" });
      expect(bad.isError && text(bad).includes(sessionId), `a failed load names the session, still open: ${text(bad).slice(0, 200)}`);
    },
  },
  {
    id: "whole-pixel-mouse",
    about: "A humanized mouse reports whole-pixel positions, as a real one does at a pixel ratio of 1",
    async run({ call, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/pointer.html` });
      await call("click", { sessionId, selector: "#far" });
      await call("click", { sessionId, selector: "#near" });
      const moves = await js(call, sessionId, "window.__moves");
      expect(moves.length > 10, `the mouse travelled a path: ${moves.length} moves`);
      const off = moves.filter(([x, y]) => !Number.isInteger(x) || !Number.isInteger(y));
      expect(off.length === 0, `every move is on a whole pixel: ${JSON.stringify(off.slice(0, 5))}`);
    },
  },
  {
    id: "navigate-bot-check",
    about: "navigate waits for a bot check that passes the browser on by itself, and reports one that doesn't as blocked",
    async run({ call, session }) {
      const sessionId = await session();
      const cleared = await call("navigate", { sessionId, url: `${SITE}/check-clears` });
      expect(!cleared.blocked && cleared.url.endsWith("/home.html") && cleared.status === 200, `the cleared check reports the page behind it: ${JSON.stringify(cleared)}`);
      const stays = await call("navigate", { sessionId, url: `${SITE}/check-stays`, timeout: 4000 });
      expect(stays.blocked === "challenge" && stays.status === 403, `a check that stays is blocked: ${JSON.stringify(stays)}`);
      const refused = await call("navigate", { sessionId, url: `${SITE}/refusal-clears` });
      expect(!refused.blocked && refused.title === "Hotels", `a bare 429 whose content arrives is waited out: ${JSON.stringify(refused)}`);
      const errorPage = await call("navigate", { sessionId, url: `${SITE}/refusal-stays`, timeout: 4000 });
      expect(errorPage.blocked === "challenge" && errorPage.status === 403, `a bare 403 "Error Page" is blocked: ${JSON.stringify(errorPage)}`);
    },
  },
  {
    id: "navigate-bot-check-reload",
    about: "A 403 bot check that sets its cookie on the first visit passes on the one reload navigate gives it, and one that persists is blocked after exactly one",
    async run({ raw, session }) {
      const sessionId = await session();
      const passed = await raw("navigate", { sessionId, url: `${SITE}/cookie-check`, timeout: 6000 });
      const p = passed.structuredContent;
      expect(!passed.isError && !p.blocked && p.status === 200 && p.title === "Tools", `the reload reaches the content: ${JSON.stringify(p)}`);
      expect(text(passed).includes("loaded once more, and passed"), `the result says it reloaded: ${text(passed)}`);
      expect(hits["cookie-check"] === 2, `two requests: ${hits["cookie-check"]}`);
      const stays = await raw("navigate", { sessionId, url: `${SITE}/cookie-check-stays`, timeout: 4000 });
      const s = stays.structuredContent;
      expect(!stays.isError && s.blocked === "challenge" && s.status === 403, `a persisting check is blocked: ${JSON.stringify(s)}`);
      expect(text(stays).includes("loaded once more; it still was"), `the result says it reloaded: ${text(stays)}`);
      expect(hits["cookie-check-stays"] === 2, `exactly one reload: ${hits["cookie-check-stays"]} requests`);
    },
  },
  {
    id: "read-blank-page",
    about: "read on a page with no text says so instead of returning nothing",
    async run({ call, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: "about:blank" });
      const r = await call("read", { sessionId, question: "the price" });
      expect(r.pageChars === 0 && r.note.includes("no visible text"), `the note explains: ${JSON.stringify(r)}`);
    },
  },
  {
    id: "hidden-or-part-covered",
    about: "A click says when its target is hidden or folded away instead of blaming what's there, and aims past a badge over part of it",
    async run({ call, raw, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/partial.html` });
      const r = await call("click", { sessionId, selector: "#apply" });
      expect(r.hit?.startsWith("button#apply"), `the click lands on the clear part of the button: ${r.hit}`);
      expect((await js(call, sessionId, "document.title")) === "applied", "the button was clicked");
      const folded = await raw("click", { sessionId, selector: "#black" });
      expect(folded.isError && text(folded).includes("cut off by div.group"), `a folded-away swatch says what clips it: ${text(folded).slice(0, 200)}`);
      const hidden = await raw("click", { sessionId, selector: "#dismissed" });
      expect(hidden.isError && text(hidden).includes("is hidden"), `a hidden button says so: ${text(hidden).slice(0, 200)}`);
    },
  },
  {
    id: "scrolling-boxes",
    about: "A click scrolls its target into view inside scrolling boxes (nested, in a shadow root or a frame, sideways, under a sticky header), and refuses what no scroll reveals",
    async run({ call, raw, session }) {
      // Humanized, as sessions start, and with plain input.
      for (const humanize of [true, false]) {
        const sessionId = await session({ humanize });
        const targets = [
          ["#vp > :nth-child(20)", "r20"],
          ['#sp > [data-row="8"]', "c8"],
          ["#deep", "deep"],
          ["#s18", "s18"],
          ["#k12", "k12"],
          ["#under", "under"],
          ["#framed", "framed"],
        ];
        for (const [selector, id] of targets) {
          await call("navigate", { sessionId, url: `${SITE}/scrollers.html` });
          const r = await raw("click", { sessionId, selector });
          const log = await js(call, sessionId, "JSON.stringify(window.__log)");
          expect(!r.isError && log === JSON.stringify([id]), `${selector} (humanize ${humanize}) was clicked: ${log} ${text(r).slice(0, 200)}`);
        }
        await call("navigate", { sessionId, url: `${SITE}/scrollers.html` });
        const folded = await raw("click", { sessionId, selector: "#folded-btn", timeout: 1000 });
        expect(folded.isError && text(folded).includes("cut off by div#folded") && text(folded).includes("scrolling doesn't reveal"), `a folded section refuses: ${text(folded).slice(0, 240)}`);
        const clipped = await raw("click", { sessionId, selector: "#clipped-btn", timeout: 1000 });
        expect(clipped.isError && text(clipped).includes("cut off by div#clipped"), `a clip that doesn't scroll refuses: ${text(clipped).slice(0, 240)}`);
        const closed = await raw("click", { sessionId, selector: "#closed-btn", timeout: 1000 });
        expect(closed.isError && text(closed).includes("is inside details#closed") && text(closed).includes("which is closed"),`a closed details refuses: ${text(closed).slice(0, 240)}`);
        expect((await js(call, sessionId, "window.__log.length")) === 0, "nothing was clicked");
      }
    },
  },
  {
    id: "lean-snapshots",
    about: "Snapshots leave out per-line text boxes and empty wrappers, take one part of the page, and wait_for finds text in shadow roots",
    async run({ call, raw, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/cards.html` });
      await call("wait_for", { sessionId, text: "Bedroom", timeout: 3000 });
      const tree = text(await raw("take_snapshot", { sessionId }));
      expect(tree.includes('heading "Bedroom"') && tree.includes('button "Kettle"'), `the tree has the cards: ${tree}`);
      expect(!/InlineTextBox|^\s*generic$/m.test(tree), `no text boxes or empty wrappers: ${tree}`);
      const part = text(await raw("take_snapshot", { sessionId, selector: 'section[aria-label="Kitchen"]' }));
      expect(part.includes('button "Kettle"') && !part.includes("Bedroom"), `only the Kitchen part: ${part}`);
    },
  },
  {
    id: "stealth-at-open",
    about: "Sessions open in stealth unless asked not to, and evaluate reads page globals either way",
    async run({ call, session }) {
      const plain = await session();
      expect((await call("configure_session", { sessionId: plain })).stealth === true, "a new session is in stealth");
      const off = await session({ stealth: false });
      expect((await call("configure_session", { sessionId: off })).stealth === false, "stealth: false opens one without");
      for (const sessionId of [plain, off]) {
        await call("navigate", { sessionId, url: `${SITE}/cdp-probe.html` });
        const v = await js(call, sessionId, "window.__appData.plan");
        expect(v === "pro", `evaluate reads a page global in the page's main world: ${v}`);
      }
      const log = await call("list_console_messages", { sessionId: plain });
      expect(log.note?.includes("Console capture is off"), `the console log says why it's empty: ${JSON.stringify(log).slice(0, 200)}`);
    },
  },
  {
    id: "stealth-hides-runtime",
    about: "A stealth session never has CDP's Runtime on, so it captures no console; one without stealth captures it",
    async run({ call, session }) {
      if (!LAN_SITE) throw new Skipped("no non-loopback address to serve the page on");
      // The listener is what turns Runtime on, for console capture.
      const listener = spawn(mcpBin, ["listener"], { env: { ...process.env, STATE_DIR: stateDir }, stdio: "ignore" });
      try {
        await new Promise((r) => setTimeout(r, 1500));
        const hidden = await session();
        const shown = await session({ stealth: false });
        for (const sessionId of [hidden, shown]) await call("navigate", { sessionId, url: `${LAN_SITE}/cdp-probe.html` });
        await call("wait_for", { sessionId: hidden, ms: 2500 });
        const quiet = await call("list_console_messages", { sessionId: hidden });
        expect(quiet.messages.length === 0 && quiet.note?.includes("stealth"), `stealth captures nothing, and says why: ${JSON.stringify(quiet).slice(0, 200)}`);
        const log = await call("list_console_messages", { sessionId: shown });
        expect(!log.note && log.messages.some((m) => m.text.includes("probe tick")), `without stealth the console is captured: ${JSON.stringify(log).slice(0, 200)}`);
      } finally {
        listener.kill();
      }
    },
  },
  {
    id: "downloads",
    about: "A click that downloads a file reports where it was saved, and a navigate to a file downloads it instead of failing",
    async run({ call, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/downloads.html` });
      const r = await call("click", { sessionId, selector: "#receipt", waitFor: { download: true } });
      const d = r.downloads?.[0];
      expect(d?.state === "completed" && d.name === "receipt.csv", `the click reports the file: ${JSON.stringify(r.downloads)}`);
      expect(readFileSync(d.path, "utf8").includes("42.00"), `the file is on the host at ${d.path}`);
      const nav = await call("navigate", { sessionId, url: `${SITE}/receipt.csv` });
      const again = nav.downloads?.[0];
      expect(again?.state === "completed" && again.name !== "receipt.csv" && again.name.startsWith("receipt"),
        `a navigate to the file downloads it under a free name: ${JSON.stringify(nav)}`);
      expect(nav.url.endsWith("/downloads.html"), `the tab stays on the page: ${nav.url}`);
      const quiet = await call("click", { sessionId, selector: "h1" });
      expect(!quiet.downloads, `a download is reported once: ${JSON.stringify(quiet.downloads)}`);
    },
  },
  {
    id: "page-pdf",
    about: "take_screenshot with format pdf prints the page to a PDF file",
    async run({ call, raw, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/downloads.html` });
      const r = await call("take_screenshot", { sessionId, format: "pdf" });
      expect(r.path?.endsWith(".pdf") && readFileSync(r.path).toString("latin1", 0, 5) === "%PDF-", `a PDF file: ${JSON.stringify(r)}`);
      const bad = await raw("take_screenshot", { sessionId, format: "pdf", fullPage: true });
      expect(bad.isError && text(bad).includes("`fullPage` is for PNG"), `PNG options are refused: ${text(bad)}`);
    },
  },
  {
    id: "hidden-and-far",
    about: "A hidden button fails instead of a click at (0, 0); one far down a smooth-scrolling page is hit",
    async run({ call, raw, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/scroll.html` });
      const hidden = await raw("click", { sessionId, selector: "#hidden", timeout: 500 });
      expect(hidden.isError && /not visible|not found/.test(text(hidden)), `a hidden button fails: ${text(hidden).slice(0, 160)}`);
      const far = await call("click", { sessionId, selector: "#far" });
      expect(far.hit?.startsWith("button#far"), `it landed on the far button: ${far.hit}`);
      expect((await js(call, sessionId, "document.title")) === "far clicked", "the far button was clicked");
      const off = await raw("click", { sessionId, x: 640, y: -40 });
      expect(off.isError && /outside the screen/.test(text(off)), "a point off the screen fails");
    },
  },
  {
    id: "wait-for-js",
    about: "wait_for pauses without a timer, and waits on page JavaScript",
    async run({ call, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/loading.html` });
      const t0 = Date.now();
      await call("wait_for", { sessionId, ms: 500 });
      expect(Date.now() - t0 >= 450, "ms pauses about that long");
      await call("click", { sessionId, selector: "#start" });
      await call("wait_for", { sessionId, expression: "dataLayer.some(e => e.event === 'view_item')", timeout: 5000 });
      expect((await js(call, sessionId, "document.getElementById('finish').hidden")) === false, "the content showed");
    },
  },
  {
    id: "screenshot-file",
    about: "A screenshot of one element saves to a file on the host, at the asked scale",
    async run({ call, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/home.html` });
      const r = await call("take_screenshot", { sessionId, selector: "h1", scale: 0.5, save: true });
      expect(r.path?.endsWith(".png"), `it returns the file's path: ${JSON.stringify(r)}`);
      // The file outlives the session: an agent often reads it after closing.
      await call("close_browser_session", { sessionId });
      const other = await session();
      await call("navigate", { sessionId: other, url: `${SITE}/home.html` });
      const box = await js(call, other, "(() => { const r = document.querySelector('h1').getBoundingClientRect(); return [r.width, r.height]; })()");
      const { width, height } = pngSize(r.path);
      expect(Math.abs(width - box[0] / 2) <= 2 && Math.abs(height - box[1] / 2) <= 2,
        `the file is the heading at half size: ${width}x${height} for a ${box.map(Math.round).join("x")} heading`);
    },
  },
  {
    id: "phone-device",
    about: "A specific phone: its User-Agent, pixel ratio and touch screen, and screenshots at its resolution",
    async run({ call, session }) {
      const sessionId = await session({ useMobileUA: true, userAgent: PHONE_UA, viewport: { width: 360, height: 780, deviceScaleFactor: 3 } });
      await call("navigate", { sessionId, url: `${SITE}/product.html` });
      const seen = await js(call, sessionId, "({ ua: navigator.userAgent, dpr: devicePixelRatio, coarse: matchMedia('(pointer: coarse)').matches, w: innerWidth })");
      expect(seen.ua === PHONE_UA, `the page sees the phone's User-Agent: ${seen.ua}`);
      expect(seen.dpr === 3, `the pixel ratio is 3: ${seen.dpr}`);
      expect(seen.coarse, "the page sees a touch screen");
      expect(seen.w === 360, `the page is 360 wide: ${seen.w}`);
      const shot = await call("take_screenshot", { sessionId, save: true });
      expect(pngSize(shot.path).width === 1080, `the screenshot is 1080 device pixels wide: ${pngSize(shot.path).width}`);
    },
  },
  {
    id: "device-presets",
    about: "A device preset sets the screen, pixel ratio, User-Agent and touch at once",
    async run({ call, raw, session }) {
      const iphone = await session({ device: "iphone-15" });
      await call("navigate", { sessionId: iphone, url: `${SITE}/home.html` });
      const a = await js(call, iphone, "({ ua: navigator.userAgent, dpr: devicePixelRatio, w: screen.width, coarse: matchMedia('(pointer: coarse)').matches })");
      expect(a.ua.includes("iPhone") && a.dpr === 3 && a.w === 393 && a.coarse, `an iPhone 15: ${JSON.stringify(a)}`);
      const pixel = await session({ device: "pixel-7" });
      await call("navigate", { sessionId: pixel, url: `${SITE}/home.html` });
      const b = await js(call, pixel, "navigator.userAgentData.getHighEntropyValues(['model']).then(h => ({ ua: navigator.userAgent, model: h.model, dpr: devicePixelRatio, w: screen.width }))");
      expect(b.ua.includes("Pixel 7") && /Chrome\/\d+\./.test(b.ua) && b.model === "Pixel 7" && b.dpr === 2.625 && b.w === 412,
        `a Pixel 7, its client hints included: ${JSON.stringify(b)}`);
      const unknown = await raw("open_browser_session", { device: "nokia-3310" });
      expect(unknown.isError && text(unknown).includes("iphone-15"), `an unknown device lists the presets: ${text(unknown).slice(0, 120)}`);
    },
  },
  {
    id: "named-session",
    about: "A named session is reused while open, and its login survives closing it",
    async run({ call, opened }) {
      const name = `scenario-${process.pid}`;
      try {
        const a = await call("open_browser_session", { name });
        opened.push(a.sessionId);
        const again = await call("open_browser_session", { name });
        expect(again.sessionId === a.sessionId, "opening the name again reuses the session");
        await call("navigate", { sessionId: a.sessionId, url: `${SITE}/home.html` });
        await call("evaluate", { sessionId: a.sessionId, expression: "(document.cookie = 'login=yes; max-age=3600; path=/', 1)" });
        await call("close_browser_session", { sessionId: a.sessionId });
        const b = await call("open_browser_session", { name });
        opened.push(b.sessionId);
        expect(b.sessionId !== a.sessionId, "a closed name opens a new session");
        await call("navigate", { sessionId: b.sessionId, url: `${SITE}/home.html` });
        expect((await js(call, b.sessionId, "document.cookie")).includes("login=yes"), "the new session has the login cookie");
      } finally {
        await call("delete_browser_state", { name }).catch(() => {});
      }
    },
  },
  {
    id: "wait-after-action",
    about: "click waits for what the action brings (text, a spinner gone) instead of a fixed pause, and says when it ran out",
    async run({ call, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/later.html` });
      const r = await call("click", { sessionId, selector: "#save", waitFor: { text: "Saved" } });
      expect(r.settled?.startsWith("Then the page settled"), `the click waited for the text: ${JSON.stringify(r)}`);
      expect((await js(call, sessionId, "document.getElementById('status').textContent")) === "Saved", "it was there when the click returned");
      await call("navigate", { sessionId, url: `${SITE}/later.html` });
      await call("click", { sessionId, selector: "#save" });
      await call("wait_for", { sessionId, selector: "#spinner", state: "hidden", timeout: 3000 });
      expect((await js(call, sessionId, "document.getElementById('status').textContent")) === "Saved", "wait_for state hidden waited out the spinner");
      const late = await call("click", { sessionId, selector: "#save", waitFor: { text: "Never", timeout: 500 } });
      expect(late.settled?.includes("timed out waiting for \"Never\" to show"), `a wait that runs out is reported, not thrown: ${late.settled}`);
    },
  },
  {
    id: "reaped-session",
    about: "The reaper saves a named session's login before closing it, and a call on a reaped session says so",
    async run({ call, raw, opened }) {
      const name = `reaped-${process.pid}`;
      try {
        const a = await call("open_browser_session", { name });
        opened.push(a.sessionId);
        await call("navigate", { sessionId: a.sessionId, url: `${SITE}/home.html` });
        await call("evaluate", { sessionId: a.sessionId, expression: "(document.cookie = 'login=kept; max-age=3600; path=/', 1)" });
        const listed = (await call("list_browser_sessions", {})).sessions?.find((s) => s.sessionId === a.sessionId);
        expect(listed?.name === name && listed.createdAt && listed.lastUsedAt, `the list names it, with its times: ${JSON.stringify(listed)}`);
        // Let the state flush and the session go idle, then reap anything idle over a second.
        await new Promise((r) => setTimeout(r, 2500));
        const reaper = spawn(mcpBin, ["reaper"], {
          env: { ...process.env, STATE_DIR: stateDir, MAX_IDLE_HOURS: String(1 / 3600) },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        reaper.stdout.on("data", (d) => (out += d));
        reaper.stderr.on("data", (d) => (out += d));
        await new Promise((r) => reaper.on("exit", r));
        expect(out.includes(`Reaped ${a.sessionId}`), `the reaper closed it: ${out.slice(-400)}`);
        const gone = await raw("navigate", { sessionId: a.sessionId, url: `${SITE}/home.html` });
        expect(gone.isError && text(gone).includes("by the idle reaper"), `a call on it says it was reaped: ${text(gone).slice(0, 200)}`);
        const b = await call("open_browser_session", { name });
        opened.push(b.sessionId);
        await call("navigate", { sessionId: b.sessionId, url: `${SITE}/home.html` });
        expect((await js(call, b.sessionId, "document.cookie")).includes("login=kept"), "reopening the name brings the login back");
      } finally {
        await call("delete_browser_state", { name }).catch(() => {});
      }
    },
  },
  {
    id: "one-call-at-a-time",
    about: "Two agents on one session take turns instead of fighting over the page",
    async run({ call, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/home.html` });
      // A second agent: its own server process, as another connection is.
      const other = await connect();
      try {
        const t0 = Date.now();
        const first = call("wait_for", { sessionId, ms: 2000 }).catch((e) => e);
        await new Promise((r) => setTimeout(r, 300));
        await other.call("evaluate", { sessionId, expression: "1" });
        const waited = Date.now() - t0;
        await first;
        expect(waited >= 1900, `the second call waited for the first: ${waited}ms`);
      } finally {
        other.close();
      }
    },
  },
  {
    id: "page-dialogs",
    about: "The page's own dialogs are answered and reported, so \"Leave site?\" can't hang a tab",
    async run({ call, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/editor.html` });
      const del = await call("click", { sessionId, selector: "#delete" });
      expect(del.answered?.some((d) => d.includes("Delete 3 products?")), `the confirm is reported: ${JSON.stringify(del.answered)}`);
      expect((await js(call, sessionId, "document.title")) === "deleted", "the confirm was accepted");
      await call("type", { sessionId, selector: "#title", text: "Draft" });
      const left = await call("navigate", { sessionId, url: `${SITE}/home.html`, timeout: 5000 });
      expect(left.url.endsWith("/home.html"), `leaving an edited page goes through: ${left.url}`);
    },
  },
  {
    id: "no-passkey-prompt",
    about: "A passkey request fails at once, as if cancelled, so the page offers a password instead of stalling",
    async run({ call, session }) {
      const sessionId = await session();
      // Passkeys need a site name, not an IP address.
      await call("navigate", { sessionId, url: `${SITE.replace("127.0.0.1", "localhost")}/signin.html` });
      await call("click", { sessionId, selector: "#passkey" });
      await call("wait_for", { sessionId, expression: "document.title === 'use a password'", timeout: 3000 });
    },
  },
  {
    id: "network-details",
    about: "The network log has headers and response bodies on request, credentials masked, and large request bodies",
    async run({ call, session }) {
      if (!LAN_SITE) throw new Skipped("no non-loopback address to serve the page on");
      const listener = spawn(mcpBin, ["listener"], {
        env: { ...process.env, STATE_DIR: stateDir },
        stdio: "ignore",
      });
      try {
        await new Promise((r) => setTimeout(r, 1500));
        const sessionId = await session();
        await call("navigate", { sessionId, url: `${LAN_SITE}/api.html`, text: "2 items" });
        await call("wait_for", { sessionId, ms: 1500 });
        const plain = await call("list_network_requests", { sessionId, urlContains: "/api/items" });
        expect(plain.requests.length === 1 && !plain.requests[0].requestHeaders, `without details, no headers: ${JSON.stringify(plain.requests).slice(0, 200)}`);
        const { requests } = await call("list_network_requests", { sessionId, urlContains: "/api/", details: true });
        const items = requests.find((r) => r.url.endsWith("/api/items"));
        expect(items, `the API call is logged: ${requests.map((r) => r.url).join(", ")}`);
        const h = (o, k) => Object.entries(o ?? {}).find(([n]) => n.toLowerCase() === k)?.[1];
        expect(h(items.requestHeaders, "authorization") === "[redacted]", `the bearer token is masked: ${JSON.stringify(items.requestHeaders)}`);
        expect(h(items.requestHeaders, "content-type") === "application/json", "other request headers are kept");
        expect(h(items.responseHeaders, "content-type") === "application/json", `response headers are kept: ${JSON.stringify(items.responseHeaders)}`);
        // Chrome leaves Set-Cookie out of response headers; masked if it ever shows.
        expect(!JSON.stringify(items).includes("s3cr3t"), "the session cookie isn't in the log");
        expect(items.post_data === '{"q":"hoodie"}', `the request body: ${items.post_data}`);
        expect(items.responseBody?.includes('"items":[{"id":1},{"id":2}]') && !items.responseBody.includes("tok-456"),
          `the response body, token masked: ${items.responseBody}`);
        const upload = requests.find((r) => r.url.endsWith("/api/upload"));
        expect(upload?.post_data?.length === 100000, `a large request body is kept whole: ${upload?.post_data?.length}`);
      } finally {
        listener.kill();
      }
    },
  },
  {
    id: "measure-page",
    about: "measure_page reports paints, layout shift and blocking time, rated, from the page's own timing",
    async run({ call, session }) {
      const sessionId = await session();
      const m = await call("measure_page", { sessionId, url: `${SITE}/slow.html` });
      expect(m.longTasks >= 1 && m.longestTaskMs >= 280, `the heavy script is a long task: ${m.longTasks}, ${m.longestTaskMs} ms`);
      expect(m.tbtMs >= 200, `it blocks for its time past 50 ms: ${m.tbtMs} ms`);
      expect(m.cls > 0.05, `the late banner shifts the layout: ${m.cls}`);
      expect(m.fcpMs > 0 && m.lcpMs >= m.fcpMs, `paints: first ${m.fcpMs}, largest ${m.lcpMs}`);
      expect(["good", "needs improvement", "poor"].includes(m.ratings.lcp) && m.ratings.cls, `rated: ${JSON.stringify(m.ratings)}`);
      expect(m.requests >= 1 && m.conditions.includes("1280x800"), `with its conditions: ${m.conditions}`);
    },
  },
  {
    id: "evaluate-error",
    about: "A script error comes back with its message, not just \"Uncaught\"",
    async run({ raw, call, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/home.html` });
      // A popup's generated id starts with a digit, which isn't a valid selector.
      const r = await raw("evaluate", { sessionId, expression: "document.querySelector('#6ae4a8')" });
      expect(r.isError && /SyntaxError.*not a valid selector/.test(text(r)), `the error says why: ${text(r).slice(0, 160)}`);
    },
  },
  {
    id: "web-component-button",
    needs: "TYPESAFE_API_KEY",
    about: "Plain language finds a web component button whose text sits in a <slot>",
    async run({ call, raw, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/admin.html` });
      const r = await raw("click", { sessionId, selector: "jev: the Add gift card product button" });
      expect(!r.isError, `Jev found it: ${text(r).slice(0, 200)}`);
      // Named, not guessed: unnamed buttons can still be picked by position.
      expect(text(r).includes('"Add gift card product"'), `Jev saw the button's text: ${text(r).slice(0, 200)}`);
      expect((await js(call, sessionId, "document.title")) === "clicked Add gift card product", "the right button was clicked");
    },
  },
  {
    id: "custom-dropdowns",
    about: "select_option picks from script-drawn dropdowns (long, searched, portal menus) and native selects, and reads the field back",
    async run({ call, raw, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/apply.html` });
      const values = () => js(call, sessionId, "JSON.stringify(window.formValues)").then(JSON.parse);
      // Far down a scrolling menu drawn at the end of the body.
      const state = await call("select_option", { sessionId, selector: "#state", option: "massachusetts" });
      expect(state.chosen === "Massachusetts" && state.confirmed, `state: ${JSON.stringify(state)}`);
      const sponsor = await call("select_option", { sessionId, selector: "#sponsor", option: "No" });
      expect(sponsor.chosen === "No" && sponsor.confirmed && sponsor.shown.startsWith("No"), `sponsorship: ${JSON.stringify(sponsor)}`);
      // Only the first 50 countries are drawn until you type; the shortest match wins.
      const country = await call("select_option", { sessionId, selector: "#country", option: "United States" });
      expect(country.chosen === "United States +1" && country.confirmed, `country: ${JSON.stringify(country)}`);
      // Searched as you type, answered after a delay.
      const school = await call("select_option", { sessionId, selector: "#school", option: "Boston University" });
      expect(school.chosen === "Boston University" && school.confirmed, `school: ${JSON.stringify(school)}`);
      // A native select, by the start of its text.
      const pronouns = await call("select_option", { sessionId, selector: "#pronouns", option: "they" });
      expect(pronouns.chosen === "They/them" && pronouns.confirmed, `pronouns: ${JSON.stringify(pronouns)}`);
      const v = await values();
      expect(v.state === "Massachusetts" && v.sponsor === "No" && v.country === "United States +1" && v.school === "Boston University" && v.pronouns === "They/them",
        `the form took every choice: ${JSON.stringify(v)}`);
      // Typing is recorded, to tell whether a miss searched.
      await js(call, sessionId, "(window.__typed = [], document.addEventListener('input', (e) => window.__typed.push(e.target.id + ':' + e.target.value), true), 1)");
      const missing = await raw("select_option", { sessionId, selector: "#sponsor", option: "Maybe" });
      expect(missing.isError && text(missing).includes('"Yes", "No"'), `a missing option fails listing the offered ones: ${text(missing).slice(0, 200)}`);
      expect((await js(call, sessionId, "window.__typed.length")) === 0, "a short list shown in full isn't searched");
      const far = await raw("select_option", { sessionId, selector: "#country", option: "Atlantis" });
      expect(far.isError && text(far).includes("searched for it too"), `a long list is searched: ${text(far).slice(0, 200)}`);
      expect((await js(call, sessionId, "document.getElementById('country').value")) === "", "the search is cleared after a miss");
      // Listing chooses and types nothing.
      const before = await js(call, sessionId, "window.__typed.length");
      const listed = await call("select_option", { sessionId, selector: "#sponsor" });
      expect(listed.options?.join() === "Yes,No" && !listed.chosen, `listing returns the options: ${JSON.stringify(listed)}`);
      expect((await js(call, sessionId, "window.__typed.length")) === before && !(await js(call, sessionId, "!!document.querySelector('[role=listbox]')")),
        "listing typed nothing and closed the list");
      // An action that opens a list reports its options.
      const opened = await call("click", { sessionId, selector: "#state" });
      expect(opened.options?.[0] === "Alabama" && opened.options.length === 50, `the click reports the open list: ${JSON.stringify(opened.options?.slice(0, 3))}`);
      await call("press_key", { sessionId, key: "Escape" });
      expect((await values()).sponsor === "No", "the failed choice changed nothing");
      const notList = await raw("select_option", { sessionId, selector: "#first_name", option: "Alex" });
      expect(notList.isError && text(notList).includes("no list of options opened"), `a plain field fails: ${text(notList).slice(0, 200)}`);
      expect((await js(call, sessionId, "document.getElementById('first_name').value")) === "", "nothing was typed into the plain field");
    },
  },
  {
    id: "dropdown-widgets",
    about: "select_option on dropdowns that start late, grow in, park their input off screen, have no roles, ignore Escape, or sit in a frame",
    async run({ call, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/widgets.html` });
      const pick = async (selector, list, option) => {
        const l = await call("select_option", { sessionId, selector });
        expect(l.options?.join() === list, `${selector} lists ${list}: ${JSON.stringify(l.options)}`);
        const r = await call("select_option", { sessionId, selector, option });
        expect(r.chosen === option && r.confirmed, `${selector} picks ${option}: ${JSON.stringify(r)}`);
      };
      // Its handlers arrive a second after load: the first click does nothing.
      await pick("#late", "Free,Pro,Team", "Team");
      // Grows in and ignores clicks until it has.
      await pick("#size", "Small,Medium,Large", "Large");
      // The input is off the screen until the box around it has focus.
      await pick("#theme-search", "Light,Dark,Auto", "Dark");
      // No roles; closed it is only moved off the screen.
      const country = await call("select_option", { sessionId, selector: "#country-trigger" });
      expect(country.options?.length === 30 && country.options[0] === "United States", `the country list without roles: ${JSON.stringify(country.options?.slice(0, 3))}`);
      const c = await call("select_option", { sessionId, selector: "#country-trigger", option: "Canada" });
      expect(c.chosen === "Canada" && c.confirmed, `country picks Canada: ${JSON.stringify(c)}`);
      // No roles, and Escape doesn't close it.
      await pick("#gender", "Male,Female,Other", "Female");
      // In a frame below the fold.
      await pick("#speed", "Slower,Slow,Medium,Fast,Faster", "Fast");
      const v = JSON.parse(await js(call, sessionId, "JSON.stringify(window.formValues)"));
      expect(v.plan === "Team" && v.size === "Large" && v.theme === "Dark" && v.country === "Canada" && v.gender === "Female" && v.speed === "Fast",
        `the page took every pick: ${JSON.stringify(v)}`);
    },
  },
  {
    id: "file-upload",
    about: "upload_file attaches through a hidden input behind an Attach button, from bytes or a path, and drops onto a drop zone",
    async run({ call, raw, tools, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/apply.html` });
      const values = () => js(call, sessionId, "JSON.stringify(window.formValues)").then(JSON.parse);
      const pdf = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n");
      const r = await call("upload_file", { sessionId, selector: "#attach", content: pdf.toString("base64"), name: "resume.pdf" });
      expect(r.how === "input" && r.into.startsWith("input#resume") && r.mimeType === "application/pdf", `it used the hidden input: ${JSON.stringify(r)}`);
      await call("wait_for", { sessionId, expression: "window.formValues.resume", timeout: 3000 });
      const got = (await values()).resume;
      expect(got.name === "resume.pdf" && got.size === pdf.length && got.type === "application/pdf" && got.head === "%PDF-", `the page read the file: ${JSON.stringify(got)}`);
      // A file the page's accept list doesn't take still goes in, with a warning.
      const png = await raw("upload_file", { sessionId, selector: "#resume", content: "iVBORw0KGgo=", name: "photo.png" });
      expect(text(png).includes("only accepts"), `it warns about accept: ${text(png).slice(0, 300)}`);
      // From the shared uploads folder, which the tool's description names.
      const uploads = path.join(stateDir, "uploads");
      const described = (await tools()).find((t) => t.name === "upload_file").description;
      expect(described.includes(`Save the file into ${uploads}/`), `the description names the folder: ${described}`);
      const file = path.join(uploads, "cv.txt");
      writeFileSync(file, "Plain text CV");
      const missing = await raw("upload_file", { sessionId, selector: "#resume", path: path.join(uploads, "nope.pdf") });
      expect(missing.isError && text(missing).includes(`save the file into ${uploads}/`), `a missing file points at the folder: ${text(missing)}`);
      const fromPath = await call("upload_file", { sessionId, selector: "#resume", path: file });
      await call("wait_for", { sessionId, expression: "window.formValues.resume.name === 'cv.txt'", timeout: 3000 });
      expect(fromPath.pageShowsName && (await values()).resume.size === 13, `a path works: ${JSON.stringify(fromPath)}`);
      // No file input behind it: dropped.
      const cover = await call("upload_file", { sessionId, selector: "#cover-drop", content: Buffer.from("Dear team").toString("base64"), name: "cover.txt" });
      await call("wait_for", { sessionId, expression: "window.formValues.cover", timeout: 3000 });
      expect(cover.how === "drop" && (await values()).cover.text === "Dear team", `the drop zone took it: ${JSON.stringify(cover)}`);
      const none = await raw("upload_file", { sessionId, selector: "#resume", content: "AAAA" });
      expect(none.isError && text(none).includes("needs a file `name`"), "content without a name fails");
    },
  },
  {
    id: "cross-site-frame",
    about: "An application form embedded from another site: snapshot, type, click, select_option, upload_file, press_key, wait_for and evaluate reach into the frame",
    async run({ call, raw, session }) {
      if (!LAN_SITE) throw new Skipped("no non-loopback address to serve the frame from");
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/embed.html` });
      // The form from another origin, and beside it a tracking pixel from the
      // same site, which holds nothing to act on.
      await call("evaluate", {
        sessionId,
        expression: `(() => {
          document.getElementById("embed").src = ${JSON.stringify(`${LAN_SITE}/apply.html`)};
          const pixel = Object.assign(document.createElement("iframe"), { src: ${JSON.stringify(`${LAN_SITE}/home.html`)} });
          pixel.style.cssText = "width:1px;height:1px;border:0;padding:0;position:absolute;left:0;top:0";
          document.body.append(pixel);
          return true;
        })()`,
      });
      await call("wait_for", { sessionId, expression: "Object.keys(window.embedValues).length > 0", timeout: 5000 });
      await call("wait_for", { sessionId, ms: 500 });
      const values = () => js(call, sessionId, "JSON.stringify(window.embedValues)").then(JSON.parse);
      const snap = text(await raw("take_snapshot", { sessionId }));
      expect(snap.includes("Software Engineer application"), `the snapshot shows the frame's form: ${snap.slice(0, 400)}`);
      await call("type", { sessionId, selector: "#first_name", text: "Test" });
      // A script-drawn dropdown far down the frame, and a native select.
      const state = await call("select_option", { sessionId, selector: "#state", option: "Massachusetts" });
      expect(state.chosen === "Massachusetts" && state.confirmed, `state: ${JSON.stringify(state)}`);
      const pronouns = await call("select_option", { sessionId, selector: "#pronouns", option: "She/her" });
      expect(pronouns.chosen === "She/her", `pronouns: ${JSON.stringify(pronouns)}`);
      // A click opens a list there, and the result lists its options.
      const opened = await call("click", { sessionId, selector: "#sponsor" });
      expect((opened.options || []).includes("No"), `the click reports the list: ${JSON.stringify(opened)}`);
      await call("press_key", { sessionId, key: "Escape" });
      const pdf = Buffer.from("%PDF-1.4\n%%EOF\n").toString("base64");
      const cv = await call("upload_file", { sessionId, selector: "#attach", content: pdf, name: "resume.pdf" });
      expect(cv.how === "input" && cv.into.startsWith("input#resume"), `upload: ${JSON.stringify(cv)}`);
      await call("wait_for", { sessionId, expression: "window.embedValues.resume && window.embedValues.first_name", timeout: 3000 });
      const v = await values();
      expect(v.first_name === "Test", `typed into the frame: ${JSON.stringify(v)}`);
      expect(v.state === "Massachusetts" && v.pronouns === "She/her", `picked in the frame: ${JSON.stringify(v)}`);
      expect(v.resume?.name === "resume.pdf" && v.resume?.head === "%PDF-", `attached in the frame: ${JSON.stringify(v.resume)}`);
      // Focus inside the frame is the field there, not the <iframe>.
      await call("click", { sessionId, selector: "#first_name" });
      const tab = await call("press_key", { sessionId, key: "Tab" });
      expect(!tab.focused.startsWith("iframe") && tab.focused.includes("input"), `press_key sees the frame's focus: ${tab.focused}`);
      // Text only the frame shows, and a script run in the frame.
      await call("wait_for", { sessionId, text: "Software Engineer application", timeout: 3000 });
      const host = new URL(LAN_SITE).host;
      const read = await call("evaluate", { sessionId, frame: host, expression: "document.querySelector('#first_name').value" });
      expect(read.result === "Test", `evaluate in the frame: ${JSON.stringify(read)}`);
      const none = await raw("evaluate", { sessionId, frame: "no-such-host", expression: "1" });
      expect(none.isError && text(none).includes(host), `a missing frame lists the frames: ${text(none).slice(0, 200)}`);
      // Plain language reaches the frame's fields too.
      if (process.env.TYPESAFE_API_KEY) {
        const sponsor = await call("select_option", { sessionId, selector: "Will you now or in the future require sponsorship?", option: "No" });
        expect(sponsor.chosen === "No", `plain language: ${JSON.stringify(sponsor)}`);
        await call("wait_for", { sessionId, expression: "window.embedValues.sponsor === 'No'", timeout: 3000 });
      }
    },
  },
  {
    id: "late-file-name",
    about: "upload_file sees a file name the page shows only once its upload finishes, in capitals",
    async run({ call, session }) {
      const sessionId = await session({ viewport: WHOLE_PAGE });
      await call("navigate", { sessionId, url: `${SITE}/questions.html` });
      const r = await call("upload_file", { sessionId, selector: "#cv-drop", content: Buffer.from("%PDF-1.4\n").toString("base64"), name: "My CV.pdf" });
      expect(r.into.startsWith("input#cv-input") && r.pageShowsName, `it saw the name: ${JSON.stringify(r)}`);
    },
  },
  {
    id: "question-labels",
    needs: "TYPESAFE_API_KEY",
    about: "Plain language finds fields by the question beside them when the page links no label to them",
    async run({ call, session }) {
      const sessionId = await session({ viewport: WHOLE_PAGE });
      await call("navigate", { sessionId, url: `${SITE}/questions.html` });
      const values = () => js(call, sessionId, "JSON.stringify(window.formValues)").then(JSON.parse);
      const school = await call("select_option", { sessionId, selector: "Which school did you last attend?", option: "Boston University" });
      const source = await call("select_option", { sessionId, selector: "How did you hear about this job?", option: "LinkedIn" });
      // Two Yes/No dropdowns only their questions tell apart.
      await call("select_option", { sessionId, selector: "Are you willing to relocate?", option: "Yes" });
      await call("select_option", { sessionId, selector: "Will you need a visa to work here?", option: "No" });
      const yn = await values();
      expect(yn["move-select"] === "Yes" && yn["visa-select"] === "No", `yes/no: ${JSON.stringify(yn)}`);
      const place = await call("select_option", { sessionId, selector: "Where are you located?", option: "Boston, Massachusetts" });
      const cv = await call("upload_file", { sessionId, selector: "Resume", content: Buffer.from("%PDF-1.4\n").toString("base64"), name: "cv.pdf" });
      // A one pixel input whose question reaches it only as its label's description.
      const letter = await call("upload_file", { sessionId, selector: "Cover letter", content: Buffer.from("Dear team").toString("base64"), name: "letter.txt" });
      expect(letter.into.startsWith("input#letter-input"), `cover letter: ${JSON.stringify(letter)}`);
      await call("wait_for", { sessionId, expression: "window.formValues.cv", timeout: 3000 });
      const v = await values();
      expect(v["school-select"] === "Boston University", `school: ${JSON.stringify(school)}`);
      expect(v["source-select"] === "LinkedIn", `source: ${JSON.stringify(source)}`);
      expect(v.location === "Boston, Massachusetts, United States", `location: ${JSON.stringify(place)}`);
      expect(v.cv === "cv.pdf" && cv.into.startsWith("input#cv-input"), `resume: ${JSON.stringify(cv)}`);
    },
  },
  {
    id: "drop-zones",
    needs: "TYPESAFE_API_KEY",
    about: "Plain language finds a drop zone with a file and a folder input, and one with no input at all",
    async run({ call, session }) {
      const sessionId = await session({ viewport: WHOLE_PAGE });
      await call("navigate", { sessionId, url: `${SITE}/questions.html` });
      const values = () => js(call, sessionId, "JSON.stringify(window.formValues)").then(JSON.parse);
      const b64 = Buffer.from("sample").toString("base64");
      const pf = await call("upload_file", { sessionId, selector: "Drop files here for the portfolio", content: b64, name: "work.pdf" });
      expect(pf.into.startsWith("input#pf-files") && (await values()).portfolio === "work.pdf" && !(await values()).folder, `portfolio: ${JSON.stringify(pf)}`);
      // Widgets over a see-through input, told apart only by their headings.
      const refs = await call("upload_file", { sessionId, selector: "References", content: b64, name: "refs.pdf" });
      expect(refs.into.startsWith("input#refs-input") && (await values())["refs-input"] === "refs.pdf", `references: ${JSON.stringify(refs)}`);
      const sample = await call("upload_file", { sessionId, selector: "the writing sample drop zone", content: b64, name: "essay.txt" });
      expect(sample.how === "drop" && (await values()).sample === "essay.txt", `writing sample: ${JSON.stringify(sample)}`);
    },
  },
  {
    id: "radio-groups",
    about: "select_option lists and picks in radio groups: by a radio, a fieldset, and through a label when the radio is hidden",
    async run({ call, raw, session }) {
      const sessionId = await session({ viewport: WHOLE_PAGE });
      await call("navigate", { sessionId, url: `${SITE}/questions.html` });
      const values = () => js(call, sessionId, "JSON.stringify(window.formValues)").then(JSON.parse);
      const listed = await call("select_option", { sessionId, selector: "#contact-group" });
      expect(JSON.stringify(listed.options) === JSON.stringify(["Email", "Phone", "Text message"]) && !listed.chosen, `fieldset options: ${JSON.stringify(listed)}`);
      const phone = await call("select_option", { sessionId, selector: "#contact-group", option: "phone" });
      expect(phone.chosen === "Phone" && phone.confirmed, `fieldset pick: ${JSON.stringify(phone)}`);
      const no = await call("select_option", { sessionId, selector: "#auth-yes", option: "No" });
      expect(no.chosen === "No" && no.confirmed, `a radio stands for its group: ${JSON.stringify(no)}`);
      const night = await call("select_option", { sessionId, selector: "#shift-day", option: "Night" });
      expect(night.chosen === "Night" && night.confirmed, `hidden radio, clicked through its label: ${JSON.stringify(night)}`);
      const v = await values();
      expect(v["q-contact"] === "phone" && v["q-auth"] === "no" && v["q-shift"] === "night", `the page got them: ${JSON.stringify(v)}`);
      const miss = await raw("select_option", { sessionId, selector: "#contact-group", option: "Fax" });
      expect(miss.isError && text(miss).includes("Text message"), `a missing option lists the rest: ${text(miss).slice(0, 200)}`);
    },
  },
  {
    id: "disabled-targets",
    about: "A click on what the page has disabled or greyed out says so instead of reporting a click that did nothing",
    async run({ call, raw, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/knockout.html` });
      const values = () => js(call, sessionId, "JSON.stringify(window.formValues)").then(JSON.parse);
      await call("click", { sessionId, selector: "#styled-box" });
      expect((await values()).alerts === true, "an input that ignores clicks still works through its clickable box");
      const off = await raw("click", { sessionId, selector: "#send" });
      expect(off.isError && text(off).includes("disabled"), `a disabled button: ${text(off).slice(0, 200)}`);
      await call("select_option", { sessionId, selector: "#licence-group", option: "Yes" });
      await call("select_option", { sessionId, selector: "#city-group", option: "No" });
      const locked = await raw("select_option", { sessionId, selector: "#licence-group", option: "No" });
      expect(locked.isError && text(locked).includes("the page has it disabled"), `a greyed out question: ${text(locked).slice(0, 200)}`);
      const v = await values();
      expect(v["q-city"] === "no" && v["q-licence"] === "yes", `answers: ${JSON.stringify(v)}`);
    },
  },
  {
    id: "field-truth",
    about: "type sets date, time and range inputs, says when a field kept or reformatted the text, actions report fields the page rejected, and a multi-select closes after a pick",
    async run({ call, raw, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/fields.html` });
      const value = (id) => js(call, sessionId, `document.getElementById(${JSON.stringify(id)}).value`);
      const typed = async (selector, input) => {
        const r = await raw("type", { sessionId, selector, text: input });
        return { error: !!r.isError, text: text(r) };
      };
      const date = await typed("#start", "03/14/2026");
      expect(!date.error && (await value("start")) === "2026-03-14", `date: ${JSON.stringify(date)}`);
      const bad = await typed("#start", "someday");
      expect(bad.error && bad.text.includes("2026-03-14"), `a date it can't read names the format: ${JSON.stringify(bad)}`);
      await typed("#at", "2:30 PM");
      expect((await value("at")) === "14:30", `time: ${await value("at")}`);
      await typed("#level", "75");
      expect((await value("level")) === "75", `range: ${await value("level")}`);
      const phone = await typed("#phone", "5551234567");
      expect(!phone.error && phone.text.includes("(555) 123-4567"), `a mask is reported, not an error: ${JSON.stringify(phone)}`);
      const code = await typed("#code", "abc");
      expect(code.error && code.text.includes("empty"), `typing the page dropped: ${JSON.stringify(code)}`);
      const send = text(await raw("click", { sessionId, selector: "#send" }));
      expect(send.includes("rejected 1 field") && send.includes("input#email"), `the browser's own check: ${send}`);
      expect(!(await js(call, sessionId, "!!window.formValues.sent")), "the form wasn't sent");
      const save = text(await raw("click", { sessionId, selector: "#save" }));
      expect(save.includes("Name is required"), `the page's own error text: ${save}`);
      const plain = text(await raw("click", { sessionId, selector: "#name" }));
      expect(!plain.includes("rejected"), `a click that rejects nothing says nothing: ${plain}`);
      for (const skill of ["Go", "Rust"]) {
        await call("select_option", { sessionId, selector: "#tags", option: skill });
        expect(await js(call, sessionId, "document.getElementById('tag-list').hidden"), `the list closed after picking ${skill}`);
      }
      const skills = await js(call, sessionId, "window.formValues.skills.join()");
      expect(skills === "Go,Rust", `both picked: ${skills}`);
    },
  },
  {
    id: "icon-hints",
    about: "Unnamed icon buttons are described by what their markup says the icon shows, in snapshots and action results",
    async run({ call, raw, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/icons.html` });
      const snap = text(await raw("take_snapshot", { sessionId }));
      // Chrome names a button by its SVG's <title> itself.
      expect(snap.includes('button "Delete"'), `an SVG title names it: ${snap}`);
      for (const hint of ["archive", "share", "close", "star"]) {
        expect(snap.includes(`button (icon "${hint}")`), `the snapshot hints ${hint}: ${snap}`);
      }
      // An icon font's glyph is no name: the hint goes after it.
      expect(/button "[^"\w]*" \(icon "pen"\)/.test(snap), `a glyph gets a hint too: ${snap}`);
      expect(snap.includes('button "Reply"') && !snap.includes('(icon "reply")'), `a named button keeps its name: ${snap}`);
      const clicked = await call("click", { sessionId, selector: "#actions button:nth-child(2)" });
      expect(clicked.focused?.includes('(icon "archive")'), `the click result hints it: ${JSON.stringify(clicked)}`);
    },
  },
  {
    id: "icon-buttons",
    needs: "TYPESAFE_API_KEY",
    about: "Plain language picks an unnamed icon button by what its icon shows, and act fails when the page drops a typed value",
    async run({ call, raw, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/icons.html` });
      await call("click", { sessionId, selector: "the delete button" });
      await call("click", { sessionId, selector: "the share button" });
      const clicked = await js(call, sessionId, "window.clicked.join()");
      expect(clicked === "0,3", `delete then share: ${clicked}`);
      await call("navigate", { sessionId, url: `${SITE}/fields.html` });
      const r = await raw("act", { sessionId, goal: "Enter the code", values: { code: "abc" }, maxSteps: 2 });
      expect(r.isError && text(r).includes("`code`") && text(r).includes("empty afterwards") && !text(r).includes("abc"), `a dropped value: ${text(r).slice(0, 300)}`);
    },
  },
  {
    id: "act-safety",
    needs: "TYPESAFE_API_KEY",
    about: "act holds a Next button that became Submit when told to confirm irreversible clicks, and a click by a word the page only shares fails",
    async run({ call, raw, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/steps.html` });
      const state = () => js(call, sessionId, "JSON.stringify(window.state)").then(JSON.parse);
      const r = await call("act", {
        sessionId,
        goal: "Fill in the sign up form and submit it",
        values: { first: "Alex", last: "Tester", email: "alex.tester@example.com" },
        confirmIrreversible: true,
        maxSteps: 8,
      });
      const s = await state();
      expect(r.status === "needs_confirmation" && /Submit/.test(r.pending ?? ""), `held for confirmation: ${JSON.stringify({ status: r.status, pending: r.pending, steps: r.steps?.map((x) => `${x.action} ${x.target}`) })}`);
      expect(!s.sent && !s.reset, `nothing sent, nothing reset: ${JSON.stringify(s)}`);
      const cookies = await raw("click", { sessionId, selector: "accept cookies" });
      expect(cookies.isError && !(await state()).prefs, `no consent banner, so nothing to accept: ${text(cookies).slice(0, 200)}`);
    },
  },
  {
    id: "honest-reports",
    about: "Reports match the page: a field changed on blur, clear in editors and widgets, rejected fields in frames, off page targets, icon controls, dialog names",
    async run({ call, raw, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/reports.html` });
      const value = (expr) => js(call, sessionId, expr);
      // Typed text the field throws away once focus leaves it.
      await call("type", { sessionId, selector: "#due", text: "2026-12-25", clear: true });
      const tab = text(await raw("press_key", { sessionId, key: "Tab" }));
      expect(tab.includes("changed after typing") && tab.includes("12/24/2026"), `the revert is reported: ${tab}`);
      // Clear in a widget whose visible box stands in front of a hidden input.
      await call("type", { sessionId, selector: "#when-input", text: "03/03/2028", clear: true });
      expect((await value("document.getElementById('when-input').value")) === "03/03/2028", `widget cleared and typed: ${await value("document.getElementById('when-input').value")}`);
      // Clear in a rich text editor leaves just the new text.
      await call("type", { sessionId, selector: "#editor", text: "Fresh start", clear: true });
      const editor = await value("document.getElementById('editor').innerText.trim()");
      expect(editor === "Fresh start", `editor cleared: ${JSON.stringify(editor)}`);
      // A form in a same-origin frame marking its field with a class.
      const next = text(await raw("click", { sessionId, selector: "#next" }));
      expect(next.includes("rejected 1 field") && next.includes("input#nick"), `rejected in a frame: ${next}`);
      // A link parked off the page to hide it.
      const skip = await raw("click", { sessionId, selector: "#skip" });
      expect(skip.isError && text(skip).includes("can't be scrolled to"), `off page: ${text(skip)}`);
      // A dialog reports its name, not a dump of its contents.
      const pick = await call("click", { sessionId, selector: "#pick" });
      expect(pick.dialog?.startsWith("Choose a year") && pick.dialog.length < 300, `dialog: ${pick.dialog}`);
      // select_option on something that isn't a dropdown says so.
      const notList = await raw("select_option", { sessionId, selector: "#pick" });
      expect(notList.isError && text(notList).includes("isn't a dropdown"), `not a dropdown: ${text(notList)}`);
      // A click on an icon names the button around it.
      await call("navigate", { sessionId, url: `${SITE}/icons.html` });
      const icon = await call("click", { sessionId, selector: "#actions button:nth-child(2) use" });
      expect(icon.hit?.startsWith("button") && icon.hit.includes('(icon "archive")'), `hit names the button: ${icon.hit}`);
    },
  },
  {
    id: "radio-questions",
    needs: "TYPESAFE_API_KEY",
    about: "Plain language finds radio questions that only their question text tells apart",
    async run({ call, session }) {
      const sessionId = await session({ viewport: WHOLE_PAGE });
      await call("navigate", { sessionId, url: `${SITE}/questions.html` });
      const values = () => js(call, sessionId, "JSON.stringify(window.formValues)").then(JSON.parse);
      await call("select_option", { sessionId, selector: "Are you authorized to work in the country where this job is located?", option: "No" });
      await call("click", { sessionId, selector: "Yes under: Do you have experience with Rust?" });
      await call("select_option", { sessionId, selector: "How should we contact you?", option: "Text message" });
      const v = await values();
      expect(v["q-auth"] === "no" && v["q-rust"] === "yes" && v["q-contact"] === "text", `answers: ${JSON.stringify(v)}`);
    },
  },
  {
    id: "takeover-copy",
    about: "The takeover page's copy hook records what a site's Copy buttons copy, and the site sees its copy succeed",
    async run({ call, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/copy.html` });
      // As the takeover page runs it: arm on the press, take after the click.
      const hook = (op, ...args) =>
        js(call, sessionId, `(${copyHook})(${[op, ...args].map((a) => JSON.stringify(a)).join(", ")})`);
      const copies = async (selector) => {
        await hook("arm");
        await call("click", { sessionId, selector });
        return hook("take", 1000);
      };
      for (const [selector, want] of [
        ["#link", "https://example.com/invite/7f3k"],
        ["#later", "4821-9937"],
        ["#legacy", "WIFI-PASS-2207"],
        ["#cite", "Tea is liquid wisdom. (from Example)"],
        ["#item", "3 seats, 2 invited"],
      ]) {
        const got = await copies(selector);
        expect(got === want, `${selector} copies ${JSON.stringify(want)}: ${JSON.stringify(got)}`);
      }
      const status = await js(call, sessionId, "document.getElementById('status').textContent");
      expect(status === "Copied!", `the site's copy resolved: ${status}`);
      expect((await hook("take", 0)) === "", "a take forgets what it took");
      await js(call, sessionId, "(getSelection().selectAllChildren(document.getElementById('note')), 1)");
      expect((await hook("take", 0, true)) === "Selected text to copy", "with nothing copied, take falls back to the selection");
      // Installed in a fresh document, as the init script does: a copy from
      // before the person's click (the agent's, say) isn't taken.
      await call("navigate", { sessionId, url: `${SITE}/copy.html` });
      await hook("install");
      await call("click", { sessionId, selector: "#link" });
      await new Promise((r) => setTimeout(r, 2500));
      expect((await hook("take", 0)) === "", "an old copy isn't taken");
    },
  },
  {
    id: "takeover-focused-field",
    about: "The takeover page tells which vault kind the page's focused field is, through shadow roots, without changing the page",
    async run({ call, session }) {
      const sessionId = await session();
      await call("navigate", { sessionId, url: `${SITE}/focus.html` });
      const field = (id) =>
        id === "code" ? "document.querySelector('x-code').shadowRoot.getElementById('code')" : `document.getElementById(${JSON.stringify(id)})`;
      // As the takeover page asks it, after the page (not us) put focus there.
      const focused = async (id) => {
        await js(call, sessionId, id ? `(${field(id)}.focus(), 1)` : "(document.activeElement.blur(), 1)");
        return JSON.parse(await js(call, sessionId, `JSON.stringify((${loginPage})("focused"))`));
      };
      const keys = new Set();
      for (const [id, want] of [
        ["email", "user"],
        ["pw", "pass"],
        ["code", "otp"],
        ["search", null],
        ["nick", null],
        ["locked", null],
        [null, null],
      ]) {
        const got = await focused(id);
        expect((got?.kind ?? null) === want, `${id ?? "nothing"} focused reads as ${want}: ${JSON.stringify(got)}`);
        if (got) {
          keys.add(got.key);
          expect(got.rect.width > 0 && got.rect.height > 0, `${id} comes with its box: ${JSON.stringify(got.rect)}`);
        }
      }
      expect(keys.size === 3, `each field has its own key: ${[...keys].join(", ")}`);
      // Asking leaves the page as it was: focus, values, and nothing kept on the window.
      await focused("pw");
      const after = await js(
        call,
        sessionId,
        "JSON.stringify([document.activeElement.id, document.getElementById('pw').value, Object.getOwnPropertySymbols(window).length])",
      );
      expect(after === JSON.stringify(["pw", "", 0]), `the page is unchanged: ${after}`);
    },
  },
  {
    id: "takeover-holds-while-open",
    about: "A takeover link holds the agent's calls only while its page is open; looks still work, and closing waits for the page to close, then ends the link",
    async run() {
      await withTakeover(async ({ client, base }) => {
        const { sessionId } = await client.call("open_browser_session", {});
        await client.call("navigate", { sessionId, url: `${SITE}/home.html` });
        const { token } = await client.call("request_human_takeover", { sessionId, ttlMinutes: 1 });
        // Out but unopened: nothing is held, and the wait says nobody has looked.
        const unseen = await client.call("await_human_takeover", { token, timeout: 500 });
        expect(unseen.opened === false && unseen.url?.endsWith("/home.html"), `unopened, with where the page is: ${JSON.stringify(unseen)}`);
        expect((await client.call("evaluate", { sessionId, expression: "1 + 1" })).result === 2, "calls work while nobody has the link open");
        // The person opens it: the claim, then the page's connection to the tab.
        const claimed = await fetch(`${base}/takeover/${token}/claim`, { method: "POST" });
        const cookie = (claimed.headers.get("set-cookie") || "").split(";")[0];
        const { targetId } = await claimed.json();
        // As the takeover page's own socket: the claim cookie, from its origin.
        const openPage = async () => {
          const s = new WebSocket(`${base.replace("http", "ws")}/takeover/${token}/devtools/page/${targetId}`, { headers: { cookie, origin: base } });
          await new Promise((resolve, reject) => { s.onopen = resolve; s.onerror = () => reject(new Failed("the takeover page didn't connect")); });
          return s;
        };
        // Polls a call until it is (or isn't) held.
        const heldNow = async (want) => {
          let r;
          for (let i = 0; i < 30; i++) {
            r = await client.raw("evaluate", { sessionId, expression: "1" });
            if (!!r.isError === want) break;
            await new Promise((res) => setTimeout(res, 100));
          }
          return r;
        };
        let ws = await openPage();
        try {
          const seen = await client.call("await_human_takeover", { token, timeout: 500 });
          expect(seen.opened === true && seen.completed === false, `opened, not handed back: ${JSON.stringify(seen)}`);
          const held = await heldNow(true);
          expect(held.isError && text(held).includes("takeover page open"), `acting calls are held while the page is open: ${text(held).slice(0, 160)}`);
          // The page closed (a tab shut): the agent has the session back.
          ws.close();
          const free = await heldNow(false);
          expect(!free.isError, `calls work once the page is closed: ${text(free).slice(0, 160)}`);
          ws = await openPage();
          expect((await heldNow(true)).isError, "reopening the page holds calls again");
          const shot = await client.call("take_screenshot", { sessionId, save: true });
          expect(shot.path, `a screenshot still works: ${JSON.stringify(shot)}`);
          const snap = await client.raw("take_snapshot", { sessionId });
          expect(!snap.isError, `the snapshot still works: ${text(snap).slice(0, 160)}`);
          const early = await client.raw("close_browser_session", { sessionId });
          expect(early.isError && text(early).includes("takeover page open"), `closing waits while the page is open: ${text(early).slice(0, 160)}`);
          ws.close();
          await heldNow(false);
          const closed = await client.raw("close_browser_session", { sessionId });
          expect(!closed.isError && text(closed).includes("ended its takeover link"), `closing ends the takeover: ${text(closed)}`);
          const again = await fetch(`${base}/takeover/${token}/claim`, { method: "POST", headers: { cookie } });
          expect(again.status === 410, `the link has ended: ${again.status}`);
        } finally {
          ws.close();
        }
      });
    },
  },
  {
    id: "takeover-session-closed",
    about: "A takeover link whose session closed ends instead of reconnecting the page to a tab that's gone",
    async run() {
      await withTakeover(async ({ client, base }) => {
        const { sessionId } = await client.call("open_browser_session", {});
        const { token } = await client.call("request_human_takeover", { sessionId, ttlMinutes: 1 });
        const claim = (cookie) => fetch(`${base}/takeover/${token}/claim`, { method: "POST", headers: cookie ? { cookie } : {} });
        const first = await claim();
        expect(first.status === 200, `the open session's link claims: ${first.status}`);
        const cookie = (first.headers.get("set-cookie") || "").split(";")[0];
        // Handed back, the page stays open to watch; then the agent closes the session.
        const back = await fetch(`${base}/takeover/${token}/release`, { method: "POST", headers: { cookie } });
        expect(back.ok, `handed back: ${back.status}`);
        await client.call("await_human_takeover", { token, timeout: 3000 });
        await client.call("close_browser_session", { sessionId });
        const again = await claim(cookie);
        const why = await again.text();
        expect(again.status === 410 && why.includes("closed"), `the closed session's link has ended: ${again.status} ${why}`);
      });
    },
  },
  {
    id: "takeover-wait",
    about: "await_human_takeover returns at its timeout, not finished and not expired",
    async run() {
      await withTakeover(async ({ client }) => {
        const { sessionId } = await client.call("open_browser_session", {});
        try {
          const { token } = await client.call("request_human_takeover", { sessionId, ttlMinutes: 1 });
          const t0 = Date.now();
          const r = await client.call("await_human_takeover", { token, timeout: 1500 });
          expect(Date.now() - t0 < 5000, "it returns at its timeout");
          expect(r.completed === false && r.expired === false, `not finished, not expired: ${JSON.stringify(r)}`);
        } finally {
          await client.call("close_browser_session", { sessionId }).catch(() => {});
        }
      });
    },
  },
];

// A takeover daemon of its own on a free port, and an MCP client that knows
// its address, for scenarios that need a takeover link.
async function withTakeover(f) {
  const port = await new Promise((r) => { const p = http.createServer(); p.listen(0, "127.0.0.1", () => { const n = p.address().port; p.close(() => r(n)); }); });
  const base = `http://127.0.0.1:${port}`;
  const daemon = spawn(mcpBin, ["takeover"], {
    env: { ...process.env, STATE_DIR: stateDir, TAKEOVER_BIND: `127.0.0.1:${port}` },
    stdio: "ignore",
  });
  const saved = process.env.TAKEOVER_BASE_URL;
  process.env.TAKEOVER_BASE_URL = base;
  const client = await connect();
  if (saved === undefined) delete process.env.TAKEOVER_BASE_URL;
  else process.env.TAKEOVER_BASE_URL = saved;
  try {
    for (let i = 0; i < 50 && !(await fetch(`${base}/healthz`).then((r) => r.ok, () => false)); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    await f({ client, base });
  } finally {
    client.close();
    daemon.kill();
  }
}

// ---- runner ----------------------------------------------------------------
const arg = (k, d) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : d;
};
const only = arg("--only")?.split(",");
// Jev: recorded answers unless a key is given, and recording with JEV_RECORD.
const recording = !!(process.env.TYPESAFE_API_KEY && process.env.JEV_RECORD);
const jev = recording || !process.env.TYPESAFE_API_KEY
  ? await startJevStandIn({
      record: recording,
      // The test server's address and port in every form a question can
      // carry them: the URL, URL-encoded, and the host with or without port.
      normalize: (s) => [[SITE, "SITE"], [LAN_SITE, "LAN_SITE"]].reduce((t, [from, to]) => {
        if (!from) return t;
        const u = new URL(from);
        return [[from, to], [encodeURIComponent(from), to], [u.host, `${to}_HOST`], [u.hostname, `${to}_NAME`]]
          .reduce((acc, [a, b]) => acc.split(a).join(b), t);
      }, s),
    })
  : null;
if (jev) {
  process.env.JEV_BASE_URL = jev.url;
  process.env.TYPESAFE_API_KEY ||= "recorded-answers";
}
const { call, raw, tools, close } = await connect();
let failed = 0;
for (const s of SCENARIOS.filter((s) => !only || only.includes(s.id))) {
  const opened = [];
  const session = async (args = {}) => {
    const { sessionId } = await call("open_browser_session", args);
    opened.push(sessionId);
    return sessionId;
  };
  const t0 = Date.now();
  let mark = "✓";
  let note = s.about;
  if (jev) jev.scenario = s.id;
  try {
    if (s.needs && !process.env[s.needs]) throw new Skipped(`needs ${s.needs}`);
    // A hung call (a page dialog nobody answers) fails the scenario, not the run.
    let timer;
    await Promise.race([
      s.run({ call, raw, tools, session, opened }),
      new Promise((_, reject) => (timer = setTimeout(() => reject(new Failed("hung for 60s")), 60_000))),
    ]).finally(() => clearTimeout(timer));
    // A question with no recorded answer fails the scenario even when it
    // carried on without the answer.
    if (jev?.missed(s.id)) throw new Failed(`${jev.missed(s.id)} Jev question(s) with no recorded answer`);
  } catch (e) {
    if (e instanceof Skipped) [mark, note] = ["-", `skipped: ${e.message}`];
    else {
      [mark, note] = ["✗", e.message.slice(0, 300)];
      failed++;
    }
  } finally {
    for (const id of opened) {
      await Promise.race([
        call("close_browser_session", { sessionId: id }).catch(() => {}),
        new Promise((r) => setTimeout(r, 5_000)),
      ]);
    }
  }
  console.log(`${mark} ${s.id.padEnd(22)} ${((Date.now() - t0) / 1000).toFixed(1)}s  ${note}`);
}
close();
const missing = jev?.report();
if (missing) console.log(`\n${missing}`);
if (recording) {
  if (failed) console.log("Jev answers not saved: a scenario failed.");
  else console.log(`Saved ${jev.save(!!only)} Jev answers to tests/scenarios/jev-answers.json.`);
}
jev?.close();
server.close();
chrome?.kill();
process.exit(failed ? 1 : 0);
