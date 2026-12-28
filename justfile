default:
    @just --list

# Create .env and approve .envrc, after cloning
setup:
    [ -f .env ] || cp .env.example .env
    direnv allow .

install:
    bun install --frozen-lockfile

test *args: install
    bun test {{ args }}

lint: install
    bunx biome check .
    nixfmt --check flake.nix
    special check

typecheck: install
    bunx tsc --noEmit

# Everything CI runs
check: lint typecheck test
