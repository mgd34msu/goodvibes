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
        isLinux = pkgs.stdenv.isLinux;
        runtimePath = pkgs.lib.makeBinPath (
          [
            pkgs.bun
            pkgs.nodejs_22
            pkgs.git
            pkgs.ripgrep
            pkgs.python3
          ] ++ pkgs.lib.optionals isLinux [
            pkgs.bubblewrap
          ]
        );
        goodvibesPkg = pkgs.stdenvNoCC.mkDerivation {
          pname = "goodvibes";
          version = "3.8.0";
          src = self;
          nativeBuildInputs = [ pkgs.makeWrapper ];
          dontBuild = true;
          installPhase = ''
            mkdir -p $out/share/goodvibes $out/bin
            cp -r package.json bun.lock tsconfig.json tsconfig.base.json packages products docs scripts $out/share/goodvibes/
            for optional_dir in patches vendor; do
              if [ -d "$optional_dir" ]; then
                cp -r "$optional_dir" $out/share/goodvibes/
              fi
            done
            if [ -d node_modules ]; then
              cp -r node_modules $out/share/goodvibes/
            else
              echo "WARNING: node_modules not present in flake source; run inside 'nix develop' after 'bun install --frozen-lockfile' or pass a vendored checkout." >&2
            fi

            makeWrapper ${pkgs.bun}/bin/bun $out/bin/goodvibes \
              --prefix PATH : "${runtimePath}" \
              --set GOODVIBES_NIX_PACKAGE "1" \
              --add-flag run \
              --add-flag "$out/share/goodvibes/products/tui/src/main.ts"

            makeWrapper ${pkgs.bun}/bin/bun $out/bin/goodvibes-agent \
              --prefix PATH : "${runtimePath}" \
              --set GOODVIBES_NIX_PACKAGE "1" \
              --add-flag run \
              --add-flag "$out/share/goodvibes/products/agent/src/main.ts"

            makeWrapper ${pkgs.bun}/bin/bun $out/bin/goodvibes-daemon \
              --prefix PATH : "${runtimePath}" \
              --set GOODVIBES_NIX_PACKAGE "1" \
              --add-flag run \
              --add-flag "$out/share/goodvibes/products/daemon/src/cli/entrypoint.ts"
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
            echo "GoodVibes v3.8.0 dev shell (${system}) — Bun $(bun --version)"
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
