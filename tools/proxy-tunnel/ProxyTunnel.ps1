#requires -Version 5.1
<#
    Dr. Claw 代理隧道
    -----------------
    在本地电脑和服务器之间建立 SSH 反向隧道，让服务器上的容器可以把
    WebFetch / WebSearch 请求转发回本机的代理（Hiddify / Clash 等）。

        ［容器］→［服务器 :7890］→［SSH 隧道］→［本机 :12334 Hiddify］→［境外站点］

    本地端口默认 12334，即 Hiddify 的混合代理端口；若你用的是 Clash，
    把它改成 7890 即可。

    前提：本机已能通过 SSH 免密登录服务器（界面上有「配置免密登录」按钮）。
#>

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Stop'

$script:ConfigDir = Join-Path $env:APPDATA 'DrClawProxyTunnel'
if (-not (Test-Path $script:ConfigDir)) {
    New-Item -ItemType Directory -Path $script:ConfigDir -Force | Out-Null
}
$script:ConfigFile = Join-Path $script:ConfigDir 'config.json'

$script:SshProcess = $null
$script:ErrFile = $null
$script:LogLength = 0
$script:StartedAt = $null
$script:UserStopped = $false
$script:ReconnectAt = $null

function Read-Config {
    if (Test-Path $script:ConfigFile) {
        try {
            return Get-Content $script:ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json
        } catch { }
    }
    return [pscustomobject]@{
        Server      = '8.138.244.85'
        User        = 'root'
        LocalPort   = 12334
        RemotePort  = 7890
        AutoRetry   = $true
    }
}

function Save-Config {
    $data = [pscustomobject]@{
        Server     = $txtServer.Text.Trim()
        User       = $txtUser.Text.Trim()
        LocalPort  = $txtLocalPort.Text.Trim()
        RemotePort = $txtRemotePort.Text.Trim()
        AutoRetry  = $chkAutoRetry.Checked
    }
    try { $data | ConvertTo-Json | Set-Content -Path $script:ConfigFile -Encoding UTF8 } catch { }
}

function Add-Log {
    param([string]$Message)
    if (-not $Message) { return }
    $stamp = Get-Date -Format 'HH:mm:ss'
    foreach ($line in ($Message -split "`r?`n")) {
        if ($line.Trim().Length -eq 0) { continue }
        $txtLog.AppendText("[$stamp] $line`r`n") | Out-Null
    }
    $txtLog.SelectionStart = $txtLog.TextLength
    $txtLog.ScrollToCaret()
}

function Set-Status {
    param([string]$Text, [System.Drawing.Color]$Color)
    $lblStatus.Text = "状态：$Text"
    $lblStatus.ForeColor = $Color
}

function Get-IntPort {
    param([string]$Value, [int]$Fallback)
    $parsed = 0
    if ([int]::TryParse($Value, [ref]$parsed) -and $parsed -gt 0 -and $parsed -lt 65536) {
        return $parsed
    }
    return $Fallback
}

function Start-Tunnel {
    if ($script:SshProcess -and -not $script:SshProcess.HasExited) {
        Add-Log '隧道已经在运行'
        return
    }

    $server = $txtServer.Text.Trim()
    $user = $txtUser.Text.Trim()
    if (-not $server -or -not $user) {
        [System.Windows.Forms.MessageBox]::Show('请先填写服务器地址和用户名', '参数缺失') | Out-Null
        return
    }

    $localPort = Get-IntPort $txtLocalPort.Text 12334
    $remotePort = Get-IntPort $txtRemotePort.Text 7890
    Save-Config

    $script:ErrFile = Join-Path $script:ConfigDir ('tunnel-{0}.log' -f (Get-Date -Format 'HHmmss'))
    $script:LogLength = 0
    $script:UserStopped = $false
    $script:ReconnectAt = $null

    # BatchMode=yes 让"没配免密"直接失败并报错，而不是卡在密码提示上
    $sshArgs = @(
        '-N',
        '-R', "${remotePort}:127.0.0.1:${localPort}",
        '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ServerAliveInterval=30',
        '-o', 'ServerAliveCountMax=3',
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', 'BatchMode=yes',
        "$user@$server"
    )

    try {
        $script:SshProcess = Start-Process -FilePath 'ssh.exe' `
            -ArgumentList $sshArgs `
            -PassThru `
            -WindowStyle Hidden `
            -RedirectStandardError $script:ErrFile `
            -RedirectStandardOutput ($script:ErrFile + '.out') `
            -ErrorAction Stop
        $script:StartedAt = Get-Date
        Set-Status '连接中…' ([System.Drawing.Color]::DarkOrange)
        Add-Log "正在连接 $user@$server（本地 $localPort → 服务器 $remotePort）"
    } catch {
        Set-Status '启动失败' ([System.Drawing.Color]::Firebrick)
        Add-Log "无法启动 ssh.exe：$($_.Exception.Message)"
    }
}

function Stop-Tunnel {
    $script:UserStopped = $true
    $script:ReconnectAt = $null
    if ($script:SshProcess -and -not $script:SshProcess.HasExited) {
        try {
            $script:SshProcess.Kill()
            $script:SshProcess.WaitForExit(3000) | Out-Null
        } catch { }
    }
    $script:SshProcess = $null
    Set-Status '已断开' ([System.Drawing.Color]::Gray)
    Add-Log '隧道已断开'
}

function Test-LocalProxy {
    $port = Get-IntPort $txtLocalPort.Text 12334
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $pending = $client.BeginConnect('127.0.0.1', $port, $null, $null)
        $ok = $pending.AsyncWaitHandle.WaitOne(1500)
        if ($ok -and $client.Connected) {
            Add-Log "本机 127.0.0.1:$port 可连通，代理正在监听"
        } else {
            Add-Log "本机 127.0.0.1:$port 连不上，请确认 Clash / 代理已启动并允许局域网连接"
        }
    } catch {
        Add-Log "检测失败：$($_.Exception.Message)"
    } finally {
        $client.Close()
    }
}

function Setup-SshKey {
    $server = $txtServer.Text.Trim()
    $user = $txtUser.Text.Trim()
    if (-not $server -or -not $user) {
        [System.Windows.Forms.MessageBox]::Show('请先填写服务器地址和用户名', '参数缺失') | Out-Null
        return
    }

    $keyPath = Join-Path $env:USERPROFILE '.ssh\id_ed25519'
    $lines = @(
        '@echo off',
        'chcp 65001 >nul',
        'echo === Dr. Claw 免密登录配置 ===',
        'if not exist "%USERPROFILE%\.ssh" mkdir "%USERPROFILE%\.ssh"'
    )
    if (-not (Test-Path $keyPath)) {
        $lines += 'echo 正在生成 SSH 密钥…'
        $lines += 'ssh-keygen -t ed25519 -N "" -f "%USERPROFILE%\.ssh\id_ed25519"'
    } else {
        $lines += 'echo 检测到已有 SSH 密钥，直接上传公钥'
    }
    $lines += "echo 接下来会要求输入一次服务器密码"
    $lines += "type `"%USERPROFILE%\.ssh\id_ed25519.pub`" | ssh $user@$server `"mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`""
    $lines += 'if errorlevel 1 (echo.) && if errorlevel 1 (echo 配置失败，请检查密码) else (echo 配置完成)'
    $lines += 'echo.'
    $lines += 'pause'

    $batPath = Join-Path $script:ConfigDir 'setup-key.bat'
    Set-Content -Path $batPath -Value ($lines -join "`r`n") -Encoding ASCII
    Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', "`"$batPath`""
    Add-Log '已打开免密配置窗口，按提示输入一次服务器密码'
}

# ── 界面 ────────────────────────────────────────────────────────────────
$config = Read-Config

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Dr. Claw 代理隧道'
$form.Size = New-Object System.Drawing.Size(580, 640)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedSingle'
$form.MaximizeBox = $false
$form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9)

$grpConn = New-Object System.Windows.Forms.GroupBox
$grpConn.Text = '连接设置'
$grpConn.Location = New-Object System.Drawing.Point(12, 10)
$grpConn.Size = New-Object System.Drawing.Size(540, 150)
$form.Controls.Add($grpConn)

function New-Label {
    param([string]$Text, [int]$X, [int]$Y, [int]$Width = 100)
    $lbl = New-Object System.Windows.Forms.Label
    $lbl.Text = $Text
    $lbl.Location = New-Object System.Drawing.Point($X, $Y)
    $lbl.Size = New-Object System.Drawing.Size($Width, 22)
    $lbl.TextAlign = 'MiddleLeft'
    return $lbl
}

function New-TextBox {
    param([string]$Value, [int]$X, [int]$Y, [int]$Width = 180)
    $tb = New-Object System.Windows.Forms.TextBox
    $tb.Text = $Value
    $tb.Location = New-Object System.Drawing.Point($X, $Y)
    $tb.Size = New-Object System.Drawing.Size($Width, 24)
    return $tb
}

$grpConn.Controls.Add((New-Label '服务器地址' 16 28 90))
$txtServer = New-TextBox $config.Server 110 26 280
$grpConn.Controls.Add($txtServer)

$grpConn.Controls.Add((New-Label 'SSH 用户' 16 62 90))
$txtUser = New-TextBox $config.User 110 60 120
$grpConn.Controls.Add($txtUser)

$grpConn.Controls.Add((New-Label '本地代理端口' 16 96 90))
$txtLocalPort = New-TextBox $config.LocalPort 110 94 80
$grpConn.Controls.Add($txtLocalPort)

$grpConn.Controls.Add((New-Label '服务器端口' 210 96 80))
$txtRemotePort = New-TextBox $config.RemotePort 296 94 80
$grpConn.Controls.Add($txtRemotePort)

$grpConn.Controls.Add((New-Label '服务器端还需一次性配置 socat 转发，见同目录 README' 16 122 500))

$grpAction = New-Object System.Windows.Forms.GroupBox
$grpAction.Text = '操作'
$grpAction.Location = New-Object System.Drawing.Point(12, 168)
$grpAction.Size = New-Object System.Drawing.Size(540, 96)
$form.Controls.Add($grpAction)

$btnConnect = New-Object System.Windows.Forms.Button
$btnConnect.Text = '建立隧道'
$btnConnect.Location = New-Object System.Drawing.Point(16, 26)
$btnConnect.Size = New-Object System.Drawing.Size(110, 34)
$btnConnect.Add_Click({ Start-Tunnel })
$grpAction.Controls.Add($btnConnect)

$btnDisconnect = New-Object System.Windows.Forms.Button
$btnDisconnect.Text = '断开'
$btnDisconnect.Location = New-Object System.Drawing.Point(136, 26)
$btnDisconnect.Size = New-Object System.Drawing.Size(90, 34)
$btnDisconnect.Add_Click({ Stop-Tunnel })
$grpAction.Controls.Add($btnDisconnect)

$btnTest = New-Object System.Windows.Forms.Button
$btnTest.Text = '测试本地代理'
$btnTest.Location = New-Object System.Drawing.Point(236, 26)
$btnTest.Size = New-Object System.Drawing.Size(120, 34)
$btnTest.Add_Click({ Test-LocalProxy })
$grpAction.Controls.Add($btnTest)

$btnKey = New-Object System.Windows.Forms.Button
$btnKey.Text = '配置免密登录'
$btnKey.Location = New-Object System.Drawing.Point(366, 26)
$btnKey.Size = New-Object System.Drawing.Size(120, 34)
$btnKey.Add_Click({ Setup-SshKey })
$grpAction.Controls.Add($btnKey)

$chkAutoRetry = New-Object System.Windows.Forms.CheckBox
$chkAutoRetry.Text = '断线后自动重连（5 秒）'
$chkAutoRetry.Location = New-Object System.Drawing.Point(16, 66)
$chkAutoRetry.Size = New-Object System.Drawing.Size(240, 22)
$chkAutoRetry.Checked = [bool]$config.AutoRetry
$grpAction.Controls.Add($chkAutoRetry)

$lblStatus = New-Object System.Windows.Forms.Label
$lblStatus.Text = '状态：未连接'
$lblStatus.Location = New-Object System.Drawing.Point(14, 274)
$lblStatus.Size = New-Object System.Drawing.Size(536, 24)
$lblStatus.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10, [System.Drawing.FontStyle]::Bold)
$form.Controls.Add($lblStatus)

$txtLog = New-Object System.Windows.Forms.TextBox
$txtLog.Multiline = $true
$txtLog.ReadOnly = $true
$txtLog.ScrollBars = 'Vertical'
$txtLog.Location = New-Object System.Drawing.Point(14, 302)
$txtLog.Size = New-Object System.Drawing.Size(536, 288)
$txtLog.BackColor = [System.Drawing.Color]::FromArgb(30, 30, 30)
$txtLog.ForeColor = [System.Drawing.Color]::Gainsboro
$txtLog.Font = New-Object System.Drawing.Font('Consolas', 9)
$form.Controls.Add($txtLog)

# 每秒轮询：读取 ssh 日志增量、检查进程状态、刷新运行时长
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1000
$timer.Add_Tick({
    if ($script:ErrFile -and (Test-Path $script:ErrFile)) {
        try {
            $text = [System.IO.File]::ReadAllText($script:ErrFile)
            if ($text.Length -gt $script:LogLength) {
                $chunk = $text.Substring($script:LogLength).TrimEnd()
                $script:LogLength = $text.Length
                if ($chunk) { Add-Log $chunk }
            }
        } catch { }
    }

    if ($script:SshProcess) {
        if ($script:SshProcess.HasExited) {
            if ($script:UserStopped) {
                Set-Status '已断开' ([System.Drawing.Color]::Gray)
            } elseif ($chkAutoRetry.Checked) {
                if (-not $script:ReconnectAt) {
                    $script:ReconnectAt = (Get-Date).AddSeconds(5)
                    Add-Log '连接已断开，5 秒后自动重连'
                    Set-Status '等待重连…' ([System.Drawing.Color]::DarkOrange)
                } elseif ((Get-Date) -ge $script:ReconnectAt) {
                    $script:ReconnectAt = $null
                    Start-Tunnel
                }
            } else {
                Set-Status '已断开' ([System.Drawing.Color]::Firebrick)
            }
        } else {
            $elapsed = (Get-Date) - $script:StartedAt
            Set-Status ("已连接   {0:00}:{1:00}:{2:00}" -f $elapsed.Hours, $elapsed.Minutes, $elapsed.Seconds) ([System.Drawing.Color]::ForestGreen)
        }
    }
})
$timer.Start()

$form.Add_FormClosing({
    $script:UserStopped = $true
    if ($script:SshProcess -and -not $script:SshProcess.HasExited) {
        try { $script:SshProcess.Kill() } catch { }
    }
})

[void]$form.ShowDialog()
