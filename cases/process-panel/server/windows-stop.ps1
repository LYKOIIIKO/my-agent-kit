param(
    [Parameter(Mandatory = $true)][string]$LaunchId,
    [ValidateSet('graceful', 'force')][string]$Mode = 'graceful'
)

[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
$ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$npmRunDev = '^\s*(?:"[^"]+"|\S+)\s+(?:"[^"]*[\\/]npm-cli\.js"|\S*[\\/]npm-cli\.js)\s+run\s+dev(?:\s|$)'
$parts = $LaunchId -split '-', 2
$expectedPid = 0
$expectedStart = 0L
if ($parts.Count -ne 2 -or -not [int]::TryParse($parts[0], [ref]$expectedPid) -or
    -not [long]::TryParse($parts[1], [ref]$expectedStart)) {
    [PSCustomObject]@{ status = 'error'; active = $true; message = 'Некорректный идентификатор запуска.' } | ConvertTo-Json -Compress
    exit 0
}
$processes = @(Get-CimInstance Win32_Process -Property Name,CommandLine,CreationDate,ProcessId,ParentProcessId)
$childrenByParent = @{}
foreach ($process in $processes) {
    $parentId = [int]$process.ParentProcessId
    if (-not $childrenByParent.ContainsKey($parentId)) { $childrenByParent[$parentId] = [System.Collections.Generic.List[object]]::new() }
    $childrenByParent[$parentId].Add($process)
}
function Test-SameOwner($process) {
    try { $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid; return $owner.ReturnValue -eq 0 -and $owner.Sid -eq $ownerSid } catch { return $false }
}
function Get-LaunchChildren($root) {
    foreach ($child in $childrenByParent[[int]$root.ProcessId]) {
        if ($null -eq $child.CreationDate -or $child.CreationDate -lt $root.CreationDate) { continue }
        if ($child.Name -eq 'node.exe' -and $child.CommandLine -match $npmRunDev) { continue }
        if (-not (Test-SameOwner $child)) { continue }
        $child
        Get-LaunchChildren $child
    }
}
$root = $processes | Where-Object {
    $_.ProcessId -eq $expectedPid -and $_.Name -eq 'node.exe' -and $_.CommandLine -match $npmRunDev -and $_.CreationDate -ne $null -and
    ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() -eq $expectedStart -and (Test-SameOwner $_)
} | Select-Object -First 1
if ($null -eq $root) {
    [PSCustomObject]@{ status = 'error'; active = $true; message = 'Выбранный запуск изменился или уже завершён.' } | ConvertTo-Json -Compress
    exit 0
}
$targets = @($root) + @(Get-LaunchChildren $root)
function Get-PinnedProcess($snapshot) {
    try {
        $pinned = [System.Diagnostics.Process]::GetProcessById([int]$snapshot.ProcessId)
        $safeHandle = $pinned.SafeHandle
        if ($safeHandle.IsClosed -or $safeHandle.IsInvalid) { $pinned.Dispose(); return $null }
        $actualStart = ([DateTimeOffset]$pinned.StartTime).ToUnixTimeMilliseconds()
        $snapshotStart = ([DateTimeOffset]$snapshot.CreationDate).ToUnixTimeMilliseconds()
        if ($actualStart -ne $snapshotStart) { $pinned.Dispose(); return $null }
        return $pinned
    } catch { return $null }
}
function Wait-ForExitBounded($processesToWait, $timeoutMilliseconds) {
    $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMilliseconds)
    foreach ($processToWait in $processesToWait) {
        $remaining = [int][Math]::Max(0, [Math]::Ceiling(($deadline - [DateTime]::UtcNow).TotalMilliseconds))
        if ($remaining -le 0) { break }
        [void]$processToWait.WaitForExit($remaining)
    }
}
$pinnedTargets = @()
foreach ($target in $targets) {
    $pinned = Get-PinnedProcess $target
    if ($null -eq $pinned) {
        foreach ($item in $pinnedTargets) { $item.Dispose() }
        [PSCustomObject]@{ status = 'error'; active = $true; message = 'Не удалось подтвердить состав выбранного запуска.' } | ConvertTo-Json -Compress
        exit 0
    }
    $pinnedTargets += $pinned
}
if ($Mode -eq 'graceful') {
    $windowsClosed = $false
    foreach ($pinned in $pinnedTargets | Select-Object -Skip 1) {
        if ($pinned.MainWindowHandle -ne [IntPtr]::Zero -and $pinned.CloseMainWindow()) { $windowsClosed = $true }
    }
    if (-not $windowsClosed) {
        foreach ($pinned in $pinnedTargets) { $pinned.Dispose() }
        [PSCustomObject]@{ status = 'force_required'; message = 'Мягкая остановка доступна только для подтверждённого окна проекта.' } | ConvertTo-Json -Compress
        exit 0
    }
    Wait-ForExitBounded $pinnedTargets 5000
} else {
    foreach ($pinned in $pinnedTargets) {
        try { if (-not $pinned.HasExited) { $pinned.Kill() } } catch {
            foreach ($item in $pinnedTargets) { $item.Dispose() }
            [PSCustomObject]@{ status = 'error'; active = $true; message = 'Не удалось завершить все подтверждённые процессы.' } | ConvertTo-Json -Compress
            exit 0
        }
    }
    try { Wait-ForExitBounded $pinnedTargets 5000 } catch { }
}
$stillRunning = @($pinnedTargets | Where-Object { -not $_.HasExited })
foreach ($pinned in $pinnedTargets) { $pinned.Dispose() }
if ($stillRunning.Count -gt 0) {
    if ($Mode -eq 'graceful') {
        [PSCustomObject]@{ status = 'force_required'; message = 'Мягкая остановка не завершила все процессы. Подтвердите принудительную остановку.' } | ConvertTo-Json -Compress
        exit 0
    }
    [PSCustomObject]@{ status = 'error'; active = $true; message = 'Часть подтверждённых процессов продолжает работать.' } | ConvertTo-Json -Compress
    exit 0
}
[PSCustomObject]@{ status = 'stopped' } | ConvertTo-Json -Compress
