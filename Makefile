SHELL := /bin/bash

NODE_VER := $(shell node -v)
NODE_BIN := $(shell command -v node)
FUSE := NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2

DIST := dist
DEPS := node_modules/.install-stamp
BUNDLE := $(DIST)/bundle.cjs
BLOB := $(DIST)/sea-prep.blob
LINUX_BIN := $(DIST)/steam2fa-linux-x64
WIN_BIN := $(DIST)/steam2fa-win-x64.exe
SUMS := $(DIST)/SHA256SUMS.txt

ICON_SVG := icon.svg
ICON_ICO := app.ico
ICON_SCRIPT := scripts/set-icon.js

WIN_ZIP := .cache/node-$(NODE_VER)-win-x64.zip
WIN_URL := https://nodejs.org/dist/$(NODE_VER)/node-$(NODE_VER)-win-x64.zip

SRC := server.js vault.js linker.js authsessions.js marketpage.js package.json
PUBLIC := $(wildcard public/*)
LOCK := $(wildcard package-lock.json)

.PHONY: all deps linux win checksums clean distclean

all: $(SUMS)
	ls -lh $(LINUX_BIN) $(WIN_BIN) $(SUMS)

deps: $(DEPS)

linux: $(LINUX_BIN)

win: $(WIN_BIN)

checksums: $(SUMS)

$(DEPS): package.json $(LOCK)
	npm install
	touch "$@"

$(BUNDLE): $(DEPS) $(SRC)
	mkdir -p $(DIST)
	npm run bundle

$(BLOB): $(BUNDLE) sea-config.json $(PUBLIC)
	node --experimental-sea-config sea-config.json

$(ICON_ICO): $(ICON_SVG)
	magick -background none "$<" -define icon:auto-resize=256,64,48,32,16 "$@"

$(LINUX_BIN): $(DEPS) $(BLOB)
	mkdir -p $(DIST)
	rm -f "$@"
	cp "$(NODE_BIN)" "$@"
	chmod u+w "$@"
	./node_modules/.bin/postject "$@" NODE_SEA_BLOB "$(BLOB)" --sentinel-fuse "$(FUSE)"
	chmod +x "$@"

$(WIN_ZIP):
	mkdir -p .cache
	curl -fsSL "$(WIN_URL)" -o "$@"

$(WIN_BIN): $(DEPS) $(BLOB) $(WIN_ZIP) $(ICON_ICO) $(ICON_SCRIPT)
	mkdir -p $(DIST)
	rm -f "$@"
	python3 -c "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); open(sys.argv[3],'wb').write(z.read(sys.argv[2]))" "$(WIN_ZIP)" "node-$(NODE_VER)-win-x64/node.exe" "$@"
	if command -v osslsigncode >/dev/null 2>&1; then \
		osslsigncode remove-signature -in "$@" -out "$@.unsigned" && mv "$@.unsigned" "$@"; \
	fi
	node "$(ICON_SCRIPT)" "$@" "$(ICON_ICO)"
	./node_modules/.bin/postject "$@" NODE_SEA_BLOB "$(BLOB)" --sentinel-fuse "$(FUSE)"

$(SUMS): $(LINUX_BIN) $(WIN_BIN)
	cd $(DIST) && sha256sum steam2fa-linux-x64 steam2fa-win-x64.exe > SHA256SUMS.txt

clean:
	rm -rf $(DIST)

distclean: clean
	rm -rf .cache node_modules