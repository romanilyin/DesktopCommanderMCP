param(
    [ValidateSet('Check','Install','UpdateHiddenLaunch','Remove','Pause','Resume','Status')][string]$Action = 'Check',
    [Parameter(Mandatory)][string]$ConfigPath
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'RuntimeRecoveryPolicy.ps1')
if (-not $IsWindows -or $PSVersionTable.PSVersion -lt [version]'7.5') { throw 'PowerShell 7.5 or newer on Windows is required.' }
$ConfigPath = [IO.Path]::GetFullPath($ConfigPath)
$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json -AsHashtable -DateKind String
foreach ($key in @('tunnelClientPath','tunnelStateDir','nodePath','launcherRoot','connectScript','powerShellPath','outputDir')) {
    if (-not [IO.Path]::IsPathFullyQualified([string]$config[$key]) -or [string]$config[$key] -match '["\r\n]') { throw "Invalid $key" }
}
if ($config.alias -cnotmatch '^[a-z0-9][a-z0-9-]{0,62}$' -or -not $config.connectTaskName -or -not $config.watchdogTaskName) { throw 'Invalid task configuration.' }
if ($ConfigPath -match '["\r\n]') { throw 'Invalid config path.' }
$statusPath = Join-Path $config.outputDir 'status.json'
$pausePath = Join-Path $config.outputDir 'paused.json'
$stateRoot = [IO.Directory]::GetParent([IO.Path]::TrimEndingDirectorySeparator($config.tunnelStateDir)).FullName
$monitorPath = Join-Path $stateRoot 'monitor/status.json'
$tracePath = Join-Path $stateRoot 'rpc-trace/rpc-trace.jsonl'
$checkTimer = [Diagnostics.Stopwatch]::StartNew()
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -File "' + $PSCommandPath + '" -Action Check -ConfigPath "' + $ConfigPath + '"'
$hiddenLauncher = Join-Path $PSScriptRoot 'RuntimeWatchdogHidden.vbs'
$scriptHostPath = Join-Path ([Environment]::GetFolderPath('System')) 'wscript.exe'
$hiddenArguments = '//B //NoLogo "' + $hiddenLauncher + '" "' + $config.powerShellPath + '" "' + $PSCommandPath + '" "' + $ConfigPath + '"'

function Test-OwnedPrincipal($Task) {
    try {
        $value=[string]$Task.Principal.UserId
        $sid=if ($value -match '^S-1-') { [Security.Principal.SecurityIdentifier]::new($value) }
             else { [Security.Principal.NTAccount]::new($value).Translate([Security.Principal.SecurityIdentifier]) }
        return $sid.Equals([Security.Principal.WindowsIdentity]::GetCurrent().User) -and
            [string]$Task.Principal.LogonType -in @('Interactive','3') -and [string]$Task.Principal.RunLevel -in @('Limited','0')
    } catch { return $false }
}

function Get-OwnedConnectTask {
    $task = Get-ScheduledTask -TaskPath '\' -TaskName $config.connectTaskName -ErrorAction SilentlyContinue
    if (-not $task -or $task.Actions.Count -ne 1 -or $task.Actions[0].Execute -ine $config.powerShellPath -or
        $task.Actions[0].Arguments -cne $config.connectTaskArguments -or
        -not $task.Actions[0].Arguments.Contains('"' + $config.connectScript + '"') -or
        $task.Actions[0].Arguments -notmatch '(?i)-Action\s+Connect(?:\s|$)' -or
        $task.Actions[0].Arguments -notmatch '(?i)\s-RespectRecoveryPause(?:\s|$)' -or
        -not (Test-OwnedPrincipal $task)) { throw 'Connect task identity differs.' }
    return $task
}
function Test-OwnedWatchdogTask($Task) {
    if (-not $Task -or $Task.Actions.Count -ne 1 -or -not (Test-OwnedPrincipal $Task)) { return $false }
    $taskAction = $Task.Actions[0]
    $legacy = $taskAction.Execute -ieq $config.powerShellPath -and $taskAction.Arguments -ceq $arguments
    $hidden = $taskAction.Execute -ieq $scriptHostPath -and $taskAction.Arguments -ceq $hiddenArguments
    return $legacy -or $hidden
}
function New-HiddenWatchdogAction {
    foreach ($path in @($hiddenLauncher, $scriptHostPath, $config.powerShellPath, $PSCommandPath, $ConfigPath)) {
        # WScript.Shell.Run expands environment variables, so reject percent signs as well.
        if ($path -match '[%"\r\n]' -or -not (Test-Path -LiteralPath $path -PathType Leaf)) { throw 'Invalid hidden watchdog launch path.' }
    }
    return New-ScheduledTaskAction -Execute $scriptHostPath -Argument $hiddenArguments -WorkingDirectory $PSScriptRoot
}
function Save-WatchdogStatus([hashtable]$Value) {
    $temporary = Join-Path $config.outputDir ('status-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    $Value | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $temporary -Encoding utf8
    Move-Item -LiteralPath $temporary -Destination $statusPath -Force
}
function Invoke-RuntimeCommand([ValidateSet('status','stop')]$Operation) {
    # Keep raw CLI output only in memory: it can include a log tail with tool data.
    $start = [Diagnostics.ProcessStartInfo]::new($config.tunnelClientPath)
    $start.UseShellExecute=$false; $start.CreateNoWindow=$true
    $start.RedirectStandardOutput=$true; $start.RedirectStandardError=$true
    foreach ($arg in @('runtimes',$Operation,$config.alias,'--json')) { $start.ArgumentList.Add($arg) }
    $start.Environment['TUNNEL_CLIENT_STATE_DIR']=$config.tunnelStateDir
    $process = [Diagnostics.Process]::new(); $process.StartInfo=$start
    try {
        $timeout=[Math]::Min(15000L,42000L-$checkTimer.ElapsedMilliseconds)
        if ($timeout -lt 1000 -or -not $process.Start()) { return $null }
        $stdout=$process.StandardOutput.ReadToEndAsync(); $stderr=$process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit([int]$timeout)) { $process.Kill(); return $null }
        if (-not [Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($stdout,$stderr),1000)) { return $null }
        $text=$stdout.GetAwaiter().GetResult(); $null=$stderr.GetAwaiter().GetResult()
        if ($process.ExitCode -ne 0 -or $text.Length -gt 2000000) { return $null }
        if ($Operation -eq 'stop') { return $true }
        return $text | ConvertFrom-Json -AsHashtable -DateKind String
    } catch { return $null } finally { $process.Dispose() }
}
function Get-RuntimeStatus { return Invoke-RuntimeCommand status }

function Get-LatestTrace {
    # Never skip an incomplete or malformed last record to find an older idle line.
    $stream=[IO.File]::Open($tracePath,'Open','Read','ReadWrite, Delete')
    try {
        $length=$stream.Length
        if ($length -lt 2) { return }
        $bytes=[byte[]]::new([Math]::Min(1025L,$length))
        $stream.Position=$length-$bytes.Length
        $stream.ReadExactly($bytes,0,$bytes.Length)
        if ($bytes[-1] -ne 10 -or $stream.Length -ne $length) { return }
        $start=[Array]::LastIndexOf($bytes,[byte]10,$bytes.Length-2)+1
        if ($start -eq 0 -and $length -gt 1024) { return }
        $line=[Text.Encoding]::UTF8.GetString($bytes,$start,$bytes.Length-1-$start)
        return $line | ConvertFrom-Json -AsHashtable -DateKind String
    } finally { $stream.Dispose() }
}

function Get-OwnedIdleChild($Info,$Owner) {
    # Match exactly two argv entries. Go may omit quotes around paths without spaces.
    $target=$Info.target_value.Replace('/','\')
    if ($target -notmatch '^"([^"]+)" "([^"]+)"$') { return }
    $node=$Matches[1]; $launcher=$Matches[2]
    $root=[IO.Path]::GetFullPath($config.launcherRoot).TrimEnd('\')+'\'
    if ($node -ine $config.nodePath.Replace('/','\') -or [IO.Path]::GetFileName($node) -ine 'node.exe' -or
        [IO.Path]::GetFullPath($launcher) -ine $launcher -or
        -not $launcher.StartsWith($root,[StringComparison]::OrdinalIgnoreCase) -or
        -not $launcher.EndsWith('\local\start-local.mjs',[StringComparison]::OrdinalIgnoreCase)) { return }
    $children=@(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($Info.pid)" -OperationTimeoutSec 2 -ErrorAction Stop)
    $nodes=@($children | Where-Object { $_.ExecutablePath -ieq $node })
    if ($nodes.Count -ne 1 -or $children.Count -gt 2) { return }
    $child=$nodes[0]
    if ($children.Count -eq 2) {
        # The native tunnel can start its own Codex bridge alongside MCP.
        # Permit only an explicitly pinned companion with no child processes.
        $bridge=$children | Where-Object { $_.ProcessId -ne $child.ProcessId }
        $pinned=$config['codexAppServerPath']
        if ($pinned -isnot [string] -or -not [IO.Path]::IsPathFullyQualified($pinned) -or
            [IO.Path]::GetFileName($pinned) -ine 'codex.exe' -or $bridge.ExecutablePath -ine $pinned -or
            $bridge.CommandLine -cne 'codex app-server' -or $bridge.CreationDate -lt $Owner.CreationDate -or
            $bridge.CreationDate -gt $Owner.CreationDate.AddSeconds(15)) { return }
        if (Get-CimInstance Win32_Process -Filter "ParentProcessId=$($bridge.ProcessId)" -OperationTimeoutSec 2 -ErrorAction Stop) { return }
    }
    $command=$child.CommandLine.Replace('/','\')
    $argv=foreach ($path in $node,$launcher) {
        $escaped=[regex]::Escape($path)
        if ($path -match '\s') { '"'+$escaped+'"' } else { '(?:"'+$escaped+'"|'+$escaped+')' }
    }
    if ($command -notmatch ('^'+($argv -join ' ')+'\z')) { return }
    $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    foreach ($item in (@($Owner)+$children)) {
        $identity=Invoke-CimMethod -InputObject $item -MethodName GetOwnerSid -OperationTimeoutSec 2 -ErrorAction Stop
        if ($identity.ReturnValue -ne 0 -or $identity.Sid -ne $sid) { return }
    }
    $task=Get-OwnedConnectTask
    if ([string]$task.State -notin @('Ready','3') -or [int]$task.Settings.RestartCount -ne 0) { return }
    if (Get-CimInstance Win32_Process -Filter "ParentProcessId=$($child.ProcessId)" -OperationTimeoutSec 2 -ErrorAction Stop) { return }
    return $child
}

function Get-StallObservation($Runtime) {
    $result=@{ stallSignal=$false; recoverDeliveryStall=$config['recoverDeliveryStall']; stallIdentity=$null }
    try {
        if ($Runtime -isnot [hashtable] -or $Runtime['alias'] -cne $config.alias -or $Runtime['process'] -isnot [hashtable]) { return $result }
        foreach ($flag in 'healthy','ready','process_running') {
            if ($Runtime[$flag] -isnot [bool] -or -not $Runtime[$flag]) { return $result }
        }
        $info=$Runtime.process
        if ($info['alias'] -cne $config.alias -or -not (Test-WholeNumber $info['pid']) -or $info.pid -le 0) { return $result }
        if ((Get-Item -LiteralPath $monitorPath).Length -gt 1MB) { return $result }
        $monitor=Get-Content -LiteralPath $monitorPath -Raw | ConvertFrom-Json -AsHashtable -DateKind String
        if (-not $monitor['deliveryStall']) { return $result }
        $owner=Get-CimInstance Win32_Process -Filter "ProcessId=$($info.pid)" -OperationTimeoutSec 2 -ErrorAction Stop
        if (-not $owner -or $owner.ExecutablePath -ine $config.tunnelClientPath) { return $result }
        $started=([DateTimeOffset]$owner.CreationDate).ToUnixTimeSeconds()
        $reported=[DateTimeOffset]::MinValue
        if (-not [DateTimeOffset]::TryParse([string]$info['started_at'],[ref]$reported) -or
            [Math]::Abs($started-$reported.ToUnixTimeSeconds()) -gt 2 -or
            -not (Test-DeliveryStallSignal $monitor $started ([DateTimeOffset]::UtcNow))) { return $result }
        $result.stallSignal=$true
        $gauges=$monitor.metrics.gauges
        if ($result.recoverDeliveryStall -isnot [bool] -or -not $result.recoverDeliveryStall -or
            -not (Test-WholeNumber $gauges['queueLength']) -or $gauges.queueLength -ne 0 -or
            $gauges.dispatcherOccupancy -ne 1 -or (Test-Path -LiteralPath $pausePath)) { return $result }
        $child=Get-OwnedIdleChild $info $owner
        if (-not $child) { return $result }
        $childStart=([DateTimeOffset]$child.CreationDate).ToUnixTimeSeconds()
        $trace=Get-LatestTrace
        $now=[DateTimeOffset]::UtcNow
        if ($childStart -lt $started -or -not (Test-IdleTrace $trace $child.ProcessId $childStart $now) -or
            -not (Test-DeliveryStallSignal $monitor $started $now)) { return $result }
        $signal=$monitor.deliveryStall
        $key=@($info.pid,$started,$info.target_value,$child.ProcessId,$childStart,$trace.run,$signal.since,
            $signal.processStartTimestampSeconds,$signal.childGenerationHash) -join "`n"
        $result.stallIdentity=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($key)))
        $result.childPid=$child.ProcessId
    } catch { <# Missing or unreadable local evidence disables intervention. #> }
    return $result
}

function Get-ReconnectTargetHash([string]$Target) {
    $value=$config.alias+"`n"+$Target
    return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($value)))
}

function Complete-WatchdogReconnect($Decision,[switch]$JustStopped) {
    # This receipt authorizes only Connect, never another stop.
    $receipt=$Decision.reconnectPending
    $expires=[DateTimeOffset]::MinValue
    $now=[DateTimeOffset]::UtcNow
    $Decision.code='delivery_stall_reconnect_pending'
    try {
        if ($receipt -isnot [hashtable] -or $config['recoverDeliveryStall'] -isnot [bool] -or -not $config.recoverDeliveryStall -or
            -not (Test-WholeNumber $receipt['runtimePid']) -or $receipt.runtimePid -le 0 -or
            -not (Test-WholeNumber $receipt['childPid']) -or $receipt.childPid -le 0 -or
            $receipt['targetHash'] -isnot [string] -or $receipt.targetHash -cnotmatch '^[A-F0-9]{64}$' -or
            -not [DateTimeOffset]::TryParse([string]$receipt['expiresAt'],[ref]$expires) -or
            $expires -le $now -or $expires -gt $now.AddMinutes(5) -or (Test-Path -LiteralPath $pausePath)) {
            $Decision.reconnectPending=$null; $Decision.code='delivery_stall_reconnect_cancelled'; return
        }
        $latest=Get-RuntimeStatus
        if ($JustStopped -and $null -eq $latest -and $checkTimer.Elapsed.TotalSeconds -lt 38 -and -not (Test-Path -LiteralPath $pausePath)) {
            Start-Sleep -Milliseconds 500
            $latest=Get-RuntimeStatus
        }
        if ($latest -isnot [hashtable]) { return }
        if ($latest['process_running'] -eq $true -or $latest['alias'] -cne $config.alias -or
            ($latest['process'] -is [hashtable] -and ($null -ne $latest.process['pid'] -or
                (Get-ReconnectTargetHash $latest.process['target_value']) -cne $receipt.targetHash))) {
            $Decision.reconnectPending=$null; $Decision.code='delivery_stall_reconnect_cancelled'; return
        }
        if ($latest['runtime_state'] -cne 'stopped' -or $latest['process_running'] -isnot [bool] -or
            $latest['process'] -isnot [hashtable] -or $latest.process['target_value'] -isnot [string]) { return }
        if (-not $JustStopped -and ($Decision.attempts.Count -ge 3 -or
            @($Decision.attempts | Where-Object { [DateTimeOffset]$_ -gt $now.AddSeconds(-60) }).Count)) { return }
        if (Get-CimInstance Win32_Process -Filter "ProcessId=$($receipt.runtimePid)" -OperationTimeoutSec 2 -ErrorAction Stop) { return }
        if (Get-CimInstance Win32_Process -Filter "ProcessId=$($receipt.childPid)" -OperationTimeoutSec 2 -ErrorAction Stop) { return }
        $task=Get-OwnedConnectTask
        if ([string]$task.State -notin @('Ready','3') -or [int]$task.Settings.RestartCount -ne 0) { return }
        if (-not $JustStopped) {
            $Decision.attempts=@($Decision.attempts)+@([DateTimeOffset]::UtcNow.ToString('o'))
            $Decision.action='start_connect_task'
            Save-WatchdogStatus $Decision
        }
        if ([DateTimeOffset]::UtcNow -ge $expires -or (Test-Path -LiteralPath $pausePath)) { return }
        Start-ScheduledTask -TaskPath '\' -TaskName $config.connectTaskName -ErrorAction Stop
        $Decision.reconnectPending=$null
        $Decision.code='delivery_stall_connect_requested'
    } finally {
        $Decision.paused=Test-Path -LiteralPath $pausePath
        if ($Decision.paused) { $Decision.reconnectPending=$null; $Decision.code='paused' }
        Save-WatchdogStatus $Decision
    }
}

if ($Action -eq 'Status') {
    if (Test-Path -LiteralPath $statusPath) { Get-Content -LiteralPath $statusPath -Raw }
    return
}
if ($Action -eq 'Remove') {
    $task = Get-ScheduledTask -TaskPath '\' -TaskName $config.watchdogTaskName -ErrorAction SilentlyContinue
    if ($task) {
        if (-not (Test-OwnedWatchdogTask $task)) { throw 'Watchdog task identity differs.' }
        New-Item -ItemType Directory -Force -Path $config.outputDir | Out-Null
        @{ pausedAt=[DateTimeOffset]::UtcNow.ToString('o') } | ConvertTo-Json | Set-Content -LiteralPath $pausePath -Encoding utf8
        Stop-ScheduledTask -TaskPath '\' -TaskName $config.watchdogTaskName
        Unregister-ScheduledTask -TaskPath '\' -TaskName $config.watchdogTaskName -Confirm:$false
    }
    return
}
if ($Action -eq 'UpdateHiddenLaunch') {
    $task = Get-ScheduledTask -TaskPath '\' -TaskName $config.watchdogTaskName -ErrorAction Stop
    if (-not (Test-OwnedWatchdogTask $task)) { throw 'Watchdog task identity differs.' }
    # Replace only the action; keep its schedule, principal, limits and running services.
    Set-ScheduledTask -TaskPath '\' -TaskName $config.watchdogTaskName -Action (New-HiddenWatchdogAction) | Select-Object TaskName,State
    return
}
New-Item -ItemType Directory -Force -Path $config.outputDir | Out-Null
if ($Action -eq 'Pause') {
    @{ pausedAt=[DateTimeOffset]::UtcNow.ToString('o') } | ConvertTo-Json | Set-Content -LiteralPath $pausePath -Encoding utf8
    return
}
if ($Action -eq 'Resume') { Remove-Item -LiteralPath $pausePath -Force -ErrorAction SilentlyContinue; return }
if ($Action -eq 'Install') {
    $connectTask=Get-OwnedConnectTask
    if ([int]$connectTask.Settings.RestartCount -ne 0) { throw 'Disable Connect task failure retries before enabling the watchdog retry policy.' }
    if (Get-ScheduledTask -TaskPath '\' -TaskName $config.watchdogTaskName -ErrorAction SilentlyContinue) { throw 'Watchdog task already exists; inspect or remove it explicitly.' }
    $userId=[Security.Principal.WindowsIdentity]::GetCurrent().Name
    $taskAction=New-HiddenWatchdogAction
    $trigger=New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
    $logon=New-ScheduledTaskTrigger -AtLogOn -User $userId
    $logon.Delay='PT45S'
    $principal=New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
    $settings=New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds 50)
    Register-ScheduledTask -TaskPath '\' -TaskName $config.watchdogTaskName -Action $taskAction -Trigger @($trigger,$logon) -Principal $principal -Settings $settings -Description 'Bounded recovery through the owned Connect task. Restart of an idle stalled runtime requires explicit configuration. No MCP calls.' | Select-Object TaskName,State
    return
}

$mutexId=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($ConfigPath.ToLowerInvariant())))
$mutex=[Threading.Mutex]::new($false, 'Local\DesktopCommanderWatchdog-' + $mutexId)
$locked=$false
try {
    try { $locked=$mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked=$true }
    if (-not $locked) { return }
    $previous=@{}
    if (Test-Path -LiteralPath $statusPath) {
        $previous=Get-Content -LiteralPath $statusPath -Raw | ConvertFrom-Json -AsHashtable -DateKind String
        if ($previous -isnot [hashtable]) { throw 'Invalid previous watchdog status; recovery disabled.' }
    }
    $observation=@{ paused=(Test-Path -LiteralPath $pausePath); statusKnown=$false; running=$false; healthy=$false; pidAbsentConfirmed=$false; targetMatches=$false }
    $runtimePid=$null
    if (-not $observation.paused -and $null -eq $previous['reconnectPending']) {
        $runtime=Get-RuntimeStatus
        if ($runtime -is [hashtable] -and $runtime['alias'] -ceq $config.alias -and $runtime['process'] -is [hashtable] -and
            ($runtime['process']['pid'] -is [long] -or $runtime['process']['pid'] -is [int])) {
            $runtimePid=0
            $null=[int]::TryParse([string]$runtime['process']['pid'], [ref]$runtimePid)
            if ($runtimePid -gt 0) {
                $owned=Get-CimInstance Win32_Process -Filter "ProcessId=$runtimePid" -ErrorAction Stop
                $target=[string]$runtime['process']['target_value']
                $normalized=$target.Replace('/','\')
                $expectedNode='"' + $config.nodePath.Replace('/','\') + '" '
                $launcherPrefix='"' + $config.launcherRoot.TrimEnd('\','/').Replace('/','\') + '\'
                $observation.targetMatches=$normalized.StartsWith($expectedNode + $launcherPrefix,[StringComparison]::OrdinalIgnoreCase) -and
                    $normalized.EndsWith('\local\start-local.mjs"',[StringComparison]::OrdinalIgnoreCase) -and
                    $normalized -notmatch '\\\.\.?\\'
                $observation.pidAbsentConfirmed=$null -eq $owned
                $observation.running=$null -ne $owned -and $owned.ExecutablePath -ieq $config.tunnelClientPath
                $observation.healthy=$runtime['healthy'] -eq $true -and $runtime['ready'] -eq $true
                $observation.statusKnown=$runtime['process_running'] -is [bool]
                if ($null -ne $owned -and -not $observation.running) { $observation.statusKnown=$false }
                if ($runtime['process_running'] -eq $true -and $observation.pidAbsentConfirmed) { $observation.statusKnown=$false }
            }
        }
    }
    if ($observation.statusKnown -and $observation.running -and $observation.healthy -and $observation.targetMatches) {
        $observation+=Get-StallObservation $runtime
    }
    $now=[DateTimeOffset]::UtcNow
    $decision=Get-RuntimeRecoveryDecision -Observation $observation -Previous $previous -Now $now
    $decision.observedAt=$now.ToString('o'); $decision.runtimePid=$runtimePid
    $decision.paused=$observation.paused; $decision.runtimeRunning=$observation.running
    $decision.targetMatches=$observation.targetMatches; $decision.statusKnown=$observation.statusKnown
    if ($null -ne $previous['reconnectPending']) {
        $decision.reconnectPending=$previous.reconnectPending
        Complete-WatchdogReconnect $decision
    } else { Save-WatchdogStatus $decision }
    if ($decision.action -eq 'restart_idle_runtime') {
        # Reserve the hourly attempt before any stop, even if a race aborts recovery.
        if (Test-Path -LiteralPath $pausePath) { return }
        $latest=Get-RuntimeStatus
        $verified=Get-StallObservation $latest
        if ($verified.stallIdentity -cne $decision.stallIdentity -or $checkTimer.Elapsed.TotalSeconds -gt 24 -or
            (Test-Path -LiteralPath $pausePath)) { return }
        if (-not (Invoke-RuntimeCommand stop)) { return }
        $decision.reconnectPending=@{runtimePid=$runtimePid;childPid=$verified.childPid
            targetHash=(Get-ReconnectTargetHash $latest.process.target_value)
            expiresAt=[DateTimeOffset]::UtcNow.AddMinutes(5).ToString('o')}
        $decision.code='delivery_stall_reconnect_pending'
        Save-WatchdogStatus $decision
        # The CLI can exit before Windows releases the processes. Allow a short
        # grace period, then require both PIDs absent again after reading status.
        foreach ($retry in 1..4) {
            if ((Test-Path -LiteralPath $pausePath) -or $checkTimer.Elapsed.TotalSeconds -gt 38) { break }
            if (-not (Get-CimInstance Win32_Process -Filter "ProcessId=$runtimePid OR ProcessId=$($verified.childPid)" -OperationTimeoutSec 2 -ErrorAction Stop)) { break }
            Start-Sleep -Milliseconds 500
        }
        Complete-WatchdogReconnect $decision -JustStopped
    } elseif ($decision.action -eq 'start_connect_task' -and $null -eq $previous['reconnectPending']) {
        # Recheck pause and task ownership immediately before launching Connect.
        if (Test-Path -LiteralPath $pausePath) { return }
        $task=Get-OwnedConnectTask
        # An overlapping manual Connect may already have restored a different PID.
        $latest=Get-RuntimeStatus
        if ($latest -isnot [hashtable] -or $latest['alias'] -cne $config.alias -or
            $latest['process_running'] -isnot [bool] -or $latest['process_running'] -or
            $latest['process'] -isnot [hashtable] -or $latest['process']['pid'] -ne $runtimePid -or
            $latest['process']['target_value'] -cne $runtime['process']['target_value']) { return }
        if (Get-CimInstance Win32_Process -Filter "ProcessId=$runtimePid" -ErrorAction Stop) { return }
        if (Test-Path -LiteralPath $pausePath) { return }
        if ([string]$task.State -ne 'Running') { Start-ScheduledTask -TaskPath '\' -TaskName $config.connectTaskName }
    }
    if ($decision.code -ne $previous['code'] -or $decision.action -ne 'none') {
        $journal=Join-Path $config.outputDir 'events.jsonl'
        if ((Test-Path -LiteralPath $journal) -and (Get-Item -LiteralPath $journal).Length -ge 1MB) {
            Move-Item -LiteralPath $journal -Destination ($journal + '.1') -Force
        }
        $decision | ConvertTo-Json -Compress -Depth 8 | Add-Content -LiteralPath $journal -Encoding utf8
    }
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
