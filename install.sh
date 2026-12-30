#!/usr/bin/env sh
# BloodWorker (https://bloodworker.dev) + Blood installer
# Usage:
#   curl -fsSL https://bloodworker.dev/install.sh | sh
# Options (env or args):
#   BLOODWORKER_INSTALL_DIR=$HOME/.bloodworker   Install root (fallback: DRIPPY_INSTALL_DIR)
#   BLOODWORKER_REF=main                         Git ref/tag to download (e.g. v1.4.0)
#   BLOODWORKER_SKIP_BLOOD=1 | --skip-blood      Skip installing Blood toolchain
#   BLOODWORKER_LOCAL_SRC=/path | --local        Install from a local BloodWorker checkout
#   --install-skill                              Also install skills/bloodworker/SKILL.md to ~/.agents/skills/bloodworker/

set -eu

INSTALL_DIR="${BLOODWORKER_INSTALL_DIR:-${DRIPPY_INSTALL_DIR:-$HOME/.bloodworker}}"
BW_REF="${BLOODWORKER_REF:-${DRIPPY_REF:-main}}"
SKIP_BLOOD="${BLOODWORKER_SKIP_BLOOD:-${DRIPPY_SKIP_BLOOD:-0}}"
LOCAL_SRC="${BLOODWORKER_LOCAL_SRC:-${DRIPPY_LOCAL_SRC:-}}"
INSTALL_SKILL=0
REPO="JamesFincher/Drippy"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --skip-blood) SKIP_BLOOD=1 ;;
    --install-skill) INSTALL_SKILL=1 ;;
    --local)
      shift
      LOCAL_SRC="${1:-.}"
      ;;
    --dir)
      shift
      INSTALL_DIR="${1:?missing dir}"
      ;;
    --ref)
      shift
      BW_REF="${1:?missing ref}"
      ;;
    -h|--help)
      echo "BloodWorker installer (bloodworker.dev) — installs Blood + BloodWorker CLI into $INSTALL_DIR"
      echo "Options: --skip-blood --install-skill --local PATH --dir PATH --ref TAG"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
  shift
done

say() { printf '==> %s\n' "$1"; }

if ! command -v node >/dev/null 2>&1; then
  echo "error: Node.js (>= 20) is required to run bloodworker." >&2
  exit 1
fi

# 1. Ensure Blood toolchain is installed (same official installer as blood-lang.org)
if [ "$SKIP_BLOOD" != "1" ]; then
  if command -v blood >/dev/null 2>&1 || [ -x "$HOME/.blood/bin/blood" ]; then
    say "Blood toolchain already installed"
  else
    say "Installing Blood toolchain from https://blood-lang.org/install.sh"
    curl -fsSL https://blood-lang.org/install.sh | sh
  fi
fi

# 1b. Non-blocking check for Cloudflare `cf` CLI (control-plane provisioning & deploy)
if command -v cf >/dev/null 2>&1; then
  say "cf CLI detected ($(command -v cf))"
else
  say "Optional: Cloudflare 'cf' CLI not found — install with 'npm i -g cf' for zero-manual-setup deploys"
fi

# 2. Fetch or copy BloodWorker CLI runtime
STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGE_DIR"' EXIT

if [ -n "$LOCAL_SRC" ]; then
  SRC_ROOT="$(cd "$LOCAL_SRC" && pwd)"
  say "Installing BloodWorker from local checkout: $SRC_ROOT"
else
  TARBALL_URL="https://github.com/${REPO}/archive/${BW_REF}.tar.gz"
  say "Downloading BloodWorker (${BW_REF}) from ${TARBALL_URL}"
  curl -fsSL "$TARBALL_URL" -o "$STAGE_DIR/bloodworker.tar.gz"
  tar -xzf "$STAGE_DIR/bloodworker.tar.gz" -C "$STAGE_DIR"
  SRC_ROOT="$(find "$STAGE_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
fi

mkdir -p "$INSTALL_DIR/bin" "$INSTALL_DIR/runtime"
rm -rf "$INSTALL_DIR/runtime/bin" "$INSTALL_DIR/runtime/cli" "$INSTALL_DIR/runtime/runtime" "$INSTALL_DIR/runtime/skills"
cp -R "$SRC_ROOT/bin" "$INSTALL_DIR/runtime/bin"
cp -R "$SRC_ROOT/cli" "$INSTALL_DIR/runtime/cli"
if [ -d "$SRC_ROOT/runtime" ]; then
  cp -R "$SRC_ROOT/runtime" "$INSTALL_DIR/runtime/runtime"
fi
cp "$SRC_ROOT/package.json" "$INSTALL_DIR/runtime/package.json"
if [ -d "$SRC_ROOT/skills" ]; then
  cp -R "$SRC_ROOT/skills" "$INSTALL_DIR/runtime/skills"
fi

cat > "$INSTALL_DIR/bin/bloodworker" <<'EOF'
#!/usr/bin/env sh
DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
exec node "$DIR/runtime/bin/bloodworker.mjs" "$@"
EOF
cp "$INSTALL_DIR/bin/bloodworker" "$INSTALL_DIR/bin/bw"
cp "$INSTALL_DIR/bin/bloodworker" "$INSTALL_DIR/bin/drippy"
chmod +x "$INSTALL_DIR/bin/bloodworker" "$INSTALL_DIR/bin/bw" "$INSTALL_DIR/bin/drippy" "$INSTALL_DIR/runtime/bin/bloodworker.mjs" "$INSTALL_DIR/runtime/bin/drippy.mjs"

if [ "$INSTALL_SKILL" = "1" ] && [ -f "$INSTALL_DIR/runtime/skills/bloodworker/SKILL.md" ]; then
  SKILL_DEST="$HOME/.agents/skills/bloodworker"
  mkdir -p "$SKILL_DEST"
  cp "$INSTALL_DIR/runtime/skills/bloodworker/SKILL.md" "$SKILL_DEST/SKILL.md"
  say "Installed AI agent skill to $SKILL_DEST/SKILL.md"
fi

say "Verifying installed BloodWorker CLI"
"$INSTALL_DIR/bin/bloodworker" guide list

echo ""
echo "BloodWorker installed to $INSTALL_DIR/bin/bloodworker (aliases: bw, drippy)"
echo "Add BloodWorker and Blood to your PATH:"
echo "  export PATH=\"\$HOME/.bloodworker/bin:\$HOME/.blood/bin:\$PATH\""
echo ""
echo "Quickstart:"
echo "  bloodworker print api hello && bloodworker verify hello && bloodworker dev hello"
echo "  bloodworker guide blood    # Blood 0.0.25 language reference"
echo "  bloodworker guide spec     # BloodWorker BloodSpec reference"
echo "  bloodworker guide sdk      # BloodWorker Blood SDK & multi-step capability reference"
