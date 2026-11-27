# `make` builds the release app and its installer. All the logic (and the retry handling this Windows
# machine needs) lives in scripts/dist.sh; this file only finds a bash to run it with.
BASH ?= bash
ifeq ($(OS),Windows_NT)
BASH := "C:/Program Files/Git/bin/bash.exe"
endif

.PHONY: dist
dist:
	$(BASH) scripts/dist.sh
