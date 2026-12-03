{
  description = "GoodVibes AI Platform — reproducible Linux and macOS toolchain and packages (Windows stays WSL-only)";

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
          ] ++ pkgs.lib.optionals isLinux [
            pkgs.bubblewrap
          ];

          # Pin offline catalog usage in reproducible builds/shells by default
          GOODVIBES_OFFLINE_CATALOG = "1";
          shellHook = ''
            echo "GoodVibes v3.8.0 dev shell (${system}) — Bun $(bun --version)"
          '';
        };

        packages.default = pkgs.stdenvNoCC.mkDerivation {
          pname = "goodvibes-workspace";
          version = "3.8.0";
          src = self;
          nativeBuildInputs = [ pkgs.bun pkgs.nodejs_22 ];
          dontBuild = true;
          installPhase = ''
            mkdir -p $out/share/goodvibes
            cp -r package.json packages products docs scripts $out/share/goodvibes/
          '';
          meta = with pkgs.lib; {
            description = "GoodVibes multi-surface AI platform with Jev judgment";
            homepage = "https://github.com/mgd34msu/goodvibes";
            license = licenses.mit;
            platforms = [
              "x86_64-linux"
              "aarch64-linux"
              "x86_64-darwin"
              "aarch64-darwin"
            ];
          };
        };
      });
}
