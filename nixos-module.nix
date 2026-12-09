# NixOS module for the browser-session stack: a persistent headless Chrome plus
# the three host-side daemons (listener, reaper, takeover) that cooperate around
# it. The MCP server itself is a stdio subprocess spawned by your MCP client /
# proxy, or a streamable HTTP server when MCP_HTTP_BIND is set. It is
# intentionally NOT managed here; point it at `browserUrl` and the shared
# `stateDir`.
#
# To run the processes yourself (e.g. in containers), set `systemd.enable =
# false`: the user, directories and options stay, and `chrome.command` gives
# the exact Chrome command line the unit would have run.
#
# The flake exports this pre-wired as `nixosModules.default` with `package`
# defaulted to the flake's build. Consumers set at least `chrome.package` (the
# Chrome to run). Chrome's DevTools endpoint stays on loopback: the takeover
# daemon relays the takeover page's CDP socket to it, gated on the link.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.browser-session;
  exe = lib.getExe' cfg.package "browser-session";

  # Base Chrome flags common to any headless-CDP setup. GPU/ozone specifics are
  # deployment-dependent, so they come in via `chrome.extraArgs`.
  chromeArgs = [
    "--no-sandbox"
    "--disable-dev-shm-usage"
    "--user-data-dir=${cfg.chrome.dataDir}"
    "--remote-debugging-address=127.0.0.1"
    "--remote-debugging-port=${toString cfg.chrome.port}"
    # Drop navigator.webdriver + the automation blink features bot-detectors key
    # on.
    "--disable-blink-features=AutomationControlled"
    # Headless Chrome says "HeadlessChrome" in its UA, and a CDP override can't
    # reach service workers, so set the reduced desktop UA browser-wide. The
    # major version tracks the package so the UA matches the engine.
    "--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${lib.versions.major (lib.getVersion cfg.chrome.package)}.0.0.0 Safari/537.36"
    # Browser-wide, so navigator.languages agrees in pages and workers.
    "--accept-lang=en-US,en"
    # A screen with a taskbar-sized work area and a window filling it, like a
    # maximized desktop browser (a window the size of the screen is a headless
    # tell).
    "--screen-info={1920x1080 workAreaBottom=48}"
    "--window-size=1920,1032"
    # Headless has no mouse, so (pointer: fine) and (hover: hover) are false,
    # which no desktop browser says. Blink settings reach every frame,
    # cross-site ones included, where a CDP override doesn't.
    "--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2"
  ]
  ++ cfg.chrome.extraArgs;

  daemonHardening = {
    Restart = "always";
    RestartSec = 2;
    StandardOutput = "journal";
    StandardError = "journal";
  };
in
{
  imports = [
    (lib.mkRemovedOptionModule [ "services" "browser-session" "takeover" "chromeWsBase" ] ''
      The takeover daemon now relays the takeover page's CDP socket to Chrome
      (at `browserUrl`), so Chrome needs no public route. Drop the option and
      the reverse-proxy route to Chrome's DevTools port.
    '')
  ];

  options.services.browser-session = {
    enable = lib.mkEnableOption "the browser-session stack (isolated browser sessions over a shared Chrome)";

    systemd.enable = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = ''
        Run Chrome and the listener, reaper and takeover daemons as systemd
        units. Turn off to run them elsewhere (e.g. containers) while keeping
        the `chrome-headless` user, the state and profile directories, and
        `chrome.command`.
      '';
    };

    package = lib.mkOption {
      type = lib.types.package;
      description = ''
        The `browser-session` multi-call package (provides the `mcp`, `listener`,
        `reaper` and `takeover` subcommands). Defaults to this flake's build when
        consumed via `nixosModules.default`.
      '';
    };

    stateDir = lib.mkOption {
      type = lib.types.path;
      default = "/var/lib/browser-session-mcp";
      description = ''
        Directory the daemons and the (externally-run) MCP share: the state
        file, per-session NDJSON logs, saved cookie states, and takeover tickets.
      '';
    };

    user = lib.mkOption {
      type = lib.types.str;
      default = "root";
      description = ''
        User the host daemons run as, and owner of `stateDir`. Defaults to root
        because the state dir is typically shared with the MCP running in a
        root container.
      '';
    };

    group = lib.mkOption {
      type = lib.types.str;
      default = "root";
      description = "Group owning `stateDir`.";
    };

    browserUrl = lib.mkOption {
      type = lib.types.str;
      default = "http://127.0.0.1:${toString cfg.chrome.port}";
      defaultText = lib.literalExpression ''"http://127.0.0.1:''${toString cfg.chrome.port}"'';
      description = ''
        DevTools endpoint the listener and reaper connect to. Defaults to the
        Chrome managed here; set it explicitly to drive an external Chrome (in
        which case set `chrome.enable = false`).
      '';
    };

    chrome = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Run a persistent headless Chrome exposing the DevTools Protocol on 127.0.0.1.";
      };
      package = lib.mkOption {
        type = lib.types.package;
        example = lib.literalExpression "pkgs.google-chrome";
        description = ''
          Chrome package to run. Branded Google Chrome (with `--headless` in
          `extraArgs`) is the least detectable; chrome-headless-shell lacks
          plugins and `window.chrome` and reports a `HeadlessChrome` brand.
        '';
      };
      executable = lib.mkOption {
        type = lib.types.str;
        default = "chrome-headless-shell";
        description = "Binary within `chrome.package` to exec (e.g. \"chromium\").";
      };
      port = lib.mkOption {
        type = lib.types.port;
        default = 9222;
        description = "DevTools port bound to 127.0.0.1.";
      };
      dataDir = lib.mkOption {
        type = lib.types.path;
        default = "/var/lib/chrome";
        description = "Chrome user-data-dir; persists cookies/storage across restarts.";
      };
      user = lib.mkOption {
        type = lib.types.str;
        default = "chrome-headless";
        description = "User the Chrome service runs as (created when it matches this default).";
      };
      group = lib.mkOption {
        type = lib.types.str;
        default = "chrome-headless";
        description = "Group for the Chrome service.";
      };
      command = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        readOnly = true;
        default = [ "${cfg.chrome.package}/bin/${cfg.chrome.executable}" ] ++ chromeArgs;
        defaultText = lib.literalMD "the Chrome binary followed by the module's base flags and `chrome.extraArgs`";
        description = ''
          The full Chrome command line the `chrome-headless` unit runs. Read it
          to run the same Chrome outside systemd (`systemd.enable = false`).
        '';
      };
      extraArgs = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        example = [
          "--use-gl=angle"
          "--use-angle=vulkan"
        ];
        description = "Extra Chrome flags, e.g. the GPU/ozone setup for real-GPU WebGL.";
      };
      environment = lib.mkOption {
        type = lib.types.attrsOf lib.types.str;
        default = { };
        description = "Extra environment for the Chrome service (e.g. LD_LIBRARY_PATH for a GPU driver).";
      };
    };

    listener.enable = lib.mkOption {
      type = lib.types.bool;
      default = cfg.enable;
      description = ''
        Run the always-on CDP listener that writes every console + network event
        to per-session NDJSON under `stateDir`. This is the only source of the
        `list_console_messages` / `list_network_requests` logs.
      '';
    };

    reaper = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = cfg.enable;
        description = "Periodically close idle BrowserContexts and orphan tabs.";
      };
      interval = lib.mkOption {
        type = lib.types.str;
        default = "30min";
        description = "How often the reaper runs (systemd OnUnitActiveSec).";
      };
      maxIdleHours = lib.mkOption {
        type = lib.types.ints.positive;
        default = 24;
        description = "Close sessions idle longer than this many hours.";
      };
      closeOrphanTabs = lib.mkOption {
        type = lib.types.bool;
        default = cfg.chrome.enable;
        defaultText = lib.literalExpression "config.services.browser-session.chrome.enable";
        description = ''
          Also close every tab in Chrome's default context (tabs opened outside
          the MCP). Only safe on a dedicated automation Chrome, so it defaults on
          just for the Chrome this module runs. Tabs inside session contexts are
          never closed by this sweep.
        '';
      };
      healthTimeoutSecs = lib.mkOption {
        type = lib.types.ints.positive;
        default = 20;
        description = ''
          Seconds Chrome gets, at the start of each sweep, to open and close a
          test session. When it fails or runs over, the reaper skips the sweep
          and exits 3.
        '';
      };
      restartChromeOnHang = lib.mkOption {
        type = lib.types.bool;
        default = false;
        description = ''
          Restart the Chrome this module runs when the reaper exits 3 (Chrome
          hung). Chrome out of threads or memory can hang instead of exiting,
          which `Restart=on-failure` misses. A sweep is cheap (about 250 ms),
          so a shorter `interval` (e.g. `5min`) recovers from a hang sooner.
        '';
      };
    };

    takeover = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = cfg.enable;
        description = ''
          Serve the human-takeover page: a live view of a session's active page
          so a human can complete a login/passkey the agent must not see.
        '';
      };
      address = lib.mkOption {
        type = lib.types.str;
        default = "127.0.0.1";
        description = "Address the takeover daemon binds.";
      };
      port = lib.mkOption {
        type = lib.types.port;
        default = 9223;
        description = "Port the takeover daemon binds.";
      };
    };
  };

  config = lib.mkIf cfg.enable (
    lib.mkMerge [
      # Shared state directory (logs 0755, saved cookies 0700 — they're bearer
      # credentials).
      {
        systemd.tmpfiles.rules = [
          "d ${cfg.stateDir} 0755 ${cfg.user} ${cfg.group} - -"
          "d ${cfg.stateDir}/logs 0755 ${cfg.user} ${cfg.group} - -"
          "d ${cfg.stateDir}/states 0700 ${cfg.user} ${cfg.group} - -"
          # Files agents hand upload_file by path, so their bytes don't pass
          # through the model: any local user may write (sticky, like /tmp),
          # and files older than a day are cleared.
          "d ${cfg.stateDir}/uploads 1777 ${cfg.user} ${cfg.group} 1d -"
        ];
      }

      # Persistent headless Chrome.
      (lib.mkIf cfg.chrome.enable {
        users.users = lib.mkIf (cfg.chrome.user == "chrome-headless") {
          chrome-headless = {
            isSystemUser = true;
            group = cfg.chrome.group;
            home = cfg.chrome.dataDir;
            createHome = false;
          };
        };
        users.groups = lib.mkIf (cfg.chrome.group == "chrome-headless") {
          chrome-headless = { };
        };

        systemd.tmpfiles.rules = [
          "d ${cfg.chrome.dataDir} 0750 ${cfg.chrome.user} ${cfg.chrome.group} - -"
        ];

        systemd.services.chrome-headless = lib.mkIf cfg.systemd.enable {
          description = "Persistent headless Chrome for automation";
          after = [ "network.target" ];
          wantedBy = [ "multi-user.target" ];
          environment = cfg.chrome.environment;
          serviceConfig = {
            Type = "simple";
            User = cfg.chrome.user;
            Group = cfg.chrome.group;
            WorkingDirectory = cfg.chrome.dataDir;
            Restart = "on-failure";
            RestartSec = 5;
            ExecStart = lib.escapeShellArgs cfg.chrome.command;
          };
        };
      })

      # Always-on console + network capture.
      (lib.mkIf cfg.listener.enable {
        systemd.services.browser-session-listener = lib.mkIf cfg.systemd.enable {
          description = "browser-session event listener (console + network → NDJSON)";
          after = lib.optional cfg.chrome.enable "chrome-headless.service";
          requires = lib.optional cfg.chrome.enable "chrome-headless.service";
          wantedBy = [ "multi-user.target" ];
          environment = {
            BROWSER_URL = cfg.browserUrl;
            STATE_DIR = cfg.stateDir;
          };
          serviceConfig = {
            Type = "simple";
            ExecStart = "${exe} listener";
            User = cfg.user;
            Group = cfg.group;
          }
          // daemonHardening;
        };
      })

      # Idle-session reaper (oneshot on a timer).
      (lib.mkIf cfg.reaper.enable {
        systemd.services.browser-session-reaper = lib.mkIf cfg.systemd.enable {
          description = "Close idle browser-session sessions";
          after = lib.optional cfg.chrome.enable "chrome-headless.service";
          requires = lib.optional cfg.chrome.enable "chrome-headless.service";
          environment = {
            BROWSER_URL = cfg.browserUrl;
            STATE_DIR = cfg.stateDir;
            MAX_IDLE_HOURS = toString cfg.reaper.maxIdleHours;
            HEALTH_TIMEOUT_SECS = toString cfg.reaper.healthTimeoutSecs;
          }
          // lib.optionalAttrs cfg.reaper.closeOrphanTabs {
            REAP_ORPHAN_TABS = "1";
          };
          serviceConfig = {
            Type = "oneshot";
            ExecStart = "${exe} reaper";
            User = cfg.user;
            Group = cfg.group;
            StandardOutput = "journal";
            StandardError = "journal";
          }
          // lib.optionalAttrs (cfg.reaper.restartChromeOnHang && cfg.chrome.enable) {
            # Only exit 3 means Chrome hung; other failures leave it alone.
            # "+" runs this as root, which restarting a system unit needs.
            ExecStopPost = "+${pkgs.writeShellScript "browser-session-restart-hung-chrome" ''
              if [ "$EXIT_STATUS" = 3 ]; then
                echo "Chrome hung; restarting chrome-headless.service"
                ${pkgs.systemd}/bin/systemctl restart --no-block chrome-headless.service
              fi
            ''}";
          };
        };

        systemd.timers.browser-session-reaper = lib.mkIf cfg.systemd.enable {
          description = "Periodic reaper for browser-session";
          wantedBy = [ "timers.target" ];
          timerConfig = {
            # Give Chrome a chance to come up before the first sweep.
            OnBootSec = "5min";
            OnUnitActiveSec = cfg.reaper.interval;
            Persistent = true;
          };
        };
      })

      # Human-takeover page server.
      (lib.mkIf cfg.takeover.enable {
        systemd.services.browser-session-takeover = lib.mkIf cfg.systemd.enable {
          description = "browser-session human-takeover page server";
          after = [ "network.target" ];
          wantedBy = [ "multi-user.target" ];
          environment = {
            TAKEOVER_BIND = "${cfg.takeover.address}:${toString cfg.takeover.port}";
            STATE_DIR = cfg.stateDir;
            # The relay's upstream: the takeover page never reaches Chrome itself.
            BROWSER_URL = cfg.browserUrl;
          };
          serviceConfig = {
            Type = "simple";
            ExecStart = "${exe} takeover";
            User = cfg.user;
            Group = cfg.group;
          }
          // daemonHardening;
        };

        # Tickets carry a sessionId + targetId (not secrets), but the token is the
        # only guard on the live link — keep the tree owner-only.
        systemd.tmpfiles.rules = [
          "d ${cfg.stateDir}/takeover 0700 ${cfg.user} ${cfg.group} - -"
          "d ${cfg.stateDir}/takeover/tokens 0700 ${cfg.user} ${cfg.group} - -"
          "d ${cfg.stateDir}/takeover/done 0700 ${cfg.user} ${cfg.group} - -"
          "d ${cfg.stateDir}/takeover/claims 0700 ${cfg.user} ${cfg.group} - -"
          "d ${cfg.stateDir}/takeover/stealth 0700 ${cfg.user} ${cfg.group} - -"
        ];
      })
    ]
  );
}
