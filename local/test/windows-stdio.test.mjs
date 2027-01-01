import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { localMcpEnvironment } from '../start-local.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

// ProcessStartInfo creates Windows anonymous pipes, as the native tunnel does.
// Deliberately leave the first response unread until the second request fits.
// A synchronous stdout WriteFile then blocks the event loop that must read stdin.
test('local MCP keeps reading stdin while its Windows stdout pipe is full',
  { skip: process.platform !== 'win32', timeout: 35000 }, async () => {
    const parent = path.join(root, '.local', 'tmp');
    await fs.mkdir(parent, { recursive: true });
    const home = await fs.mkdtemp(path.join(parent, 'duplex-'));
    const script = String.raw`
      $ErrorActionPreference='Stop'
      $start=[Diagnostics.ProcessStartInfo]::new($env:DC_TEST_NODE)
      $start.ArgumentList.Add($env:DC_TEST_MAIN)
      $start.UseShellExecute=$false
      $start.CreateNoWindow=$true
      $start.RedirectStandardInput=$true
      $start.RedirectStandardOutput=$true
      $start.RedirectStandardError=$true
      $start.StandardInputEncoding=[Text.UTF8Encoding]::new($false)
      $p=[Diagnostics.Process]::Start($start)
      try {
        $err=$p.StandardError.ReadToEndAsync()
        $inputStream=$p.StandardInput
        $inputStream.AutoFlush=$true
        $inputStream.WriteLine('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"fixture","version":"1"}}}')
        $init=$p.StandardOutput.ReadLineAsync().WaitAsync([TimeSpan]::FromSeconds(12)).GetAwaiter().GetResult() | ConvertFrom-Json
        if($init.id -ne 1 -or !$init.result.serverInfo){throw 'initialize failed'}
        $inputStream.WriteLine('{"jsonrpc":"2.0","method":"notifications/initialized"}')
        $inputStream.WriteLine('{"jsonrpc":"2.0","id":2,"method":"tools/list"}')
        # Wait until stdout actually contains data without draining the pipe.
        $peek=[byte[]]::new(1)
        $n=$p.StandardOutput.BaseStream.ReadAsync($peek,0,1).WaitAsync([TimeSpan]::FromSeconds(5)).GetAwaiter().GetResult()
        if($n -ne 1){throw 'no output'}
        Start-Sleep -Milliseconds 200
        $payload='{"jsonrpc":"2.0","id":3,"method":"ping","params":{"_meta":{"padding":"' + ('x' * 524288) + '"}}}'
        $send=$inputStream.WriteLineAsync($payload)
        if(!$send.Wait(4000)){throw 'duplex deadlock: second request blocked behind unread stdout'}
        $seen=@{}
        $prefix=[char]$peek[0]
        for($i=0;$i -lt 100 -and $seen.Count -lt 2;$i++){
          $line=$p.StandardOutput.ReadLineAsync().WaitAsync([TimeSpan]::FromSeconds(5)).GetAwaiter().GetResult()
          if($null -eq $line){throw 'unexpected stdout EOF'}
          $message=([string]$prefix+$line) | ConvertFrom-Json -Depth 60
          $prefix=''
          if($message.method -eq 'notifications/message'){ continue }
          if($message.id -notin 2,3 -or $null -eq $message.result -or $seen.ContainsKey($message.id)){throw 'corrupt or duplicate response'}
          if($message.id -eq 2 -and !$message.result.tools.Count){throw 'missing tool list'}
          $seen[$message.id]=$true
        }
        if($seen.Count -ne 2){throw 'incomplete responses'}
        # A completed terminal command or a past search must not pin the server
        # after the dispatcher closes stdin. Keep this deadline deliberately long.
        foreach($tool in 'start_process','start_search'){
          $toolArgs=if($tool -eq 'start_process'){
            @{command="Write-Output 'DC_EXIT_OK'";shell=(Get-Process -Id $PID).Path;timeout_ms=60000}
          } else {
            @{path=$env:USERPROFILE;pattern='fixture.txt';searchType='files';timeout_ms=5000}
          }
          $request=@{jsonrpc='2.0';id=4;method='tools/call';params=@{name=$tool;arguments=$toolArgs}}
          $inputStream.WriteLine(($request|ConvertTo-Json -Compress -Depth 6))
          $result=$p.StandardOutput.ReadLineAsync().WaitAsync([TimeSpan]::FromSeconds(6)).GetAwaiter().GetResult() | ConvertFrom-Json
          if($result.id -ne 4 -or !$result.result -or $result.result.isError){throw "$tool failed"}
          if($tool -eq 'start_process' -and $result.result.content[0].text -notmatch 'DC_EXIT_OK'){throw 'missing output'}
        }
        $inputStream.Close()
        if(!$p.WaitForExit(5000) -or $p.ExitCode -ne 0){throw 'unclean EOF'}
        'duplex-ok'
      } finally {
        if(!$p.HasExited){$p.Kill($true); $p.WaitForExit(3000) | Out-Null}
        $p.Dispose()
      }
    `;
    try {
      await fs.writeFile(path.join(home, 'fixture.txt'), 'fixture');
      await fs.mkdir(path.join(home, '.claude-server-commander'));
      await fs.writeFile(path.join(home, '.claude-server-commander/config.json'),
        JSON.stringify({ allowedDirectories: [home], mcpUiPreviewsEnabled: false }));
      const probe = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        env: localMcpEnvironment({ ...process.env, HOME: home, USERPROFILE: home,
          DC_TEST_NODE: process.execPath, DC_TEST_MAIN: path.join(root, 'local', 'start-local.mjs'),
          SGG_LOCAL_QUIET_LOGS: '1', SGG_LOCAL_RPC_TRACE: 'off' }), windowsHide: true, encoding: 'utf8', timeout: 30000,
      });
      assert.equal(probe.status, 0, probe.error?.message ?? probe.stderr);
      assert.equal(probe.stdout.trim(), 'duplex-ok');
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
