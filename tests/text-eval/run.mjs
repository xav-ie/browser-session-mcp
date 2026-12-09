#!/usr/bin/env node
// Measures name selectors (`menuitem "Delete Row"`, a take_snapshot line)
// against the other ways an agent clicks an element it knows by its words:
// CSS, plain words through Jev, and an evaluate snippet. Each case in
// cases.mjs is a page with a trap and a ground truth; each method runs on a
// fresh load, and the page logs what was hit.
//
//   CHROME_BIN=/path/to/chrome [TYPESAFE_API_KEY=... [JEV_RECORD=1]] node tests/text-eval/run.mjs [--json | --check]
//
// Plain words that reach Jev replay answers recorded in jev-answers.json
// without a key, record them with JEV_RECORD=1 and a key, and ask Jev live
// with only a key. --check runs name selectors and plain words, exits 1 when
// one misses its ground truth, and skips words with no recorded answer (the
// VM test runs it). MCP_BIN: see tests/mcp.mjs.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "../mcp.mjs";
import { startJevStandIn } from "../scenarios/jev-answers.mjs";
import { CASES, PAGES, agentJs, head } from "./cases.mjs";

const byId = Object.fromEntries(CASES.map((c) => [c.id, c]));
const server = http.createServer((req, res) => {
  const id = path.basename(new URL(req.url, "http://x").pathname, ".html");
  const c = byId[id];
  const html = c ? (c.html ?? byId[c.from].html) : PAGES[id];
  if (!html) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(head + html);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const SITE = `http://127.0.0.1:${server.address().port}`;

let chrome;
if (!process.env.BROWSER_URL) {
  if (!process.env.CHROME_BIN) throw new Error("set BROWSER_URL, or CHROME_BIN to start a Chrome");
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const port = probe.address().port;
  probe.close();
  chrome = spawn(process.env.CHROME_BIN, [
    "--headless", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", `--remote-debugging-port=${port}`,
    `--user-data-dir=${mkdtempSync(path.join(tmpdir(), "bs-text-eval-"))}`,
  ], { stdio: "ignore" });
  process.env.BROWSER_URL = `http://127.0.0.1:${port}`;
  for (let i = 0; !(await fetch(`${process.env.BROWSER_URL}/json/version`).then((r) => r.ok, () => false)); i++) {
    if (i > 100) throw new Error("Chrome didn't come up");
    await new Promise((r) => setTimeout(r, 200));
  }
}

// Jev: recorded answers (jev-answers.json) without a key, recorded with
// JEV_RECORD, asked live with only a key. See tests/scenarios/jev-answers.mjs.
const RECORD_CMD = "TYPESAFE_API_KEY=... JEV_RECORD=1 CHROME_BIN=... MCP_BIN=... node tests/text-eval/run.mjs";
const recording = !!(process.env.TYPESAFE_API_KEY && process.env.JEV_RECORD);
const jev = recording || !process.env.TYPESAFE_API_KEY
  ? await startJevStandIn({
      record: recording,
      file: path.join(path.dirname(fileURLToPath(import.meta.url)), "jev-answers.json"),
      recordWith: RECORD_CMD,
      normalize: (s) => s.split(SITE).join("SITE").split(new URL(SITE).host).join("SITE_HOST"),
    })
  : null;
if (jev) {
  process.env.JEV_BASE_URL = jev.url;
  process.env.TYPESAFE_API_KEY ||= "recorded-answers";
}
const mcp = await connect();
const { sessionId } = await mcp.call("open_browser_session", {});
const short = (s) => String(s).replace(/\s+/g, " ").slice(0, 300);

async function attempt(c, method) {
  let args;
  if (method === "cssSnap" || method === "css") {
    const sel = method === "css" ? c.css : c.cssFromSnapshot;
    if (!sel) return { outcome: "n/a" };
    args = { selector: sel };
  } else if (method === "words") {
    if (jev) jev.scenario = c.id;
    args = { selector: c.words };
  } else if (method === "name") {
    args = { selector: c.name };
  }
  await mcp.call("navigate", { sessionId, url: `${SITE}/${c.id}.html` });
  const t0 = performance.now();
  let isError = false, msg;
  if (method === "js") {
    const r = await mcp.raw("evaluate", { sessionId, expression: agentJs(c.words) });
    isError = !!r.isError;
    msg = r.isError ? r.content?.[0]?.text : r.structuredContent?.result;
    if (msg === "not found") isError = true;
  } else {
    const r = await mcp.raw("click", { sessionId, timeout: 5000, ...args });
    isError = !!r.isError;
    msg = r.content?.[0]?.text ?? "";
  }
  const ms = Math.round(performance.now() - t0);
  // Let handlers run, then read what was hit.
  await new Promise((r) => setTimeout(r, 150));
  const log = (await mcp.call("evaluate", { sessionId, expression: "JSON.stringify(window.__log)" })).result;
  const hits = JSON.parse(log ?? "[]");
  let outcome;
  if (c.truth === "error") outcome = hits.length ? `WRONG (${hits.join(",")})` : isError ? "ok (refused)" : "silent no-op";
  else if (hits.length === 1 && hits[0] === c.truth) outcome = "ok";
  else if (hits.length) outcome = `WRONG (${hits.join(",")})`;
  else outcome = isError ? "error" : "no effect";
  if (isError && /no recorded Jev answer/.test(msg)) outcome = "needs recording";
  return { outcome, ms, msg: short(msg) };
}

const check = process.argv.includes("--check");
const json = process.argv.includes("--json");
const METHODS = check ? ["name", "words"] : ["cssSnap", "css", "words", "name", "js"];
const rows = [];
let failed = 0;
let unrecorded = 0;
for (const c of CASES) {
  const row = { id: c.id, truth: c.truth };
  for (const m of METHODS) row[m] = await attempt(c, m);
  rows.push(row);
  if (check) {
    // Plain words that reach Jev count once their answers are recorded.
    for (const m of METHODS) {
      const r = row[m];
      const skip = r.outcome === "needs recording";
      const ok = skip || r.outcome.startsWith("ok") || (c.knownIssue && r.outcome === "error");
      if (skip) unrecorded++;
      if (!ok) failed++;
      const mark = skip ? "-" : ok ? "✓" : "✗";
      console.log(`${mark} ${c.id.padEnd(22)} ${m.padEnd(6)} ${r.outcome.padEnd(16)} ${r.ms} ms  ${ok ? "" : r.msg}`);
    }
  } else if (!json) {
    console.log(`\n## ${c.id} (truth: ${c.truth}) ${c.about}`);
    for (const m of METHODS) {
      const r = row[m];
      console.log(`  ${m.padEnd(7)} ${r.outcome.padEnd(22)} ${r.ms != null ? `${r.ms} ms` : ""}  ${r.msg ?? ""}`);
    }
  }
}
// Name selectors work in every tool that takes a selector, not only click.
if (check) {
  const page = (id) => mcp.call("navigate", { sessionId, url: `${SITE}/${id}.html` });
  const value = async (expr) => (await mcp.call("evaluate", { sessionId, expression: expr })).result;
  const TOOLS = [
    ["type into a labelled field", async () => {
      await page("form");
      await mcp.call("type", { sessionId, selector: 'textbox "Email"', text: "a@b.c" });
      return (await value("document.getElementById('em').value")) === "a@b.c";
    }],
    ["wait_for a late button to show", async () => {
      await page("late");
      const r = await mcp.raw("wait_for", { sessionId, selector: '"Continue"', state: "visible", timeout: 5000 });
      return !r.isError;
    }],
    ["wait_for a hidden duplicate is no match", async () => {
      await page("form");
      const r = await mcp.raw("wait_for", { sessionId, selector: '"Draft saved"', state: "visible", timeout: 800 });
      return !!r.isError;
    }],
    ["select_option by the dropdown's label", async () => {
      await page("form");
      await mcp.call("select_option", { sessionId, selector: 'combobox "Country"', option: "Chile" });
      return (await value("document.getElementById('co').value")) === "cl";
    }],
    ["take_snapshot within a named dialog", async () => {
      await page("form");
      const r = await mcp.raw("take_snapshot", { sessionId, selector: 'dialog "Help"' });
      const t = r.content?.[0]?.text ?? "";
      return !r.isError && t.includes("Contact support") && !t.includes("Email");
    }],
  ];
  for (const [what, run] of TOOLS) {
    let ok = false, err = "";
    try {
      ok = await run();
    } catch (e) {
      err = e.message;
    }
    if (!ok) failed++;
    console.log(`${ok ? "✓" : "✗"} ${what} ${err}`);
  }
}
if (json) console.log(JSON.stringify(rows, null, 1));
if (unrecorded) console.log(`\n${unrecorded} plain-words click(s) need Jev answers recorded: ${RECORD_CMD}`);
// Saved even when a case failed: a wrong pick is what the eval measures.
if (recording) console.log(`Saved ${jev.save(false)} Jev answers to tests/text-eval/jev-answers.json.`);
jev?.close();
mcp.close();
chrome?.kill();
server.close();
process.exit(failed ? 1 : 0);
