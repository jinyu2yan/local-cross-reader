# 本地阅读器服务管理图形界面（Windows 自带 PowerShell WinForms，无需安装）
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $MyInvocation.MyCommand.Path

$form = New-Object System.Windows.Forms.Form
$form.Text = '本地阅读器 · 服务管理'
$form.Size = New-Object System.Drawing.Size(560, 470)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.BackColor = [System.Drawing.Color]::FromArgb(32, 33, 36)

function New-Button([string]$text, [int]$x, [int]$y, [int]$w, [System.Drawing.Color]$color) {
  $b = New-Object System.Windows.Forms.Button
  $b.Text = $text
  $b.Location = New-Object System.Drawing.Point($x, $y)
  $b.Size = New-Object System.Drawing.Size($w, 40)
  $b.BackColor = $color
  $b.ForeColor = [System.Drawing.Color]::White
  $b.FlatStyle = 'Flat'
  $b.FlatAppearance.BorderSize = 0
  $b.Font = New-Object System.Drawing.Font('Microsoft YaHei', 10, [System.Drawing.FontStyle]::Bold)
  $b.Cursor = 'Hand'
  return $b
}

$lbl = New-Object System.Windows.Forms.Label
$lbl.Text = '阅读器 8765 / 语音 8766 / GPT 音色 9880-9899'
$lbl.Location = New-Object System.Drawing.Point(20, 16)
$lbl.Size = New-Object System.Drawing.Size(520, 24)
$lbl.ForeColor = [System.Drawing.Color]::FromArgb(190, 195, 205)
$lbl.Font = New-Object System.Drawing.Font('Microsoft YaHei', 9)
$form.Controls.Add($lbl)

$btnRestart = New-Button '重启所有服务' 20 50 250 ([System.Drawing.Color]::FromArgb(45, 140, 220))
$btnStop    = New-Button '关闭所有服务（释放显存）' 286 50 250 ([System.Drawing.Color]::FromArgb(190, 75, 75))
$btnStart   = New-Button '启动所有服务' 20 100 250 ([System.Drawing.Color]::FromArgb(60, 150, 110))
$btnStatus  = New-Button '查看当前状态' 286 100 250 ([System.Drawing.Color]::FromArgb(110, 110, 125))
$form.Controls.Add($btnRestart); $form.Controls.Add($btnStop)
$form.Controls.Add($btnStart); $form.Controls.Add($btnStatus)

$out = New-Object System.Windows.Forms.TextBox
$out.Location = New-Object System.Drawing.Point(20, 155)
$out.Size = New-Object System.Drawing.Size(516, 245)
$out.Multiline = $true
$out.ReadOnly = $true
$out.ScrollBars = 'Vertical'
$out.BackColor = [System.Drawing.Color]::FromArgb(24, 25, 28)
$out.ForeColor = [System.Drawing.Color]::FromArgb(210, 215, 220)
$out.Font = New-Object System.Drawing.Font('Consolas', 9)
$form.Controls.Add($out)

$hint = New-Object System.Windows.Forms.Label
$hint.Text = '只停本项目的进程，不影响其他程序。加参考音频不用重启；加音色或改服务代码才需要重启。'
$hint.Location = New-Object System.Drawing.Point(20, 410)
$hint.Size = New-Object System.Drawing.Size(516, 32)
$hint.ForeColor = [System.Drawing.Color]::FromArgb(150, 155, 165)
$hint.Font = New-Object System.Drawing.Font('Microsoft YaHei', 8)
$form.Controls.Add($hint)

function Write-Out([string]$s) {
  $out.AppendText($s + [Environment]::NewLine)
  $out.SelectionStart = $out.Text.Length
  $out.ScrollToCaret()
  $form.Refresh()
}

function Stop-All {
  Write-Out '[1/3] 关闭阅读器主程序...'
  $ps = Get-CimInstance Win32_Process -Filter "Name='LocalReader.exe'" -ErrorAction SilentlyContinue
  foreach ($p in $ps) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; Wait-Process -Id $p.ProcessId -Timeout 2 -ErrorAction SilentlyContinue }
  Write-Out '      完成。'
  Write-Out '[2/3] 关闭语音服务 8766...'
  $cs = Get-NetTCPConnection -LocalPort 8766 -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $cs) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue; Wait-Process -Id $c.OwningProcess -Timeout 2 -ErrorAction SilentlyContinue }
  Write-Out '      完成。'
  Write-Out '[3/3] 关闭 GPT 音色进程（仅整合包）...'
  $gps = Get-CimInstance Win32_Process -Filter "Name='pythonw.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -eq 'pythonw.exe' -and $_.CommandLine -like '*GPT-SoVITS-v5*' }
  foreach ($p in $gps) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; Wait-Process -Id $p.ProcessId -Timeout 2 -ErrorAction SilentlyContinue }
  Write-Out '      完成，显存已释放。'
}

function Start-All {
  Write-Out '启动 8766 语音 + 8765 阅读器...'
  $bat = Join-Path $root 'dist\windows\start.bat'
  if (-not (Test-Path $bat)) { Write-Out "找不到 $bat"; return }
  Start-Process -FilePath 'cmd.exe' -ArgumentList "/c `"$bat`"" -WindowStyle Hidden
  Write-Out '已发出启动命令。GPT 音色首次使用约需一分钟加载。'
}

function Show-Status {
  Write-Out '============ 当前状态 ============'
  $ports = @(8765, 8766) + @(9880..9899)
  foreach ($port in $ports) {
    $c = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if ($c) {
      $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($c[0].OwningProcess)" -ErrorAction SilentlyContinue
      Write-Out ("  {0,-5} 监听中  PID={1}  {2}" -f $port, $c[0].OwningProcess, $p.Name)
    }
  }
  $gps = Get-CimInstance Win32_Process -Filter "Name='pythonw.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -eq 'pythonw.exe' -and $_.CommandLine -like '*GPT-SoVITS-v5*' }
  Write-Out ("  GPT 音色进程数: {0}" -f @($gps).Count)
}

$btnRestart.Add_Click({
  $out.Clear(); Write-Out '============ 重启所有服务 ============'
  Stop-All; Start-All
})

$btnStop.Add_Click({
  $out.Clear(); Write-Out '============ 关闭所有服务 ============'
  Stop-All
})

$btnStart.Add_Click({
  $out.Clear(); Start-All
})

$btnStatus.Add_Click({ $out.Clear(); Show-Status })

$out.Clear()
Show-Status
[void]$form.ShowDialog()
