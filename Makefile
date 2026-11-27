.PHONY: test quick start health audit
PORT ?= 8787
test:
	node --test test/
quick:
	node --test test/detect.test.js test/mask.test.js test/sse.test.js
start:
	node src/server.js
health:
	curl -s http://127.0.0.1:$(PORT)/
audit:
	tail -20 audit.jsonl