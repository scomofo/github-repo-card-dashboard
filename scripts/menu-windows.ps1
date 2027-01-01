# The parent supplies labels and opaque event identifiers over anonymous pipes.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Text = 'Repo Dashboard'
$tray.Icon = [System.Drawing.SystemIcons]::Application
$reader = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 200

function Send-MenuSelection($sender, $eventArgs) {
    [Console]::Out.WriteLine([string]$sender.Tag)
    [Console]::Out.Flush()
}

function Set-DashboardMenu($data) {
    $menu = New-Object System.Windows.Forms.ContextMenuStrip
    foreach ($row in $data.rows) {
        $entry = New-Object System.Windows.Forms.ToolStripMenuItem
        $entry.Text = ([string]$row.title).Replace('&', '&&')
        $entry.Enabled = [bool]$row.id
        $entry.Tag = [string]$row.id
        $entry.Add_Click(${function:Send-MenuSelection})
        [void]$menu.Items.Add($entry)
    }
    $previous = $tray.ContextMenuStrip
    $tray.ContextMenuStrip = $menu
    $tray.Text = 'Repo Dashboard - ' + [string]$data.count + ' active'
    if ($null -ne $previous) { $previous.Dispose() }
}

$tray.Add_MouseClick({
    param($sender, $eventArgs)
    if ($eventArgs.Button -eq [System.Windows.Forms.MouseButtons]::Left -and $null -ne $tray.ContextMenuStrip) {
        $tray.ContextMenuStrip.Show([System.Windows.Forms.Cursor]::Position)
    }
})
$timer.Add_Tick({
    try {
        if (-not $script:line.IsCompleted) { return }
        if ($null -ne $tray.ContextMenuStrip -and $tray.ContextMenuStrip.Visible) { return }
        $text = $script:line.GetAwaiter().GetResult()
        if ($null -eq $text) { [System.Windows.Forms.Application]::ExitThread(); return }
        Set-DashboardMenu (ConvertFrom-Json -InputObject $text)
        $script:line = $reader.ReadLineAsync()
    } catch { [System.Windows.Forms.Application]::ExitThread() }
})
try {
    $script:line = $reader.ReadLineAsync()
    $tray.Visible = $true
    $timer.Start()
    [Console]::Out.WriteLine('ready')
    [Console]::Out.Flush()
    [System.Windows.Forms.Application]::Run()
} finally {
    $timer.Dispose()
    $tray.Visible = $false
    $tray.Dispose()
    $reader.Dispose()
}
