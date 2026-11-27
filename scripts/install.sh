#!/usr/bin/env bash
# Runs the newest installer built by scripts/dist.sh (`make install` builds it first). Windows only.
set -u
cd "$(dirname "$0")/.."
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) ;;
  *) echo "make install only knows the Windows installer. Open the bundle in src-tauri/target/release/bundle/ yourself."; exit 1 ;;
esac

setup=$(ls -t src-tauri/target/release/bundle/nsis/*-setup.exe 2>/dev/null | head -1)
[ -n "$setup" ] || { echo "No installer found. Run: make installer"; exit 1; }

echo "Running $setup"
echo "(finish the setup window to continue)"
"./$setup"; ec=$?
case $ec in
  0) echo "Installer finished." ;;
  126) echo "Windows refused to run the installer (Application Control blocked the file)."; exit 1 ;;
  *) echo "Installer exited with code $ec (cancelled or failed)."; exit $ec ;;
esac
