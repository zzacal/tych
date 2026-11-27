#!/usr/bin/env bash
# Starts the desktop app with hot reload (`npm run tauri dev`). Run through `make run dev` (see Makefile) or
# directly with bash. It removes the things that make a plain `npm run tauri dev` fail on this machine:
#  - "Port 1420 is already in use": a Vite / tych dev session left over from an earlier run still holds the port
#    (strictPort in vite.config.ts). Whatever listens on 1420 / 1421 is stopped first.
#  - Windows Application Control blocking freshly compiled build scripts / proc-macros ("os error 4551",
#    "can't find crate for <macro>") and the occasional 0xc0000142 toolchain crash: the blocked artifact is
#    deleted and the build retried, same as scripts/dist.sh does for release builds.
# A real compile error still stops the script with the end of build.log.
set -u
cd "$(dirname "$0")/.."
root=$PWD
log="$root/build.log"
ports=(1420 1421)   # Vite dev server + its HMR socket (vite.config.ts)

windows=false
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    windows=true
    # GNU Rust toolchain + mingw from scoop (no MSVC on this machine)
    export PATH="$HOME/scoop/apps/rust-gnu/current/bin:$HOME/scoop/apps/mingw/current/bin:$PATH"
    ;;
esac
export CARGO_BUILD_JOBS=1   # parallel builds get blocked far more often

# PIDs listening on a TCP port (nothing printed when the port is free).
listeners() {
  if $windows; then
    # no `-p TCP`: that lists IPv4 only, and Vite listens on [::1]
    netstat -ano | tr -d '\r' | awk -v p=":$1" '$1 == "TCP" && $4 == "LISTENING" && $2 ~ p"$" { print $5 }' | sort -u
  elif command -v lsof > /dev/null 2>&1; then
    lsof -nP -tiTCP:"$1" -sTCP:LISTEN 2>/dev/null | sort -u
  elif command -v fuser > /dev/null 2>&1; then
    fuser "$1"/tcp 2>/dev/null | tr -s ' ' '\n' | grep -E '^[0-9]+$' | sort -u
  fi
}

# Stop whatever holds the dev ports and wait until they are really free.
free_ports() {
  local port pid i
  for port in "${ports[@]}"; do
    for i in 1 2 3 4 5 6 7 8 9 10; do
      pid=$(listeners "$port" | head -1)
      [ -z "$pid" ] && break
      [ "$i" = 1 ] && echo "Port $port is held by process $pid (an earlier dev session) - stopping it"
      if $windows; then
        MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' taskkill /PID "$pid" /T /F > /dev/null 2>&1
      else
        kill "$pid" 2>/dev/null; [ "$i" -gt 3 ] && kill -9 "$pid" 2>/dev/null
      fi
      sleep 0.5
    done
    if [ -n "$(listeners "$port")" ]; then
      echo "Could not free port $port (process $(listeners "$port" | head -1)); stop it by hand and run again."
      exit 1
    fi
  done
}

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
    (cd "$root/src-tauri" && cargo clean -p "$pkg") > /dev/null 2>&1
  elif grep -q -E "4551|0xc0000142|STATUS_DLL_INIT_FAILED" "$log"; then
    echo "  attempt $1: transient toolchain failure, retrying"
  else
    return 1
  fi
}

fail() { echo; echo "DEV START FAILED: $1"; echo "---- last lines of build.log ----"; tail -n 40 "$log"; exit 1; }

if [ ! -d node_modules ]; then
  echo "Installing npm dependencies..."
  npm install > "$log" 2>&1 || fail "npm install"
fi

free_ports

# Plain cargo first: it compiles nearly everything quietly and is quick to retry when something gets blocked.
echo "Compiling the app (details in build.log)..."
built=false
for i in $(seq 1 40); do
  if cargo build --manifest-path src-tauri/Cargo.toml > "$log" 2>&1; then built=true; break; fi
  unblock "$i" || fail "cargo build"
done
$built || fail "cargo build was still blocked after 40 attempts"

# `tauri dev` starts Vite (beforeDevCommand) and the app. Its own cargo run can be blocked too (it adds features),
# so the output is shown live AND kept in build.log; a blocked start is cleared and tried again.
echo "Starting tych (close the window or press Ctrl+C to stop)..."
trap 'free_ports > /dev/null 2>&1; exit 0' INT TERM
for i in $(seq 1 40); do
  npx tauri dev 2>&1 | tee "$log"
  status=${PIPESTATUS[0]}
  free_ports > /dev/null 2>&1   # never leave Vite behind for the next run
  [ "$status" = 0 ] && exit 0
  unblock "$i" || {
    # closing the window / Ctrl+C can surface as a non-zero exit ("process didn't exit successfully"): only a
    # compile error is a failure
    grep -q -E "could not compile|error\[E[0-9]+\]" "$log" && fail "tauri dev"
    exit 0
  }
done
fail "tauri dev was still blocked after 40 attempts"
