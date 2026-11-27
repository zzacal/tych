# `make installer` (or just `make`) builds the release app and its installer. All the logic (and the retry handling this Windows
# machine needs) lives in scripts/dist.sh; this file only finds a bash to run it with.
BASH ?= bash
ifeq ($(OS),Windows_NT)
BASH := "C:/Program Files/Git/bin/bash.exe"
endif

.PHONY: installer dist install run dev
installer:
	$(BASH) scripts/dist.sh

dist: installer

# Build the installer, then run it.
install: installer
	$(BASH) scripts/install.sh

# `make run dev` (also `make dev` or `make run`): start the desktop app with hot reload. scripts/dev.sh first frees
# port 1420 if an earlier dev session still holds it and retries the Windows build blocks, so it always starts.
dev:
	@$(BASH) scripts/dev.sh

# With `make run dev` both goals are given; `dev` does the work, so `run` must not start a second copy.
run:
ifeq ($(filter dev,$(MAKECMDGOALS)),)
	@$(BASH) scripts/dev.sh
else
	@:
endif
