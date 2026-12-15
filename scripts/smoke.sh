#!/usr/bin/env bash
# End-to-end smoke test: spins up chrome-headless-shell on a random port,
# launches the MCP server pointed at it, drives a session through the full
# tool surface, and tears everything down.
#
# Uses a bash `coproc` for sequential stdio JSON-RPC so dependent requests
# wait for their predecessors' responses (rmcp dispatches concurrently, so
# pipelined requests can race).
#
# Overrides:
#   CHROME_BIN  — path to chrome-headless-shell (default: nix build .#chrome-headless-shell)
#   MCP_BIN     — path to browser-session       (default: target/release/browser-session)
set -euo pipefail

cd "$(dirname "$0")/.."

# ---- resolve binaries ----------------------------------------------------

if [[ -z ${CHROME_BIN:-} ]]; then
  echo "+ resolving chrome-headless-shell via nix"
  CHROME_BIN=$(nix build --no-link --print-out-paths \
    "$(git rev-parse --show-toplevel)#chrome-headless-shell")/bin/chrome-headless-shell
fi
if [[ ! -x $CHROME_BIN ]]; then
  echo "CHROME_BIN ($CHROME_BIN) is not executable" >&2
  exit 1
fi

if [[ -z ${MCP_BIN:-} ]]; then
  MCP_BIN="target/release/browser-session"
fi
if [[ ! -x $MCP_BIN ]]; then
  echo "+ building release binary"
  cargo build --release
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required (used for JSON extraction)" >&2
  exit 1
fi
if ! python3 -c 'import jsonschema' 2>/dev/null; then
  echo "python3's jsonschema module is required (checks results against each tool's outputSchema)" >&2
  exit 1
fi

# ---- tempdir + port ------------------------------------------------------

PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
TMP=$(mktemp -d /tmp/browser-session-mcp-smoke.XXXXXX)
export STATE_DIR="$TMP"
export BROWSER_URL="http://127.0.0.1:$PORT"
# Only builds takeover links; nothing serves them during the smoke run.
export TAKEOVER_BASE_URL="http://127.0.0.1:1"

# Runs from the EXIT trap below.
# shellcheck disable=SC2329
cleanup() {
  rc=$?
  [[ -n ${SERVER_PID:-} ]] && kill "$SERVER_PID" 2>/dev/null || true
  [[ -n ${CHROME_PID:-} ]] && kill "$CHROME_PID" 2>/dev/null || true
  [[ -n ${JEV_PID:-} ]] && kill "$JEV_PID" 2>/dev/null || true
  # Wait for chrome to fully exit before removing its data dir — otherwise it's
  # still writing chrome-data/ and `rm -rf` races it ("Directory not empty").
  [[ -n ${CHROME_PID:-} ]] && wait "$CHROME_PID" 2>/dev/null || true
  if ((rc != 0)); then
    echo
    echo "---- chrome log (tail) ----"
    tail -n 40 "$TMP/chrome.log" 2>/dev/null || true
    echo "---- mcp log (tail) ----"
    tail -n 40 "$TMP/mcp.log" 2>/dev/null || true
  fi
  rm -rf "$TMP" 2>/dev/null || true
  exit "$rc"
}
trap cleanup EXIT

# ---- start chrome --------------------------------------------------------

"$CHROME_BIN" \
  --headless \
  --no-sandbox \
  --disable-gpu \
  --disable-dev-shm-usage \
  --remote-debugging-port="$PORT" \
  --user-data-dir="$TMP/chrome-data" \
  >"$TMP/chrome.log" 2>&1 &
CHROME_PID=$!

echo "+ waiting for chrome on :$PORT (pid $CHROME_PID)"
for _ in $(seq 1 40); do
  if curl -fs "http://127.0.0.1:$PORT/json/version" >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done
if ! curl -fs "http://127.0.0.1:$PORT/json/version" >/dev/null 2>&1; then
  echo "chrome failed to come up" >&2
  exit 1
fi

# ---- reaper health check ------------------------------------------------------
# The reaper checks Chrome before sweeping: a healthy one passes (exit 0), a
# refused connection is a plain failure (1), and an endpoint that accepts but
# never answers counts as hung (3), so a supervisor restarts only on a hang.

echo "+ reaper health check"
"$MCP_BIN" reaper >/dev/null
reaper_status() {
  local rc=0
  BROWSER_URL=$1 HEALTH_TIMEOUT_SECS=2 "$MCP_BIN" reaper >/dev/null 2>&1 || rc=$?
  echo "$rc"
}
rc=$(reaper_status "http://127.0.0.1:1")
[[ $rc == 1 ]] || { echo "reaper with no Chrome exited $rc, want 1" >&2; exit 1; }
exec {SILENT}< <(python3 -c '
import socket, sys, time
s = socket.socket(); s.bind(("127.0.0.1", 0)); s.listen()
print(s.getsockname()[1], flush=True); time.sleep(30)')
read -r -u "$SILENT" SILENT_PORT
rc=$(reaper_status "http://127.0.0.1:$SILENT_PORT")
exec {SILENT}<&-
[[ $rc == 3 ]] || { echo "reaper against a silent Chrome exited $rc, want 3" >&2; exit 1; }

# ---- stub Jev API ----------------------------------------------------------
# A tiny /v1/systemone that "picks" the element matching the goal, so every
# jev path runs end-to-end without a real TypeSafe key: explicit `jev:`
# goals, the automatic fallback for selectors that match nothing as CSS, and
# the act loop. Cues it reads from the state's first line (the element menu
# below it mentions every marker too): "email" -> pick the input, otherwise
# the "Log in" button; "bogus" -> answer with an unknown id (fail-closed
# validation); "unsure" -> confidence 0.2 with no probabilities (the
# confidence floor; distribution validation is skipped by design). act
# requests carry goal_met/stuck/login/error questions: it picks whichever
# element the goal names ("name"/"color"/"next"/"dead", the "back" pseudo
# action for back/previous goals, or the "Do it" button once one thing is
# typed), answers goal_met 0.97 once the Page title reads act-done /
# page-two / empty-page (or page-one for a back goal — the title is parsed
# out of the Page line so cue words can't leak in through element hrefs),
# stuck 0.97 for "impossible" goals, login 0.97 on a "sign-in wall" title,
# error 0.97 on an "error page" title, the speculative value_key question picks "name", and
# second-stage <select> requests (criteria with __none__) pick the blue
# option. Choice answers carry full probability distributions (sum 1) so
# the server's validation and next-best ranking are exercised.

JEV_PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
python3 - "$JEV_PORT" >"$TMP/jev-stub.log" 2>&1 <<'PY' &
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer

class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        state = body.get("state", "")
        first = state.split("\n")[0].lower()
        low = state.lower()
        questions = body["questions"]
        answers = {}

        # The element Choice, whenever the request carries one.
        if "element" in questions:
            criteria = questions["element"]["criteria"]
            if "goal_met" not in questions and any(k.startswith("o") for k in criteria):
                # second-stage <select> pick: the option mentioning blue
                keys = sorted((k for k in criteria if k.startswith("o")),
                              key=lambda k: int(k[1:]))
                choice = next((k for k in keys if "blue" in str(criteria[k]).lower()),
                              keys[0])
                answers["element"] = {"choice": choice, "confidence": 0.91,
                                      "probabilities": {choice: 0.91,
                                                        "__none__": 0.09}}
            elif "goal_met" in questions:
                # act loop step
                order = sorted((k for k in criteria if k.startswith("e")),
                               key=lambda k: int(k[1:]))
                descs = {k: str(criteria[k]).lower() for k in order}
                if "color" in first or "blue" in first:
                    marker = "color"
                elif "1. type" in state:
                    marker = "do it"
                elif "next" in first:
                    marker = "next"
                elif "back" in first or "previous" in first:
                    marker = None
                elif "dead" in first:
                    marker = "dead"
                else:
                    marker = "name"
                if "swipe" in first and "swipe_left" in criteria:
                    choice = "swipe_left"
                elif not order:
                    choice = "wait"
                elif "press" in first:
                    choice = "press_key"
                elif marker is None:
                    choice = "back"
                else:
                    choice = next((k for k in order if marker in descs[k]), order[0])
                other = next((k for k in criteria if k != choice), None)
                probs = {choice: 0.91}
                if other:
                    probs[other] = 0.09
                answers["element"] = {"choice": choice, "confidence": 0.91,
                                      "probabilities": probs}
                if "unsure" in first:
                    # no distribution, so only the floor decides
                    answers["element"] = {"choice": choice, "confidence": 0.2}
            else:
                # plain jev:/fallback resolve; the unsure and bogus paths
                # deliberately carry no probabilities so distribution
                # validation is skipped and the floor/valid-id checks fire
                goal = first
                if "unsure" in goal:
                    order = sorted((k for k in criteria if k.startswith("e")), key=lambda k: int(k[1:]))
                    answers["element"] = {"choice": order[0], "confidence": 0.2}
                elif "bogus" in goal:
                    answers["element"] = {"choice": "e999", "confidence": 0.91}
                else:
                    marker = "email" if "email" in goal else "log in"
                    order = sorted((k for k in criteria if k.startswith("e")), key=lambda k: int(k[1:]))
                    fallback = "__none__" if "__none__" in criteria else order[0]
                    choice = next((k for k in order if marker in criteria[k].lower()),
                                  fallback)
                    other = next((k for k in criteria if k != choice), None)
                    probs = {choice: 0.91}
                    if other:
                        probs[other] = 0.09
                    answers["element"] = {"choice": choice, "confidence": 0.91,
                                          "probabilities": probs}

        # The act loop's parallel questions. Cues read the Page line's
        # TITLE only — matching against the whole state would fire on cue
        # words that leak into element hrefs and the visible-text block.
        if "goal_met" in questions:
            title = ""
            for line in state.split("\n"):
                if line.startswith("Page: "):
                    title = line[6:].split(" — ", 1)[-1].lower()
                    break
            if "back" in first or "previous" in first:
                done = title == "page-one"
            elif "confirm" in first:
                done = "empty-page" in title
            else:
                done = "act-done" in title or title == "page-two"
            answers["goal_met"] = {"noul": 0.97 if done else 0.02}
            answers["stuck"] = {"noul": 0.97 if "impossible" in first else 0.02}
            answers["login"] = {"noul": 0.97 if "sign-in wall" in title else 0.02}
            answers["error"] = {"noul": 0.97 if "error page" in title else 0.02}
            answers["irreversible"] = {"noul": 0.97 if "checkout" in title else 0.02}
            if "direction" in questions:
                answers["direction"] = {"choice": "left", "confidence": 0.9}
            if "key" in questions:
                answers["key"] = {"choice": "Tab" if "tab" in first else "Enter", "confidence": 0.9}
            if "operation" in questions:
                op = ("hover" if "hover" in first else "right_click" if "right-click" in first
                      else "drag" if "drag" in first else "click")
                answers["operation"] = {"choice": op, "confidence": 0.9}
            answers["bot_check"] = {"noul": 0.97 if "bot check" in title else 0.02}
            for q, spec in questions.items():
                if q.startswith("value_e") or q == "value_key":
                    vkeys = spec["criteria"]
                    vchoice = "name" if "name" in vkeys else "__none__"
                    vother = next((k for k in vkeys if k != vchoice), None)
                    vprobs = {vchoice: 0.91}
                    if vother:
                        vprobs[vother] = 0.09
                    answers[q] = {"choice": vchoice, "confidence": 0.91,
                                  "probabilities": vprobs}

        # Group questions narrowing a big page: each group's "log in" element,
        # or __none__.
        for q, spec in questions.items():
            if q.startswith("g") and q[1:].isdigit():
                gcrit = spec["criteria"]
                hit = next((k for k in gcrit if "log in" in str(gcrit[k]).lower()), "__none__")
                answers[q] = {"choice": hit, "confidence": 0.9}

        # act's follow-up drop target for a drag.
        if "target" in questions:
            tcrit = questions["target"]["criteria"]
            tpick = next((k for k in tcrit if "drop" in str(tcrit[k]).lower()), next(iter(tcrit)))
            answers["target"] = {"choice": tpick, "confidence": 0.9}

        # act's follow-up value question about one chosen field.
        if "value_key" in questions and "goal_met" not in questions:
            vkeys = questions["value_key"]["criteria"]
            vchoice = "name" if "name" in vkeys else "__none__"
            answers["value_key"] = {"choice": vchoice, "confidence": 0.91}

        # ask: a yes/no Noul, or a Choice over the caller's options.
        if "answer" in questions:
            q = questions["answer"]
            if q["type"] == "noul":
                answers["answer"] = {"noul": 0.93 if "smoke" in low else 0.04}
            else:
                opts = list(q["criteria"])
                pick = next((k for k in opts if str(q["criteria"][k]).lower() in low), opts[0])
                rest = [k for k in opts if k != pick]
                probs = {pick: 0.8}
                for k in rest:
                    probs[k] = 0.2 / len(rest)
                answers["answer"] = {"choice": pick, "confidence": 0.8,
                                     "probabilities": probs}

        # read: one Noul per passage; the ones about smoke are relevant.
        for q, spec in questions.items():
            if q.startswith("p") and q[1:].isdigit() and spec["type"] == "noul":
                answers[q] = {"noul": 0.9 if "smoke" in spec["instructions"].lower() else 0.05}

        resp = json.dumps({
            "model": "jev-stub",
            "answers": answers,
            "usage": {"input_tokens": 1234},
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(resp)))
        self.end_headers()
        self.wfile.write(resp)

    def log_message(self, *_):
        pass

print("ready", flush=True)
HTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
PY
JEV_PID=$!
for _ in $(seq 1 40); do
  grep -q ready "$TMP/jev-stub.log" 2>/dev/null && break
  sleep 0.25
done
grep -q ready "$TMP/jev-stub.log" || { echo "jev stub failed to come up" >&2; exit 1; }

# The MCP reads these lazily, per jev: call — but set them before launch so
# the whole run sees them.
export TYPESAFE_API_KEY=smoke-key
export JEV_BASE_URL="http://127.0.0.1:$JEV_PORT"

# ---- start MCP server ----------------------------------------------------

coproc SERVER { exec "$MCP_BIN" mcp 2>"$TMP/mcp.log"; }

req() {
  printf '%s\n' "$1" >&"${SERVER[1]}"
  IFS= read -r -u "${SERVER[0]}" line
  check_output "$1" "$line"
  printf '%s' "$line"
}

# Validate a tools/call result's structuredContent against the tool's
# outputSchema from tools/list, appending any mismatch to schema-failures.
# req() runs in a subshell, so failures go through a file rather than FAIL.
check_output() {
  [[ -f $TMP/tools.json ]] || return 0
  python3 - "$TMP/tools.json" "$1" "$2" >>"$TMP/schema-failures" <<'PY'
import json, sys
from jsonschema import validators

tools = {t["name"]: t for t in json.load(open(sys.argv[1]))}
request, response = json.loads(sys.argv[2]), json.loads(sys.argv[3])
if request.get("method") != "tools/call":
    sys.exit()
name = request["params"]["name"]
result = response.get("result", {})
schema = tools.get(name, {}).get("outputSchema")
if not schema or result.get("isError"):
    sys.exit()
if "structuredContent" not in result:
    print(f"{name}: declares an outputSchema but returned no structuredContent")
    sys.exit()
validator = validators.validator_for(schema)(schema)
for error in validator.iter_errors(result["structuredContent"]):
    print(f"{name}: {error.json_path}: {error.message}")
PY
}

# Call a tool by name with a JSON arguments object.
call() {
  req "$(python3 -c 'import json, sys
print(json.dumps({"jsonrpc": "2.0", "id": 100, "method": "tools/call",
                  "params": {"name": sys.argv[1], "arguments": json.loads(sys.argv[2])}}))' "$1" "$2")"
}

notify() {
  printf '%s\n' "$1" >&"${SERVER[1]}"
}

# Extract a field from a JSON-RPC response.
# Usage: pluck "$RESP" .result.structuredContent.sessionId
pluck() {
  printf '%s' "$1" | python3 -c "
import json, sys
path = sys.argv[1].split('.')
data = json.load(sys.stdin)
for p in path[1:]:
    data = data[p] if not p.isdigit() else data[int(p)]
print(data)
" "$2"
}

PASS=0
FAIL=0
check() {
  if [[ $2 == *"$3"* ]]; then
    echo "[PASS] $1"
    PASS=$((PASS + 1))
  else
    echo "[FAIL] $1"
    echo "       expected substring: $3"
    echo "       got: $(printf '%s' "$2" | head -c 280)"
    FAIL=$((FAIL + 1))
  fi
}

# ---- protocol handshake --------------------------------------------------

INIT=$(req '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}')
check "initialize" "$INIT" '"browser-session-mcp"'

notify '{"jsonrpc":"2.0","method":"notifications/initialized"}'

LIST=$(req '{"jsonrpc":"2.0","id":2,"method":"tools/list"}')
check "tools/list has open_browser_session" "$LIST" '"open_browser_session"'
check "tools/list has navigate" "$LIST" '"navigate"'
check "tools/list has take_snapshot" "$LIST" '"take_snapshot"'
check "tools/list has save_browser_state" "$LIST" '"save_browser_state"'
printf '%s' "$LIST" | python3 -c 'import json, sys
json.dump(json.load(sys.stdin)["result"]["tools"], open(sys.argv[1], "w"))' "$TMP/tools.json"

# ---- session lifecycle ---------------------------------------------------

OPEN=$(req '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"open_browser_session","arguments":{}}}')
check "open_browser_session returns sessionId" "$OPEN" '"sessionId"'
SID=$(pluck "$OPEN" .result.structuredContent.sessionId)
echo "       session: $SID"

# ---- navigate + snapshot -------------------------------------------------

NAV_REQ=$(python3 -c '
import json,sys
print(json.dumps({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{
  "name":"navigate","arguments":{
    "sessionId": sys.argv[1],
    "url":"data:text/html,<title>hi</title><h1>hello%20smoke</h1>"
  }}}))' "$SID")
NAV=$(req "$NAV_REQ")
check "navigate succeeds" "$NAV" 'Navigated to'

SNAP_REQ=$(python3 -c '
import json,sys
print(json.dumps({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{
  "name":"take_snapshot","arguments":{"sessionId":sys.argv[1]}}}))' "$SID")
SNAP=$(req "$SNAP_REQ")
check "snapshot contains heading text" "$SNAP" 'hello smoke'

# ---- evaluate (both forms) -----------------------------------------------

EVAL_REQ=$(python3 -c '
import json,sys
print(json.dumps({"jsonrpc":"2.0","id":6,"method":"tools/call","params":{
  "name":"evaluate","arguments":{"sessionId":sys.argv[1],"expression":"1 + 1"}}}))' "$SID")
EVAL=$(req "$EVAL_REQ")
check "evaluate bare expression -> 2" "$EVAL" '"result":2'

EVAL2_REQ=$(python3 -c '
import json,sys
print(json.dumps({"jsonrpc":"2.0","id":7,"method":"tools/call","params":{
  "name":"evaluate","arguments":{
    "sessionId":sys.argv[1],
    "expression":"const t = document.title; return t;"
  }}}))' "$SID")
EVAL2=$(req "$EVAL2_REQ")
check "evaluate with explicit return" "$EVAL2" '"hi"'

# Regression: document.returnValue should NOT trigger the "looks-like-return"
# wrap and instead be evaluated as an expression. The page hasn't set that
# property, so the result is undefined -> JSON null. The check is that the
# call succeeds and returns null (not a syntax error from wrapping).
EVAL3_REQ=$(python3 -c '
import json,sys
print(json.dumps({"jsonrpc":"2.0","id":8,"method":"tools/call","params":{
  "name":"evaluate","arguments":{
    "sessionId":sys.argv[1],
    "expression":"document.foo_return_bar === undefined"
  }}}))' "$SID")
EVAL3=$(req "$EVAL3_REQ")
check "evaluate: word-bounded 'return' check" "$EVAL3" '"result":true'

# ---- session listing -----------------------------------------------------

SESS=$(req '{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"list_browser_sessions"}}')
check "list_browser_sessions includes our id" "$SESS" "$SID"

# ---- saved-state round-trip ----------------------------------------------

SAVE_REQ=$(python3 -c '
import json,sys
print(json.dumps({"jsonrpc":"2.0","id":10,"method":"tools/call","params":{
  "name":"save_browser_state","arguments":{
    "sessionId":sys.argv[1],"name":"smoke_test"}}}))' "$SID")
SAVE=$(req "$SAVE_REQ")
check "save_browser_state succeeds" "$SAVE" 'Saved'

STATES=$(req '{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"list_browser_states"}}')
check "list_browser_states sees smoke_test" "$STATES" 'smoke_test'

LOAD_REQ=$(python3 -c '
import json,sys
print(json.dumps({"jsonrpc":"2.0","id":12,"method":"tools/call","params":{
  "name":"load_browser_state","arguments":{
    "sessionId":sys.argv[1],"name":"smoke_test"}}}))' "$SID")
LOAD=$(req "$LOAD_REQ")
check "load_browser_state succeeds" "$LOAD" 'Loaded'

DEL=$(req '{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"delete_browser_state","arguments":{"name":"smoke_test"}}}')
check "delete_browser_state succeeds" "$DEL" 'Deleted'

# Disk artifact left over?
if [[ -e "$STATE_DIR/states/smoke_test.json" ]]; then
  echo "[FAIL] delete_browser_state left smoke_test.json on disk"
  FAIL=$((FAIL + 1))
else
  echo "[PASS] delete_browser_state removed smoke_test.json"
  PASS=$((PASS + 1))
fi

# ---- tabs ----------------------------------------------------------------

NEW_REQ=$(python3 -c '
import json,sys
print(json.dumps({"jsonrpc":"2.0","id":14,"method":"tools/call","params":{
  "name":"new_page","arguments":{
    "sessionId":sys.argv[1],
    "url":"data:text/html,<title>tab2</title>"
  }}}))' "$SID")
NEW=$(req "$NEW_REQ")
check "new_page opens a tab" "$NEW" 'Opened tab'

LIST_PAGES_REQ=$(python3 -c '
import json,sys
print(json.dumps({"jsonrpc":"2.0","id":15,"method":"tools/call","params":{
  "name":"list_pages","arguments":{"sessionId":sys.argv[1]}}}))' "$SID")
LIST_PAGES=$(req "$LIST_PAGES_REQ")
check "list_pages shows both tabs" "$LIST_PAGES" 'tab2'

# ---- jev: selectors (against the stub API above) ---------------------------

JEV_URL="data:text/html,<title>jev</title><button id=jev-a>Cancel</button><button id=jev-b>Log%20in</button><input id=jev-in placeholder=Email>"
check "jev: navigate to test page" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$JEV_URL")")" 'Navigated to'

# A page handler proves the trusted click really landed on the picked button.
check "jev: wire a click handler" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { document.getElementById(%s).addEventListener(%s, () => { document.title = %s }); return 1 })()"}' "$SID" "'jev-b'" "'click'" "'clicked-jev'")")" '"result":1'

JEV_CLICK=$(call click "$(printf '{"sessionId":"%s","selector":"jev: the Log in button"}' "$SID")")
check "jev: click resolves via the stub" "$JEV_CLICK" 'confidence 0.91'
check "jev: click names the picked element" "$JEV_CLICK" '#jev-b'
check "jev: click really clicked it" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.title"}' "$SID")")" 'clicked-jev'
check "jev: leaves no trace the page can see" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"[document.querySelectorAll(%s).length, typeof globalThis.__bsPicks].join()"}' "$SID" "'[data-jev-id], [data-bs-typed]'")")" '"0,undefined"'

check "jev: type picks the email input" "$(call type "$(printf '{"sessionId":"%s","selector":"jev: the Email field","text":"hi@x.io"}' "$SID")")" 'Typed 7 chars into input #jev-in'
check "jev: type typed into the picked input" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.getElementById(%s).value"}' "$SID" "'jev-in'")")" 'hi@x.io'
check "jev: press_key repeats on the picked field" "$(call press_key "$(printf '{"sessionId":"%s","selector":"jev: the Email field","key":"x","repeat":3}' "$SID")")" 'Pressed x on'
check "jev: the repeated key went into it" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.getElementById(%s).value"}' "$SID" "'jev-in'")")" 'hi@x.ioxxx'

check "jev: unknown id fails closed" "$(call click "$(printf '{"sessionId":"%s","selector":"jev: bogus target"}' "$SID")")" 'not one of the offered'
check "jev: low confidence fails closed" "$(call click "$(printf '{"sessionId":"%s","selector":"jev: unsure target"}' "$SID")")" 'below the 0.50 floor'

# Auto-fallback: with TYPESAFE_API_KEY set, a selector that matches nothing
# as CSS is retried as a plain-language goal. Short timeout keeps the CSS
# wait quick.
check "auto: reset title" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.title = 1"}' "$SID")")" '"result":1'
AUTO_CLICK=$(call click "$(printf '{"sessionId":"%s","selector":"the Log in button","timeout":250}' "$SID")")
check "auto: plain-language selector resolves via jev" "$AUTO_CLICK" 'jev fallback for'
check "auto: names the picked element" "$AUTO_CLICK" '#jev-b'
check "auto: click really clicked it" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.title"}' "$SID")")" 'clicked-jev'
check "auto: type falls back too" "$(call type "$(printf '{"sessionId":"%s","selector":"the Email field","text":"auto@x.io","timeout":250}' "$SID")")" 'Typed 9 chars into input #jev-in'
check "auto: fail-closed when jev is unsure" "$(call click "$(printf '{"sessionId":"%s","selector":"the unsure control","timeout":250}' "$SID")")" 'below the 0.85 floor'

# ---- act: the goal loop (against the stub API above) ------------------------
# One page, three goals: type+submit with `values`, set a <select> via a
# second-stage option Choice, and a stuck goal that must stop without acting.
ACT_URL="data:text/html,<title>act</title><button id=act-btn>Do%20it</button><input id=act-name placeholder=Your%20name><select id=color-sel><option>Red</option><option selected>Green</option><option>Blue</option></select>"
check "act: navigate to the loop page" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$ACT_URL")")" 'Navigated to'
check "act: wire page handlers" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { document.getElementById(%s).addEventListener(%s, () => { document.title = %s; window.__name = document.getElementById(%s).value }); document.getElementById(%s).addEventListener(%s, () => { document.title = %s }); return 1 })()"}' "$SID" "'act-btn'" "'click'" "'act-done'" "'act-name'" "'color-sel'" "'change'" "'act-done2'")")" '"result":1'

ACT_OUT=$(call act "$(printf '{"sessionId":"%s","goal":"type the name and submit","values":{"name":"Ada"}}' "$SID")")
check "act: completes with values in two steps" "$ACT_OUT" 'Completed the goal in 2 steps'
check "act: typed the provided value into the field" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"window.__name"}' "$SID")")" '"Ada"'
check "act: the button really fired" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.title"}' "$SID")")" 'act-done'

check "act: reset title between goals" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.title = %s"}' "$SID" "'reset'")")" 'reset'
check "act: sets a select option via a second choice" "$(call act "$(printf '{"sessionId":"%s","goal":"choose the blue color"}' "$SID")")" 'Completed the goal in 1 step'
check "act: the select really changed" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.title"}' "$SID")")" 'act-done2'
check "act: reset title before the stuck goal" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.title = %s"}' "$SID" "'reset'")")" 'reset'

check "act: a stuck goal stops without acting" "$(call act "$(printf '{"sessionId":"%s","goal":"do an impossible thing"}' "$SID")")" 'Stuck after 0 steps'

# A click that navigates: the loop must survive the document teardown
# between step 1's click and step 2's extraction (settle pause + retries).
# Chrome blocks top-level data: navigation, so the link's real target is a
# blob: URL (those may navigate top frames) wired up from JS first.
NAV_URL="data:text/html,<title>page-one</title><a id=next-link href=%23>Next%20page</a>"
check "act: navigate to the link page" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$NAV_URL")")" 'Navigated to'
check "act: wire a real navigation target" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { document.getElementById(%s).href = URL.createObjectURL(new Blob([%s], {type: %s})); return 1 })()"}' "$SID" "'next-link'" "'<title>page-two</title><button>Done</button>'" "'text/html'")")" '"result":1'
ACT_NAV=$(call act "$(printf '{"sessionId":"%s","goal":"open the next page"}' "$SID")")
check "act: survives a navigational click" "$ACT_NAV" 'Completed the goal in 1 step'
check "act: really landed on page two" "$ACT_NAV" 'page-two'

# The back pseudo-action: returning to page-one completes the back goal.
ACT_BACK=$(call act "$(printf '{"sessionId":"%s","goal":"go back to the previous page"}' "$SID")")
check "act: goes back a page" "$ACT_BACK" 'Completed the goal in 1 step'
check "act: back really returned" "$ACT_BACK" 'page-one'

# A sign-in wall stops the loop with needs_login + the takeover hint.
LOGIN_URL="data:text/html,<title>sign-in%20wall</title><button id=lg>Sign%20in</button>"
check "act: navigate to the login wall" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$LOGIN_URL")")" 'Navigated to'
ACT_LOGIN=$(call act "$(printf '{"sessionId":"%s","goal":"open my account"}' "$SID")")
check "act: needs_login on a sign-in wall" "$ACT_LOGIN" 'sign-in wall'
check "act: needs_login points at takeover" "$ACT_LOGIN" 'request_human_takeover'

# An error page stops the loop with blocked.
ERR_URL="data:text/html,<title>error%20page</title><p>Something%20failed</p>"
check "act: navigate to the error page" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$ERR_URL")")" 'Navigated to'
check "act: blocked on an error page" "$(call act "$(printf '{"sessionId":"%s","goal":"do the thing"}' "$SID")")" 'error message'

# An element-free page: goal-met can still fire; otherwise it bails.
EMPTY_URL="data:text/html,<title>empty-page</title><p>Nothing%20here</p>"
check "act: navigate to the empty page" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$EMPTY_URL")")" 'Navigated to'
check "act: goal-met without elements" "$(call act "$(printf '{"sessionId":"%s","goal":"confirm we are on the empty page"}' "$SID")")" 'Goal was already met'
check "act: waits, then stops when there is nothing to act on" "$(call act "$(printf '{"sessionId":"%s","goal":"click the thing"}' "$SID")")" 'Stuck after 0 steps'

# Repeated no-effect clicks end in no_progress.
DEAD_URL="data:text/html,<title>dead-page</title><button id=dead-btn>Poke</button>"
check "act: navigate to the dead page" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$DEAD_URL")")" 'Navigated to'
ACT_DEAD=$(call act "$(printf '{"sessionId":"%s","goal":"poke the dead thing"}' "$SID")")
check "act: no_progress after dead clicks" "$ACT_DEAD" 'no visible effect'
check "act: no_progress status is reported" "$ACT_DEAD" 'no_progress'

# Low confidence hands the decision back instead of erroring.
check "act: navigate back to the loop page" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$ACT_URL")")" 'Navigated to'
ACT_UNSURE=$(call act "$(printf '{"sessionId":"%s","goal":"do the unsure thing"}' "$SID")")
check "act: uncertain on a low-confidence step" "$ACT_UNSURE" '"status":"uncertain"'
check "act: uncertain lists candidates" "$ACT_UNSURE" '"candidates"'

# A bot check stops with needs_human.
BOT_URL="data:text/html,<title>bot%20check</title><button>Verify</button>"
check "act: navigate to the bot check" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$BOT_URL")")" 'Navigated to'
check "act: needs_human on a bot check" "$(call act "$(printf '{"sessionId":"%s","goal":"open my account"}' "$SID")")" '"status":"needs_human"'

# confirmIrreversible holds back a click that can't be undone.
BUY_URL="data:text/html,<title>checkout</title><button id=buy>Do%20it</button>"
check "act: navigate to checkout" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$BUY_URL")")" 'Navigated to'
check "act: wire the buy button" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { document.getElementById(%s).addEventListener(%s, () => { document.title = %s }); return 1 })()"}' "$SID" "'buy'" "'click'" "'bought'")")" '"result":1'
ACT_BUY=$(call act "$(printf '{"sessionId":"%s","goal":"type the name and submit","confirmIrreversible":true}' "$SID")")
check "act: needs_confirmation before an irreversible click" "$ACT_BUY" '"status":"needs_confirmation"'
check "act: names the pending click" "$ACT_BUY" '"pending"'
check "act: nothing was bought" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.title"}' "$SID")")" 'checkout'

# A confirm() dialog is accepted and reported instead of hanging the loop.
DIALOG_URL="data:text/html,<title>dialog</title><button id=dlg>Do%20it</button>"
check "act: navigate to the dialog page" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$DIALOG_URL")")" 'Navigated to'
check "act: wire a confirm dialog" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { document.getElementById(%s).addEventListener(%s, () => { document.title = confirm(%s) ? %s : %s }); return 1 })()"}' "$SID" "'dlg'" "'click'" "'Sure?'" "'act-done'" "'refused'")")" '"result":1'
ACT_DLG=$(call act "$(printf '{"sessionId":"%s","goal":"type the name and submit"}' "$SID")")
check "act: accepts a confirm dialog" "$ACT_DLG" 'Completed the goal in 1 step'
check "act: reports the dialog" "$ACT_DLG" 'sure?'

# A page with more elements than fit one Jev question: 600 buttons, the
# target last. They are narrowed in even groups first, so it is still found.
BIG_URL="data:text/html,<title>big</title><div id=big></div>"
check "jev: navigate to the big page" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$BIG_URL")")" 'Navigated to'
check "jev: build 600 buttons" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { const b = document.getElementById(%s); for (let i = 0; i < 599; i++) b.insertAdjacentHTML(%s, %s + i + %s); b.insertAdjacentHTML(%s, %s); document.getElementById(%s).addEventListener(%s, () => { document.title = %s }); return 1 })()"}' "$SID" "'big'" "'beforeend'" "'<button>Item '" "'</button>'" "'beforeend'" "'<button id=last>Log in</button>'" "'last'" "'click'" "'big-clicked'")")" '"result":1'
check "jev: finds the target past the first group" "$(call click "$(printf '{"sessionId":"%s","selector":"jev: the Log in button"}' "$SID")")" '600 offered'
check "jev: clicked the last button" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.title"}' "$SID")")" 'big-clicked'
check "jev: nothing matching is an error, not a guess" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.getElementById(%s).remove()"}' "$SID" "'last'")")" 'result'
check "jev: reports that nothing matched" "$(call click "$(printf '{"sessionId":"%s","selector":"jev: the Log in button"}' "$SID")")" 'found nothing matching'

# Hover, right-click and drag, each on its own page so the stub's default
# pick (the first element) is the one to act on.
HOVER_URL="data:text/html,<title>hover</title><button id=hv>Card</button>"
check "act: navigate to the hover page" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$HOVER_URL")")" 'Navigated to'
check "act: wire a hover handler" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { document.getElementById(%s).addEventListener(%s, () => { document.title = %s }); return 1 })()"}' "$SID" "'hv'" "'mouseover'" "'act-done'")")" '"result":1'
check "act: hovers when the goal calls for it" "$(call act "$(printf '{"sessionId":"%s","goal":"hover over the card"}' "$SID")")" '"action":"hover"'

RC_URL="data:text/html,<title>menu</title><button id=rc>Box</button>"
check "act: navigate to the context menu page" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$RC_URL")")" 'Navigated to'
check "act: wire a context menu handler" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { document.getElementById(%s).addEventListener(%s, (e) => { e.preventDefault(); document.title = %s }); return 1 })()"}' "$SID" "'rc'" "'contextmenu'" "'act-done'")")" '"result":1'
check "act: right-clicks when the goal calls for it" "$(call act "$(printf '{"sessionId":"%s","goal":"right-click the box"}' "$SID")")" '"action":"right_click"'

DRAG_URL="data:text/html,<title>drag</title><div id=src draggable=true>Box%20A</div><p>gap</p><div id=dst tabindex=0 style=height:60px>Drop%20zone</div>"
check "act: navigate to the drag page" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$DRAG_URL")")" 'Navigated to'
check "act: wire an HTML5 drop zone" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { const d = document.getElementById(%s); d.addEventListener(%s, (e) => e.preventDefault()); d.addEventListener(%s, (e) => { e.preventDefault(); document.title = %s }); document.getElementById(%s).addEventListener(%s, (e) => e.dataTransfer.setData(%s, %s)); return 1 })()"}' "$SID" "'dst'" "'dragover'" "'drop'" "'act-done'" "'src'" "'dragstart'" "'text/plain'" "'a'")")" '"result":1'
ACT_DRAG=$(call act "$(printf '{"sessionId":"%s","goal":"drag box A onto the drop zone"}' "$SID")")
check "act: drags onto the chosen target" "$ACT_DRAG" '"action":"drag"'
check "act: the HTML5 drop fired" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.title"}' "$SID")")" 'act-done'

# act presses any key, here Tab to move focus; press_key takes combinations.
TAB_URL="data:text/html,<title>tab</title><input id=a autofocus><input id=b>"
check "act: navigate to the tab page" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$TAB_URL")")" 'Navigated to'
check "act: wire a focus handler" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { document.getElementById(%s).focus(); document.getElementById(%s).addEventListener(%s, () => { document.title = %s }); return 1 })()"}' "$SID" "'a'" "'b'" "'focus'" "'act-done'")")" '"result":1'
check "act: presses Tab when the goal calls for it" "$(call act "$(printf '{"sessionId":"%s","goal":"press tab to move to the next field"}' "$SID")")" '"target":"Tab"'
check "press_key: Shift+Tab moves focus back" "$(call press_key "$(printf '{"sessionId":"%s","key":"Shift+Tab"}' "$SID")")" 'Pressed Shift+Tab'
check "press_key: focus really moved back" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.activeElement.id"}' "$SID")")" '"a"'

# Typing text with no key on a US keyboard, and picking inside a shadow root.
SHADOW_URL="data:text/html,<title>shadow</title><button>Cancel</button><div id=host></div>"
check "type: navigate to the shadow page" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$SHADOW_URL")")" 'Navigated to'
check "type: build a shadow input" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { document.getElementById(%s).attachShadow({mode: %s}).innerHTML = %s; return 1 })()"}' "$SID" "'host'" "'open'" "'<input id=deep placeholder=Email>'")")" '"result":1'
check "type: jev finds a field in a shadow root" "$(call type "$(printf '{"sessionId":"%s","selector":"jev: the Email field","text":"Gödel ✓"}' "$SID")")" 'Typed 7 chars'
check "type: non-ASCII text went in" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.getElementById(%s).shadowRoot.getElementById(%s).value"}' "$SID" "'host'" "'deep'")")" 'Gödel ✓'

# ---- ask: questions about the page (against the stub API above) ------------
ASK_URL="data:text/html,<title>basket</title><p>Your%20cart%20holds%20a%20smoke%20detector</p>"
check "ask: navigate to the cart page" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$ASK_URL")")" 'Navigated to'
check "ask: a yes/no question" "$(call ask "$(printf '{"sessionId":"%s","question":"Is there an item in the cart?"}' "$SID")")" '"answer":"yes"'
ASK_PICK=$(call ask "$(printf '{"sessionId":"%s","question":"Which page is this?","options":["product page","cart","checkout"]}' "$SID")")
check "ask: picks the option that fits" "$ASK_PICK" '"answer":"cart"'
check "ask: lists each option's probability" "$ASK_PICK" '"probabilities"'
check "ask: rejects a single option" "$(call ask "$(printf '{"sessionId":"%s","question":"Which?","options":["only"]}' "$SID")")" '2 to 255 entries'

# ---- read: only the relevant passages (against the stub API above) ---------
READ_URL="data:text/html,<title>long</title><main id=m></main>"
check "read: navigate to a long page" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$READ_URL")")" 'Navigated to'
check "read: fill it with 40 sections" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { const m = document.getElementById(%s); for (let i = 0; i < 40; i++) m.insertAdjacentHTML(%s, %s + i + %s + (i === 27 ? %s : %s).repeat(12) + %s); return document.body.innerText.length })()"}' "$SID" "'m'" "'beforeend'" "'<h2>Section '" "'</h2><p>'" "'The smoke detector chirps when its battery is low. '" "'Nothing much happens in this part of the page. '" "'</p>'")")" '"result":'
READ_OUT=$(call read "$(printf '{"sessionId":"%s","question":"Why does the alarm chirp?"}' "$SID")")
check "read: keeps the relevant section" "$READ_OUT" 'smoke detector chirps'
check "read: under its heading" "$READ_OUT" '## Section 27'
check "read: drops the rest" "$READ_OUT" '"kept":1'
check "read: a short page comes back whole" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "data:text/html,<p>Tiny%20page</p>")")" 'Navigated to'
check "read: whole, without Jev" "$(call read "$(printf '{"sessionId":"%s","question":"anything"}' "$SID")")" '"filtered":false'

# ---- what actions report, waits, screenshots, names, devices, shadow DOM --
check "errors: a refused connection says what to do" "$(call navigate "$(printf '{"sessionId":"%s","url":"http://127.0.0.1:59999/"}' "$SID")")" "isn't running"
check "errors: a URL with no scheme is refused" "$(call navigate "$(printf '{"sessionId":"%s","url":"example.com"}' "$SID")")" 'pass https://example.com'
COVER_URL="data:text/html,<title>cover</title><button id=under>Under</button><input id=f><div id=veil style='position:fixed;inset:0;background:rgba(0,0,0,.3)'>Join%20our%20newsletter</div>"
check "report: navigate to a covered button" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "$COVER_URL")")" 'Navigated to'
check "report: wire the button" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { document.getElementById(%s).addEventListener(%s, () => { document.title = %s }); return 1 })()"}' "$SID" "'under'" "'click'" "'clicked'")")" '"result":1'
check "report: a covered click fails, naming the cover" "$(call click "$(printf '{"sessionId":"%s","selector":"#under"}' "$SID")")" 'is covered by div#veil'
check "report: the covered button wasn't clicked" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.title"}' "$SID")")" '"cover"'
check "report: remove the cover" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(document.getElementById(%s).remove(), 1)"}' "$SID" "'veil'")")" '"result":1'
REPORT=$(call click "$(printf '{"sessionId":"%s","selector":"#under"}' "$SID")")
check "report: click says where the page is" "$REPORT" '"navigated":false'
check "report: click names the focused element" "$REPORT" '"focused":"button#under'
check "report: the click landed" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.title"}' "$SID")")" '"clicked"'
check "report: a click off the screen fails" "$(call click "$(printf '{"sessionId":"%s","x":5000,"y":10}' "$SID")")" 'outside the screen'
check "report: press_key names where focus went" "$(call press_key "$(printf '{"sessionId":"%s","key":"Tab"}' "$SID")")" '"focused":"input#f"'
check "errors: an object selector is refused" "$(call click "$(printf '{"sessionId":"%s","selector":{"css":"#under"}}' "$SID")")" 'must be a CSS selector string'
check "errors: XPath is refused" "$(call click "$(printf '{"sessionId":"%s","selector":"//button"}' "$SID")")" 'looks like XPath'
check "errors: invalid CSS fails at once" "$(call wait_for "$(printf '{"sessionId":"%s","selector":"button[name=a b]"}' "$SID")")" "isn't valid CSS"
# shellcheck disable=SC2016 # the backticks are literal text in the message
check "errors: a missed wait names the part that matches" "$(call wait_for "$(printf '{"sessionId":"%s","selector":"#under .gone","timeout":300}' "$SID")")" '`#under` matches 1 element'
check "errors: a missed wait names a similar id" "$(call wait_for "$(printf '{"sessionId":"%s","selector":"#unde","timeout":300}' "$SID")")" 'similar on the page: #under'
check "errors: a missed text wait notes other capitals" "$(call wait_for "$(printf '{"sessionId":"%s","text":"under","timeout":300}' "$SID")")" 'other capitals'
check "wait_for: a plain pause" "$(call wait_for "$(printf '{"sessionId":"%s","ms":50}' "$SID")")" 'Waited 50ms'
check "wait_for: until an expression is truthy" "$(call wait_for "$(printf '{"sessionId":"%s","expression":"document.title.length"}' "$SID")")" 'became 7'
check "wait_for: an expression that stays false times out" "$(call wait_for "$(printf '{"sessionId":"%s","expression":"window.never","timeout":300}' "$SID")")" 'to be truthy'
SHOT=$(call take_screenshot "$(printf '{"sessionId":"%s","save":true,"selector":"#under","scale":0.5}' "$SID")")
check "screenshot: saved to a file" "$SHOT" 'Saved'
SHOT_PATH=$(printf '%s' "$SHOT" | grep -o '/[^"]*\.png' | head -1)
check "screenshot: the file is a PNG" "$(head -c 8 "$SHOT_PATH" 2>/dev/null | od -An -c | tr -d ' \n')" 'PNG'

# A named session is reused while open, and keeps its login after closing.
STATE_ORIGIN="http://127.0.0.1:$JEV_PORT/"
NAMED=$(call open_browser_session '{"name":"smoke-named"}')
NID=$(pluck "$NAMED" .result.structuredContent.sessionId)
check "names: opens a named session" "$NAMED" 'as \"smoke-named\"'
check "names: opening the name again reuses it" "$(call open_browser_session '{"name":"smoke-named"}')" "Reusing session $NID"
check "names: visit a site" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$NID" "$STATE_ORIGIN")")" 'Navigated to'
check "names: log in (set a cookie)" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(document.cookie = %s, 1)"}' "$NID" "'smoke_login=yes; max-age=3600'")")" '"result":1'
check "names: close saves the login" "$(call close_browser_session "$(printf '{"sessionId":"%s"}' "$NID")")" 'Closed'
NAMED2=$(call open_browser_session '{"name":"smoke-named"}')
NID2=$(pluck "$NAMED2" .result.structuredContent.sessionId)
check "names: reopening restores the login" "$NAMED2" 'with the login saved as'
check "names: back on the site" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$NID2" "$STATE_ORIGIN")")" 'Navigated to'
check "names: still logged in" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.cookie"}' "$NID2")")" 'smoke_login=yes'
check "names: close the reopened session" "$(call close_browser_session "$(printf '{"sessionId":"%s"}' "$NID2")")" 'Closed'
check "names: forget the saved login" "$(call delete_browser_state '{"name":"smoke-named"}')" 'smoke-named'

# A device: its own User-Agent and pixel ratio.
DEV=$(call open_browser_session '{"userAgent":"SmokeAgent/1.0 (iPhone)","viewport":{"width":400,"height":700,"deviceScaleFactor":2}}')
DID=$(pluck "$DEV" .result.structuredContent.sessionId)
check "device: navigate" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$DID" "data:text/html,<p>device</p>")")" 'Navigated to'
check "device: the page sees the User-Agent and pixel ratio" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"navigator.userAgent + %s + devicePixelRatio"}' "$DID" "'|'")")" 'SmokeAgent/1.0 (iPhone)|2'
check "device: close" "$(call close_browser_session "$(printf '{"sessionId":"%s"}' "$DID")")" 'Closed'

# A web component's button holds only a <slot>; Jev reads its slotted text.
check "shadow: navigate" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$SID" "data:text/html,<title>shadow</title><button>Cancel</button>")")" 'Navigated to'
check "shadow: add a slotted button" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { customElements.define(%s, class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: %s }).innerHTML = %s; this.shadowRoot.querySelector(%s).addEventListener(%s, () => { document.title = %s }); } }); document.body.insertAdjacentHTML(%s, %s); return 1 })()"}' "$SID" "'x-btn'" "'open'" "'<button><slot></slot></button>'" "'button'" "'click'" "'shadow-clicked'" "'beforeend'" "'<x-btn>Log in</x-btn>'")")" '"result":1'
check "shadow: jev finds the slotted button" "$(call click "$(printf '{"sessionId":"%s","selector":"jev: the Log in button"}' "$SID")")" 'Clicked'
check "shadow: the slotted button was clicked" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.title"}' "$SID")")" '"shadow-clicked"'

# ---- touch: a mobile session is a touch phone ----------------------------
MOBILE=$(call open_browser_session '{"useMobileUA":true,"viewport":{"width":390,"height":844}}')
MSID=$(pluck "$MOBILE" .result.structuredContent.sessionId)
TOUCH_URL="data:text/html,<title>touch</title><meta name=viewport content='width=device-width'><button id=t style='width:200px;height:120px'>Box</button>"
check "touch: navigate the mobile session" "$(call navigate "$(printf '{"sessionId":"%s","url":"%s"}' "$MSID" "$TOUCH_URL")")" 'Navigated to'
check "touch: the page sees a touch screen" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"[navigator.maxTouchPoints, %s in window, matchMedia(%s).matches].join()"}' "$MSID" "'ontouchstart'" "'(pointer: coarse)'")")" '"5,true,true"'
check "touch: wire touch handlers" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { const b = document.getElementById(%s); let x0 = 0; b.addEventListener(%s, (e) => { x0 = e.touches[0].clientX; document.title = %s }); document.addEventListener(%s, (e) => { const dx = e.changedTouches[0].clientX - x0; if (dx < -100) document.title = %s }); return 1 })()"}' "$MSID" "'t'" "'touchstart'" "'tapped'" "'touchend'" "'swiped-left'")")" '"result":1'
check "tap: taps with touch events" "$(call tap "$(printf '{"sessionId":"%s","selector":"#t"}' "$MSID")")" 'Tapped #t'
check "tap: the page saw a touch" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.title"}' "$MSID")")" 'tapped'
check "swipe: swipes left from the element" "$(call swipe "$(printf '{"sessionId":"%s","selector":"#t","direction":"left","distance":150}' "$MSID")")" 'Swiped from #t'
check "swipe: the page saw a left swipe" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.title"}' "$MSID")")" 'swiped-left'
check "act: wire an act-done touch handler" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { document.title = %s; document.getElementById(%s).addEventListener(%s, () => { document.title = %s }); return 1 })()"}' "$MSID" "'touch'" "'t'" "'touchend'" "'act-done'")")" '"result":1'
check "act: taps instead of clicking on a mobile session" "$(call act "$(printf '{"sessionId":"%s","goal":"open the box"}' "$MSID")")" '"action":"tap"'
check "act: reset for the swipe goal" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"document.title = %s"}' "$MSID" "'touch'")")" 'touch'
check "act: swipes when the goal calls for it" "$(call act "$(printf '{"sessionId":"%s","goal":"swipe the box away"}' "$MSID")")" '"action":"swipe_left"'
# A sideways swipe goes across the carousel in view, here below the middle
# of the screen, where a swipe across the middle would miss it.
check "act: add a carousel low on the screen" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"(() => { document.title = %s; document.body.insertAdjacentHTML(%s, %s); document.getElementById(%s).addEventListener(%s, () => { window.carHit = %s }); return 1 })()"}' "$MSID" "'touch'" "'beforeend'" "'<div id=car style=\\\"position:fixed;left:0;right:0;bottom:20px;height:120px;overflow-x:auto\\\"><div style=\\\"width:2000px;height:100px\\\"></div></div>'" "'car'" "'touchstart'" "'yes'")")" '"result":1'
check "act: swipes" "$(call act "$(printf '{"sessionId":"%s","goal":"swipe the box away","maxSteps":1}' "$MSID")")" '"action":"swipe_left"'
check "act: the swipe went across the carousel" "$(call evaluate "$(printf '{"sessionId":"%s","expression":"String(window.carHit)"}' "$MSID")")" '"yes"'
check "touch: close the mobile session" "$(call close_browser_session "$(printf '{"sessionId":"%s"}' "$MSID")")" 'Closed'

# ---- close ---------------------------------------------------------------

# The remaining tools with an outputSchema, so check_output sees each result.
ARGS=$(printf '{"sessionId":"%s"}' "$SID")
check "switch_tab activates tab 0" "$(call switch_tab "$(printf '{"sessionId":"%s","tabIndex":0}' "$SID")")" 'Switched to tab #0'
check "configure_session reads the defaults" "$(call configure_session "$ARGS")" '"cpuThrottlingRate":1.0,"humanize":true,"initScripts":[],"network":null,"stealth":true'
check "configure_session turns stealth off" "$(call configure_session "$(printf '{"sessionId":"%s","stealth":false}' "$SID")")" '"stealth":false'
check "configure_session reads it back" "$(call configure_session "$ARGS")" '"stealth":false'
check "configure_session names a bad field" "$(call configure_session "$(printf '{"sessionId":"%s","stealth":true,"cpuThrottlingRate":0}' "$SID")")" 'cpuThrottlingRate must be'
check "a bad field changes nothing" "$(call configure_session "$ARGS")" '"stealth":false'
check "configure_session turns stealth on" "$(call configure_session "$(printf '{"sessionId":"%s","stealth":true}' "$SID")")" '"stealth":true'
check "configure_session turns humanize off" "$(call configure_session "$(printf '{"sessionId":"%s","humanize":false}' "$SID")")" '"humanize":false'
check "configure_session turns humanize back on" "$(call configure_session "$(printf '{"sessionId":"%s","humanize":true}' "$SID")")" '"humanize":true'
check "list_visits returns visits" "$(call list_visits "$ARGS")" '"visits"'
check "list_console_messages returns messages" "$(call list_console_messages "$ARGS")" '"messages"'
check "list_network_requests returns requests" "$(call list_network_requests "$ARGS")" '"requests"'
check "start_profiling starts" "$(call start_profiling "$ARGS")" 'CPU profiler running'
check "stop_profiling returns a summary" "$(call stop_profiling "$ARGS")" '"durationMs"'
TAKEOVER=$(call request_human_takeover "$ARGS")
check "request_human_takeover returns a link" "$TAKEOVER" '/takeover/'
TOKEN=$(pluck "$TAKEOVER" .result.structuredContent.token)
check "await_human_takeover times out with nobody there" "$(call await_human_takeover "$(printf '{"token":"%s","timeout":1}' "$TOKEN")")" '"completed":false'
EVAL_ONE=$(printf '{"sessionId":"%s","expression":"1"}' "$SID")
check "a link nobody opened holds nothing" "$(call evaluate "$EVAL_ONE")" '"result":1'
# Open the page as the daemon marks it (no daemon runs here).
mkdir -p "$STATE_DIR/takeover/connected"
: >"$STATE_DIR/takeover/connected/$TOKEN"
check "a person with the page open pauses the agent's calls" "$(call evaluate "$EVAL_ONE")" 'takeover page open'
check "closing waits while the page is open" "$(call close_browser_session "$ARGS")" 'takeover page open'
check "a snapshot still works meanwhile" "$(call take_snapshot "$ARGS")" 'hello smoke'
check "reading logs still works meanwhile" "$(call list_visits "$ARGS")" '"visits"'
rm -f "$STATE_DIR/takeover/connected/$TOKEN"
# Hand back as the takeover page's button does.
mkdir -p "$STATE_DIR/takeover/released"
: >"$STATE_DIR/takeover/released/$TOKEN"
check "await_human_takeover returns on the handback, watching" "$(call await_human_takeover "$(printf '{"token":"%s","timeout":1000}' "$TOKEN")")" '"watching":true'

CLOSE_REQ=$(python3 -c '
import json,sys
print(json.dumps({"jsonrpc":"2.0","id":16,"method":"tools/call","params":{
  "name":"close_browser_session","arguments":{"sessionId":sys.argv[1]}}}))' "$SID")
CLOSE=$(req "$CLOSE_REQ")
check "close_browser_session succeeds" "$CLOSE" 'Closed'

# The session's state file should be gone. Poll briefly rather than checking the
# instant close returns, in case a debounced flush (~1s, see src/state.rs) is
# still settling.
cleared=0
for _ in $(seq 1 20); do
  if [[ ! -f $STATE_DIR/sessions/$SID.json ]]; then
    cleared=1
    break
  fi
  sleep 0.25
done
if ((cleared)); then
  echo "[PASS] session state file removed on close"
  PASS=$((PASS + 1))
else
  echo "[FAIL] session state file still present after close"
  FAIL=$((FAIL + 1))
fi

if [[ -s $TMP/schema-failures ]]; then
  echo "[FAIL] results match their outputSchema:"
  sed 's/^/       /' "$TMP/schema-failures"
  FAIL=$((FAIL + 1))
else
  echo "[PASS] every tool result matches its outputSchema"
  PASS=$((PASS + 1))
fi

echo
echo "$PASS pass · $FAIL fail"
exit $((FAIL == 0 ? 0 : 1))
