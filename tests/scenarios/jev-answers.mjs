// Jev's answers for the scenarios, recorded once with a key and replayed
// without one, so CI runs the Jev scenarios with no key and no cost.
//
// The scenarios point the server at a local stand-in for the Jev API
// (JEV_BASE_URL). Recording forwards each question to Jev and saves the answer
// under a hash of the question itself: the request path and body, with the
// test server's address taken out. Replaying answers from jev-answers.json, so
// only a change to what is actually asked needs a new recording; editing a
// page Jev never sees, or a scenario that doesn't ask, changes no question. A
// question with no recorded answer fails its scenario and the run, naming the
// scenario and how to record again (RECORD below).
//
// A full recording keeps only the answers the run used, so it prunes answers
// to questions no longer asked; a replay leaves the file as it is.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "jev-answers.json");
export const RECORD =
  "TYPESAFE_API_KEY=... JEV_RECORD=1 CHROME_BIN=... MCP_BIN=... node tests/scenarios/run.mjs";

const load = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { answers: {} });

// `normalize` takes out what changes between runs (the test server's port and
// address), so the same question hashes the same everywhere.
// `file` and `recordWith` let another suite keep answers of its own.
export async function startJevStandIn({ record, normalize = (s) => s, file = FILE, recordWith = RECORD }) {
  const saved = load(file);
  const used = {};
  // Questions with no recorded answer, by the scenario that asked them.
  const missed = new Map();
  let scenario = "";
  const upstream = (process.env.JEV_UPSTREAM ?? "https://api.typesafe.ai").replace(/\/$/, "");
  const key = process.env.TYPESAFE_API_KEY;
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const id = createHash("sha256").update(normalize(`${req.url}\n${body}`)).digest("hex").slice(0, 20);
    const reply = (status, value) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (record) {
      const r = await fetch(upstream + req.url, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body,
      });
      const text = await r.text();
      if (!r.ok) return res.writeHead(r.status, { "content-type": "application/json" }).end(text);
      used[id] = JSON.parse(text);
      return reply(200, used[id]);
    }
    if (!(id in saved.answers)) {
      // The question itself, so a run that asks something new shows what differs.
      console.error(`${scenario}: no recorded Jev answer for ${id}: ${normalize(body)}`);
      missed.set(scenario, [...(missed.get(scenario) ?? []), id]);
      return reply(400, { error: `no recorded Jev answer for this question (${id}); record again: ${recordWith}` });
    }
    used[id] = saved.answers[id];
    reply(200, used[id]);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    // The scenario now running, named when one of its questions has no answer.
    set scenario(id) {
      scenario = id;
    },
    // How many of a scenario's questions had no recorded answer.
    missed: (id) => missed.get(id)?.length ?? 0,
    // After a replay: which scenarios asked something new and how to record
    // again, or nothing when every question had an answer.
    report() {
      if (!missed.size) return "";
      const lines = [...missed].map(([s, ids]) => `  ${s}: ${ids.join(", ")}`);
      return (
        "Jev was asked questions with no recorded answer, so what these scenarios ask has changed:\n" +
        `${lines.join("\n")}\n` +
        `Record the answers again with a key and commit ${path.relative(process.cwd(), file)}:\n` +
        `  ${recordWith}`
      );
    },
    // A full run keeps only the answers it used; a partial one adds to the rest.
    save(partial) {
      const answers = partial ? { ...saved.answers, ...used } : used;
      const sorted = Object.fromEntries(Object.keys(answers).sort().map((k) => [k, answers[k]]));
      writeFileSync(file, `${JSON.stringify({ answers: sorted }, null, 1)}\n`);
      return Object.keys(used).length;
    },
    close: () => server.close(),
  };
}
