#!/usr/bin/env sh
# BloodWorker (https://bloodworker.dev) + Blood installer
# Usage:
#   curl -fsSL https://bloodworker.dev/install.sh | sh
# Options (env or args):
#   BLOODWORKER_INSTALL_DIR=$HOME/.bloodworker   Install root
#   BLOODWORKER_VERSION=3.2.2                     Pinned release version (default: 3.2.2)
#   BLOOD_VERSION=0.0.30                         Pinned Blood compiler version (default: 0.0.30)
#   BLOODWORKER_REF=<ref>                        Explicit git ref/tag override (e.g. main)
#   BLOODWORKER_ALLOW_UNVERIFIED_TAG=1           Allow fallback to unverified tag archive if release asset/SHA256SUMS is 404
#   BLOODWORKER_SKIP_BLOOD=1 | --skip-blood      Skip installing Blood toolchain
#   BLOODWORKER_LOCAL_SRC=/path | --local        Install from a local BloodWorker checkout
#   --install-skill                              Install SKILL.md to ~/.agents/skills/bloodworker/ (+ ~/.claude/skills/bloodworker/ if ~/.claude exists)

set -eu

INSTALL_DIR="${BLOODWORKER_INSTALL_DIR:-$HOME/.bloodworker}"
BLOODWORKER_VERSION="${BLOODWORKER_VERSION:-3.2.2}"
BLOOD_VERSION="${BLOOD_VERSION:-0.0.30}"
BW_REF="${BLOODWORKER_REF:-}"
ALLOW_UNVERIFIED_TAG="${BLOODWORKER_ALLOW_UNVERIFIED_TAG:-0}"
SKIP_BLOOD="${BLOODWORKER_SKIP_BLOOD:-0}"
LOCAL_SRC="${BLOODWORKER_LOCAL_SRC:-}"
INSTALL_SKILL=0
REPO="JamesFincher/bloodworker"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --skip-blood) SKIP_BLOOD=1 ;;
    --install-skill) INSTALL_SKILL=1 ;;
    --allow-unverified-tag) ALLOW_UNVERIFIED_TAG=1 ;;
    --local)
      shift
      LOCAL_SRC="${1:-.}"
      ;;
    --dir)
      shift
      INSTALL_DIR="${1:?missing dir}"
      ;;
    --version)
      shift
      BLOODWORKER_VERSION="${1:?missing version}"
      ;;
    --blood-version)
      shift
      BLOOD_VERSION="${1:?missing blood version}"
      ;;
    --ref)
      shift
      BW_REF="${1:?missing ref}"
      ;;
    -h|--help)
      echo "BloodWorker installer (bloodworker.dev) — installs Blood + BloodWorker CLI into $INSTALL_DIR"
      echo "Options: --skip-blood --install-skill --allow-unverified-tag --local PATH --dir PATH --version VER --ref REF"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
  shift
done

BW_VER="${BLOODWORKER_VERSION#v}"

say() { printf '==> %s\n' "$1"; }

# 0. Enforce Node.js >= 20 upfront
if ! command -v node >/dev/null 2>&1; then
  echo "error: Node.js (>= 20) is required to run bloodworker." >&2
  exit 1
fi

NODE_VER_RAW="$(node -v 2>/dev/null || true)"
NODE_VER="${NODE_VER_RAW#v}"
NODE_MAJOR="${NODE_VER%%.*}"
case "$NODE_MAJOR" in
  ''|*[!0-9]*)
    echo "error: unable to parse Node.js version '${NODE_VER_RAW}' (Node.js >= 20 is required)." >&2
    exit 1
    ;;
esac
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "error: Node.js >= 20 is required (found ${NODE_VER_RAW}). Please upgrade Node.js and retry." >&2
  exit 1
fi

validate_tarball() {
  _archive="$1"
  tar -tvzf "$_archive" > "${_archive}.vlist"
  while IFS= read -r _line; do
    case "$_line" in
      l*|h*|b*|c*|p*|s*|*"->"*)
        echo "error: refusing archive with unsafe non-regular entry (symlink/hardlink/device/fifo): $_line" >&2
        exit 1
        ;;
      *" /"*|*" .."|*" ../"*|*"/.."|*"/../"*)
        echo "error: refusing archive with unsafe path entry: $_line" >&2
        exit 1
        ;;
    esac
  done < "${_archive}.vlist"
  tar -tzf "$_archive" > "${_archive}.list"
  while IFS= read -r _entry; do
    case "$_entry" in
      /*|..|../*|*/..|*/../*)
        echo "error: refusing archive with unsafe path entry: $_entry" >&2
        exit 1
        ;;
    esac
  done < "${_archive}.list"
}

atomic_symlink() {
  _target="$1"
  _link="$2"
  _tmp="${_link}.tmp.$$"
  rm -f "$_tmp"
  ln -s "$_target" "$_tmp"
  node -e 'const fs = require("node:fs"); fs.renameSync(process.argv[1], process.argv[2]);' "$_tmp" "$_link"
}

verify_sha256() {
  _file="$1"
  _sums="$2"
  _asset="$3"
  _expected="$(awk -v f="$_asset" '{ fname=$2; sub(/^\*/, "", fname); sub(/^.*\//, "", fname); if (fname == f) { print tolower($1); exit } }' "$_sums")"
  case "$_expected" in
    ''|*[!0-9a-f]*)
      echo "error: missing or invalid SHA-256 entry for ${_asset} in SHA256SUMS.txt" >&2
      exit 1
      ;;
  esac
  if [ "${#_expected}" -ne 64 ]; then
    echo "error: unexpected SHA-256 digest length for ${_asset} in SHA256SUMS.txt" >&2
    exit 1
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    _actual="$(sha256sum "$_file" | awk '{print tolower($1)}')"
  elif command -v shasum >/dev/null 2>&1; then
    _actual="$(shasum -a 256 "$_file" | awk '{print tolower($1)}')"
  else
    echo "error: neither sha256sum nor shasum found; refusing unverified release download." >&2
    exit 1
  fi
  if [ "$_actual" != "$_expected" ]; then
    echo "error: SHA-256 checksum mismatch for ${_asset} (expected ${_expected}, got ${_actual})" >&2
    exit 1
  fi
  say "Verified SHA-256 checksum for ${_asset}"
}

# 1. Ensure exact pinned Blood toolchain (0.0.30) is installed & active
if [ "$SKIP_BLOOD" != "1" ]; then
  _blood_bin=""
  if [ -x "$HOME/.blood/bin/blood" ]; then
    _blood_bin="$HOME/.blood/bin/blood"
  elif command -v blood >/dev/null 2>&1; then
    _blood_bin="$(command -v blood)"
  fi
  _blood_cur=""
  if [ -n "$_blood_bin" ]; then
    _blood_cur="$("$_blood_bin" --version 2>/dev/null | awk '{for(i=1;i<=NF;i++) if ($i ~ /^v?[0-9]+\.[0-9]+\.[0-9]+/) { sub(/^v/, "", $i); print $i; exit }}' || true)"
  fi
  if [ "$_blood_cur" = "$BLOOD_VERSION" ]; then
    say "Pinned Blood v${BLOOD_VERSION} toolchain already active (${_blood_bin})"
  else
    if [ -n "$_blood_cur" ]; then
      say "Found Blood v${_blood_cur}; installing and pinning Blood v${BLOOD_VERSION} from https://blood-lang.org/install.sh"
    else
      say "Installing pinned Blood v${BLOOD_VERSION} toolchain from https://blood-lang.org/install.sh"
    fi
    curl -fsSL https://blood-lang.org/install.sh | sh -s -- --version "$BLOOD_VERSION"
  fi
fi

# 1b. Non-blocking checks for Cloudflare `cf` and `wrangler` CLIs
if command -v cf >/dev/null 2>&1; then
  say "cf CLI detected ($(command -v cf))"
else
  say "Optional: Cloudflare 'cf' CLI not found — install with 'npm i -g cf' for zero-manual-setup deploys"
fi

if command -v wrangler >/dev/null 2>&1; then
  say "wrangler CLI detected ($(command -v wrangler))"
else
  say "Optional: Cloudflare 'wrangler' CLI not found — install with 'npm i -g wrangler' for local workerd dev & E2E"
fi

# 2. Fetch or copy BloodWorker CLI runtime into staging area
mkdir -p "$INSTALL_DIR/.staging" "$INSTALL_DIR/releases"
STAGE_DIR="$INSTALL_DIR/.staging/$$"
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR"
trap 'rm -rf "$STAGE_DIR"' EXIT

STAMP="$(date +%Y%m%d%H%M%S)"
if [ -n "$LOCAL_SRC" ]; then
  SRC_ROOT="$(cd "$LOCAL_SRC" && pwd)"
  RELEASE_ID="local-${BW_VER}-${STAMP}-$$"
  say "Installing BloodWorker from local checkout: $SRC_ROOT"
else
  if [ -n "$BW_REF" ]; then
    SAFE_REF="$(printf '%s' "$BW_REF" | tr '/:' '--')"
    RELEASE_ID="ref-${SAFE_REF}-${STAMP}-$$"
    TARBALL_URL="https://github.com/${REPO}/archive/${BW_REF}.tar.gz"
    say "Downloading BloodWorker (ref ${BW_REF}) from ${TARBALL_URL}"
    curl -fsSL "$TARBALL_URL" -o "$STAGE_DIR/bloodworker.tar.gz"
  else
    RELEASE_ID="v${BW_VER}-${STAMP}-$$"
    ASSET_NAME="bloodworker-v${BW_VER}-cli.tar.gz"
    RELEASE_BASE="https://github.com/${REPO}/releases/download/v${BW_VER}"
    ASSET_URL="${RELEASE_BASE}/${ASSET_NAME}"
    SUMS_URL="${RELEASE_BASE}/SHA256SUMS.txt"
    say "Downloading pinned BloodWorker v${BW_VER} from ${ASSET_URL}"
    HTTP_CODE="$(curl -sSL -w '%{http_code}' -o "$STAGE_DIR/bloodworker.tar.gz" "$ASSET_URL" || true)"
    if [ "$HTTP_CODE" = "200" ]; then
      SUMS_CODE="$(curl -sSL -w '%{http_code}' -o "$STAGE_DIR/SHA256SUMS.txt" "$SUMS_URL" || true)"
      if [ "$SUMS_CODE" = "200" ]; then
        verify_sha256 "$STAGE_DIR/bloodworker.tar.gz" "$STAGE_DIR/SHA256SUMS.txt" "$ASSET_NAME"
      elif [ "$SUMS_CODE" = "404" ]; then
        if [ "$ALLOW_UNVERIFIED_TAG" = "1" ]; then
          say "Warning: SHA256SUMS.txt not found (HTTP 404); continuing because --allow-unverified-tag / BLOODWORKER_ALLOW_UNVERIFIED_TAG=1 is set"
        else
          echo "error: SHA256SUMS.txt not found at ${SUMS_URL} (HTTP 404); refusing unverified release download. Pass --allow-unverified-tag (or BLOODWORKER_ALLOW_UNVERIFIED_TAG=1) or --ref <git-ref> to opt in explicitly." >&2
          exit 1
        fi
      else
        echo "error: failed to download ${SUMS_URL} (HTTP ${SUMS_CODE:-000}); refusing unverified release download." >&2
        exit 1
      fi
    elif [ "$HTTP_CODE" = "404" ]; then
      if [ "$ALLOW_UNVERIFIED_TAG" = "1" ]; then
        TAG_URL="https://github.com/${REPO}/archive/refs/tags/v${BW_VER}.tar.gz"
        say "Release asset ${ASSET_NAME} not found (HTTP 404); falling back to unverified tag ${TAG_URL} (--allow-unverified-tag)"
        curl -fsSL "$TAG_URL" -o "$STAGE_DIR/bloodworker.tar.gz"
      else
        echo "error: pinned release asset ${ASSET_NAME} not found at ${ASSET_URL} (HTTP 404); refusing unverified tag fallback. Pass --allow-unverified-tag (or BLOODWORKER_ALLOW_UNVERIFIED_TAG=1) or --ref <git-ref> to opt in explicitly." >&2
        exit 1
      fi
    else
      echo "error: failed to download ${ASSET_URL} (HTTP ${HTTP_CODE:-000})" >&2
      exit 1
    fi
  fi

  validate_tarball "$STAGE_DIR/bloodworker.tar.gz"
  EXTRACT_DIR="$STAGE_DIR/extract"
  mkdir -p "$EXTRACT_DIR"
  tar -xzf "$STAGE_DIR/bloodworker.tar.gz" -C "$EXTRACT_DIR"
  if [ -f "$EXTRACT_DIR/package.json" ] && [ -d "$EXTRACT_DIR/bin" ]; then
    SRC_ROOT="$EXTRACT_DIR"
  else
    SRC_ROOT="$(find "$EXTRACT_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  fi
  if [ -z "$SRC_ROOT" ] || [ ! -d "$SRC_ROOT/bin" ] || [ ! -d "$SRC_ROOT/cli" ]; then
    echo "error: archive does not contain a valid BloodWorker layout (missing bin/ or cli/)." >&2
    exit 1
  fi
fi

# 3. Stage immutable release, verify BEFORE flipping current/previous or writing bin/ shims
STAGED_RELEASE="$STAGE_DIR/release"
mkdir -p "$STAGED_RELEASE"
cp -R "$SRC_ROOT/bin" "$STAGED_RELEASE/bin"
cp -R "$SRC_ROOT/cli" "$STAGED_RELEASE/cli"
if [ -d "$SRC_ROOT/runtime" ]; then
  cp -R "$SRC_ROOT/runtime" "$STAGED_RELEASE/runtime"
fi
cp "$SRC_ROOT/package.json" "$STAGED_RELEASE/package.json"
if [ -d "$SRC_ROOT/skills" ]; then
  cp -R "$SRC_ROOT/skills" "$STAGED_RELEASE/skills"
fi
chmod +x "$STAGED_RELEASE/bin/bloodworker.mjs"

RELEASE_DIR="$INSTALL_DIR/releases/${RELEASE_ID}"
mv "$STAGED_RELEASE" "$RELEASE_DIR"

say "Verifying staged BloodWorker release before activation"
if ! node "$RELEASE_DIR/bin/bloodworker.mjs" guide list >/dev/null; then
  echo "error: pre-activation CLI verification failed; removing staged release and leaving prior installation untouched." >&2
  rm -rf "$RELEASE_DIR"
  exit 1
fi

PREV_TARGET=""
if [ -L "$INSTALL_DIR/current" ]; then
  PREV_TARGET="$(readlink "$INSTALL_DIR/current")"
  atomic_symlink "$PREV_TARGET" "$INSTALL_DIR/previous"
fi
atomic_symlink "releases/${RELEASE_ID}" "$INSTALL_DIR/current"

# 4. Install executable shims pointing through current/
mkdir -p "$INSTALL_DIR/bin"
cat > "$STAGE_DIR/shim" <<'EOF'
#!/usr/bin/env sh
DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
exec node "$DIR/current/bin/bloodworker.mjs" "$@"
EOF
chmod +x "$STAGE_DIR/shim"
cp "$STAGE_DIR/shim" "$INSTALL_DIR/bin/bloodworker.tmp.$$" && mv "$INSTALL_DIR/bin/bloodworker.tmp.$$" "$INSTALL_DIR/bin/bloodworker"
cp "$STAGE_DIR/shim" "$INSTALL_DIR/bin/bw.tmp.$$" && mv "$INSTALL_DIR/bin/bw.tmp.$$" "$INSTALL_DIR/bin/bw"

# 5. Multi-IDE Agent Skill install
if [ "$INSTALL_SKILL" = "1" ] && [ -f "$INSTALL_DIR/current/skills/bloodworker/SKILL.md" ]; then
  SKILL_DEST="$HOME/.agents/skills/bloodworker"
  mkdir -p "$SKILL_DEST"
  cp "$INSTALL_DIR/current/skills/bloodworker/SKILL.md" "$SKILL_DEST/SKILL.md"
  say "Installed AI agent skill to $SKILL_DEST/SKILL.md"
  if [ -d "$HOME/.claude" ]; then
    CLAUDE_SKILL_DEST="$HOME/.claude/skills/bloodworker"
    mkdir -p "$CLAUDE_SKILL_DEST"
    cp "$INSTALL_DIR/current/skills/bloodworker/SKILL.md" "$CLAUDE_SKILL_DEST/SKILL.md"
    say "Installed Claude Code skill to $CLAUDE_SKILL_DEST/SKILL.md"
  fi
fi

# 6. Pre-warm Blood pkg/verify cache (best-effort non-fatal if offline)
BLOOD_BIN="$(command -v blood 2>/dev/null || echo "$HOME/.blood/bin/blood")"
if [ "$SKIP_BLOOD" != "1" ] && [ -x "$BLOOD_BIN" ] && command -v git >/dev/null 2>&1 && [ -f "$INSTALL_DIR/current/runtime/blood/package.lock" ]; then
  if [ ! -d "$HOME/.cache/blood/v1/pkgs" ] || ! find "$HOME/.cache/blood/v1/pkgs" -maxdepth 2 -name "break_gate.blood" 2>/dev/null | grep -q .; then
    say "Pre-warming Blood pkg/verify cache (best-effort)..."
    if (cd "$INSTALL_DIR/current/runtime/blood" && "$BLOOD_BIN" pkg fetch >/dev/null 2>&1); then
      say "Pre-warmed Blood pkg/verify cache"
    else
      say "Note: could not pre-warm Blood pkg/verify cache (offline or git unreachable); will fetch on first verify"
    fi
  fi
fi

# 7. Post-install verification with automatic rollback on failure
say "Verifying installed BloodWorker CLI"
if ! "$INSTALL_DIR/bin/bloodworker" guide list; then
  echo "error: post-install CLI verification failed." >&2
  if [ -n "$PREV_TARGET" ]; then
    say "Rolling back $INSTALL_DIR/current -> $PREV_TARGET"
    atomic_symlink "$PREV_TARGET" "$INSTALL_DIR/current"
  fi
  exit 1
fi

if [ -f "$INSTALL_DIR/current/cli/doctor.mjs" ] && "$INSTALL_DIR/bin/bloodworker" --help 2>/dev/null | grep -q "doctor"; then
  say "Running bloodworker doctor"
  "$INSTALL_DIR/bin/bloodworker" doctor || true
fi

echo ""
echo "BloodWorker installed to $INSTALL_DIR/bin/bloodworker (alias: bw)"
echo "Release: $INSTALL_DIR/current -> releases/${RELEASE_ID}"
echo "Add BloodWorker and Blood to your PATH:"
echo "  export PATH=\"\$HOME/.bloodworker/bin:\$HOME/.blood/bin:\$PATH\""
echo ""
echo "Quickstart:"
echo "  bloodworker doctor         # Check local toolchain & environment readiness"
echo "  bloodworker print api hello && bloodworker verify hello && bloodworker dev hello"
echo "  bloodworker guide blood    # Blood 0.0.30 language reference"
echo "  bloodworker guide spec     # BloodWorker BloodSpec reference"
echo "  bloodworker guide sdk      # BloodWorker Blood SDK & multi-step capability reference"
