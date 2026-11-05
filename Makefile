# fix-ui — build, test and run targets.
#
# Everything here shells out to pnpm; the Makefile exists so you don't have to
# remember which package owns which script. `make` on its own lists the targets.

SHELL := /bin/bash
.DEFAULT_GOAL := help

REPO    := $(shell pwd)
DIST    := $(REPO)/dist
PKG     := $(REPO)/packages/fixui
HELPER  := $(PKG)/dist/fixui.mjs

# Project the `run` target opens the picker in. Override: make run PROJECT=~/app
PROJECT ?= $(CURDIR)

.PHONY: help install build build-fixui package check typecheck test e2e run clean distclean

help:
	@echo "fix-ui"
	@echo
	@echo "  make install          install workspace dependencies (pnpm)"
	@echo "  make build            build everything on the default path: the fixui package, tarball"
	@echo "  make build-fixui      bundle fixui to packages/fixui/dist (fixui.mjs, page.js)"
	@echo "  make package          pack the publishable npm tarball into dist/"
	@echo
	@echo "  make check            the full gate: typecheck + unit/contract + e2e"
	@echo "  make typecheck        tsc across every package"
	@echo "  make test             unit and contract suites"
	@echo "  make e2e              Playwright suite (needs: pnpm --filter e2e exec playwright install chromium)"
	@echo
	@echo "  make run              open the picker in PROJECT=$(PROJECT) (stop with: node $(HELPER) stop)"
	@echo "  make clean            remove build output"
	@echo "  make distclean        clean + remove node_modules"

install:
	pnpm install

build: build-fixui package
	@echo
	@echo "built:"
	@echo "  fixui      $(PKG)/dist"
	@echo "  bin        $(HELPER)"
	@echo "  tarball    $(DIST)"
	@ls -1 $(DIST)/*.tgz 2>/dev/null | sed 's|^|             |'

# Two artefacts from one esbuild run: `dist/fixui.mjs` (the helper CLI, the bin)
# and `dist/page.js` (the picker script the helper serves). The npm tarball is
# wrong without both.
build-fixui:
	pnpm --filter fixui build

# `prepack` rebuilds `dist` first, so a tarball can never be assembled from a
# stale one. One package, so there is no cross-package version pin that could
# point at something a registry has never seen — the failure that made the
# first publish uninstallable.
#
# The result is consumer-ready: the bundled `fixui` bin, the page script and the shipped
# skill, with `files` limited to what ships.
package: build-fixui
	@mkdir -p $(DIST)
	@rm -f $(DIST)/*.tgz
	pnpm --filter fixui exec pnpm pack --pack-destination $(DIST)

check: typecheck test e2e

typecheck:
	pnpm -r typecheck

test:
	pnpm -r --filter '!e2e' test

e2e:
	pnpm --filter e2e test

# Starts the helper in collect mode for PROJECT and prints its JSON.
run: build-fixui
	cd $(PROJECT) && node $(HELPER) open

clean:
	rm -rf $(DIST) packages/fixui/dist extension/dist e2e/fixtures/*.js test-results

distclean: clean
	rm -rf node_modules packages/*/node_modules extension/node_modules e2e/node_modules
