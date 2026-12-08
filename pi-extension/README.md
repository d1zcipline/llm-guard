# Pi extension: llm-guard lifecycle

Starts `llm-guard` on the first Pi session and stops it when the last Pi process quits.

- Refcount: one `$TMPDIR/llm-guard-pi-<uid>-<port>/<pid>.json` per Pi process; stale PIDs are removed on the next stop or `/guard status`, not on start.
- Ownership: only a guard started by this extension is stopped. A manually started instance or DSH's instance is used as-is and left running.
- Verification: the port is used only after an A2 challenge-response proof — a fresh nonce is sent as `x-guard-challenge` and `authProof` must equal `HMAC-SHA256(<guardDir>/.guard-token or $LLM_GUARD_TOKEN_FILE, nonce)` (compared with `timingSafeEqual`). Anything else is not trusted: a foreign process that copies `{ok:true,guard:'llm-guard'}` is logged as `foreign process on :<port>`, reported to the UI as an error, never killed, and never reported as `guard up`; a missing/unreadable/malformed token file makes the instance unverified (fail-closed, error notify). After starting its own guard the extension waits for a verified proof before logging `started pid=`.
- Routing gate: if `models.json` no longer points any provider at `127.0.0.1:<port>/r/` (after `make pi-off`), the extension does not start a guard.
- Shutdown: only `session_shutdown` with reason `quit` stops the guard; `reload`/`new`/`resume`/`fork` keep it for the next session.
- Crash caveat: `SIGKILL` skips cleanup; the guard stays until the next Pi session removes the stale presence and, if it owns it, stops it.

Install (global, auto-discovered):

```sh
make pi-install      # symlink into ~/.pi/agent/extensions/llm-guard, checks config.json/models.json
make pi-on           # bind Pi providers to the guard routes
make pi-uninstall    # remove the symlink only; models.json stays untouched (use make pi-off)
```

The installer is idempotent, refuses to replace a real directory or a link that points elsewhere, and generates `config.json` without a pinned port: the port comes from the guard's `config.json`, so the extension and `pi-routes` cannot drift apart. An explicit `port` in the extension config still wins (temporary second instance). Tests cover the generated file, the port fallback and the conflict cases.

`make pi-install ARGS=--package` uses the documented Pi package flow (`pi install <repo>`, manifest `pi.extensions` in the root `package.json`) instead of a symlink; `make pi-uninstall ARGS=--package` maps to `pi remove`.

Commands: `/guard` (health, verification, sessions, owner), `/guard setup` (config, `piProvider` routes, port match, guard state), `/guard on|off` (reuse `scripts/pi-routes.mjs`, no terminal needed), `/guard restart` (apply a `config.json` edit; the vault is cleared). The command offers TAB completion for its subcommands.

## Pi API practices applied

Following the Pi extension contract (`packages/coding-agent/docs/extensions.md`):

- The factory is typed with `ExtensionAPI`; context helpers use `ExtensionContext`/`ExtensionCommandContext`. The import is type-only, so the host supplies it and the extension stays zero-dependency.
- No processes or timers start in the factory: the guard starts from `session_start`/`agent_start`, and `session_shutdown` is idempotent (it keeps the shared guard for `reload`/`new`/`resume`/`fork`, stops it on `quit`).
- Persistent state goes to the footer via `ctx.ui.setStatus('llm-guard', …)` and is cleared on shutdown; `ctx.ui.notify` is used for events only. Both are guarded by `ctx.hasUI`, so print/JSON modes stay silent.
- `/guard on|off` runs `pi-routes.mjs` with async `execFile`, so the TUI is not blocked; every handler catches its own errors so a bug cannot take the session down.
- `session_start` respects `models.json` (no guard for routes that are off) and reports a port mismatch as an error instead of silently doing nothing.

Config: `config.json` (`dir`, `port`, optional `node`, `manage`, `models`, `guardConfig`, `auditFile`, timeouts). The managed guard gets its own `audit-pi-<port>.jsonl` by default, so it never rotates DSH's `audit.jsonl`. Its `guard.log` in `$TMPDIR/llm-guard-pi-<uid>-<port>/` is created 0600 (an older 0644 log is chmod-ed on first write).
## Native Pi API only

The extension uses the public extension contract: `export default function (pi)`, `pi.on('session_start' | 'agent_start' | 'session_shutdown')`, `pi.registerCommand()`, `ctx.hasUI`, `ctx.ui.notify`. It does not import Pi internals, patch the `pi` binary, or wrap the TUI.

- Only Node built-ins (`fs`, `os`, `path`, `child_process`, `crypto`, `url`) plus the runtime's `fetch`/`AbortSignal.timeout`; no npm dependencies.
- Registration is defensive: if a future Pi renames one event, that hook is disabled (and logged), the rest of the extension and Pi keep working.
- `agent_start` is a safety net: if the guard died mid-session or `session_start` was missed, it is restarted before the next turn.
- Pi documents extension errors as logged with the agent continuing, so a broken hook cannot take the whole session down.
- Shell fallbacks remain: `make start-port PORT=8788` for a manual guard and `make pi-off` to restore direct endpoints.

Ownership checks use `lsof` and `ps` (macOS/Linux). On a platform without them, the extension still starts the guard but is conservative about stopping it.
