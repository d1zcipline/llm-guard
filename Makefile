.PHONY: test quick start start-port health audit pi-on pi-off pi-status
PORT ?= 8787
test:
	node --test test/ pi-extension/test/
quick:
	node --test test/detect.test.js test/mask.test.js test/sse.test.js
start:
	node src/server.js
start-port:
	node src/server.js --port $(PORT)
health:
	curl -s http://127.0.0.1:$(PORT)/
audit:
	tail -20 audit.jsonl
pi-on:
	node scripts/pi-routes.mjs apply
pi-off:
	node scripts/pi-routes.mjs off
pi-status:
	node scripts/pi-routes.mjs status