#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

for f in *.mjs eval/*.mjs mac/*.mjs test/*.mjs; do
  [ -f "$f" ] || continue
  echo "node --check $f"
  node --check "$f"
done

for f in install.sh scripts/*.sh .githooks/pre-commit; do
  [ -f "$f" ] || continue
  echo "bash -n $f"
  bash -n "$f"
done
