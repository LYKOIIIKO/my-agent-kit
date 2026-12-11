$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Application]::EnableVisualStyles()

$owner = [System.Windows.Forms.Form]::new()
$owner.Text = 'Process Panel'
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$owner.TopMost = $true
$owner.Opacity = 0
$dialog = [System.Windows.Forms.FolderBrowserDialog]::new()
$dialog.Description = 'Select the project folder'
$dialog.ShowNewFolderButton = $false

try {
    # Give the native dialog an owner even when PowerShell starts with a hidden window.
    $owner.Show()
    $cwd = $null
    if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
        $cwd = $dialog.SelectedPath
    }
    @{ cwd = $cwd } | ConvertTo-Json -Compress
} finally {
    $dialog.Dispose()
    $owner.Dispose()
}
