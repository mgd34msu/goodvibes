{
  description = "GoodVibes AI Platform — reproducible, offline-safe Linux and macOS toolchain and runnable packages (Windows stays WSL-only)";

  # Inputs are pinned by ./flake.lock (Nix flake lockfile v7).
  # Refresh pins deliberately with `nix flake update` and commit the updated flake.lock.
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    let
      # Pinned `pkgs.bun` in nixpkgs-unstable supports Linux (x86_64/aarch64) and
      # Apple Silicon macOS (aarch64-darwin); Intel macOS (`x86_64-darwin`) is no
      # longer supported by pinned Bun releases.
      supportedSystems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
    in
    flake-utils.lib.eachSystem supportedSystems (system:
      let
        pkgs = import nixpkgs { inherit system; };
        lib = pkgs.lib;
        manifest = builtins.fromJSON (builtins.readFile ./package.json);
        version = manifest.version;
        isLinux = pkgs.stdenv.isLinux;

        # Clean source filter: exclude local state, build outputs, and VCS metadata
        # so Nix store hashes depend only on reproducible repository inputs.
        excludedNames = [
          ".git"
          ".goodvibes"
          ".tmp"
          ".test-tmp"
          ".plat"
          "node_modules"
          "dist"
          "coverage"
          "result"
        ];
        cleanSrc = lib.cleanSourceWith {
          src = self;
          filter = path: _type:
            let
              base = baseNameOf (toString path);
            in
            !(builtins.elem base excludedNames);
        };

        pinnedToolchain = [
          pkgs.bun
          pkgs.nodejs_22
          pkgs.coreutils
          pkgs.git
          pkgs.ripgrep
          pkgs.python3
          pkgs.jq
        ] ++ lib.optionals isLinux [
          pkgs.bubblewrap
        ];

        runtimePath = lib.makeBinPath pinnedToolchain;

        # -----------------------------------------------------------------------
        # Offline / Fixed-Output Derivation (FOD) Bun Dependency Workflow
        # -----------------------------------------------------------------------
        # Nix sandboxes block network access during normal derivation builds, so
        # GoodVibes never runs `bun install` over the network inside `buildPhase`
        # and never performs implicit network fetches on first launch.
        #
        # For a 100% self-contained offline package (zero runtime cache hydration),
        # supply a Fixed-Output Derivation (FOD) via `bunDeps`:
        #
        #   bunDeps = pkgs.stdenvNoCC.mkDerivation {
        #     pname = "goodvibes-bun-deps";
        #     inherit version;
        #     src = cleanSrc;
        #     nativeBuildInputs = [ pkgs.bun pkgs.cacert ];
        #     outputHashMode = "recursive";
        #     outputHashAlgo = "sha256";
        #     outputHash = "sha256-<replace-after-bun.lock-update>";
        #     buildPhase = ''
        #       export HOME="$TMPDIR"
        #       export BUN_INSTALL_CACHE_DIR="$TMPDIR/bun-cache"
        #       bun install --frozen-lockfile --ignore-scripts --backend=copyfile
        #     '';
        #     installPhase = ''
        #       mkdir -p "$out"
        #       cp -a node_modules "$out/node_modules"
        #       for ws_root in packages products; do
        #         if [ -d "$ws_root" ]; then
        #           for dir in "$ws_root"/*/node_modules; do
        #             if [ -d "$dir" ]; then
        #               mkdir -p "$out/$(dirname "$dir")"
        #               cp -a "$dir" "$out/$dir"
        #             fi
        #           done
        #         fi
        #       done
        #     '';
        #   };
        #
        # Then build with:
        #   packages.goodvibes.override { inherit bunDeps; }
        # Or vendor `./vendor/bun-cache` (populated via `bun install --frozen-lockfile`
        # with `BUN_INSTALL_CACHE_DIR=./vendor/bun-cache`) and verify with:
        #   nix build --offline .#goodvibes
        # -----------------------------------------------------------------------
        mkGoodvibes = lib.makeOverridable ({ bunDeps ? null }:
          pkgs.stdenvNoCC.mkDerivation {
            pname = "goodvibes";
            inherit version;
            src = cleanSrc;
            nativeBuildInputs = [ pkgs.makeWrapper ];
            dontBuild = true;

            installPhase = ''
              runHook preInstall

              mkdir -p $out/share/goodvibes $out/libexec/goodvibes $out/bin
              cp -r package.json bun.lock tsconfig.json tsconfig.base.json packages products docs scripts $out/share/goodvibes/

              for optional_dir in patches vendor; do
                if [ -d "$optional_dir" ]; then
                  cp -r "$optional_dir" $out/share/goodvibes/
                fi
              done

              # Attach offline dependencies deterministically when supplied via FOD
              # (`bunDeps`). Preserve symlinks (`cp -a`) so Bun workspace links under
              # `node_modules/.bun` and per-workspace `node_modules` stay intact.
              ${lib.optionalString (bunDeps != null) ''
                if [ -d "${bunDeps}/node_modules" ]; then
                  cp -a "${bunDeps}/node_modules" $out/share/goodvibes/node_modules
                  for ws_root in packages products; do
                    if [ -d "${bunDeps}/$ws_root" ]; then
                      for dir in "${bunDeps}/$ws_root"/*/node_modules; do
                        if [ -d "$dir" ]; then
                          ws_name="$(basename "$(dirname "$dir")")"
                          mkdir -p "$out/share/goodvibes/$ws_root/$ws_name"
                          cp -a "$dir" "$out/share/goodvibes/$ws_root/$ws_name/node_modules"
                        fi
                      done
                    fi
                  done
                else
                  cp -a "${bunDeps}" $out/share/goodvibes/node_modules
                fi
              ''}

              cat > $out/libexec/goodvibes/launch.sh <<'LAUNCHER'
#!/usr/bin/env bash
set -euo pipefail
ENTRY="$1"
shift
SRC_ROOT="@OUT@/share/goodvibes"

# 1. Fast path: dependencies were bundled at Nix build time (FOD or vendored).
if [ -d "$SRC_ROOT/node_modules" ]; then
  exec "@BUN@/bin/bun" --no-env-file --config=/dev/null run "$SRC_ROOT/$ENTRY" "$@"
fi

# 2. Offline-safe cache hydration from a vendored Bun cache or explicit local
#    cache directory (pinned `--cache-dir` with fail-closed loopback registry/proxy).
OFFLINE_CACHE="''${GOODVIBES_OFFLINE_CACHE:-}"
if [ -n "$OFFLINE_CACHE" ] && [ ! -d "$OFFLINE_CACHE" ]; then
  echo "GOODVIBES_OFFLINE_CACHE does not exist or is not a directory: $OFFLINE_CACHE" >&2
  exit 1
fi
if [ -z "$OFFLINE_CACHE" ] && [ -d "$SRC_ROOT/vendor/bun-cache" ]; then
  OFFLINE_CACHE="$SRC_ROOT/vendor/bun-cache"
fi
if [ -n "$OFFLINE_CACHE" ] && [ -d "$OFFLINE_CACHE" ]; then
  OFFLINE_CACHE="$(cd "$OFFLINE_CACHE" && pwd)"
fi

ALLOW_RUNTIME_INSTALL="''${GOODVIBES_ALLOW_RUNTIME_INSTALL:-0}"
if [ -z "$OFFLINE_CACHE" ] && [ "$ALLOW_RUNTIME_INSTALL" != "1" ]; then
  echo "GoodVibes Nix package is offline-safe and has no bundled node_modules or offline Bun cache." >&2
  echo "Options:" >&2
  echo "  1. Enter the dev shell: nix develop (then run bun install --frozen-lockfile)" >&2
  echo "  2. Build with a pinned FOD bunDeps override or vendor/bun-cache (see flake.nix)" >&2
  echo "  3. Set GOODVIBES_OFFLINE_CACHE=/path/to/bun-cache for offline cache hydration" >&2
  echo "  4. Opt in explicitly to one-time runtime fetch: GOODVIBES_ALLOW_RUNTIME_INSTALL=1" >&2
  exit 1
fi

CACHE_PARENT="''${XDG_CACHE_HOME:-$HOME/.cache}/goodvibes-nix"
CACHE_ROOT="$CACHE_PARENT/@VERSION@-$(basename "@OUT@")"
READY_FILE="$CACHE_ROOT/.ready"
if [ ! -f "$READY_FILE" ]; then
  mkdir -p "$CACHE_PARENT"
  LOCK_DIR="$CACHE_ROOT.lock"
  LOCKED=0
  TMP_DIR=""
  cleanup() {
    if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
      chmod -R u+w "$TMP_DIR" 2>/dev/null || true
      rm -rf "$TMP_DIR" 2>/dev/null || true
    fi
    if [ "$LOCKED" -eq 1 ]; then
      rm -f "$LOCK_DIR/pid" 2>/dev/null || true
      rmdir "$LOCK_DIR" 2>/dev/null || true
      LOCKED=0
    fi
  }
  trap cleanup EXIT

  # Serialize first-launch initialization across concurrent invocations using an atomic mkdir lock,
  # recovering stale locks left behind by a SIGKILLed initializer.
  MISSING_PID_TICKS=0
  for _ in $(seq 1 300); do
    if mkdir "$LOCK_DIR" 2>/dev/null; then
      LOCKED=1
      printf '%s\n' "$$" > "$LOCK_DIR/pid" 2>/dev/null || true
      break
    fi
    if [ -f "$READY_FILE" ]; then
      break
    fi
    if [ -f "$LOCK_DIR/pid" ]; then
      LOCK_PID="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
      case "$LOCK_PID" in
        ""|*[!0-9]*)
          LOCK_PID=""
          ;;
      esac
      if [ -n "$LOCK_PID" ]; then
        MISSING_PID_TICKS=0
        if ! kill -0 "$LOCK_PID" 2>/dev/null; then
          if mv "$LOCK_DIR" "$LOCK_DIR.stale.$$" 2>/dev/null; then
            rm -rf "$LOCK_DIR.stale.$$" 2>/dev/null || true
          fi
          continue
        fi
      else
        MISSING_PID_TICKS=$((MISSING_PID_TICKS + 1))
        if [ "$MISSING_PID_TICKS" -ge 15 ]; then
          if mv "$LOCK_DIR" "$LOCK_DIR.stale.$$" 2>/dev/null; then
            rm -rf "$LOCK_DIR.stale.$$" 2>/dev/null || true
          fi
          MISSING_PID_TICKS=0
          continue
        fi
      fi
    elif [ -d "$LOCK_DIR" ]; then
      MISSING_PID_TICKS=$((MISSING_PID_TICKS + 1))
      if [ "$MISSING_PID_TICKS" -ge 15 ]; then
        if mv "$LOCK_DIR" "$LOCK_DIR.stale.$$" 2>/dev/null; then
          rm -rf "$LOCK_DIR.stale.$$" 2>/dev/null || true
        fi
        MISSING_PID_TICKS=0
        continue
      fi
    fi
    sleep 0.2
  done

  if [ ! -f "$READY_FILE" ]; then
    if [ "$LOCKED" -ne 1 ]; then
      echo "Timed out waiting for GoodVibes Nix cache initialization lock: $LOCK_DIR" >&2
      exit 1
    fi
    if [ -e "$CACHE_ROOT" ]; then
      chmod -R u+w "$CACHE_ROOT" 2>/dev/null || true
      rm -rf "$CACHE_ROOT"
    fi
    TMP_DIR="$(mktemp -d "$CACHE_PARENT/.init-@VERSION@.XXXXXX")"
    cp -R --no-preserve=mode "$SRC_ROOT/." "$TMP_DIR/"
    chmod -R u+w "$TMP_DIR"
    if [ -n "$OFFLINE_CACHE" ]; then
      (
        cd "$TMP_DIR"
        BUN_INSTALL_CACHE_DIR="$OFFLINE_CACHE" \
          HTTP_PROXY="http://127.0.0.1:1" \
          HTTPS_PROXY="http://127.0.0.1:1" \
          ALL_PROXY="http://127.0.0.1:1" \
          NO_PROXY="" \
          "@BUN@/bin/bun" install --config=/dev/null --frozen-lockfile --cache-dir="$OFFLINE_CACHE" --registry=http://127.0.0.1:1 --ignore-scripts --backend=copyfile
      )
    else
      (
        cd "$TMP_DIR"
        "@BUN@/bin/bun" install --config=/dev/null --frozen-lockfile --ignore-scripts --backend=copyfile
      )
    fi
    touch "$TMP_DIR/.ready"
    mv "$TMP_DIR" "$CACHE_ROOT"
    TMP_DIR=""
  fi
  cleanup
  trap - EXIT
fi

exec "@BUN@/bin/bun" --no-env-file --config=/dev/null run "$CACHE_ROOT/$ENTRY" "$@"
LAUNCHER
              substituteInPlace $out/libexec/goodvibes/launch.sh \
                --replace-fail "@OUT@" "$out" \
                --replace-fail "@BUN@" "${pkgs.bun}" \
                --replace-fail "@VERSION@" "${version}"
              chmod 0755 $out/libexec/goodvibes/launch.sh

              makeWrapper $out/libexec/goodvibes/launch.sh $out/bin/goodvibes \
                --prefix PATH : "${runtimePath}" \
                --set GOODVIBES_NIX_PACKAGE "1" \
                --add-flag "products/tui/src/main.ts"

              makeWrapper $out/libexec/goodvibes/launch.sh $out/bin/goodvibes-agent \
                --prefix PATH : "${runtimePath}" \
                --set GOODVIBES_NIX_PACKAGE "1" \
                --add-flag "products/agent/src/main.ts"

              makeWrapper $out/libexec/goodvibes/launch.sh $out/bin/goodvibes-daemon \
                --prefix PATH : "${runtimePath}" \
                --set GOODVIBES_NIX_PACKAGE "1" \
                --add-flag "products/daemon/src/cli/entrypoint.ts"

              runHook postInstall
            '';

            doInstallCheck = true;
            installCheckPhase = ''
              runHook preInstallCheck
              for bin in goodvibes goodvibes-agent goodvibes-daemon; do
                test -x "$out/bin/$bin" || {
                  echo "Missing or non-executable binary: $out/bin/$bin" >&2
                  exit 1
                }
              done
              test -x "$out/libexec/goodvibes/launch.sh" || {
                echo "Missing or non-executable launcher: $out/libexec/goodvibes/launch.sh" >&2
                exit 1
              }
              for placeholder in "@OUT@" "@BUN@" "@VERSION@"; do
                if grep -Fq "$placeholder" \
                  "$out/libexec/goodvibes/launch.sh" \
                  "$out/bin/goodvibes" \
                  "$out/bin/goodvibes-agent" \
                  "$out/bin/goodvibes-daemon"; then
                  echo "Unreplaced placeholder $placeholder found in installed artifacts" >&2
                  exit 1
                fi
              done
              runHook postInstallCheck
            '';

            meta = with lib; {
              description = "GoodVibes multi-surface AI platform with Jev judgment";
              homepage = "https://github.com/mgd34msu/goodvibes";
              license = licenses.mit;
              mainProgram = "goodvibes";
              platforms = supportedSystems;
            };
          });

        goodvibesPkg = mkGoodvibes { };
      in
      {
        devShells.default = pkgs.mkShell {
          name = "goodvibes-dev";
          packages = pinnedToolchain ++ [ pkgs.cacert ];

          shellHook = ''
            echo "GoodVibes v${version} dev shell (${system}) — Bun $(bun --version)"
          '';
        };

        packages = {
          default = goodvibesPkg;
          goodvibes = goodvibesPkg;
        };

        apps = {
          default = {
            type = "app";
            program = "${goodvibesPkg}/bin/goodvibes";
          };
          goodvibes = {
            type = "app";
            program = "${goodvibesPkg}/bin/goodvibes";
          };
          agent = {
            type = "app";
            program = "${goodvibesPkg}/bin/goodvibes-agent";
          };
          daemon = {
            type = "app";
            program = "${goodvibesPkg}/bin/goodvibes-daemon";
          };
        };
      });
}
