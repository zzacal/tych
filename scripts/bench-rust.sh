#!/usr/bin/env bash
# Builds and runs the Rust benchmarks (`export_bench` in src-tauri/src/export_bench.rs and `preview_bench` in
# src-tauri/src/preview_bench.rs) and collects their numbers.
#
#   bash scripts/bench-rust.sh [label] [--dev]
#
# label    name of the result folder, default `local`
# --dev    measure the dev profile (what `tauri dev` runs) instead of release
#
# Writes bench-results/<label>/rust.txt (raw output) and bench-results/<label>/rust.json
# ({"meta":{...},"metrics":[{"id","value","unit"},...]}, one metric per `BENCH {json}` line, in order);
# with --dev the files are rust-dev.txt / rust-dev.json.
#
# The build goes through the same retry loop as scripts/dev.sh / scripts/dist.sh: Windows Application Control
# randomly blocks freshly compiled build scripts / proc-macros ("os error 4551", "can't find crate for <macro>"),
# so the blocked artifact is deleted and the build retried. A real compile error or a failing benchmark stops
# the script with a non-zero exit code.
set -u
cd "$(dirname "$0")/.."
root=$PWD
log="$root/build.log"

label=local
profile=release
for arg in "$@"; do
  case "$arg" in
    --dev) profile=dev ;;
    -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "Unknown option: $arg (usage: bash scripts/bench-rust.sh [label] [--dev])"; exit 2 ;;
    *) label=$arg ;;
  esac
done
case "$label" in
  ''|*[!A-Za-z0-9._-]*) echo "Invalid label \"$label\" (letters, digits, . _ - only)"; exit 2 ;;
esac

if [ "$profile" = release ]; then
  profile_flag=(--release); suffix=""
else
  profile_flag=(); suffix="-dev"
fi

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    # GNU Rust toolchain + mingw from scoop (no MSVC on this machine)
    export PATH="$HOME/scoop/apps/rust-gnu/current/bin:$HOME/scoop/apps/mingw/current/bin:$PATH"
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
    # same profile flag as the build, or the wrong artifact is cleaned and the loop never ends
    (cd "$root/src-tauri" && cargo clean "${profile_flag[@]}" -p "$pkg") > /dev/null 2>&1
  elif grep -q -E "4551|0xc0000142|STATUS_DLL_INIT_FAILED" "$log"; then
    echo "  attempt $1: transient toolchain failure, retrying"
  else
    return 1
  fi
}

fail() { echo; echo "BENCH FAILED: $1"; [ -n "${2:-}" ] && { echo "---- last lines of $2 ----"; tail -n 40 "$2"; }; exit 1; }

# Build the lib's unit-test executable (no Tauri glue, see src-tauri/src/lib.rs) and set $exe to it.
build() {
  local i built=false rel
  for i in $(seq 1 40); do
    if cargo test "${profile_flag[@]}" --no-run --manifest-path src-tauri/Cargo.toml --lib > "$log" 2>&1; then built=true; break; fi
    unblock "$i" || fail "cargo test --no-run" "$log"
  done
  $built || fail "cargo test --no-run was still blocked after 40 attempts" "$log"
  # "  Executable unittests src\lib.rs (target\release\deps\tych_lib-<hash>.exe)"
  rel=$(grep -o 'Executable unittests [^(]*([^)]*)' "$log" | tail -1 | sed 's/.*(\(.*\))/\1/' | tr '\\' '/')
  exe=""
  for cand in "$rel" "src-tauri/$rel"; do
    [ -n "$rel" ] && [ -f "$cand" ] && { exe=$cand; break; }
  done
  [ -n "$exe" ] || fail "could not find the test executable in cargo's output" "$log"
}

out_dir="bench-results/$label"
raw="$out_dir/rust$suffix.txt"
json="$out_dir/rust$suffix.json"
mkdir -p "$out_dir"

echo "Building the $profile benchmarks (details in build.log)..."
build
echo "Running $exe"
: > "$raw"

command -v node > /dev/null 2>&1 || fail "node is needed to run the benchmarks and write $json"

# Run one ignored bench: human lines live, everything (incl. the BENCH lines) appended to $raw.
# It runs through dev/bench/pinned.mjs, which restricts it to the performance cores of a hybrid CPU: started from a
# script (no foreground window) Windows otherwise runs the single-threaded stages (decode, resize, JPEG encode) on the
# efficiency cores, about twice as slow as the app itself would be - measured: JPEG encode 937 ms vs 527 ms pinned.
run_bench() {
  local native=$exe
  command -v cygpath > /dev/null 2>&1 && native=$(cygpath -w "$exe")
  node dev/bench/pinned.mjs "$native" "$1" --ignored --nocapture --test-threads=1 2>&1 | tee -a "$raw" | grep --line-buffered -v '^BENCH '
  return "${PIPESTATUS[0]}"
}

for bench in export_bench preview_bench; do
  echo
  echo "== $bench ($profile) =="
  for attempt in 1 2 3; do
    before=$(wc -c < "$raw")
    run_bench "$bench"; status=$?
    [ "$status" = 0 ] && break
    # The finished test executable can be blocked by Application Control as well (it never starts: exit 126,
    # "Permission denied"). The verdict sticks to the file, so build a new one; anything else is a real failure.
    if { [ "$status" = 126 ] || tail -c +"$((before + 1))" "$raw" | grep -q -i "permission denied"; } && [ "$attempt" != 3 ]; then
      echo "  the test executable was blocked from starting, rebuilding it (attempt $attempt)"
      head -c "$before" "$raw" > "$raw.tmp" && mv "$raw.tmp" "$raw"
      rm -f "$exe"
      build
      continue
    fi
    fail "$bench exited with status $status (output in $raw)"
  done
  # a filter that matched nothing also exits 0
  tail -c +"$((before + 1))" "$raw" | grep -q "test result: ok. 1 passed" || fail "$bench did not run exactly one test (output in $raw)"
done

BENCH_RAW=$raw BENCH_JSON=$json BENCH_LABEL=$label BENCH_PROFILE=$profile node -e '
const fs = require("fs"), os = require("os");
const { BENCH_RAW, BENCH_JSON, BENCH_LABEL, BENCH_PROFILE } = process.env;
const metrics = [];
for (const line of fs.readFileSync(BENCH_RAW, "utf8").split(/\r?\n/)) {
  if (!line.startsWith("BENCH ")) continue;
  const m = JSON.parse(line.slice(6));
  if (typeof m.id !== "string" || typeof m.value !== "number" || !Number.isFinite(m.value) || typeof m.unit !== "string")
    throw new Error("bad BENCH line: " + line);
  metrics.push({ id: m.id, value: m.value, unit: m.unit });
}
const ids = metrics.map((m) => m.id);
const dup = ids.find((id, i) => ids.indexOf(id) !== i);
if (dup) throw new Error("duplicate metric id: " + dup);
for (const p of ["rust/export/", "rust/preview/"])
  if (!ids.some((id) => id.startsWith(p))) throw new Error("no " + p + "* metrics in " + BENCH_RAW);
const cpus = os.cpus();
const pin = /\[pinned to (\d+) performance-core CPUs, mask (0x[0-9a-f]+)\]/.exec(fs.readFileSync(BENCH_RAW, "utf8"));
const meta = {
  suite: "rust",
  label: BENCH_LABEL,
  profile: BENCH_PROFILE,
  date: new Date().toISOString(),
  cpu: (cpus[0] ? cpus[0].model : "unknown").trim(),
  cores: cpus.length,
  pinned: pin ? { mask: pin[2], logical: Number(pin[1]), total: cpus.length } : null,
};
fs.writeFileSync(BENCH_JSON, JSON.stringify({ meta, metrics }, null, 2) + "\n");
console.log("\n" + metrics.length + " metrics -> " + BENCH_JSON);
' || fail "could not assemble $json"
echo "Raw output: $raw"
