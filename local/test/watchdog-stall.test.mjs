import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const windows = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../windows');

test('watchdog requires opt-in, two idle observations, final recheck and an unambiguous stop', { skip: process.platform !== 'win32' }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'watchdog-stall-'));
  try {
    await fs.copyFile(path.join(windows, 'RuntimeRecoveryPolicy.ps1'), path.join(dir, 'RuntimeRecoveryPolicy.ps1'));
    const code = await fs.readFile(path.join(windows, 'RuntimeWatchdog.ps1'), 'utf8');
    // Keep real Check, policy, task matching and disk reads. The fixture cannot
    // invoke the native tunnel client, CIM, or Scheduler.
    const source = code.replace('function Invoke-RuntimeCommand(', 'function Disabled-RuntimeCommand(');
    assert.notEqual(source, code);
    await fs.writeFile(path.join(dir, 'RuntimeWatchdog.ps1'), source);
    const script = String.raw`
      $ErrorActionPreference='Stop'
      Set-StrictMode -Version Latest
      $root=$PSScriptRoot
      function IsoTime($seconds) { $fixtureNow.AddSeconds($seconds).UtcDateTime.ToString("yyyy-MM-ddTHH:mm:ss.fffZ") }
      $fixtureNow=[DateTimeOffset]::UtcNow
      $fixtureSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      $cfgPath=Join-Path $root 'config.json'
      $statusFile=Join-Path $root 'watchdog/status.json'
      $pauseFile=Join-Path $root 'watchdog/paused.json'
      $traceFile=Join-Path $root 'rpc-trace/rpc-trace.jsonl'
      $monitorFile=Join-Path $root 'monitor/status.json'
      foreach($sub in 'monitor','rpc-trace','watchdog') { [IO.Directory]::CreateDirectory((Join-Path $root $sub)) | Out-Null }
      $cfg=@{alias='fixture';tunnelClientPath='C:\fixture\client.exe';nodePath='C:\fixture\node.exe'
          launcherRoot='C:\fixture';tunnelStateDir=(Join-Path $root 'tunnel');outputDir=(Join-Path $root 'watchdog')
          connectScript='C:\fixture\Tunnel.ps1';connectTaskName='fixture';watchdogTaskName='fixture-watch'
          connectTaskArguments='-File "C:\fixture\Tunnel.ps1" -Action Connect -RespectRecoveryPause';powerShellPath='C:\fixture\pwsh.exe'}
      $fixtureInfo=@{alias='fixture';pid=44;started_at=(IsoTime -1000);target_value='"C:/fixture/node.exe" "C:/fixture/local/start-local.mjs"'}
      $taskFixture=@{State='Ready';Settings=@{RestartCount=0};Principal=@{UserId=$fixtureSid;LogonType='Interactive';RunLevel='Limited'}
          Actions=@(@{Execute=$cfg.powerShellPath;Arguments=$cfg.connectTaskArguments})}
      function Get-ScheduledTask {
          if ($mode -eq 'wrongTask') { return $null }
          return $taskFixture
      }
      function Start-ScheduledTask {
          $global:calls+='start'
          if ($mode -eq 'launchFailed') { throw 'Fixture launch failed' }
      }
      function Invoke-CimMethod { return @{ReturnValue=0;Sid=$fixtureSid} }
      function Get-CimInstance($ClassName,$Filter) {
          if ($Filter -eq 'ProcessId=44 OR ProcessId=55' -and $mode -eq 'delayed' -and -not $global:waited) {
              $global:waited=$true
              return @{ProcessId=55}
          }
          if ($Filter -eq 'ProcessId=44' -and (-not $global:stopped -or $mode -eq 'oldPid')) {
              return @{ProcessId=44;ExecutablePath=$cfg.tunnelClientPath;CreationDate=$fixtureNow.AddSeconds(-1000).LocalDateTime}
          }
          if ($Filter -eq 'ParentProcessId=44') {
              $cmd='C:/fixture/node.exe C:/fixture/local/start-local.mjs'
              if ($mode -eq 'extraArg') { $cmd+=' --untrusted' }
              $node=@{ProcessId=55;ExecutablePath=$cfg.nodePath;CreationDate=$fixtureNow.AddSeconds(-990).LocalDateTime;CommandLine=$cmd}
              if ($mode -eq 'twoChildren') { return $node,$node }
              if ($mode -like 'bridge*') {
                  $bridge=@{ProcessId=77;ExecutablePath='C:\fixture\codex.exe';CommandLine='codex app-server'
                      CreationDate=$fixtureNow.AddSeconds(-998).LocalDateTime}
                  if ($mode -eq 'bridgePath') { $bridge.ExecutablePath='C:\other\codex.exe' }
                  if ($mode -eq 'bridgeArgs') { $bridge.CommandLine+=' --unexpected' }
                  return $bridge,$node
              }
              return $node
          }
          if ($Filter -eq 'ParentProcessId=77' -and $mode -eq 'bridgeBusy') { return @{ProcessId=88} }
          if ($Filter -eq 'ParentProcessId=55' -and $mode -eq 'activeChild') { return @{ProcessId=66} }
          if ($Filter -eq 'ProcessId=55' -and $mode -eq 'oldNode') { return @{ProcessId=55} }
      }
      function Invoke-RuntimeCommand($Operation) {
          $global:calls+=$Operation
          if ($Operation -eq 'stop') {
              if ($mode -eq 'stopFailed') { return $null }
              $global:stopped=$true
              if ($mode -eq 'pauseAfter') { '{}' | Set-Content -LiteralPath $pauseFile }
              return $true
          }
          $process=$fixtureInfo.Clone()
          if ($global:stopped) {
              if ($mode -eq 'unknownAfter' -or ($mode -eq 'delayed' -and $global:calls.Count -eq 4)) { return $null }
              $process.Remove('pid')
              if ($mode -eq 'wrongTarget') { $process.target_value='unknown' }
              return @{process_running=($mode -eq 'replacement');alias='fixture';process=$process;runtime_state='stopped'}
          }
          if ($global:calls.Count -eq 2) {
              if ($mode -eq 'pauseDuring') { '{}' | Set-Content -LiteralPath $pauseFile }
              if ($mode -eq 'busyDuring') { '{"event":"incoming"}' | Add-Content -LiteralPath $traceFile }
              if ($mode -eq 'changedPid') { $process.pid=88 }
              if ($mode -eq 'resolved') { '{}' | Set-Content -LiteralPath $monitorFile }
          }
          return @{alias='fixture';process_running=$true;healthy=$true;ready=$true;process=$process}
      }
      $generation='abcdabcdabcdabcd'
      $startTime=$fixtureNow.ToUnixTimeSeconds()-1000
      $signal=@{since=(IsoTime -500);lastDeadlineAt=(IsoTime -71);deadlineCount=3
          processStartTimestampSeconds=$startTime;childGenerationHash=$generation}
      $gauges=@{queueLength=0;dispatcherOccupancy=1;lastSuccessfulPollTimestampSeconds=$startTime+990;processStartTimestampSeconds=$startTime}
      $fixtureMonitor=@{schemaVersion=1;heartbeatAt=(IsoTime -3);deliveryStall=$signal;probes=@{}
          metrics=@{gauges=$gauges;status='ok'}
          health=@{status='ok';state='initialized';childState='running';childGenerationHash=$generation}}
      foreach ($p in 'healthz','readyz','health_mcp','metrics') { $fixtureMonitor.probes[$p]=@{state='ok'} }
      $idle=@{event='transport_idle';utc=(IsoTime -4);run=$generation;transport=1;elapsedMs=278003.5;processPid=55;processStartSeconds=$startTime+10;idleMs=121000}
      function CheckFixture([switch]$AlreadyStopped) {
          $global:calls=@()
          $global:stopped=[bool]$AlreadyStopped
          try { & (Join-Path $root 'RuntimeWatchdog.ps1') -ConfigPath $cfgPath }
          catch { if ($_.Exception.Message -ne 'Fixture launch failed') { throw } }
          Get-Content -LiteralPath $statusFile -Raw | ConvertFrom-Json -AsHashtable -DateKind String
      }
      function WriteFixture {
          $cfg | ConvertTo-Json | Set-Content -LiteralPath $cfgPath
          $fixtureMonitor | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $monitorFile
          $idle | ConvertTo-Json -Compress | Set-Content -LiteralPath $traceFile
          [IO.File]::Delete($pauseFile)
      }
      $mode='default'
      WriteFixture
      $passive=CheckFixture
      if ($passive.code -ne 'delivery_stall_suspected') { throw $passive.code }
      $cfg.recoverDeliveryStall=$true
      WriteFixture
      $pending=CheckFixture
      if ($pending.code -ne 'delivery_stall_pending') { throw $pending.code }
      $global:waited=$false
      foreach ($mode in 'bridgeUnpinned','bridgePath','bridgeArgs','bridgeBusy','bridgeOK',
          'extraArg','twoChildren','activeChild','wrongTask','queue','occupied','weakSignal','staleMonitor',
          'staleTrace','wrongGeneration','wrongNode','wrongPid','busy','partial','stringOptIn','sameTick','gap','cooldown',
          'pauseDuring','busyDuring','changedPid','resolved','pauseAfter','stopFailed','unknownAfter',
          'oldPid','oldNode','wrongTarget','replacement','launchFailed','delayed','valid') {
          if ($mode -eq 'bridgePath') { $cfg.codexAppServerPath='C:\fixture\codex.exe' }
          WriteFixture
          $before=$pending.Clone()
          $before.observedAt=IsoTime -60
          switch ($mode) {
              'queue' { (Get-Content $monitorFile -Raw).Replace('"queueLength": 0','"queueLength": 1') | Set-Content $monitorFile }
              'occupied' { (Get-Content $monitorFile -Raw).Replace('"dispatcherOccupancy": 1','"dispatcherOccupancy": 2') | Set-Content $monitorFile }
              'weakSignal' { (Get-Content $monitorFile -Raw).Replace('"deadlineCount": 3','"deadlineCount": 2') | Set-Content $monitorFile }
              'staleMonitor' { (Get-Content $monitorFile -Raw).Replace((IsoTime -3),(IsoTime -31)) | Set-Content $monitorFile }
              'staleTrace' { (Get-Content $traceFile -Raw).Replace((IsoTime -4),(IsoTime -31)).Trim() | Set-Content $traceFile }
              'wrongGeneration' { (Get-Content $monitorFile -Raw).Replace($generation,'aaaaaaaaaaaaaaaa') | Set-Content $monitorFile }
              'wrongNode' { (Get-Content $traceFile -Raw).Replace([string]($startTime+10),'1').Trim() | Set-Content $traceFile }
              'wrongPid' { (Get-Content $traceFile -Raw).Replace('"processPid":55','"processPid":56').Trim() | Set-Content $traceFile }
              'busy' { (Get-Content $traceFile -Raw).Replace('121000','119999').Trim() | Set-Content $traceFile }
              'partial' { $idle | ConvertTo-Json -Compress | Set-Content -NoNewline $traceFile }
              'stringOptIn' { (Get-Content $cfgPath -Raw).Replace('true','"true"') | Set-Content $cfgPath }
              'sameTick' { $before.observedAt=IsoTime -5 }
              'gap' { $before.observedAt=IsoTime -110 }
              'cooldown' { $before.lastStallAttemptAt=IsoTime -3550 }
          }
          $before | ConvertTo-Json | Set-Content -LiteralPath $statusFile
          $result=CheckFixture
          $expected=$mode -in 'bridgeOK','pauseAfter','stopFailed','unknownAfter','oldPid','oldNode','wrongTarget','replacement','launchFailed','delayed','valid'
          if (($global:calls -contains 'stop') -ne $expected -or ($global:calls -contains 'start') -ne ($mode -in 'bridgeOK','valid','delayed','launchFailed')) {
              throw "Unexpected action for $mode, decision $($result.code), calls $global:calls"
          }
          $retry=$mode -in 'unknownAfter','oldPid','oldNode','launchFailed'
          if ([bool]$result['reconnectPending'] -ne $retry) { throw "Incorrect receipt for $mode" }
          if ($retry) {
              $result.attempts=@((IsoTime -61))
              $result | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $statusFile
              $receiptStatus=Get-Content -LiteralPath $statusFile -Raw
              $mode='retry'
              $retried=CheckFixture -AlreadyStopped
              if (($global:calls -join ',') -ne 'status,start' -or $retried['reconnectPending'] -or $retried.attempts.Count -ne 2) {
                  throw "Follow-up failed $global:calls"
              }
          }
      }
      if (-not $global:waited -or ($global:calls -join ',') -ne 'status,status,stop,status,start') { throw 'Incorrect sequence' }
      $next=CheckFixture
      if ($next.code -ne 'delivery_stall_cooldown' -or $next.lastStallAttemptAt -ne $result.lastStallAttemptAt) { throw 'Lost hourly budget' }
      foreach ($mode in 'pause','replacement','wrongTarget','expired','budget','oldNode','unknownAfter') {
          WriteFixture
          $pendingStatus=$receiptStatus | ConvertFrom-Json -AsHashtable -DateKind String
          if ($mode -eq 'pause') { '{}' | Set-Content -LiteralPath $pauseFile }
          if ($mode -eq 'expired') { $pendingStatus.reconnectPending.expiresAt=IsoTime -1 }
          if ($mode -eq 'budget') { $pendingStatus.attempts=@((IsoTime -65),(IsoTime -130),(IsoTime -200)) }
          $pendingStatus | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $statusFile
          $checked=CheckFixture -AlreadyStopped
          if ($global:calls -contains 'stop' -or $global:calls -contains 'start' -or
              [bool]$checked['reconnectPending'] -ne ($mode -in 'budget','oldNode','unknownAfter')) {
              throw "Unexpected retry in $mode"
          }
      }
    `;
    const fixture = path.join(dir, 'fixture.ps1');
    await fs.writeFile(fixture, script);
    const result = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File', fixture], {
      encoding: 'utf8', windowsHide: true, timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
