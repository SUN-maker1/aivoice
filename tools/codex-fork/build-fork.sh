#!/usr/bin/env bash
# AIVoice Codex Rust Kernel — Reproducible Fork Build Script (Windows x64 / Git Bash)
#
# What it does:
#   1. Ensures official rusty_v8 prebuilt static lib + src_binding are cached & SHA256-verified (no multi-GB V8 C++ source build).
#   2. Clones/updates openai/codex at pinned tag (default rust-v0.180.0) into <workdir>/upstream and applies patches/*.patch.
#   3. cargo fetch (git bare DBs only, avoids triggering submodules), then pre-populates the rusty_v8 git checkout
#      WITHOUT submodules and with .cargo-ok so Cargo reuses it cleanly and never pulls chromium/V8 submodules.
#   4. cargo build --release -p codex-cli --bin codex (memory-safe overrides via env, does not edit upstream Cargo.toml).
#   5. Assembles a complete vendor runtime dir (keeping official helper exes + codex-resources) with our custom codex.exe.
#
# Required beforehand:
#   - Rust toolchain matching upstream rust-toolchain.toml (with rust-src), CARGO_HOME/RUSTUP_HOME set.
#   - Portable MSVC + Windows SDK environment (source env-msvc.sh first, or set AIVOICE_MSVC_ENV_SH to its path).
#     See README.md in this directory for the zero-UAC portable MSVC setup.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKDIR="${CODEX_FORK_WORKDIR:-/d/aivoice-codex}"
UPSTREAM_TAG="${CODEX_UPSTREAM_TAG:-rust-v0.180.0}"
UPSTREAM_DIR="$WORKDIR/upstream"
PATCH_DIR="${CODEX_FORK_PATCH_DIR:-$SCRIPT_DIR/patches}"
CARGO_HOME="${CARGO_HOME:-/d/rust/cargo}"
RUSTUP_HOME="${RUSTUP_HOME:-D:\\rust\\rustup}"
CARGO_HOME_UNIX="${CARGO_HOME//\\//}"

# Optional environment script (SystemRoot, INCLUDE, LIB, PATH for portable MSVC, Ninja, NASM, etc.)
ENV_SH="${AIVOICE_MSVC_ENV_SH:-$WORKDIR/env-msvc.sh}"
if [ -f "$ENV_SH" ]; then
  # shellcheck disable=SC1090
  source "$ENV_SH"
fi

export CARGO_HOME="$CARGO_HOME"
export RUSTUP_HOME="$RUSTUP_HOME"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$WORKDIR/target}"
export TEMP="${TEMP:-$WORKDIR/tmp-build}"
export TMP="${TMP:-$TEMP}"
export TMPDIR="${TMPDIR:-$TEMP}"
mkdir -p "$TEMP" "$WORKDIR/prebuilt-v8"

# Never let host shell lose SystemRoot (causes 0xc0000142 STATUS_DLL_INIT_FAILED in rustc)
export SystemRoot="${SystemRoot:-C:\\Windows}"
export SYSTEMROOT="$SystemRoot"
export windir="${windir:-C:\\Windows}"
export ComSpec="${ComSpec:-C:\\Windows\\system32\\cmd.exe}"

# Git HTTPS settings for openai-oss-forks git deps (pass CAs via env so every git child inherits them)
if [ -n "${AIVOICE_GIT_CA_BUNDLE:-}" ] && [ -f "${AIVOICE_GIT_CA_BUNDLE}" ]; then
  export GIT_CONFIG_COUNT="2"
  export GIT_CONFIG_KEY_0="http.sslBackend"
  export GIT_CONFIG_VALUE_0="openssl"
  export GIT_CONFIG_KEY_1="http.sslCAInfo"
  export GIT_CONFIG_VALUE_1="$AIVOICE_GIT_CA_BUNDLE"
fi
export GIT_SSL_NO_REVOKE="1"
export GIT_TERMINAL_PROMPT="0"

# V8 prebuilt versions match Cargo.lock entry name="v8" (version 152.2.0 -> tag v152.2.0)
V8_TAG="${RUSTY_V8_TAG:-v152.2.0}"
V8_TARGET_TRIPLE="x86_64-pc-windows-msvc"
V8_DIR="$WORKDIR/prebuilt-v8"
V8_LIB_GZ="$V8_DIR/rusty_v8_release_${V8_TARGET_TRIPLE}.lib.gz"
V8_BINDING="$V8_DIR/src_binding_release_${V8_TARGET_TRIPLE}.rs"
# Official denoland/rusty_v8 v152.2.0 asset sha256 (verified via GitHub API digest)
V8_LIB_SHA256="0b17ca072bae37dd4ff00e6014d2b413becb031c9342ee11cb8226a5881f62b2"
V8_BIND_SHA256="4fbdc0fbb831ff7b26962f0273d77a66fbc3bbb596fbe9e9022c0128f8c88099"

verify_sha256() {
  local file="$1" want="$2"
  [ -f "$file" ] || return 1
  local got
  got="$(sha256sum "$file" | awk '{print $1}')"
  [ "$got" = "$want" ]
}

if ! verify_sha256 "$V8_LIB_GZ" "$V8_LIB_SHA256"; then
  echo "[v8] Downloading prebuilt static lib $V8_LIB_GZ"
  curl -fL --retry 3 -o "$V8_LIB_GZ" "https://github.com/denoland/rusty_v8/releases/download/$V8_TAG/rusty_v8_release_${V8_TARGET_TRIPLE}.lib.gz"
  verify_sha256 "$V8_LIB_GZ" "$V8_LIB_SHA256" || { echo "[v8] SHA256 mismatch for lib archive"; exit 1; }
fi
if ! verify_sha256 "$V8_BINDING" "$V8_BIND_SHA256"; then
  echo "[v8] Downloading prebuilt src binding $V8_BINDING"
  curl -fL --retry 3 -o "$V8_BINDING" "https://github.com/denoland/rusty_v8/releases/download/$V8_TAG/src_binding_release_${V8_TARGET_TRIPLE}.rs"
  verify_sha256 "$V8_BINDING" "$V8_BIND_SHA256" || { echo "[v8] SHA256 mismatch for src binding"; exit 1; }
fi

export RUSTY_V8_ARCHIVE="$V8_LIB_GZ"
export RUSTY_V8_SRC_BINDING_PATH="$V8_BINDING"

# 2. Source checkout + patches
if [ ! -d "$UPSTREAM_DIR/.git" ]; then
  echo "[src] Cloning openai/codex at $UPSTREAM_TAG into $UPSTREAM_DIR"
  GIT_TERMINAL_PROMPT=0 git -c http.sslBackend=openssl ${AIVOICE_GIT_CA_BUNDLE:+-c http.sslCAInfo="$AIVOICE_GIT_CA_BUNDLE"} \
    clone --depth 1 --branch "$UPSTREAM_TAG" https://github.com/openai/codex.git "$UPSTREAM_DIR" || {
      echo "git clone failed; retry with aivoice-oss or set remote manually"; exit 1;
    }
fi
cd "$UPSTREAM_DIR"
git checkout "$UPSTREAM_TAG"
git checkout -B "aivoice-${UPSTREAM_TAG#rust-}"

if [ -d "$PATCH_DIR" ]; then
  for p in "$PATCH_DIR"/*.patch; do
    [ -e "$p" ] || continue
    if git apply --check "$p" 2>/dev/null; then
      echo "[patch] Applying $(basename "$p")"
      git apply "$p"
    elif git apply --reverse --check "$p" 2>/dev/null; then
      echo "[patch] Already applied, skipping: $(basename "$p")"
    else
      echo "[patch] WARNING: patch cannot apply cleanly (may need manual rebase): $p" >&2
      exit 1
    fi
  done
fi

# Official v0.180.0 Cargo.lock forgot to bump workspace crate versions (0.0.0 -> 0.180.0).
# Build without --locked lets Cargo sync ONLY those workspace versions (verified 0 third-party version changes).

# 3. Fetch bare git DBs (no checkout/submodule yet), then pre-populate rusty_v8 checkout without submodules
cd "$UPSTREAM_DIR/codex-rs"
export CARGO_NET_GIT_FETCH_WITH_CLI="true"
echo "[cargo] cargo fetch (bare git DBs + registry archives)"
cargo fetch || { echo "cargo fetch failed"; exit 1; }

python - <<'PY'
import glob, os, subprocess, sys

cargo_home = os.environ.get("CARGO_HOME", r"D:\rust\cargo")
lock_path = "Cargo.lock"
text = open(lock_path, encoding="utf-8").read()
rev = None
for line in text.splitlines():
    if "openai-oss-forks/rusty_v8.git" in line and "rev=" in line:
        # line form: source = "git+https://...rusty_v8.git?rev=<rev>#<commit>"
        after_hash = line.split("#")[-1].strip().rstrip('"')
        if len(after_hash) == 40:
            rev = after_hash
            break
if not rev:
    sys.exit("Could not find rusty_v8 rev in Cargo.lock")

db_dirs = glob.glob(os.path.join(cargo_home, "git", "db", "rusty_v8-*"))
if not db_dirs:
    sys.exit("rusty_v8 bare repo not found under CARGO_HOME/git/db (did cargo fetch run?)")
bare = os.path.abspath(db_dirs[0])

# Cargo computes checkout hash dir like rusty_v8-2d66e6cfa36ad61f (matching existing parent dir name if present)
co_parents = glob.glob(os.path.join(cargo_home, "git", "checkouts", "rusty_v8-*"))
parent = co_parents[0] if co_parents else os.path.join(cargo_home, "git", "checkouts", os.path.basename(bare))
co_dir = os.path.join(parent, rev[:7])
os.makedirs(parent, exist_ok=True)

if os.path.exists(os.path.join(co_dir, ".git")):
    subprocess.run(["git", "-C", co_dir, "fetch", "--no-tags", "file://" + bare.replace("\\", "/"), rev], check=True)
else:
    if os.path.exists(co_dir):
        print(f"Removing incomplete checkout dir {co_dir}")
        import shutil
        shutil.rmtree(co_dir, ignore_errors=True)
    subprocess.run(["git", "clone", "--shared", "--no-checkout", bare, co_dir], check=True)

subprocess.run(["git", "-C", co_dir, "checkout", "-f", rev], check=True)
gitmodules = os.path.join(co_dir, ".gitmodules")
if os.path.exists(gitmodules):
    os.replace(gitmodules, gitmodules + ".disabled")
open(os.path.join(co_dir, ".cargo-ok"), "wb").close()
print(f"[v8] Pre-populated submodule-free checkout at {co_dir} for {rev}")
PY
[ $? -eq 0 ] || { echo "Pre-populating rusty_v8 checkout failed"; exit 1; }

# 4. Build (memory-safe for 16GB RAM machines; override via env without editing upstream Cargo.toml)
# Profile selection: "release" (opt-level=3, needs ~8GB free Commit for codex-core) or
# "dev-small" (upstream built-in low-memory profile: opt-level=0, debug=none, strip=symbols, ~2-3GB per rustc, fast to build).
export CODEX_FORK_CARGO_PROFILE="${CODEX_FORK_CARGO_PROFILE:-dev-small}"
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-1}"
export CARGO_NET_RETRY="5"
if [ "$CODEX_FORK_CARGO_PROFILE" = "release" ]; then
  export CARGO_PROFILE_RELEASE_LTO="${CARGO_PROFILE_RELEASE_LTO:-false}"
  export CARGO_PROFILE_RELEASE_DEBUG="${CARGO_PROFILE_RELEASE_DEBUG:-0}"
  export CARGO_PROFILE_RELEASE_CODEGEN_UNITS="${CARGO_PROFILE_RELEASE_CODEGEN_UNITS:-8}"
fi

echo "[build] cargo build --profile $CODEX_FORK_CARGO_PROFILE -p codex-cli --bin codex (jobs=$CARGO_BUILD_JOBS)"
cargo build --profile "$CODEX_FORK_CARGO_PROFILE" -p codex-cli --bin codex || { echo "cargo build failed"; exit 1; }

BUILT_EXE="$CARGO_TARGET_DIR/$CODEX_FORK_CARGO_PROFILE/codex.exe"
[ -f "$BUILT_EXE" ] || { echo "Built codex.exe not found at $BUILT_EXE"; exit 1; }

# 5. Assemble complete vendor runtime (copy official vendor layout so helper exes & resources stay intact)
TRIPLE="x86_64-pc-windows-msvc"
OFFICIAL_VENDOR="${CODEX_OFFICIAL_VENDOR_DIR:-$WORKDIR/npm-codex/node_modules/@openai/codex-win32-$([ "$TRIPLE" = "x86_64-pc-windows-msvc" ] && echo "x64" || echo "arm64")/vendor/$TRIPLE}"
CUSTOM_VENDOR="$WORKDIR/custom-runtime/vendor/$TRIPLE"
mkdir -p "$CUSTOM_VENDOR/bin"

if [ -d "$OFFICIAL_VENDOR/codex-resources" ] || [ -f "$OFFICIAL_VENDOR/codex-package.json" ]; then
  echo "[runtime] Mirroring official vendor support files from $OFFICIAL_VENDOR"
  cp -rn "$OFFICIAL_VENDOR/." "$CUSTOM_VENDOR/" 2>/dev/null || cp -r "$OFFICIAL_VENDOR/." "$CUSTOM_VENDOR/"
fi
cp -f "$BUILT_EXE" "$CUSTOM_VENDOR/bin/codex.exe" || { echo "Failed to copy codex.exe (is a codex.exe process still running? close Codex tasks and retry)"; exit 1; }

echo "=== FORK BUILD COMPLETE ==="
echo "Custom runtime codex.exe: $CUSTOM_VENDOR/bin/codex.exe"
