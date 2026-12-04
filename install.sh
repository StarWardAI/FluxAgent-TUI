#!/usr/bin/env bash
set -euo pipefail

REPO="${FLUXAGENT_REPO:-StarWardAI/FluxAgent-TUI}"
FLUXOS_REPO="${FLUXOS_REPO:-StarWardAI/FluxOs}"
VERSION="${FLUXAGENT_VERSION:-latest}"
INSTALL_DIR="${FLUXAGENT_INSTALL_DIR:-$HOME/.fluxagent/app}"
BIN_DIR="${FLUXAGENT_BIN_DIR:-$HOME/.local/bin}"
FROM_SOURCE=0
LOCAL_TARBALL="${FLUXAGENT_LOCAL_TARBALL:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --from-source)
      FROM_SOURCE=1
      shift
      ;;
    --version)
      VERSION="${2:?--version requires a tag such as v1.0.1}"
      shift 2
      ;;
    --bin-dir)
      BIN_DIR="${2:?--bin-dir requires a path}"
      shift 2
      ;;
    --install-dir)
      INSTALL_DIR="${2:?--install-dir requires a path}"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

log() {
  printf '\033[1;36m==>\033[0m %s\n' "$*"
}

fail() {
  printf '\033[1;31merror:\033[0m %s\n' "$*" >&2
  exit 1
}

command -v node >/dev/null 2>&1 || fail "Node.js >= 22.12.0 is required. Install Node.js from https://nodejs.org/ and retry."
command -v npm >/dev/null 2>&1 || fail "npm is required alongside Node.js."
command -v tar >/dev/null 2>&1 || fail "tar is required to unpack the release bundle."

if ! node -e 'const [maj,min]=process.versions.node.split(".").map(Number);process.exit(maj>22||(maj===22&&min>=12)?0:1)'; then
  fail "Node.js >= 22.12.0 is required (detected $(node -v)). Please upgrade Node.js and retry."
fi

WORK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/fluxagent-install.XXXXXX")"
cleanup() {
  rm -rf "$WORK_TMP"
}
trap cleanup EXIT

verify_sha256() {
  local archive="$1"
  local sums_file="$2"
  local expected
  expected="$(awk '/  fluxagent-tui\.tar\.gz$/ { print $1; exit }' "$sums_file")"
  [ -n "$expected" ] || return 0
  local actual=""
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$archive" | awk '{ print $1 }')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$archive" | awk '{ print $1 }')"
  else
    return 0
  fi
  if [ "$actual" != "$expected" ]; then
    fail "SHA-256 checksum mismatch for fluxagent-tui.tar.gz (expected $expected, got $actual)"
  fi
}

install_from_tarball() {
  local archive="$1"
  tar -xzf "$archive" -C "$WORK_TMP"
  local extracted="$WORK_TMP/fluxagent-tui"
  [ -f "$extracted/dist/cli.mjs" ] || fail "Invalid release bundle: dist/cli.mjs missing."
  log "Installing runtime dependencies..."
  (cd "$extracted" && npm install --omit=dev --no-audit --no-fund --loglevel=error)
  mkdir -p "$(dirname "$INSTALL_DIR")"
  rm -rf "${INSTALL_DIR}.prev"
  if [ -d "$INSTALL_DIR" ]; then
    mv "$INSTALL_DIR" "${INSTALL_DIR}.prev"
  fi
  mv "$extracted" "$INSTALL_DIR"
  rm -rf "${INSTALL_DIR}.prev"
}

install_from_source() {
  command -v git >/dev/null 2>&1 || fail "git is required for --from-source installation."
  log "Building FluxOs + FluxAgent-TUI from source..."
  git clone --depth 1 "https://github.com/${FLUXOS_REPO}.git" "$WORK_TMP/FluxOs"
  git clone --depth 1 "https://github.com/${REPO}.git" "$WORK_TMP/FluxAgent-TUI"
  local pinned_rev
  pinned_rev="$(node -e 'const p=require(process.argv[1]);process.stdout.write(p.fluxOsRevision||"")' "$WORK_TMP/FluxAgent-TUI/package.json")"
  if [ -n "$pinned_rev" ]; then
    (cd "$WORK_TMP/FluxOs" && git fetch --depth 1 origin "$pinned_rev" >/dev/null 2>&1 && git checkout -q "$pinned_rev") || true
  fi
  (cd "$WORK_TMP/FluxOs" && npm ci --no-audit --no-fund --loglevel=error && npm run build)
  (cd "$WORK_TMP/FluxAgent-TUI" && npm ci --no-audit --no-fund --loglevel=error && npm run build && node scripts/package-release.mjs)
  install_from_tarball "$WORK_TMP/FluxAgent-TUI/dist-release/fluxagent-tui.tar.gz"
}

if [ -n "$LOCAL_TARBALL" ]; then
  log "Installing FluxAgent TUI from local bundle: $LOCAL_TARBALL"
  install_from_tarball "$LOCAL_TARBALL"
elif [ "$FROM_SOURCE" -eq 1 ]; then
  install_from_source
else
  command -v curl >/dev/null 2>&1 || fail "curl is required to download FluxAgent TUI."
  if [ "$VERSION" = "latest" ]; then
    BASE_URL="https://github.com/${REPO}/releases/latest/download"
  else
    BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
  fi
  ARCHIVE_PATH="$WORK_TMP/fluxagent-tui.tar.gz"
  SUMS_PATH="$WORK_TMP/SHA256SUMS.txt"
  log "Downloading FluxAgent TUI (${VERSION}) from ${REPO}..."
  if curl -fsSL "${BASE_URL}/fluxagent-tui.tar.gz" -o "$ARCHIVE_PATH"; then
    if curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "$SUMS_PATH" 2>/dev/null; then
      verify_sha256 "$ARCHIVE_PATH" "$SUMS_PATH"
    fi
    install_from_tarball "$ARCHIVE_PATH"
  else
    log "Prebuilt release asset unavailable; falling back to source build..."
    install_from_source
  fi
fi

mkdir -p "$BIN_DIR"
LAUNCHER="$BIN_DIR/fluxagent"
cat > "$LAUNCHER" <<EOF
#!/usr/bin/env bash
exec node "${INSTALL_DIR}/dist/cli.mjs" "\$@"
EOF
chmod 0755 "$LAUNCHER"

INSTALLED_VER="$("$LAUNCHER" --version)"
log "Installed ${INSTALLED_VER} -> ${LAUNCHER}"

case ":${PATH}:" in
  *":${BIN_DIR}:"*)
    printf '\nRun \033[1mfluxagent\033[0m in any project directory to start.\n'
    ;;
  *)
    printf '\nAdd \033[1m%s\033[0m to your PATH:\n' "$BIN_DIR"
    printf '  export PATH="%s:$PATH"\n\n' "$BIN_DIR"
    printf 'Then run \033[1mfluxagent\033[0m in any project directory to start.\n'
    ;;
esac
