{
  description = "Celebrate Today - Pebble watchapp for celebratetoday.app";

  inputs = {
    pebble.url = "github:pebble-dev/pebble.nix";
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    nixpkgs-unstable.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };


  outputs =
    {
      self,
      pebble,
      nixpkgs,
      nixpkgs-unstable,
      flake-utils,
      ...
    }:
    flake-utils.lib.eachDefaultSystem (
      system:
      let
        pkgs = import nixpkgs {
          inherit system;
          config.allowUnfree = true;
        };
        pkgs-unstable = import nixpkgs-unstable {
          inherit system;
          config.allowUnfree = true;
        };
      in
      {
        devShells.default = pebble.pebbleEnv.${system} {
          # Extra packages available inside `nix develop`
          packages = [
            pkgs.python3
            pkgs.python3Packages.virtualenv
          ];
        };
      }
    );
}
