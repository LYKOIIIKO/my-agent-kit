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

function Convert-NetstatEndpointPort($endpoint) {
    $value = ([string]$endpoint).Trim()
    if ($value.StartsWith('[')) {
        $closeBracket = $value.IndexOf(']')
        if ($closeBracket -lt 0 -or $closeBracket + 2 -gt $value.Length -or $value[$closeBracket + 1] -ne ':') {
            return $null
        }
        $portText = $value.Substring($closeBracket + 2)
    } else {
        $separator = $value.LastIndexOf(':')
        if ($separator -lt 0) {
            return $null
        }
        $portText = $value.Substring($separator + 1)
    }

    $port = 0
    if (-not [int]::TryParse($portText, [ref]$port)) {
        return $null
    }
    return $port
}

$netstatPath = Join-Path -Path $env:SystemRoot -ChildPath 'System32\netstat.exe'
if (-not (Test-Path -LiteralPath $netstatPath -PathType Leaf)) {
    throw "Native netstat.exe was not found at '$netstatPath'."
}

$netstatOutput = @(& $netstatPath -ano 2>&1)
$netstatExitCode = $LASTEXITCODE
if ($netstatExitCode -ne 0) {
    throw "netstat.exe -ano failed with exit code $netstatExitCode."
}

# Listener rows use remote port 0, so this works with localized state names.
$listeners = foreach ($line in $netstatOutput) {
    $match = [regex]::Match([string]$line, '^\s*(?<protocol>TCP)\s+(?<local>\S+)\s+(?<remote>\S+)\s+\S+\s+(?<pid>\d+)\s*$')
    if (-not $match.Success) { continue }

    $localPort = Convert-NetstatEndpointPort $match.Groups['local'].Value
    $remotePort = Convert-NetstatEndpointPort $match.Groups['remote'].Value
    if ($null -eq $localPort -or $null -eq $remotePort -or $remotePort -ne 0) { continue }

    [PSCustomObject]@{
        LocalPort = [int]$localPort
        OwningProcess = [int]$match.Groups['pid'].Value
    }
}

$result = foreach ($launch in @($launches)) {
    $ports = @($listeners | Where-Object { $_.OwningProcess -in $launch.processIds } |
        ForEach-Object { [int]$_.LocalPort } | Sort-Object -Unique)
    $launch | Add-Member -NotePropertyName ports -NotePropertyValue $ports -PassThru
}

ConvertTo-Json -InputObject @($result) -Depth 4 -Compress
