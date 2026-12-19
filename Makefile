.PHONY: test quick clean start start-port health doctor dsh-check canary setup audit
PORT ?= 8787
ARGS ?=
# Suites keep their per-run configs and mock logs in test/.tmp and do not clean up after themselves,
# so every run starts from an empty directory instead of accumulating files forever.
clean:
	rm -rf test/.tmp
test: clean
	node scripts/test.mjs $(ARGS)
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
