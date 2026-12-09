{
  description = "browser-session-mcp — per-caller isolated browser sessions over MCP against a shared persistent Chrome, with a human-takeover web UI";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-parts.url = "github:hercules-ci/flake-parts";
    crane.url = "github:ipetkov/crane";
    treefmt-nix.url = "github:numtide/treefmt-nix";
    treefmt-nix.inputs.nixpkgs.follows = "nixpkgs";
    # Provides a rust toolchain with the musl target added, whose self-contained
    # musl honours `+crt-static` — the only reliable way to get a fully static
    # (portable, non-Nix) release binary. Used only by `packages.release`.
    rust-overlay.url = "github:oxalica/rust-overlay";
    rust-overlay.inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs =
    inputs@{ flake-parts, ... }:
    flake-parts.lib.mkFlake { inherit inputs; } (
      { moduleWithSystem, ... }:
      {
        systems = [
          "x86_64-linux"
          "aarch64-linux"
          "aarch64-darwin"
          # Intel macOS: only to expose packages.x86_64-darwin.release for the
          # release tarball (CI's Nix checks don't target it).
          "x86_64-darwin"
        ];
        imports = [ inputs.treefmt-nix.flakeModule ];

        # NixOS module for the host-side stack (persistent Chrome + the listener /
        # reaper / takeover daemons), with `package` defaulted to this flake's
        # build for the consuming host's system.
        flake.nixosModules.browser-session = moduleWithSystem (
          perSystem@{ config }:
          { lib, ... }:
          {
            imports = [ ./nixos-module.nix ];
            services.browser-session.package = lib.mkDefault config.packages.browser-session-mcp;
          }
        );
        flake.nixosModules.default = inputs.self.nixosModules.browser-session;

        perSystem =
          {
            config,
            lib,
            pkgs,
            system,
            ...
          }:
          {
            packages = {
              browser-session-mcp = pkgs.callPackage ./package.nix {
                craneLib = inputs.crane.mkLib pkgs;
              };
              default = config.packages.browser-session-mcp;

              # The same package built with Cargo's `ci` profile: what pull-request
              # CI builds, lints and smoke-tests, since it compiles far faster.
              browser-session-mcp-ci = pkgs.callPackage ./package.nix {
                craneLib = inputs.crane.mkLib pkgs;
                cargoProfile = "ci";
              };

              # Unwrapped binary for the release tarball. On Darwin this is an
              # ordinary Nix build (macOS can't be statically linked; libSystem is
              # always dynamic) whose only /nix/store library is libiconv. Pointing
              # that at macOS's own copy lets it run without Nix; the change voids
              # the ad-hoc signature arm64 requires, so it's signed again. On Linux
              # this attr is replaced below by a fully static musl build.
              release =
                (pkgs.callPackage ./package.nix {
                  craneLib = inputs.crane.mkLib pkgs;
                  wrapUi = false;
                }).overrideAttrs
                  (
                    o:
                    lib.optionalAttrs pkgs.stdenv.hostPlatform.isDarwin {
                      nativeBuildInputs = o.nativeBuildInputs ++ [ pkgs.darwin.sigtool ];
                      postFixup = (o.postFixup or "") + ''
                        bin=$out/bin/browser-session
                        for lib in $(otool -L "$bin" | awk '/\/nix\/store\/.*libiconv/ { print $1 }'); do
                          install_name_tool -change "$lib" /usr/lib/libiconv.2.dylib "$bin"
                        done
                        # The first line is the binary itself.
                        if otool -L "$bin" | tail -n +2 | grep /nix/store; then
                          echo "the release binary still links the libraries above from /nix/store" >&2
                          exit 1
                        fi
                        codesign -f -s - "$bin"
                      '';
                    }
                  );
            }
            # Portable systemd units for the release tarball, generated from
            # nixos-module.nix so they can't drift from what NixOS users run.
            # Linux-only: it evaluates a NixOS system (no darwin equivalent).
            // lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
              systemd-units = pkgs.callPackage ./systemd-units.nix {
                nixpkgs = inputs.nixpkgs;
                system = pkgs.stdenv.hostPlatform.system;
              };

              # Fully static (musl) release binary: no dynamic loader, so nothing
              # points into /nix/store and it runs on any Linux host, Nix or not.
              #
              # Recipe (crane's documented one): a rust-overlay toolchain with the
              # musl target added — its self-contained musl honours `+crt-static`,
              # unlike nixpkgs' cross-musl (dynamic) or pkgsStatic (forces the
              # host-side build scripts static → they fail to link glibc). aws-lc's
              # C is compiled for the target by the musl cc borrowed from the
              # nixpkgs cross set (proven to build aws-lc under musl).
              release =
                let
                  isArm = pkgs.stdenv.hostPlatform.isAarch64;
                  muslTarget = if isArm then "aarch64-unknown-linux-musl" else "x86_64-unknown-linux-musl";
                  muslCc =
                    (if isArm then pkgs.pkgsCross.aarch64-multiplatform-musl else pkgs.pkgsCross.musl64).stdenv.cc;
                  rustPkgs = import inputs.nixpkgs {
                    inherit system;
                    overlays = [ inputs.rust-overlay.overlays.default ];
                  };
                  toolchain = rustPkgs.rust-bin.stable.latest.default.override {
                    targets = [ muslTarget ];
                  };
                  craneLibMusl = (inputs.crane.mkLib pkgs).overrideToolchain toolchain;
                in
                pkgs.callPackage ./package.nix {
                  craneLib = craneLibMusl;
                  wrapUi = false;
                  staticTarget = muslTarget;
                  staticCc = muslCc;
                };
            };

            checks = {
              # The package (all four binaries) must build.
              build = config.packages.default;
              # `cargo clippy --all-targets -- --deny warnings`.
              clippy = config.packages.browser-session-mcp-ci.clippy;
              # `cargo test`: redaction, path checks, Jev parsing.
              test = config.packages.browser-session-mcp-ci.test;
              # The wss:// TLS regression of 0.1.7: our direct
              # async-tungstenite drifted from the version chromiumoxide
              # resolves, and feature unification never crosses versions —
              # so chromiumoxide's dialer silently lost TLS. Assert the
              # invariant the Cargo.toml comment demands: exactly one
              # async-tungstenite in the graph, carrying the TLS stack.
              # Parses cargo metadata against vendored deps; compiles
              # nothing.
              deps =
                let
                  craneLib = inputs.crane.mkLib pkgs;
                  src = craneLib.cleanCargoSource ./.;
                  cargoDeps = craneLib.vendorCargoDeps { inherit src; };
                in
                pkgs.runCommand "browser-session-mcp-deps-check"
                  {
                    nativeBuildInputs = [
                      pkgs.cargo
                      pkgs.jq
                    ];
                    meta.timeout = 300;
                  }
                  ''
                    set -euo pipefail
                    export CARGO_HOME=$(mktemp -d)
                    # crane's vendor output is a directory of source trees +
                    # a config.toml whose source replacements point at them
                    # via absolute store paths — dropping the config into
                    # CARGO_HOME is all cargo needs.
                    cp ${cargoDeps}/config.toml "$CARGO_HOME/config.toml"
                    cargo metadata --frozen --format-version 1 --manifest-path ${src}/Cargo.toml > metadata.json
                    jq -e '
                      ([.packages[] | select(.name == "async-tungstenite") | .version] | unique | length == 1)
                      and
                      # node ids look like "registry+…#async-tungstenite@0.32.1";
                      # async-tungstenite renames its tokio-rustls dep
                      # (real_tokio_rustls), so match the pkg id, not the name
                      ([.resolve.nodes[] | select(.id | contains("#async-tungstenite@"))]
                        | (length == 1)
                        and ([.[0].deps[]? | select(.pkg | contains("#tokio-rustls@"))] | length >= 1))
                    ' metadata.json > /dev/null \
                      || { echo 'deps check: expected exactly one async-tungstenite with the tokio-rustls TLS dep — keep the direct dep in sync with chromiumoxide (see the note in Cargo.toml)'; exit 1; }
                    cp metadata.json $out
                    echo 'deps check: single async-tungstenite with TLS' >&2
                  '';
            }
            # End-to-end integration test in a throwaway NixOS VM. It imports the
            # real nixos-module.nix, enables the whole stack (persistent Chrome +
            # listener + reaper timer + takeover daemon), and asserts the systemd
            # wiring actually comes up — then runs the same scripts/smoke.sh that
            # developers run locally to exercise the full MCP tool surface
            # (open/navigate/snapshot/evaluate/save-state/tabs/close) against a
            # real Chrome over CDP. So one check covers both the module and the
            # protocol. `nix flake check` runs it automatically.
            #
            # Note: NixOS VM tests are Linux-only and need KVM on the builder
            # (see the `nixos-test` CI job), so this check is omitted on Darwin —
            # the flake still targets aarch64-darwin for the package build.
            // lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
              smoke = pkgs.testers.runNixOSTest {
                name = "browser-session-smoke";
                nodes.machine =
                  { pkgs, ... }:
                  {
                    imports = [ ./nixos-module.nix ];
                    # Four Chromes are live during the run (the module's persistent
                    # one, and one each that smoke.sh, the scenarios and the text
                    # eval spin up side by side), so give the VM headroom: a GitHub
                    # runner's 4 cores and well under its 16 GiB.
                    virtualisation.cores = 4;
                    virtualisation.memorySize = 6144;

                    services.browser-session = {
                      enable = true;
                      package = config.packages.browser-session-mcp-ci;
                      chrome.package = pkgs.ungoogled-chromium;
                      chrome.executable = "chromium";
                      # The module targets chrome-headless-shell (headless by
                      # default); plain chromium must be told to run headless AND
                      # to use the headless ozone backend (old `--headless` is a
                      # no-op in current chromium, so it still tries X11), and the
                      # VM has no GPU.
                      chrome.extraArgs = [
                        "--headless=new"
                        "--ozone-platform=headless"
                        "--disable-gpu"
                      ];
                      reaper.restartChromeOnHang = true;
                      reaper.healthTimeoutSecs = 5;
                    };

                    # smoke.sh's harness: coproc/bash, JSON extraction, /json probe.
                    environment.systemPackages = [
                      config.packages.browser-session-mcp-ci
                      # `background NAME COMMAND...` starts COMMAND detached. Its
                      # output goes live to the journal, which the test log shows
                      # as "NAME[pid]: line", and whole to /tmp/NAME.log; its exit
                      # status lands in /tmp/NAME.status once it ends.
                      (pkgs.writeShellScriptBin "background" ''
                        name=$1
                        shift
                        {
                          "$@" </dev/null 2>&1 | tee "/tmp/$name.log" | systemd-cat -t "$name"
                          echo "''${PIPESTATUS[0]}" >"/tmp/$name.status"
                        } >/dev/null 2>&1 &
                      '')
                      pkgs.bash
                      # jsonschema: smoke.sh checks every result against its outputSchema.
                      (pkgs.python3.withPackages (ps: [ ps.jsonschema ]))
                      pkgs.curl
                      # tests/scenarios/run.mjs
                      pkgs.nodejs
                    ];
                  };
                testScript = ''
                  from datetime import timedelta

                  machine.wait_for_unit("multi-user.target")

                  # --- module wiring: the host-side daemons come up ---
                  machine.wait_for_unit("chrome-headless.service")
                  machine.wait_for_open_port(9222)
                  machine.wait_for_unit("browser-session-listener.service")
                  machine.wait_for_unit("browser-session-takeover.service")
                  machine.wait_for_open_port(9223)
                  machine.succeed("curl -fsS http://127.0.0.1:9223/healthz")

                  # The reaper is a timer-driven oneshot; trigger a sweep now and
                  # assert it exits cleanly against the live Chrome.
                  machine.succeed("systemctl start browser-session-reaper.service")
                  machine.succeed("systemctl is-active --quiet chrome-headless.service")

                  # That sweep left Chrome alone; a Chrome that stops answering
                  # (SIGSTOP stands in for a hang) makes the reaper exit 3, and
                  # restartChromeOnHang restarts it.
                  pid = machine.succeed("systemctl show -P MainPID chrome-headless.service").strip()
                  machine.succeed(f"kill -STOP {pid}")
                  machine.fail("systemctl start browser-session-reaper.service")
                  machine.succeed("test \"$(systemctl show -P ExecMainStatus browser-session-reaper.service)\" = 3")
                  machine.wait_until_succeeds(
                      f"test \"$(systemctl show -P MainPID chrome-headless.service)\" != {pid}"
                  )
                  machine.wait_for_open_port(9222)
                  machine.succeed("systemctl start browser-session-reaper.service")

                  # --- protocol and scenarios, side by side ---
                  # smoke.sh drives the full MCP tool surface; the scenarios replay
                  # real-use problems on local pages. Neither touches the module's
                  # Chrome, takeover daemon or state: each starts its own Chrome on a
                  # free port, with its own temporary STATE_DIR and takeover setup,
                  # so they run at once. Each streams to the log under its name,
                  # keeps a whole log, and fails the test on its own.
                  machine.succeed(
                      "background smoke env "
                      "CHROME_BIN=${pkgs.ungoogled-chromium}/bin/chromium "
                      "MCP_BIN=${config.packages.browser-session-mcp-ci}/bin/browser-session "
                      "bash ${./scripts/smoke.sh}",
                      "background scenarios env "
                      "CHROME_BIN=${pkgs.ungoogled-chromium}/bin/chromium "
                      "MCP_BIN=${config.packages.browser-session-mcp-ci}/bin/browser-session "
                      "TAKEOVER_BASE_URL=http://127.0.0.1:1 "
                      "node ${
                        # run.mjs imports the takeover page's copy hook.
                        pkgs.lib.fileset.toSource {
                          root = ./.;
                          fileset = pkgs.lib.fileset.unions [
                            ./tests
                            ./frontend/src/lib/copy-hook.js
                            ./frontend/src/lib/login-page.js
                          ];
                        }
                      }/tests/scenarios/run.mjs",
                      # Name selectors against their eval's ground truth.
                      "background text-eval env "
                      "CHROME_BIN=${pkgs.ungoogled-chromium}/bin/chromium "
                      "MCP_BIN=${config.packages.browser-session-mcp-ci}/bin/browser-session "
                      "node ${
                        pkgs.lib.fileset.toSource {
                          root = ./.;
                          fileset = ./tests;
                        }
                      }/tests/text-eval/run.mjs --check",
                  )
                  machine.wait_until_succeeds(
                      "test -e /tmp/smoke.status -a -e /tmp/scenarios.status -a -e /tmp/text-eval.status",
                      timeout=timedelta(minutes=30),
                  )
                  failed = [
                      name
                      for name in ("smoke", "scenarios", "text-eval")
                      if machine.succeed(f"cat /tmp/{name}.status").strip() != "0"
                  ]
                  for name in failed:
                      print(f"--- {name} failed; its whole output ---")
                      print(machine.succeed(f"cat /tmp/{name}.log"))
                  assert not failed, f"{' and '.join(failed)} failed"
                '';
              };
            };

            # treefmt covers Nix + Rust; the frontend keeps its own pnpm
            # prettier/eslint/astro-check toolchain (run in CI), so it's excluded
            # here. Importing the flakeModule also adds a `treefmt` flake check.
            treefmt = {
              projectRootFile = "flake.nix";
              programs.nixfmt.enable = true;
              programs.rustfmt.enable = true;
              settings = {
                on-unmatched = "info";
                excludes = [
                  "Cargo.lock"
                  "flake.lock"
                  "*.lock"
                  "result"
                  ".direnv/**"
                  "target/**"
                  "frontend/**"
                ];
              };
            };

            devShells.default = pkgs.mkShell {
              packages = [
                pkgs.cargo
                pkgs.rustc
                pkgs.rustfmt
                pkgs.clippy
                pkgs.rust-analyzer
                pkgs.cmake
                pkgs.pkg-config
                # Frontend toolchain (matches the pinned pnpm).
                pkgs.nodejs_24
                pkgs.pnpm_10
                # Release notes: knope document-change.
                pkgs.knope
                config.treefmt.build.wrapper
              ];
            };
          };
      }
    );
}
