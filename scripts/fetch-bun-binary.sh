#!/usr/bin/env bash
# ──────────────────────────────────────────────────────────────
# fetch-bun-binary.sh — Place a pinned Bun runtime in resources/bun
#
# The embedded server is launched with `bin/run.sh --bun`. A packaged app must
# not depend on a Bun installed on the user's machine, and must never install
# one: the server's ensure_bun falls back to `npm -g` or the bun.sh script,
# which also edits the user's shell rc files. electron-builder ships
# resources/bun/<platform>/<arch>/bun with the app, and the main process puts
# it first on the launcher's PATH (with BUN_AUTO_INSTALL=false).
#
# Layout:  resources/bun/{mac/arm64,mac/x64,linux/x64}/bun, resources/bun/win/x64/bun.exe
#
# Env:
#   BUN_VERSION           Bun release to fetch (default 1.4.2, the server's pin)
#   BUN_FETCH_PLATFORMS   Space-separated: mac linux win (default: host platform)
#   BUN_BINARY            Copy this local binary for the host platform/arch
#                         instead of downloading (its version must match)
#
# Downloads come from the official GitHub release and are checked against the
# release's SHASUMS256.txt.
# ──────────────────────────────────────────────────────────────
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
RESOURCES_DIR="$PROJECT_DIR/resources/bun"
BUN_VERSION="${BUN_VERSION:-1.4.2}"
RELEASE_URL="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}"

detect_host_platform() {
  case "$(uname -s)" in
    Darwin) echo "mac" ;;
    Linux)  echo "linux" ;;
    MINGW*|MSYS*|CYGWIN*) echo "win" ;;
    *) echo "unknown" ;;
  esac
}

detect_arch() {
  case "$(uname -m)" in
    arm64|aarch64) echo "arm64" ;;
    *) echo "x64" ;;
  esac
}

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

# fetch_one <platform> <arch> <release-asset-stem> <binary-name>
fetch_one() {
  local platform="$1" arch="$2" stem="$3" bin_name="$4"
  local dest_dir="$RESOURCES_DIR/$platform/$arch"
  local dest_bin="$dest_dir/$bin_name"

  if [ -x "$dest_bin" ] && [ "$("$dest_bin" --version 2>/dev/null || true)" = "$BUN_VERSION" ]; then
    echo "✅ $platform/$arch bun $BUN_VERSION already present at $dest_bin — skipping"
    return 0
  fi
  mkdir -p "$dest_dir"

  if [ -n "${BUN_BINARY:-}" ] && [ "$platform" = "$(detect_host_platform)" ] && [ "$arch" = "$(detect_arch)" ]; then
    local local_version
    local_version="$("$BUN_BINARY" --version 2>/dev/null || true)"
    if [ "$local_version" != "$BUN_VERSION" ]; then
      echo "❌ BUN_BINARY is bun $local_version, expected $BUN_VERSION"
      return 1
    fi
    cp -L "$BUN_BINARY" "$dest_bin"
    chmod +x "$dest_bin"
    echo "✅ Copied local bun $BUN_VERSION to $dest_bin"
    return 0
  fi

  echo "⬇️  Fetching Bun $BUN_VERSION for $platform/$arch ..."
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' RETURN

  curl -fsSL "$RELEASE_URL/$stem.zip" -o "$tmp_dir/$stem.zip"
  curl -fsSL "$RELEASE_URL/SHASUMS256.txt" -o "$tmp_dir/SHASUMS256.txt"

  local expected actual
  expected="$(awk -v f="$stem.zip" '$2 == f {print $1}' "$tmp_dir/SHASUMS256.txt")"
  actual="$(sha256_of "$tmp_dir/$stem.zip")"
  if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
    echo "❌ Checksum mismatch for $stem.zip (expected '${expected:-none}', got '$actual')"
    return 1
  fi

  unzip -q "$tmp_dir/$stem.zip" -d "$tmp_dir/x"
  local found
  found="$(find "$tmp_dir/x" -type f -name "$bin_name" | head -n1)"
  if [ -z "$found" ]; then
    echo "❌ Could not find $bin_name inside $stem.zip"
    return 1
  fi
  cp "$found" "$dest_bin"
  chmod +x "$dest_bin"
  echo "✅ Installed $dest_bin"
}

for platform in ${BUN_FETCH_PLATFORMS:-$(detect_host_platform)}; do
  case "$platform" in
    mac)
      arch="$(detect_arch)"
      stem="bun-darwin-x64"; [ "$arch" = "arm64" ] && stem="bun-darwin-aarch64"
      fetch_one "mac" "$arch" "$stem" "bun"
      ;;
    linux)
      fetch_one "linux" "x64" "bun-linux-x64" "bun"
      ;;
    win)
      fetch_one "win" "x64" "bun-windows-x64" "bun.exe"
      ;;
    *)
      echo "⚠️  Unknown/unsupported platform '$platform' — skipping"
      ;;
  esac
done
