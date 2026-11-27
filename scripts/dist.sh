#!/usr/bin/env bash
# Builds the release app and its installer(s). Run through `make` (see Makefile) or directly with bash.
#
# On this Windows setup two things make a plain `npm run tauri build` fail at random, and this script absorbs both:
#  - Windows Application Control blocks freshly compiled build scripts / proc-macros ("os error 4551",
#    "can't find crate for <macro>"). The verdict sticks to the file, so the blocked artifact is deleted and rebuilt.
#  - rustc / the linker occasionally dies with 0xc0000142 (STATUS_DLL_INIT_FAILED). A plain retry recovers.
# Anything else (a real compile error, a failing frontend build) stops the script with the end of build.log.
set -u
cd "$(dirname "$0")/.."
root=$PWD
log="$root/build.log"

bundle_args=()
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    # GNU Rust toolchain + mingw from scoop (no MSVC on this machine)
    export PATH="$HOME/scoop/apps/rust-gnu/current/bin:$HOME/scoop/apps/mingw/current/bin:$PATH"
    bundle_args=(--bundles nsis)
    ;;
esac
export CARGO_BUILD_JOBS=1   # parallel builds get blocked far more often

# Look at build.log after a failed step. Returns 0 if the failure was a block / crash worth retrying
# (after deleting whatever Application Control blocked, so it is rebuilt as a new file), 1 if it is a real error.
unblock() {
  local exe macro pkg
  exe=$(grep -o 'could not execute process `[^`]*build-script-build`' "$log" | head -1 | sed 's/.*`\(.*\)\\build-script-build`/\1/')
  macro=$(grep -o "can't find crate for \`[a-z0-9_]*\`" "$log" | head -1 | sed "s/.*\`\(.*\)\`/\1/")
  if [ -n "$exe" ]; then
    echo "  attempt $1: blocked build script ($(basename "$exe")), rebuilding it"
    rm -rf "$exe"
  elif [ -n "$macro" ]; then
    # the package name may mix '_' and '-' (derive_more-impl): take the real one from Cargo.lock
    pkg=$(grep -o '^name = "[^"]*"' "$root/src-tauri/Cargo.lock" | sed 's/name = "\(.*\)"/\1/' | while read -r n; do [ "${n//-/_}" = "$macro" ] && { echo "$n"; break; }; done)
    [ -z "$pkg" ] && pkg=${macro//_/-}
    echo "  attempt $1: blocked proc-macro ($pkg), rebuilding it"
    (cd "$root/src-tauri" && cargo clean --release -p "$pkg") > /dev/null 2>&1
  elif grep -q -E "4551|0xc0000142|STATUS_DLL_INIT_FAILED" "$log"; then
    echo "  attempt $1: transient toolchain failure, retrying"
  else
    return 1
  fi
}

# Run a build step until it passes, clearing blocks in between. Usage: retry <label> <command...>
retry() {
  local label=$1 i; shift
  for i in $(seq 1 40); do
    if "$@" > "$log" 2>&1; then return 0; fi
    unblock "$i" || fail "$label"
  done
  fail "$label was still blocked after 40 attempts"
}

fail() { echo; echo "BUILD FAILED: $1"; echo "---- last lines of build.log ----"; tail -n 40 "$log"; exit 1; }

if [ ! -d node_modules ]; then
  echo "Installing npm dependencies..."
  npm install > "$log" 2>&1 || fail "npm install"
fi

marker=$(mktemp)
# Plain cargo first: it compiles nearly everything and is quick to retry. `tauri build` then adds its own
# feature set (some crates are built again with new build scripts, which can be blocked too) and bundles.
echo "Compiling (details in build.log)..."
retry "cargo build --release" cargo build --release --manifest-path src-tauri/Cargo.toml
echo "Bundling..."
retry "tauri build" npx tauri build "${bundle_args[@]}"

echo
echo "Built:"
find "$root/src-tauri/target/release/bundle" -type f -newer "$marker" 2>/dev/null | sed 's/^/  /'
[ -f "$root/src-tauri/target/release/tych.exe" ] && echo "  $root/src-tauri/target/release/tych.exe"
rm -f "$marker"
