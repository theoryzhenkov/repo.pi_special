{
  description = "Pi extension that routes SPECial docs into a coding agent's context";

  inputs = {
    theor-project.url = "github:theoryzhenkov/repo.nix_project";
    # Declared so that a flake using this one can override it.
    nixpkgs.follows = "theor-project/nixpkgs";
  };

  outputs =
    { self, theor-project, ... }:
    theor-project.lib.mkProject {
      inherit self;
      families = [
        "ts"
      ];

      perSystem =
        { pkgs, system }:
        let
          inherit (pkgs) lib;
          # The same binary as in the dev shell.
          special = theor-project.inputs.special.packages.${system}.special;
          pi-special = pkgs.stdenvNoCC.mkDerivation {
            pname = "pi-special";
            inherit (lib.importJSON ./package.json) version;
            src = lib.fileset.toSource {
              root = ./.;
              fileset = lib.fileset.unions [
                ./LICENSE
                ./README.md
                ./package.json
                ./src
              ];
            };
            dontBuild = true;
            # Pi loads the TypeScript as it is, and provides the peer dependencies itself.
            installPhase = ''
              runHook preInstall
              substituteInPlace src/default-bin.ts \
                --replace-fail 'DEFAULT_SPECIAL_BIN = "special"' 'DEFAULT_SPECIAL_BIN = "${lib.getExe special}"'
              mkdir $out
              cp -r . $out/
              runHook postInstall
            '';
            meta = {
              description = "Pi extension that routes SPECial docs into a coding agent's context";
              homepage = "https://github.com/theoryzhenkov/repo.pi_special";
              license = lib.licenses.mit;
            };
          };
        in
        {
          packages = {
            inherit pi-special;
            default = pi-special;
          };
          checks = { inherit pi-special; };
        };
    };
}
