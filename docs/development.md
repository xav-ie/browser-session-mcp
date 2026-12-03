# Development

_[← Back to README](../README.md) · [Docs index](README.md)_

- [Setup](#setup)
- [Checks](#checks)
- [Diagrams, logo and screenshots](#diagrams-logo-and-screenshots)
- [Releases](#releases)

## Setup

`nix develop` gives you cargo, rustc, clippy, node and pnpm for the takeover UI,
treefmt and knope. Point a dev build at any Chrome with its DevTools port open:

```sh
cargo build
BROWSER_URL=http://localhost:9222 ./target/debug/browser-session mcp
```

The takeover UI lives in [`frontend/`](../frontend); `pnpm dev` there runs it
against a live takeover daemon.

## Checks

Every push and pull request runs these; run them locally before you push:

| Check | Locally | Workflow |
|---|---|---|
| Build, clippy, formatting, NixOS VM test | `nix flake check` (formatting: `nix fmt`) | CI |
| Takeover UI types, lint, formatting | `pnpm check:astro`, `pnpm check:lint`, `pnpm check:format` in `frontend/` | CI |
| Guest extension policy | `node --test 'tests/extension/*.test.mjs'` | CI |
| Scenarios, with Jev's recorded answers | `CHROME_BIN=... MCP_BIN=$PWD/target/debug/browser-session node tests/scenarios/run.mjs` (see [Jev's answers in the scenarios](#jevs-answers-in-the-scenarios)) | CI, in the NixOS VM test |
| Workflows | `actionlint`, `zizmor .github` | Lint |
| Shell scripts | `shellcheck scripts/*.sh` | Lint |
| Agent docs' tool reference and guide up to date | `UPDATE_AGENT_DOC=1 cargo test agent_doc` writes `plugin/agents/tool-reference.md`, the agent doc's generated part, and `plugin/agents/navigator-guide.md` (the doc's prose and reference, which other copies of the agent doc splice); `cargo test` fails when they're stale | CI |
| Diagrams and logo up to date | `node scripts/diagrams.mjs` and `node scripts/logo.mjs`, then `git status` | Lint |
| Commit messages | summary up to 72 characters, body up to 6 lines | Lint |
| CodeQL (Rust, TypeScript, workflows) | | Security |

A push that only touches docs skips the build jobs.

Main has a ruleset: changes land through pull requests whose **CI passed** and
**Lint passed** checks succeed. Those two jobs stand for every other job in
their workflow, and count a job skipped by the docs-only filter as passing. It
also blocks force pushes and deleting main. Repository admins can bypass it,
which pushing straight to main and merging the release PR both need: the
release PR is opened with the workflow's own token, and GitHub doesn't run
workflows for pull requests opened that way.

### Jev's answers in the scenarios

The scenarios in [`tests/scenarios/run.mjs`](../tests/scenarios/run.mjs) that
use Jev replay answers recorded in `tests/scenarios/jev-answers.json`, so they
run without a TypeSafe key. Each answer is saved under a hash of the request
Jev was sent, so editing a page, a scenario or `src/jev.rs` needs nothing more
unless it changes what Jev is asked. When it does, the run fails, names each
scenario whose question has no recorded answer and prints the question. Record
the answers again with a key and commit the file:

```sh
TYPESAFE_API_KEY=... JEV_RECORD=1 CHROME_BIN=... MCP_BIN=$PWD/target/debug/browser-session \
  node tests/scenarios/run.mjs
```

A full recording keeps only the answers the run used, pruning those for
questions no longer asked; with `--only id,id` it adds to the rest.

## Diagrams, logo and screenshots

The diagrams in these docs are generated SVGs, light and dark, from
[`scripts/diagrams.mjs`](../scripts/diagrams.mjs) (boxes, arrows and labels as
data) and [`docs/diagrams/palette.json`](diagrams/palette.json) (the takeover
UI's purple and yellow). The script also writes each diagram's `<picture>` and
alt text into every `<!-- diagram:NAME -->` block in the docs. Edit those, run
it, and commit the SVGs and docs with them:

```sh
node scripts/diagrams.mjs
```

The logo, a turtle whose shell is a browser tab, comes from
[`scripts/logo.mjs`](../scripts/logo.mjs) in the same palette. It writes
[`docs/logo/logo.svg`](logo/logo.svg) and `docs/logo/logo-dark.svg` (light and dark, like the
diagrams), the takeover page's favicon and the repo's social preview,
`docs/logo/social-preview.svg`. GitHub takes the social preview as a PNG, uploaded
under Settings → General → Social preview; after changing the logo, render the
PNG again and upload it:

```sh
node scripts/logo.mjs
nix run nixpkgs#librsvg -- -o docs/logo/social-preview.png docs/logo/social-preview.svg
```

The README's screenshot of the takeover page is real:
[`scripts/screenshot.mjs`](../scripts/screenshot.mjs) starts a Chrome for the
agent's session, the takeover daemon and the MCP server, opens a session on a
local sign-in page ([`scripts/screenshot-page.html`](../scripts/screenshot-page.html),
shown as example.com), and screenshots the takeover link from a second Chrome.
Everything runs on ports the OS picks, so it never touches a stack you already
have running.

CI takes it: when a pull request changes the takeover UI, the `screenshot` job
retakes it with the flake's Chromium and, if the picture changed, commits it to
the branch. To preview it locally:

```sh
nix build
node scripts/screenshot.mjs              # or pass another URL to show
DARK=1 node scripts/screenshot.mjs       # the dark one, docs/images/takeover-dark.png
```

It needs Chrome (`CHROME` picks the binary, `google-chrome` by default).

## Releases

Releases use [knope](https://knope.tech) change files. When a change should show
up in the release notes, run `knope document-change` (in `nix develop`): it asks
for the kind of change (`major` breaks something, `minor` adds something,
`patch` fixes something) and a one-line summary, and writes a note to
`.changeset/`. Commit it with the change.

Every push to main then updates a "chore: prepare release" pull request, which
bumps the version in `Cargo.toml`, `Cargo.lock` and `package.nix` and moves the
notes into [`CHANGELOG.md`](../CHANGELOG.md). Merging it builds a tarball per
platform (static Linux binaries for x86_64 and aarch64, and one for Apple
silicon) and publishes them with a `SHA256SUMS` file as a GitHub
release. To choose the version yourself (such as 1.0.0), run the Prepare release
workflow by hand with a version.
