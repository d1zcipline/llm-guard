.PHONY: test quick clean start start-port health doctor dsh-check canary setup audit pi-on pi-off pi-status pi-install pi-uninstall orca-install orca-on orca-off orca-status orca-plugin-check orca-plugin-dev
PORT ?= 8787
ARGS ?=
# Suites keep their per-run configs and mock logs in test/.tmp and do not clean up after themselves,
# so every run starts from an empty directory instead of accumulating files forever.
clean:
	rm -rf test/.tmp
test: clean
	node --test test/ pi-extension/test/
quick:
	node --test test/detect.test.js test/mask.test.js test/sse.test.js
start:
	node src/server.js
start-port:
	node src/server.js --port $(PORT) --audit-file audit-$(PORT).jsonl
health:
	curl -s http://127.0.0.1:$(PORT)/
doctor:
	node scripts/doctor.mjs $(ARGS)
dsh-check:
	node scripts/dsh-check.mjs $(ARGS)
canary:
	node scripts/canary.mjs
setup:
	node scripts/setup.mjs $(ARGS)
audit:
	tail -20 audit.jsonl
pi-on:
	node scripts/pi-routes.mjs apply $(ARGS)
pi-off:
	node scripts/pi-routes.mjs off $(ARGS)
pi-status:
	node scripts/pi-routes.mjs status $(ARGS)
pi-install:
	node scripts/pi-install.mjs $(ARGS)
pi-uninstall:
	node scripts/pi-install.mjs --uninstall $(ARGS)
orca-install:
	node scripts/orca-install.mjs install $(ARGS)
orca-on:
	node scripts/orca-install.mjs install $(ARGS)
orca-off:
	node scripts/orca-install.mjs uninstall $(ARGS)
orca-status:
	node scripts/orca-install.mjs status $(ARGS)
orca-plugin-check:
	orca plugin validate orca-plugin
	orca plugin test orca-plugin
	orca plugin check orca-plugin

orca-plugin-dev:
	orca plugin dev load ./orca-plugin
