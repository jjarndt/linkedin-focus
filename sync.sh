#!/usr/bin/env bash
# Sync extension/ (source of truth) into the generated Safari project Resources dir.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$ROOT/extension/"
SAFARI_PROJECT="$ROOT/SafariProject"

# Locate the Resources dir by finding the converter-produced manifest.json.
# Build products (build/, DerivedData/, *.appex bundles) also contain a
# Resources/manifest.json copy — exclude them, and refuse to guess if the
# match is still ambiguous.
# Match paths relative to SafariProject so an ancestor of the checkout
# named build or DerivedData does not exclude the whole project.
MATCHES="$(
  cd "$SAFARI_PROJECT" 2>/dev/null &&
  find . -type f -name manifest.json \
    -path "*/Resources/manifest.json" \
    -not -path "*/build/*" -not -path "*/DerivedData/*" -not -path "*.appex/*" \
    2>/dev/null
)" || MATCHES=""

if [[ -z "${MATCHES:-}" ]]; then
  echo "Error: no Resources/manifest.json found under $SAFARI_PROJECT." >&2
  echo "Run Phase C (xcrun safari-web-extension-converter) first." >&2
  exit 1
fi

if [[ "$(wc -l <<<"$MATCHES")" -gt 1 ]]; then
  echo "Error: multiple Resources/manifest.json candidates found under $SAFARI_PROJECT:" >&2
  echo "$MATCHES" >&2
  echo "Remove the stale copies (or narrow the find) so the sync target is unambiguous." >&2
  exit 1
fi

MANIFEST="$SAFARI_PROJECT/${MATCHES#./}"

DEST="$(dirname "$MANIFEST")"
PROJECT_DIR="$(dirname "$(dirname "$DEST")")"
PROJECT="$PROJECT_DIR/$(basename "$PROJECT_DIR").xcodeproj/project.pbxproj"

if [[ ! -f "$PROJECT" ]]; then
  echo "Error: no Xcode project found at $PROJECT." >&2
  exit 1
fi

# Check the build phase before rsync can leave Xcode with missing resources.
EXTENSION_TARGET="$(basename "$(dirname "$DEST")")"
plutil -convert xml1 -o - "$PROJECT" |
  /usr/bin/python3 "$ROOT/scripts/validate-safari-resources.py" "$SRC" "$EXTENSION_TARGET" "$PROJECT_DIR"

rsync -av --checksum --delete "$SRC" "$DEST/"
echo "Synced extension/ -> $DEST"
