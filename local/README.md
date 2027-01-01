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
| `windows/RuntimeWatchdog.ps1` / `RuntimeWatchdogHidden.vbs` | Check for absence and stalled delivery. Restarting an idle, stalled runtime requires explicit configuration. See the [recovery guide](../docs/local-recovery.ru.md). |

Machine configuration, runtimes, encrypted keys, profiles, logs and reports live in ignored **`<repository>/.local/`**. Never publish that directory. Copy source code between computers and create fresh credentials on each computer. DPAPI storage is not a sandbox against processes running as the same Windows user.

The response guard preserves normal responses. Oversized tool results become a clearly marked partial preview and retain the tool's original `isError` value. The operation may already have completed: do not replay a mutation simply to retrieve its output. Read existing output in smaller portions. Oversized resources receive a protocol error; oversized SDK notifications become short warnings. Code that writes directly to stdout bypasses this SDK guard and must enforce its own bounds.

## Windows pipe handling and local RPC trace

The native tunnel shares one stdio child across callers. On Windows the child can block in a synchronous stdout write while the dispatcher is still writing its next request to stdin. The local launcher uses an ordered asynchronous writer for redirected Windows pipes. This keeps the event loop free to consume input while the peer drains the previous response. The launcher also suppresses unsolicited diagnostic log notifications during handshakes. Set `SGG_LOCAL_QUIET_LOGS=0` to restore them. Protocol responses and progress notifications still go through the transport.

Rebuild the server after updating `src/custom-stdio.ts`, then restart the local launcher at an idle point. The direct npm entry point keeps its normal output behavior. The Windows test in `local/test/windows-stdio.test.mjs` uses anonymous pipes and deliberately withholds a response read until the next large request has been written.

The local launcher enables RPC tracing by default. To disable it, set `SGG_LOCAL_RPC_TRACE=off` before launch. The values `0` and `false` also disable tracing. The response guard bounds the message before the trace observes the SDK send. Tracing requires no network calls and writes only to `.local/state/rpc-trace/`.

| Event | Interpretation |
|---|---|
| `local_launch`, `sdk_trace_installed`, `sdk_trace_refused`, `windows_async_stdout` | Launcher and transport configuration. |
| `server_import_begin`, `server_import_complete`, `server_import_reject` | Module loading. The protocol handshake happens separately. |
| `transport_start`, `transport_started`, `transport_start_reject`, `stdin_message`, `protocol_error` | Start and parsed inbound messages. Errors have a numeric classification only. |
| `stdout_send_begin`, `stdout_handoff`, `stdout_send_reject` | The SDK began, accepted or rejected a send. A handoff proves only local acceptance or drain. Direct writes outside the SDK are excluded. |
| `transport_close`, `stdin_end`, `stdin_close` | Transport closure and input stream lifecycle. An abrupt termination can omit these events. |
| `transport_idle` | After two quiet minutes the observer reports the local process ID, start time and idle duration every ten seconds if correlation is intact, pending work has drained and the input buffer is empty. Missing evidence disables idle recovery. |
| `sink_drop`, `sink_recovery`, `sink_partial_tail` | Diagnostic loss, I/O recovery or repair of a truncated line. |

Correlate events by UTC, opaque run, transport and sequence number. Compare `requestMs` (to send invocation) with `sendMs` (SDK send duration). An inbound request with no matching send suggests local processing trouble or trace loss. A send without handoff can indicate a blocked output pipe. After a successful handoff, check the tunnel's own delivery metrics. A timeout alone cannot tell you whether a write happened. Verify the effect before retrying.

Four rotating JSONL files hold at most 2 MiB each. An asynchronous writer uses a cross-process lock, batches of 32 records and a 256-entry queue. Logging failures leave RPC operation independent. The last records can be lost on termination. The observer retains up to 256 request correlations in memory, rejects ambiguous IDs and expires old associations after 15 minutes on new input. The files omit request IDs, tool names, arguments, content, paths, credentials, stack traces and free-form errors. Keep diagnostics local.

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
