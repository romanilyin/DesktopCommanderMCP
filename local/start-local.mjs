import path from 'node:path';
import { createWriteStream } from 'node:fs';
import { Socket } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installResponseGuard } from './response-guard.mjs';

export function localMcpEnvironment(environment, executable = process.execPath) {
  const env = { ...environment };
  // Windows environment names are case insensitive; strip every spelling.
  for (const key of Object.keys(env)) {
    if (['CONTROL_PLANE_API_KEY', 'OPENAI_ADMIN_KEY'].includes(key.toUpperCase())) delete env[key];
  }
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
  env[pathKey] = path.dirname(executable) + path.delimiter + (env[pathKey] ?? '');
  return env;
}

// Node writes synchronously to Windows stdout pipes. When the dispatcher fills
// stdin before reading the previous response, both sides can block in WriteFile.
// Route *all* local output through one ordered asynchronous writer before the SDK
// and the server capture process.stdout. Keep ownership of fd 1 with Node.
function installWindowsPipeWriter() {
  if (process.platform !== 'win32' || process.stdout.isTTY || !(process.stdout instanceof Socket)) return false;
  const output = createWriteStream(null, { fd: 1, autoClose: false, highWaterMark: 1 });
  // The SDK waits for drain on a false return. A broken transport can no longer
  // deliver a response. Avoid recursively reporting that error via stdout.
  output.on('error', () => process.exit(1));
  Object.defineProperty(process, 'stdout', { value: output, enumerable: true, configurable: true });
  return true;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const env = localMcpEnvironment(process.env);
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(env, key)) delete process.env[key];
  }
  Object.assign(process.env, env);
  // Avoid unsolicited log bursts on a response pipe shared across handshakes.
  process.env.SGG_LOCAL_QUIET_LOGS ??= '1';
  process.chdir(root);
  const asyncPipe = installWindowsPipeWriter();
  // Install inside the response guard: trace the final bounded SDK message.
  let trace;
  try {
    const { installRpcTrace } = await import('./rpc-trace.mjs');
    trace = await installRpcTrace(path.join(root, '.local', 'state', 'rpc-trace'));
  } catch {} // Trace must remain fail-open, including module loading.
  if (asyncPipe) trace?.('windows_async_stdout');
  await installResponseGuard();
  trace?.('server_import_begin');
  try {
    await import(pathToFileURL(path.join(root, 'dist', 'index.js')).href);
    trace?.('server_import_complete');
  } catch (error) {
    trace?.('server_import_reject');
    throw error;
  }
}
