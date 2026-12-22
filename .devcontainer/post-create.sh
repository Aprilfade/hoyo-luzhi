#!/usr/bin/env bash
set -euo pipefail

# Cloud-only dev bootstrap: CPU tests/typechecking work here; NVENC/UI E2E needs a GPU Windows runner.
sudo apt-get update
sudo apt-get install -y --no-install-recommends ffmpeg fonts-noto-cjk python3
sudo npm install -g pnpm@11.5.0

cd /workspaces/biliLive-tools
pnpm install --no-frozen-lockfile --ignore-scripts

# Warm up and verify the non-GPU checks used by .github/workflows/ci.yml.
pnpm --filter @biliLive-tools/shared run typecheck
cd packages/shared
node ../../node_modules/vitest/vitest.mjs run
