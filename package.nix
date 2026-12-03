{
  lib,
  craneLib,
  cmake,
  pkg-config,
  makeWrapper,
  stdenvNoCC,
  nodejs_24,
  pnpm_10,
  pnpmConfigHook,
  fetchPnpmDeps,
  # Wrap the binary to bake in TAKEOVER_WEBROOT. NixOS/dev builds want this so
  # `takeover` finds the UI with zero config. The portable release build sets
  # this false: a wrapper is a `/nix/store/…/bash` shebang script, so it would
  # not run on a non-Nix host even over a fully static binary — the release ships
  # the UI in the tarball and points at it via the systemd env instead.
  # (Not named `wrap`: nixpkgs has a `wrap` package, which callPackage would
  # inject over this default.)
  wrapUi ? true,
  # Portable static Linux release build. `staticTarget` is a musl triple (e.g.
  # "x86_64-unknown-linux-musl"); the caller must pass a `craneLib` whose rust
  # toolchain has that target (rust-overlay's self-contained musl honours
  # `+crt-static`, unlike nixpkgs' cross-musl which links dynamic). `staticCc` is
  # a musl C toolchain used to compile aws-lc's C for the target. Both null → an
  # ordinary (dynamic, glibc) build. With them set, the result has no dynamic
  # loader and runs on any Linux host, Nix or not.
  staticTarget ? null,
  staticCc ? null,
  # Cargo profile to build with. CI's pull-request check uses "ci" (see
  # Cargo.toml); everything shipped uses "release".
  cargoProfile ? "release",
}:
let
  version = "0.2.0";

  # Pin the pnpm hooks to pnpm 10 so the build agrees with the committed lockfile.
  pnpm10ConfigHook = pnpmConfigHook.override { pnpm = pnpm_10; };
  fetchPnpm10Deps = fetchPnpmDeps.override { pnpm = pnpm_10; };

  # pnpm's fd juggling makes Node emit tens of thousands of harmless "File
  # descriptor opened in unmanaged mode" *process* warnings on Darwin (Linux is
  # silent). --no-warnings mutes them at the source: pnpm install (the pnpmDeps
  # fixed-output derivation — hash is content-addressed, so it's unchanged) and
  # pnpm build below.
  pnpmQuiet = "--no-warnings";

  # Static Astro takeover UI, served by the daemon out of $TAKEOVER_WEBROOT.
  frontend = stdenvNoCC.mkDerivation (finalAttrs: {
    pname = "browser-session-mcp-frontend";
    inherit version;
    src = ./frontend;
    NODE_OPTIONS = pnpmQuiet;
    nativeBuildInputs = [
      nodejs_24
      pnpm_10
      pnpm10ConfigHook
    ];
    pnpmDeps =
      (fetchPnpm10Deps {
        inherit (finalAttrs) pname version src;
        fetcherVersion = 3;
        hash = "sha256-BBlZPgXPeNO3XAlZnVmoW/JM50SR0bYfxbKUloRvkkg=";
      }).overrideAttrs
        (o: {
          env = (o.env or { }) // {
            NODE_OPTIONS = pnpmQuiet;
          };
        });
    buildPhase = ''
      runHook preBuild
      pnpm build
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      cp -r dist $out
      runHook postInstall
    '';
  });
  # Only the Rust sources (Cargo.toml/lock + *.rs); drops the frontend, nix
  # files, target/, etc. so a doc/frontend edit doesn't invalidate the build.
  src = craneLib.cleanCargoSource ./.;

  commonArgs = {
    inherit src version;
    pname = "browser-session-mcp";
    strictDeps = true;
    CARGO_PROFILE = cargoProfile;

    # aws-lc-rs (via reqwest's rustls feature) needs cmake + a C toolchain to
    # build. Its build script runs its own cmake, so suppress the nixpkgs cmake
    # configure hook (there's no CMakeLists at the crate root).
    nativeBuildInputs = [
      cmake
      pkg-config
    ];
    dontUseCmakeConfigure = true;

    # Unit tests run once in the flake's `checks.test` (passthru.test below),
    # not inside every package build (the musl release included).
    doCheck = false;
  }
  # Static musl release: target musl + force the static C runtime (self-contained
  # musl from the caller's toolchain → no dynamic loader), and point aws-lc's C
  # build at the musl cc. aws-lc-rs ships pre-generated bindings for both
  # x86_64/aarch64 musl, so no bindgen/libclang is pulled in.
  // lib.optionalAttrs (staticTarget != null) {
    CARGO_BUILD_TARGET = staticTarget;
    CARGO_BUILD_RUSTFLAGS = "-C target-feature=+crt-static";
    "CC_${lib.replaceStrings [ "-" ] [ "_" ] staticTarget}" =
      "${staticCc}/bin/${staticCc.targetPrefix}cc";
  };

  # The dependency closure (aws-lc-rs, the chromiumoxide git fork, rustls, …)
  # built on its own. Keyed on Cargo.lock + toolchain, independent of src/, so
  # source-only changes reuse it — this is the layer the Nix store / magic-nix-
  # cache reuses across builds. Git deps (the fork) are fetched from Cargo.lock;
  # no manual outputHashes needed.
  #
  # The crate's own version is pinned to 0.0.0 here, in the deps' Cargo.toml and
  # Cargo.lock, so a release bump doesn't rebuild every dependency.
  depsVersion = "0.0.0";
  cargoArtifacts = craneLib.buildDepsOnly (
    commonArgs
    // {
      version = depsVersion;
      # crane builds from dummySrc alone; a src beside it only draws a warning.
      src = null;
      dummySrc = craneLib.mkDummySrc {
        src = lib.cleanSourceWith {
          inherit src;
          filter = path: _: baseNameOf path != "Cargo.lock";
        };
        cargoLock = builtins.toFile "Cargo.lock" (
          lib.replaceStrings
            [ "name = \"${commonArgs.pname}\"\nversion = \"${version}\"" ]
            [ "name = \"${commonArgs.pname}\"\nversion = \"${depsVersion}\"" ]
            (builtins.readFile ./Cargo.lock)
        );
        cleanCargoTomlFilter =
          path:
          path != [
            "package"
            "version"
          ]
          && craneLib.filters.cargoTomlDefault path;
      };
    }
  );
in
craneLib.buildPackage (
  commonArgs
  // {
    inherit cargoArtifacts;
  }
  // lib.optionalAttrs wrapUi {
    nativeBuildInputs = commonArgs.nativeBuildInputs ++ [ makeWrapper ];

    # `browser-session takeover` serves the built Astro UI from TAKEOVER_WEBROOT.
    # Wrapping the one multi-call binary is harmless for the other subcommands.
    postInstall = ''
      wrapProgram $out/bin/browser-session \
        --set TAKEOVER_WEBROOT ${frontend}
    '';
  }
  // {
    # Lint over the same source + dependency artifacts as the build, so the
    # flake's `checks.clippy` only recompiles this crate. Warnings fail it.
    passthru.clippy = craneLib.cargoClippy (
      commonArgs
      // {
        inherit cargoArtifacts;
        cargoClippyExtraArgs = "--all-targets -- --deny warnings";
      }
    );

    # The takeover UI, so .github/workflows/pnpm-hash.yml can build its
    # pnpmDeps alone to read the new hash.
    passthru.frontend = frontend;

    # `cargo test` over the same artifacts; the flake's `checks.test`. Its
    # source adds the agent docs, which a test checks against the tools.
    passthru.test = craneLib.cargoTest (
      commonArgs
      // {
        inherit cargoArtifacts;
        doCheck = true;
        src = lib.fileset.toSource {
          root = ./.;
          fileset = lib.fileset.unions [
            (lib.fileset.fromSource src)
            ./plugin/agents
          ];
        };
      }
    );

    meta = {
      description = "MCP server giving each caller an isolated browser session against a shared persistent Chrome, with a human-takeover web UI.";
      license = lib.licenses.mit;
      platforms = lib.platforms.unix;
      mainProgram = "browser-session";
    };
  }
)
