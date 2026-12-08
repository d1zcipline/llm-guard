.PHONY: test quick clean start start-port health doctor canary setup audit pi-on pi-off pi-status pi-install pi-uninstall orca-install orca-on orca-off orca-status orca-plugin-check orca-plugin-dev
PORT ?= 8787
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
	node src/server.js --port $(PORT)
health:
	curl -s http://127.0.0.1:$(PORT)/
doctor:
	node scripts/doctor.mjs
canary:
	node scripts/canary.mjs
setup:
	node scripts/setup.mjs
audit:
	tail -20 audit.jsonl
pi-on:
	node scripts/pi-routes.mjs apply
pi-off:
	node scripts/pi-routes.mjs off
pi-status:
	node scripts/pi-routes.mjs status
pi-install:
	node scripts/pi-install.mjs
pi-uninstall:
	node scripts/pi-install.mjs --uninstall
orca-install:
	node scripts/orca-install.mjs install
orca-on:
	node scripts/orca-install.mjs install
orca-off:
	node scripts/orca-install.mjs uninstall
orca-status:
	node scripts/orca-install.mjs status
orca-plugin-check:
	orca plugin validate orca-plugin
	orca plugin test orca-plugin
	orca plugin check orca-plugin

orca-plugin-dev:
	orca plugin dev load ./orca-plugin
