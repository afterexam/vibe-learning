#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

for f in *.mjs eval/*.mjs mac/*.mjs scripts/*.mjs test/*.mjs vendor/vl-*.js; do
  [ -f "$f" ] || continue
  echo "node --check $f"
  node --check "$f"
done

for f in install.sh scripts/*.sh .githooks/pre-commit; do
  [ -f "$f" ] || continue
  echo "bash -n $f"
  bash -n "$f"
done

for f in package.json plugin.json mcp_config.json eval/questions.json; do
  [ -f "$f" ] || continue
  echo "json parse $f"
  node -e 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))' "$f"
done

if [ -f "install.ps1" ]; then
  if command -v pwsh >/dev/null 2>&1; then
    echo "pwsh Parser::ParseFile install.ps1"
    VL_PS1_FILE="$ROOT/install.ps1" pwsh -NoProfile -NonInteractive -Command '
      $ErrorActionPreference = "Stop"
      $tokens = $null
      $errors = $null
      [void][System.Management.Automation.Language.Parser]::ParseFile($env:VL_PS1_FILE, [ref]$tokens, [ref]$errors)
      if ($errors -and $errors.Count -gt 0) {
        foreach ($err in $errors) {
          [Console]::Error.WriteLine($err.ToString())
        }
        exit 1
      }
    '
  elif [ -n "${CI:-}" ] && [ "${CI}" != "false" ] && [ "${CI}" != "0" ]; then
    echo "error: pwsh is required in CI to check install.ps1" >&2
    exit 1
  else
    echo "warning: pwsh not found; skipping PowerShell syntax check for install.ps1" >&2
  fi
fi
