# Windows local deployment

[Подробная инструкция на русском](../docs/local-mcp-windows.ru.md)

This directory contains the Windows deployment and recovery tools for SGG Local MCP. Build this repository from its lockfile; the package is private and does not use an external product distribution.

```text
ChatGPT plugin for one computer
  -> private OpenAI MCP tunnel
  -> tunnel-client on that computer
  -> local/start-local.mjs
  -> SGG Local MCP stdio server
```

Use a separate tunnel and ChatGPT plugin for each computer. This deployment does not add a multi-host router or isolate concurrent chats sharing one stdio server. Files and processes on the same computer remain shared. The local server configuration is also shared by the Windows user.

## Files

| File | Purpose |
|---|---|
| `windows/Install.ps1` | Download pinned, checksum-verified Windows x64 runtimes and build from the lockfile. |
| `windows/Build.ps1` | Install dependencies and rebuild this checkout. |
| `windows/Save-Key.ps1` | Store a runtime key with current-user Windows DPAPI; optional loopback browser form. |
| `windows/Tunnel.ps1` | Connect, inspect, stop, or diagnose this installation's tunnel. |
| `windows/Install-Autostart.ps1` | Register a hidden logon launcher for the current user. It is not a continuous watchdog. |
| `windows/Remove-Autostart.ps1` | Remove the logon task belonging to this checkout. |
| `start-local.mjs` | Remove tunnel/admin credentials before importing the MCP server; upstream analytics and experiments are absent. |
| `rpc-trace.mjs` | Local-only, bounded payload-free SDK RPC lifecycle trace (default enabled for local launcher). |
| `response-guard.mjs` | Bound SDK stdio responses to leave room under the tunnel response size limit. |
| `key-entry.mjs` | Single-use loopback form with Host, Origin and CSRF checks and a 15-minute lifetime. |
| `smoke-test.mjs` | Exercise the local MCP protocol and basic tools without connecting a tunnel. |
| `search-smoke.mjs` | Parse the server's search-session response and poll with an explicit deadline. |
| `compatibility-test.mjs` | Verify PDF, image, Excel and Markdown integrations against the built server. |
| `monitor.mjs` / `monitor-core.mjs` | Collect bounded, sanitized tunnel health, latency and incident history without calling MCP tools. |
| `windows/Monitor.ps1` | Start, stop, inspect and install logon autostart for the separate passive monitor. |
| `windows/RuntimeWatchdog.ps1` / `RuntimeWatchdogHidden.vbs` | Check for an absent runtime once a minute through a hidden Windows Script Host launcher; preserve bounded recovery and task exit codes. |

Machine configuration, runtimes, encrypted keys, profiles, logs and reports live in ignored **`<repository>/.local/`**. Never publish that directory. Copy source code between computers and create fresh credentials on each computer. DPAPI storage is not a sandbox against processes running as the same Windows user.

The response guard preserves normal responses. Oversized tool results become a clearly marked partial preview and retain the tool's original `isError` value. The operation may already have completed: do not replay a mutation simply to retrieve its output. Read existing output in smaller portions. Oversized resources receive a protocol error; oversized SDK notifications become short warnings. Code that writes directly to stdout bypasses this SDK guard and must enforce its own bounds.

## Local RPC trace for tunnel initialization/churn

`local/start-local.mjs` enables the trace by default, before installing the existing response-size guard. It runs **inside** that guard, so stdout events describe the final bounded SDK message. Direct `dist/index.js`/npm launch is unchanged. Set `SGG_LOCAL_RPC_TRACE=off` (`0`/`false` also supported) before a local launch to disable it. Only two new/changed runtime files (`local/rpc-trace.mjs`, `local/start-local.mjs`); the SDK and `proper-lockfile` are pre-existing dependencies, so an otherwise identical installed release does not need a dist rebuild. A new process must be started by the ordinary local launcher for activation. Do not restart a busy or sole control tunnel just to enable logging.

Files: `.local/state/rpc-trace/rpc-trace.jsonl` and `.1`, `.2`, `.3` (four files of at most 2 MiB each, 8 MiB total). Writes are async, serialized with a short-lived cross-process lock, bounded queue256 plus writer batch32, and best effort with dropped/recovery counts, backoff and partial-line repair. The trace never sends a notification or writes stdout, never contacts a network, cannot prevent an RPC because a file write fails, and does not change the existing protocol or response guard. Process termination can lose queued tail events; a gap/drop count or missing log is not proof of no activity. The existing passive monitor remains separate.

Events:

- `local_launch`, `sdk_trace_installed` or `sdk_trace_refused`, `server_import_begin/complete/reject`: local entry/module boundary; import completion is not handshake completion.
- `transport_start/started/reject`, `stdin_message`, `protocol_error`, `transport_close`, `stdin_end/close`: incoming parsed SDK request/notification and local lifecycle. A parse failure has only numeric local classification, no offending text. SDK transport close and stdin EOF are separate; an abrupt kill may emit neither.
- `stdout_send_begin`, `stdout_handoff`, `stdout_send_reject`: actual SDK send invocation and resolution/rejection. `stdout_handoff` means Node accepted the write or observed `drain`, **not** that the tunnel/cloud/client received or acknowledged it. Direct stdout writes outside SDK are not traced.
- Each recorded event has UTC and process-local monotonic elapsed milliseconds; opaque `run`, transport and `seq` correlate request with final response. `requestMs` is time to send invocation; `sendMs` is the SDK write/drain duration. Only known RPC method names; unknown is `other`. IDs are never written; at most 256 in-flight correlations, strings at most256 characters, safe integer numbers only, ambiguous duplicate IDs not correlated, stale entries expire after15min on next request. No tool name, arguments, result contents, paths, key, payload, raw ID, error string or stack. Known JSON-RPC error codes only (others0); local errors numeric EPIPE1/ECONNRESET2/destroyed3/write-after-end4/other0; a tool-level error is a boolean. Writer aggregate `sink_drop`, `sink_recovery`, `sink_partial_tail` carry only UTC/counts.

When a caller sees initialize failure, compare the UTC window and monitor record: no local launch/transport trace may mean process/start failure or trace loss; transport started with no `stdin_message initialize` suggests no parsed local request (upstream or malformed local input); incoming initialize without matching stdout begin suggests local processing or trace loss; begin without handoff suggests blocked/failed local stdout; handoff before external timeout means local SDK handed off its response and the remaining delivery boundary is upstream/unobserved, not proven cloud failure. Match by run+seq, not external IDs. Avoid sharing raw `.local` content; this trace alone has no payload but remains local operational history.

Local verification (no tunnel/network): `node --test local/test/rpc-trace.test.mjs local/test/rpc-trace-entrypoint.test.mjs local/test/response-guard.test.mjs local/test/tunnel-initialization.test.mjs local/test/privacy-runtime.test.mjs`. Actual entrypoint test uses copied built files and isolated profile with existing network tripwire, real initialize/initialized/list/read/error/ping/EOF and disabled control. No actual cloud delivery claim. Unit tests cover actual SDK backpressure/drain, error/return identity, guard bounding, privacy/ID caps, rotation/multiwriter lock, drop/fail-open and damaged tail.
## Verification

After installation, from the repository root in PowerShell 7:

```powershell
$cfg = Get-Content ./.local/config.json -Raw | ConvertFrom-Json
& $cfg.nodePath --test local/test/*.test.mjs
& $cfg.nodePath local/smoke-test.mjs
& $cfg.nodePath local/compatibility-test.mjs
```

Unit tests use synthetic data and keys. The smoke test creates a unique temporary directory under `.local/tmp`, invokes local file and PowerShell tools, checks oversized output recovery, and removes only its own fixture. It does not load a runtime key, connect to OpenAI, change the global local-server configuration, or touch another running MCP process. The report is written to `.local/state/smoke-test-report.json`. A separate ChatGPT test is still required to verify the actual tunnel, account permissions and selected computer.

Search verification parses the exact `Started content/file search session: ...` header and always calls `get_more_search_results`, even when the initial response already contains the match. Unit tests inject delayed responses to cover polling deterministically. The compatibility test uses disposable documents and a private temporary Chrome profile; install Chrome or Chromium to test PDF creation. Its report is `.local/state/compatibility-report.json`.

Node.js **22.12.0 or newer** is required; the Windows installer pins 24.21.0 and rejects older overrides before installing dependencies. The `Local Windows MCP` workflow checks Node 22.12.0 and 24.21.0, builds the server, runs these tests, and audits production and development dependencies. See [dependency maintenance](../docs/dependency-maintenance.md) for the scoped overrides and their regression checks.

Custom tools can be added in `src/tools/`, their schemas in `src/tools/schemas.ts`, and registration in `src/server.ts`. Rebuild and restart at a safe point, then refresh the plugin's tools in ChatGPT. Avoid unbounded inline results; prefer pagination or saved artifacts.

For intermittent initialization errors or delays, start passive monitoring with `pwsh ./local/windows/Monitor.ps1 -Action Start`. It does not restart the tunnel or send MCP requests. See the [monitoring guide](../docs/local-monitoring.ru.md) for reports, retention, autostart and custom configurations.
