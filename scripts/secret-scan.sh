#!/usr/bin/env bash
# Fail closed on staged secrets. Scans with the gitleaks version pinned in
# scripts/gitleaks.mjs, so every machine runs the same rules and a missing
# scanner fails the commit instead of skipping the check.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"

if git diff --cached --quiet --diff-filter=ACM; then
  echo "[secret-scan] no staged files to scan."
  exit 0
fi

# Scan exactly what is staged: materialize staged blobs (added/copied/
# modified; deletions have no content to scan) into a temp dir and scan it.
tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT

# NOTE: read -d '' (NUL delimiter) works on bash 3.2 (macOS system bash);
# mapfile is NOT available there, so a while-loop is used instead.
git diff --cached --name-only -z --diff-filter=ACM | while IFS= read -r -d '' f; do
  [ -n "$f" ] || continue
  mkdir -p "$tmpdir/$(dirname "$f")"
  git show ":$f" > "$tmpdir/$f"
done

# --redact keeps the matched value out of the log; --verbose still names the
# file, line and rule so the finding can be fixed. Run inside the staged copy
# so paths are repo-relative. gitleaks exits 1 on any leak, which fails the
# hook.
( cd "$tmpdir" && node "$root/scripts/gitleaks.mjs" dir . --redact --no-banner --verbose )
echo "[secret-scan] gitleaks found no leaks in staged files."
