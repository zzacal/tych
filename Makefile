# `make installer` (or just `make`) builds the release app and its installer. All the logic (and the retry handling this Windows
# machine needs) lives in scripts/dist.sh; this file only finds a bash to run it with.
BASH ?= bash
ifeq ($(OS),Windows_NT)
BASH := "C:/Program Files/Git/bin/bash.exe"
endif

.PHONY: installer dist install
installer:
	$(BASH) scripts/dist.sh

dist: installer

# Build the installer, then run it.
install: installer
	$(BASH) scripts/install.sh
