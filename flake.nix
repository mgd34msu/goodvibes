{
  description = "GoodVibes AI Platform — reproducible Linux and macOS toolchain and runnable packages (Windows stays WSL-only)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachSystem [
      "x86_64-linux"
      "aarch64-linux"
      "x86_64-darwin"
      "aarch64-darwin"
    ] (system:
      let
        pkgs = import nixpkgs { inherit system; };
        version = "3.8.0";
        isLinux = pkgs.stdenv.isLinux;
        runtimePath = pkgs.lib.makeBinPath (
          [
            pkgs.bun
            pkgs.nodejs_22
            pkgs.coreutils
            pkgs.git
            pkgs.ripgrep
            pkgs.python3
          ] ++ pkgs.lib.optionals isLinux [
            pkgs.bubblewrap
          ]
        );
        goodvibesPkg = pkgs.stdenvNoCC.mkDerivation {
          pname = "goodvibes";
          inherit version;
          src = self;
          nativeBuildInputs = [ pkgs.makeWrapper ];
          dontBuild = true;
          installPhase = ''
            mkdir -p $out/share/goodvibes $out/libexec/goodvibes $out/bin
            cp -r package.json bun.lock tsconfig.json tsconfig.base.json packages products docs scripts $out/share/goodvibes/
            for optional_dir in patches vendor; do
              if [ -d "$optional_dir" ]; then
                cp -r "$optional_dir" $out/share/goodvibes/
              fi
            done
            if [ -d node_modules ]; then
              cp -r node_modules $out/share/goodvibes/
            fi

            cat > $out/libexec/goodvibes/launch.sh <<'LAUNCHER'
#!/usr/bin/env bash
set -euo pipefail
ENTRY="$1"
shift
SRC_ROOT="@OUT@/share/goodvibes"
if [ -d "$SRC_ROOT/node_modules" ]; then
  exec "@BUN@/bin/bun" run "$SRC_ROOT/$ENTRY" "$@"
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
      rmdir "$LOCK_DIR" 2>/dev/null || true
      LOCKED=0
    fi
  }
  trap cleanup EXIT
  # Serialize first-launch initialization across concurrent invocations using an atomic mkdir lock.
  for _ in $(seq 1 300); do
    if mkdir "$LOCK_DIR" 2>/dev/null; then
      LOCKED=1
      break
    fi
    if [ -f "$READY_FILE" ]; then
      break
    fi
    sleep 0.2
  done
  if [ ! -f "$READY_FILE" ]; then
    if [ "$LOCKED" -ne 1 ]; then
      echo "Timed out waiting for GoodVibes Nix cache initialization lock: $LOCK_DIR" >&2
      exit 1
    fi
    # Clean any partial directory from an interrupted previous run before initializing.
    if [ -e "$CACHE_ROOT" ]; then
      chmod -R u+w "$CACHE_ROOT" 2>/dev/null || true
      rm -rf "$CACHE_ROOT"
    fi
    # Create TMP_DIR inside CACHE_PARENT (same filesystem) so mv is an atomic rename(2).
    TMP_DIR="$(mktemp -d "$CACHE_PARENT/.init-@VERSION@.XXXXXX")"
    cp -R --no-preserve=mode "$SRC_ROOT/." "$TMP_DIR/"
    chmod -R u+w "$TMP_DIR"
    (cd "$TMP_DIR" && "@BUN@/bin/bun" install --frozen-lockfile --ignore-scripts >/dev/null 2>&1 || "@BUN@/bin/bun" install --frozen-lockfile)
    touch "$TMP_DIR/.ready"
    mv "$TMP_DIR" "$CACHE_ROOT"
    TMP_DIR=""
  fi
  cleanup
  trap - EXIT
fi
exec "@BUN@/bin/bun" run "$CACHE_ROOT/$ENTRY" "$@"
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
          '';
          meta = with pkgs.lib; {
            description = "GoodVibes multi-surface AI platform with Jev judgment";
            homepage = "https://github.com/mgd34msu/goodvibes";
            license = licenses.mit;
            mainProgram = "goodvibes";
            platforms = [
              "x86_64-linux"
              "aarch64-linux"
              "x86_64-darwin"
              "aarch64-darwin"
            ];
          };
        };
      in
      {
        devShells.default = pkgs.mkShell {
          name = "goodvibes-dev";
          packages = [
            pkgs.bun
            pkgs.nodejs_22
            pkgs.git
            pkgs.jq
            pkgs.ripgrep
            pkgs.python3
          ] ++ pkgs.lib.optionals isLinux [
            pkgs.bubblewrap
          ];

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
