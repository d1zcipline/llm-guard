# Pi extension: llm-guard lifecycle

Starts `llm-guard` on the first Pi session and stops it when the last Pi process quits.

- Refcount: one `$TMPDIR/llm-guard-pi-<uid>-<port>/<pid>.json` per Pi process; stale PIDs are removed on the next start/stop.
- Ownership: only a guard started by this extension is stopped. A manually started instance or DSH's instance is used as-is and left running.
- Verification: the port is used only after an A2 challenge-response proof — a fresh nonce is sent as `x-guard-challenge` and `authProof` must equal `HMAC-SHA256(<guardDir>/.guard-token, nonce)` (compared with `timingSafeEqual`). Anything else is not trusted: a foreign process that copies `{ok:true,guard:'llm-guard'}` is logged as `foreign process on :<port>`, reported to the UI as an error, never killed, and never reported as `guard up`; a missing/unreadable/malformed token file makes the instance unverified (fail-closed, error notify). After starting its own guard the extension waits for a verified proof before writing `started`.
- Routing gate: if `models.json` no longer points any provider at `127.0.0.1:<port>/r/` (after `make pi-off`), the extension does not start a guard.
- Shutdown: only `session_shutdown` with reason `quit` stops the guard; `reload`/`new`/`resume`/`fork` keep it for the next session.
- Crash caveat: `SIGKILL` skips cleanup; the guard stays until the next Pi session removes the stale presence and, if it owns it, stops it.

Install (global, auto-discovered):

```sh
ln -s /Users/wld/Documents/dsh-workspace/sandbox/llm-guard/pi-extension ~/.pi/agent/extensions/llm-guard
```

Config: `config.json` (`dir`, `port`, optional `node`, `manage`, `models`, `auditFile`, timeouts). The managed guard gets its own `audit-pi-<port>.jsonl` by default, so it never rotates DSH's `audit.jsonl`. Its `guard.log` in `$TMPDIR/llm-guard-pi-<uid>-<port>/` is created 0600 (an older 0644 log is chmod-ed on first write).
## Native Pi API only

The extension uses the public extension contract: `export default function (pi)`, `pi.on('session_start' | 'agent_start' | 'session_shutdown')`, `pi.registerCommand()`, `ctx.hasUI`, `ctx.ui.notify`. It does not import Pi internals, patch the `pi` binary, or wrap the TUI.

- Only Node built-ins (`fs`, `os`, `path`, `child_process`, `crypto`, `url`) plus the runtime's `fetch`/`AbortSignal.timeout`; no npm dependencies.
- Registration is defensive: if a future Pi renames one event, that hook is disabled (and logged), the rest of the extension and Pi keep working.
- `agent_start` is a safety net: if the guard died mid-session or `session_start` was missed, it is restarted before the next turn.
- Pi documents extension errors as logged with the agent continuing, so a broken hook cannot take the whole session down.
- Shell fallbacks remain: `make start-port PORT=8788` for a manual guard and `make pi-off` to restore direct endpoints.

Ownership checks use `lsof` and `ps` (macOS/Linux). On a platform without them, the extension still starts the guard but is conservative about stopping it.
