function Test-WholeNumber($Value) {
    return ($Value -is [long] -or $Value -is [int]) -and $Value -ge 0
}

function ConvertFrom-MonitorTime($Value) {
    $parsed=[DateTimeOffset]::MinValue
    if ($Value -is [string] -and $Value -cmatch '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$' -and
        [DateTimeOffset]::TryParse($Value,[ref]$parsed)) { return $parsed }
}

function Test-DeliveryStallSignal($Monitor, [long]$RuntimeStart, [DateTimeOffset]$Now) {
    if ($Monitor -isnot [hashtable] -or $Monitor['deliveryStall'] -isnot [hashtable] -or
        $Monitor['metrics'] -isnot [hashtable] -or $Monitor['health'] -isnot [hashtable] -or
        $Monitor['probes'] -isnot [hashtable] -or $Monitor['schemaVersion'] -ne 1) { return $false }
    $signal=$Monitor.deliveryStall
    $heartbeat=ConvertFrom-MonitorTime $Monitor['heartbeatAt']
    $since=ConvertFrom-MonitorTime $signal['since']
    $last=ConvertFrom-MonitorTime $signal['lastDeadlineAt']
    if (-not $heartbeat -or -not $since -or -not $last -or
        $heartbeat -gt $Now -or $heartbeat -lt $Now.AddSeconds(-30) -or
        $last -gt $heartbeat -or $last -lt $Now.AddMinutes(-5) -or
        $since -lt $heartbeat.AddHours(-1) -or ($last-$since).TotalSeconds -lt 120 -or
        -not (Test-WholeNumber $signal['deadlineCount']) -or $signal.deadlineCount -notin (3..256) -or
        -not (Test-WholeNumber $signal['processStartTimestampSeconds']) -or
        [Math]::Abs($signal.processStartTimestampSeconds-$RuntimeStart) -gt 2 -or
        $since.ToUnixTimeSeconds() -lt $signal.processStartTimestampSeconds) { return $false }
    foreach ($probe in 'healthz','readyz','health_mcp','metrics') {
        if ($Monitor.probes[$probe] -isnot [hashtable] -or $Monitor.probes[$probe]['state'] -cne 'ok') { return $false }
    }
    $health=$Monitor.health
    $metrics=$Monitor.metrics
    $gauges=$metrics['gauges']
    return $signal['childGenerationHash'] -is [string] -and $signal.childGenerationHash -cmatch '^[a-f0-9]{16}$' -and
        $health['childGenerationHash'] -ceq $signal.childGenerationHash -and $health['status'] -ceq 'ok' -and
        $health['state'] -ceq 'initialized' -and $health['childState'] -ceq 'running' -and
        $metrics['status'] -ceq 'ok' -and $gauges -is [hashtable] -and
        (Test-WholeNumber $gauges['processStartTimestampSeconds']) -and
        $gauges.processStartTimestampSeconds -eq $signal.processStartTimestampSeconds -and
        (Test-WholeNumber $gauges['lastSuccessfulPollTimestampSeconds']) -and
        $gauges.lastSuccessfulPollTimestampSeconds -le $heartbeat.ToUnixTimeSeconds() -and
        $gauges.lastSuccessfulPollTimestampSeconds -ge $Now.AddSeconds(-60).ToUnixTimeSeconds() -and
        (Test-WholeNumber $gauges['dispatcherOccupancy']) -and $gauges.dispatcherOccupancy -ge 1
}

function Test-IdleTrace($Trace, [long]$ChildPid, [long]$ChildStart, [DateTimeOffset]$Now) {
    if ($Trace -isnot [hashtable] -or $Trace.Count -ne 8 -or
        -not (Test-WholeNumber $Trace['processPid']) -or $Trace.processPid -ne $ChildPid -or
        -not ((Test-WholeNumber $Trace['elapsedMs']) -or
            ($Trace['elapsedMs'] -is [double] -and [double]::IsFinite($Trace.elapsedMs) -and $Trace.elapsedMs -ge 0))) { return $false }
    $time=ConvertFrom-MonitorTime $Trace['utc']
    return $time -and $time -ge $Now.AddSeconds(-30) -and $time -le $Now -and
        $Trace['event'] -ceq 'transport_idle' -and $Trace['run'] -is [string] -and $Trace.run -cmatch '^[a-f0-9]{16}$' -and
        (Test-WholeNumber $Trace['transport']) -and $Trace.transport -eq 1 -and
        (Test-WholeNumber $Trace['processStartSeconds']) -and [Math]::Abs($Trace.processStartSeconds-$ChildStart) -le 2 -and
        ((Test-WholeNumber $Trace['idleMs']) -or ($Trace['idleMs'] -is [double] -and [double]::IsFinite($Trace.idleMs))) -and
        $Trace.idleMs -ge 120000 -and $Trace.idleMs -le ($time.ToUnixTimeMilliseconds()-($ChildStart-2)*1000)
}

function Get-RuntimeRecoveryDecision {
    param([hashtable]$Observation, [hashtable]$Previous, [DateTimeOffset]$Now)
    $attempts = @()
    foreach ($value in @($Previous['attempts'])) {
        $time = [DateTimeOffset]::MinValue
        if ([DateTimeOffset]::TryParse([string]$value, [ref]$time) -and $time -gt $Now.AddMinutes(-10)) {
            $attempts += $time.ToString('o')
        }
    }
    $result = @{ action='none'; code='status_unknown'; absentSince=$null; attempts=$attempts
        lastStallAttemptAt=$Previous['lastStallAttemptAt'] }
    if ($Observation['paused']) { $result.code='paused'; return $result }
    if (-not $Observation['statusKnown']) { return $result }
    if ($Observation['running']) {
        $result.code = if ($Observation['healthy']) { 'running' } else { 'running_degraded_no_restart' }
        if (-not $Observation['healthy'] -or -not $Observation['targetMatches'] -or -not $Observation['stallSignal']) { return $result }
        $result.code='delivery_stall_suspected'
        if ($Observation['recoverDeliveryStall'] -isnot [bool] -or -not $Observation.recoverDeliveryStall -or
            -not $Observation['stallIdentity']) { return $result }
        $last=[DateTimeOffset]::MinValue
        if (($null -ne $result.lastStallAttemptAt -and
            (-not [DateTimeOffset]::TryParse([string]$result.lastStallAttemptAt,[ref]$last) -or $last -gt $Now.AddHours(-1))) -or
            $attempts.Count -ge 3 -or @($attempts | Where-Object { [DateTimeOffset]$_ -gt $Now.AddSeconds(-60) }).Count) {
            $result.code='delivery_stall_cooldown'; return $result
        }
        $result.code='delivery_stall_pending'
        $result.stallIdentity=$Observation.stallIdentity
        $seen=[DateTimeOffset]::MinValue
        if ($Previous['code'] -cne 'delivery_stall_pending' -or $Previous['stallIdentity'] -cne $result.stallIdentity -or
            -not [DateTimeOffset]::TryParse([string]$Previous['observedAt'],[ref]$seen) -or
            $seen -gt $Now.AddSeconds(-45) -or $seen -lt $Now.AddSeconds(-90)) { return $result }
        $result.code='delivery_stall_recovery_requested'
        $result.action='restart_idle_runtime'
        $result.lastStallAttemptAt=$Now.ToString('o')
        $result.attempts=@($attempts) + @($Now.ToString('o'))
        return $result
    }
    if (-not $Observation['pidAbsentConfirmed'] -or -not $Observation['targetMatches']) {
        $result.code='identity_unconfirmed'; return $result
    }
    $first = $Now
    $parsed = [DateTimeOffset]::MinValue
    if ($Previous['code'] -in @('absence_pending','recovery_requested','recovery_cooldown') -and
        [DateTimeOffset]::TryParse([string]$Previous['absentSince'], [ref]$parsed) -and $parsed -le $Now) {
        $first = $parsed
    }
    $result.absentSince = $first.ToString('o')
    $result.code='absence_pending'
    if (($Now - $first).TotalSeconds -lt 30) { return $result }
    if ($attempts.Count -ge 3 -or @($attempts | Where-Object { [DateTimeOffset]$_ -gt $Now.AddSeconds(-60) }).Count) {
        $result.code='recovery_cooldown'; return $result
    }
    $result.code='recovery_requested'; $result.action='start_connect_task'
    $result.attempts = @($attempts) + @($Now.ToString('o'))
    return $result
}

