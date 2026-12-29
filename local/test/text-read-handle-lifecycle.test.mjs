import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { TextFileHandler } from '../../dist/utils/files/text.js';

const windows = process.platform === 'win32';

// A separate native process requests exclusive read/write sharing while Node
// remains alive. fs.open() from JS alone cannot detect Windows sharing leaks.
function assertExclusive(file) {
    const probe = spawnSync('pwsh.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        '$ErrorActionPreference="Stop"; $f=[IO.File]::Open($env:SGG_TEST_FILE,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None); $f.Dispose()'
    ], { env: { ...process.env, SGG_TEST_FILE: file }, encoding: 'utf8', windowsHide: true, timeout: 10000 });
    assert.equal(probe.error, undefined);
    assert.equal(probe.status, 0, 'exclusive file open failed: ' + probe.stderr);
}

test('Windows text reads release file handles before resolving or rejecting', {
    skip: !windows, timeout: 90000
}, async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sgg-read-handle-'));
    const handler = new TextFileHandler();
    const opts = { includeStatusMessage: false };
    const lines = Array.from({ length: 200 }, (_, i) => String(i).padStart(6, '0') + '-line');
    const small = path.join(root, 'sample.txt');
    const utf16 = path.join(root, 'utf16.txt');
    const large = path.join(root, 'large.txt');
    const aborted = path.join(root, 'aborted.txt');
    await fs.writeFile(small, lines.join('\r\n') + '\r\n');
    await fs.writeFile(utf16, Buffer.from('\ufeff' + lines.join('\r\n') + '\r\n', 'utf16le'));
    await fs.writeFile(large, '0123456789abcdef\n'.repeat(700000));
    await fs.writeFile(aborted, '0123456789abcdef\n'.repeat(100000));
    try {
        await t.test('short partial, repeated offset, full, negative tail, UTF16', async () => {
            assertExclusive(small);
            assert.equal((await handler.read(small, { ...opts, length: 1 })).content, lines[0]);
            assertExclusive(small);
            for (let i = 0; i < 3; i++) {
                assert.equal((await handler.read(small, { ...opts, offset: 75 + i, length: 3 })).content,
                    lines.slice(75 + i, 78 + i).join('\n'));
                assertExclusive(small);
            }
            assert.equal((await handler.read(small, { ...opts, length: 1000 })).content, lines.join('\n'));
            assertExclusive(small);
            assert.equal((await handler.read(small, { ...opts, offset: -3 })).content, lines.slice(-3).join('\n'));
            assertExclusive(small);
            assert.equal((await handler.read(utf16, { ...opts, offset: 25, length: 2 })).content, lines.slice(25, 27).join('\n'));
            assertExclusive(utf16);
        });
        await t.test('large deep estimate and reverse read release both sample and range handles', async () => {
            assert.ok((await fs.stat(large)).size > 10 * 1024 * 1024);
            const expected = Array(10).fill('0123456789abcdef').join('\n');
            assert.equal((await handler.read(large, { ...opts, offset: 4000, length: 10 })).content, expected);
            assertExclusive(large);
            // Preserve the reverse-reader's existing trailing-empty-line semantics.
            assert.equal((await handler.read(large, { ...opts, offset: -10 })).content, Array(9).fill('0123456789abcdef').join('\n') + '\n');
            assertExclusive(large);
        });
        await t.test('pre-aborted and missing file reject without retaining handles', async () => {
            const controller = new AbortController();
            controller.abort();
            await assert.rejects(handler.read(aborted, { ...opts, length: 1, signal: controller.signal }), { code: 'ABORT_ERR' });
            assertExclusive(aborted);
            await assert.rejects(handler.read(aborted + '.missing', { ...opts, length: 1 }), { code: 'ENOENT' });
            assertExclusive(aborted);
        });
        await t.test('mid-read cancellation and stream errors close actual streams before rejection', async () => {
            const handle = await fs.open(aborted, 'r');
            const prototype = Object.getPrototypeOf(handle);
            const original = prototype.createReadStream;
            await handle.close();
            for (const kind of ['mid-abort', 'positive-error', 'negative-error', 'deep-sample-error']) {
                const controller = new AbortController();
                const file = kind === 'deep-sample-error' ? large : aborted;
                let created = 0;
                let closed = 0;
                // Inject only at the actual FileHandle stream boundary. Restore
                // the test process's prototype immediately even if a test fails.
                prototype.createReadStream = function (...args) {
                    const stream = original.apply(this, args);
                    created++;
                    stream.once('close', () => closed++);
                    setImmediate(() => {
                        if (kind === 'mid-abort') controller.abort();
                        else stream.destroy(Object.assign(new Error('synthetic read error'), { code: 'E_SGG_TEST' }));
                    });
                    return stream;
                };
                try {
                    const offset = kind === 'negative-error' ? -10 : kind === 'deep-sample-error' ? 4000 : 0;
                    await assert.rejects(handler.read(file, { ...opts, offset, length: 100000, signal: controller.signal }),
                        { code: kind === 'mid-abort' ? 'ABORT_ERR' : 'E_SGG_TEST' });
                } finally {
                    prototype.createReadStream = original;
                }
                assert.equal(created, 1);
                assert.equal(closed, 1);
                assertExclusive(file);
            }
        });
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});