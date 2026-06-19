#!/usr/bin/env bash
# build.sh — converts a Docker image to a browser-runnable WASM bundle.
#
# Prerequisites:
#   brew install go
#   go install github.com/ktock/container2wasm/cmd/c2w@latest
#   export PATH="$PATH:$(go env GOPATH)/bin"   # also add to ~/.zshrc
#
# Usage:
#   ./build.sh                      # builds Dockerfile.example → static/out.wasm
#   ./build.sh ghcr.io/nreca-bts/microgridup:main   # builds real image

set -euo pipefail

IMAGE="${1:-}"
STATIC_DIR="$(dirname "$0")/static"

if [ -z "$IMAGE" ]; then
  # Build the local example image first
  echo "==> Building example Docker image..."
  docker build -f "$(dirname "$0")/Dockerfile.example" -t microgridup-example "$(dirname "$0")"
  IMAGE="microgridup-example"
fi

echo "==> Converting '$IMAGE' to browser WASM (--to-js mode)..."
echo "    First run pulls Emscripten/gcc/Linux base images and compiles QEMU."
echo "    Expect 10–30 min the first time; subsequent runs use Docker layer cache."
echo ""
# --to-js produces out.wasm + out.js + load.js + arg-module.js in the output dir.
#
# c2w's embedded Dockerfile defaults to cloning container2wasm tag v0.8.4 for
# build assets, but that tag has since been deleted upstream (no tags remain
# on github.com/ktock/container2wasm at all). Override to clone `main` instead.
c2w --to-js --build-arg SOURCE_REPO_VERSION=main "$IMAGE" "$STATIC_DIR/"

echo ""
echo "Done. Run:  python server.py"
echo "Then open:  http://localhost:8080"
