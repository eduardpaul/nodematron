#!/bin/sh
# What the repo's commands need without Docker: Bun (the pinned version) as .tools/bun, the
# packages in node_modules/, and a services/ to start from (a copy of starter/, if there is none).
# Run it after a clone and after an upgrade that changes package.json.
#   tools/setup.sh        (or: npm run setup)
# Bun: .tools/bun if it is already the right version; else `bun` on PATH if it is; else the release
# from github.com/oven-sh/bun, checked against its SHASUMS256.txt (needs curl and unzip).
set -e
cd "$(dirname "$0")/.."
BUN_VERSION=1.4.5

have() { [ -x "$1" ] && [ "$("$1" --version 2>/dev/null)" = "$BUN_VERSION" ]; }
if have .tools/bun; then
  echo "bun $BUN_VERSION: .tools/bun"
elif command -v bun >/dev/null 2>&1 && have "$(command -v bun)"; then
  mkdir -p .tools && ln -sf "$(command -v bun)" .tools/bun
  echo "bun $BUN_VERSION: .tools/bun -> $(command -v bun)"
else
  case "$(uname -s)-$(uname -m)" in
    Linux-aarch64|Linux-arm64) asset=bun-linux-aarch64 ;;
    Linux-x86_64) asset=bun-linux-x64 ;;
    Darwin-arm64) asset=bun-darwin-aarch64 ;;
    Darwin-x86_64) asset=bun-darwin-x64 ;;
    *) echo "no Bun build for $(uname -s) $(uname -m): install Bun $BUN_VERSION and link it as .tools/bun" >&2; exit 1 ;;
  esac
  url="https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION"
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  echo "downloading $url/$asset.zip"
  curl -fsSL -o "$tmp/$asset.zip" "$url/$asset.zip"
  curl -fsSL -o "$tmp/SHASUMS256.txt" "$url/SHASUMS256.txt"
  grep " $asset.zip\$" "$tmp/SHASUMS256.txt" > "$tmp/sum"
  if command -v sha256sum >/dev/null 2>&1; then (cd "$tmp" && sha256sum -c sum); else (cd "$tmp" && shasum -a 256 -c sum); fi
  unzip -q "$tmp/$asset.zip" -d "$tmp"
  mkdir -p .tools && mv "$tmp/$asset/bun" .tools/bun && chmod +x .tools/bun
  echo "bun $(.tools/bun --version): .tools/bun"
fi
# the framework's packages, as package-lock.json pins them
.tools/bun install --frozen-lockfile
# the framework by its package name (`import … from "nodematron"`), for Node and TypeScript: Bun
# needs none (runtime/pin.ts). In node_modules, as an installed package would be.
ln -sfn .. node_modules/nodematron
# your automations: a copy of the starter on a new clone (never touched once it exists)
if [ ! -e services ]; then
  cp -R starter services
  echo "services/: a copy of starter/, for your automations (not in git)"
fi
# your services' own packages, if they have any
if [ -f services/package.json ] && .tools/bun -e 'const p = require(process.argv[1]); process.exit(Object.keys({ ...p.dependencies, ...p.optionalDependencies }).length ? 0 : 1)' "$PWD/services/package.json"; then
  (cd services && ../.tools/bun install)
fi
echo "ready: npm test (or .tools/bun test/run.ts); a broker for npm run dev: npm run broker"
