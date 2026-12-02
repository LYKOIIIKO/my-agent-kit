param()

$ErrorActionPreference = 'Stop'
$ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$npmRunDev = '^\s*(?:"[^"]+"|\S+)\s+(?:"[^"]*[\\/]npm-cli\.js"|\S*[\\/]npm-cli\.js)\s+run\s+dev(?:\s|$)'
$processes = @(Get-CimInstance Win32_Process -Property Name,CommandLine,CreationDate,ProcessId,ParentProcessId)
$childrenByParent = @{}
foreach ($process in $processes) {
    if (-not $childrenByParent.ContainsKey([int]$process.ParentProcessId)) {
        $childrenByParent[[int]$process.ParentProcessId] = [System.Collections.Generic.List[object]]::new()
    }
    $childrenByParent[[int]$process.ParentProcessId].Add($process)
}

function Test-SameOwner($process) {
    try {
        $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid
        return $owner.ReturnValue -eq 0 -and $owner.Sid -eq $ownerSid
    } catch {
        return $false
    }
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

$launches = foreach ($root in $processes) {
    if ($root.Name -ne 'node.exe' -or $root.CommandLine -notmatch $npmRunDev) { continue }
    if ($null -eq $root.CreationDate -or -not (Test-SameOwner $root)) { continue }
    $children = @(Get-LaunchChildren $root)
    $allProcesses = @($root) + $children
    $start = ([DateTimeOffset]$root.CreationDate).ToUnixTimeMilliseconds()
    [PSCustomObject]@{
        id = "$($root.ProcessId)-$start"
        npmPid = [int]$root.ProcessId
        projectName = $null
        processIds = @($allProcesses | ForEach-Object { [int]$_.ProcessId })
    }
}

if (@($launches).Count -eq 0) {
    ConvertTo-Json -InputObject @() -Compress
    exit 0
}

$listeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue)
$result = foreach ($launch in @($launches)) {
    $ports = @($listeners | Where-Object { $_.OwningProcess -in $launch.processIds } |
        ForEach-Object { [int]$_.LocalPort } | Sort-Object -Unique)
    $launch | Add-Member -NotePropertyName ports -NotePropertyValue $ports -PassThru
}

ConvertTo-Json -InputObject @($result) -Depth 4 -Compress
