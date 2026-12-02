$ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$npmRunDev = '^\s*(?:"[^"]+"|\S+)\s+(?:"[^"]*[\\/]npm-cli\.js"|\S*[\\/]npm-cli\.js)\s+run\s+dev(?:\s|$)'
$processes = @(Get-CimInstance Win32_Process -Property Name,CommandLine,CreationDate,ProcessId,ParentProcessId)
$childrenByParent = @{}
foreach ($process in $processes) {
    $parentId = [int]$process.ParentProcessId
    if (-not $childrenByParent.ContainsKey($parentId)) {
        $childrenByParent[$parentId] = [System.Collections.Generic.List[object]]::new()
    }
    $childrenByParent[$parentId].Add($process)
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
