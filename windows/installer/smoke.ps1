param(
    [Parameter(Mandatory = $true)]
    [string] $Installer
)

$ErrorActionPreference = 'Stop'
$installer = (Resolve-Path -LiteralPath $Installer).Path
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\dev.leostera.axo.windows.host_is1'
if ((Test-Path -LiteralPath $uninstallKey) -or (Test-Path -LiteralPath 'HKCU:\Software\Axo\Host')) {
    throw 'An Axo Host installer installation already exists. Refusing to overwrite its uninstall/registry entries.'
}

$id = [Guid]::NewGuid().ToString('N').Substring(0, 8)
$root = Join-Path $env:TEMP "axo-installer-smoke-$id"
$dir = Join-Path $root 'install dir'
$server = Join-Path $root 'server dir'
$task = "Axo Host Smoke $id"
$pipe = "\\.\pipe\Axo-smoke-$id"
$common = "/quiet /DIR=`"$dir`" /TASKNAME=`"$task`" /SERVERDIR=`"$server`" /PIPE=`"$pipe`" /RELAYURL=`"http://127.0.0.1:9`""
$shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'Axo.lnk'
$trayTask = "$task Tray"
$before = @(Get-CimInstance Win32_Process -Filter "name='axod.exe'" | Select-Object -ExpandProperty ProcessId)

function Invoke-Setup([string] $Arguments) {
    $process = Start-Process -FilePath $installer -ArgumentList $Arguments -Wait -PassThru
    return $process.ExitCode
}

function Assert([bool] $Condition, [string] $Message) {
    if (-not $Condition) { throw $Message }
}

function Invoke-Rpc([string] $Method, [hashtable] $Params = @{}) {
    $client = New-Object System.IO.Pipes.NamedPipeClientStream('.', $pipe.Substring(9), [System.IO.Pipes.PipeDirection]::InOut)
    try {
        $client.Connect(5000)
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        $writer = New-Object System.IO.StreamWriter($client, $utf8)
        $reader = New-Object System.IO.StreamReader($client, $utf8)
        try {
            $writer.AutoFlush = $true
            $writer.WriteLine((@{ jsonrpc = '2.0'; id = 1; method = $Method; params = $Params } | ConvertTo-Json -Compress -Depth 10))
            $line = $reader.ReadLine()
            if ($null -eq $line) { throw 'daemon closed the pipe' }
            $reply = $line | ConvertFrom-Json
            if ($null -ne $reply.error) { throw $reply.error.message }
            return $reply.result
        } finally {
            try { $writer.Dispose() } catch { }
            try { $reader.Dispose() } catch { }
        }
    } finally { try { $client.Dispose() } catch { } }
}

New-Item -ItemType Directory -Path $root -Force | Out-Null
$installed = $false
try {
    $exit = Invoke-Setup "/quiet --pair /DIR=`"$dir`""
    Assert ($exit -eq 2) "--pair without a code in quiet mode returned $exit"
    Assert (-not (Test-Path -LiteralPath $dir)) '--pair without a code installed files'
    $exit = Invoke-Setup "/quiet --pair-code BAD /DIR=`"$dir`""
    Assert ($exit -eq 1) "invalid pair code returned $exit"
    Assert (-not (Test-Path -LiteralPath $dir)) 'invalid pair code installed files'

    $exit = Invoke-Setup $common
    Assert ($exit -eq 0) "quiet install returned $exit"
    $installed = $true
    foreach ($name in @('axod.exe', 'Axo.exe', 'axo-host.ps1', 'Axo.ico', 'README.md', 'unins000.exe', 'install-profile.json')) {
        Assert (Test-Path -LiteralPath (Join-Path $dir $name)) "missing installed file $name"
    }
    Assert (Test-Path -LiteralPath (Join-Path $dir 'AxoPi\bun.exe')) 'missing bundled AxoPi bun.exe'
    Assert (Test-Path -LiteralPath (Join-Path $dir 'AxoPi\node_modules\@earendil-works\pi-coding-agent\dist\cli.js')) 'missing bundled AxoPi CLI'
    Assert (Test-Path -LiteralPath $shortcut) 'missing Start menu shortcut'
    Assert ((Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) -ne $null) 'missing scheduled task'
    Assert ((Get-ScheduledTask -TaskName $trayTask -ErrorAction SilentlyContinue) -ne $null) 'missing tray scheduled task'
    $tray = @(Get-Process -Name Axo -ErrorAction SilentlyContinue | Where-Object { try { $_.Path -ieq (Join-Path $dir 'Axo.exe') } catch { $false } })
    Assert ($tray.Count -gt 0) 'tray app is not running after install'
    $profile = Get-Content -LiteralPath (Join-Path $dir 'install-profile.json') -Raw | ConvertFrom-Json
    Assert ($profile.ServerDirectory -eq $server) 'install profile server dir differs'
    Assert ($profile.PipeName -eq $pipe.Substring(9)) 'install profile pipe differs'
    Assert ($null -eq $profile.CodexExecutable -or [IO.Path]::IsPathRooted([string]$profile.CodexExecutable)) 'install profile has a non-absolute Codex executable'
    $reg = Get-ItemProperty -LiteralPath 'HKCU:\Software\Axo\Host'
    Assert ($reg.TaskName -eq $task) 'registry task name differs'
    Assert ($reg.ServerDir -eq $server) 'registry server dir differs'
    Assert ($reg.Pipe -eq $pipe) 'registry pipe differs'
    $status = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $dir 'axo-host.ps1') status
    Assert ($LASTEXITCODE -eq 0) 'status failed after install'
    Assert (($status -join "`n") -match 'Daemon: running') 'daemon is not running after install'
    $agents = Invoke-Rpc 'axo.agents.list'
    $pi = @($agents.agents | Where-Object { $_.agent -eq 'pi' })
    Assert ($pi.Count -eq 1 -and $pi[0].installed) 'bundled Pi is not detected by axod'
    $workspace = Join-Path $root 'pi workspace'
    New-Item -ItemType Directory -Path $workspace -Force | Out-Null
    $session = Invoke-Rpc 'axo.session.create' @{ folder = $workspace; agent = 'pi'; name = 'Smoke Pi' }
    Assert ($session.agent -eq 'pi') 'Pi session did not report agent pi'
    $opened = Invoke-Rpc 'axo.session.open' @{ sessionId = $session.id }
    Assert ($opened.connected -eq $true) 'bundled Pi did not start for the Session'
    $transcript = Invoke-Rpc 'axo.session.transcript' @{ sessionId = $session.id }
    Assert (Test-Path -LiteralPath $transcript.path) 'Pi transcript file was not created'
    Invoke-Rpc 'axo.session.close' @{ sessionId = $session.id } | Out-Null

    $sentinel = Join-Path $server 'sentinel.txt'
    Set-Content -LiteralPath $sentinel -Value 'keep-me'
    $exit = Invoke-Setup $common
    Assert ($exit -eq 0) "reinstall returned $exit"
    Assert ((Get-Content -LiteralPath $sentinel -Raw).Trim() -eq 'keep-me') 'reinstall lost server data'
    $status = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $dir 'axo-host.ps1') status
    Assert (($status -join "`n") -match 'Daemon: running') 'daemon is not running after reinstall'

    $exit = Invoke-Setup '/uninstall /quiet'
    Assert ($exit -eq 0) "quiet uninstall returned $exit"
    $installed = $false
    Assert (-not (Test-Path -LiteralPath $dir)) 'uninstall left the install directory'
    Assert (-not (Test-Path -LiteralPath $shortcut)) 'uninstall left the Start menu shortcut'
    Assert (-not (Test-Path -LiteralPath $uninstallKey)) 'uninstall left Add/Remove Programs entry'
    Assert (-not (Test-Path -LiteralPath 'HKCU:\Software\Axo\Host')) 'uninstall left registry configuration'
    Assert ((Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) -eq $null) 'uninstall left the scheduled task'
    Assert ((Get-ScheduledTask -TaskName $trayTask -ErrorAction SilentlyContinue) -eq $null) 'uninstall left the tray scheduled task'
    Assert (@(Get-Process -Name Axo -ErrorAction SilentlyContinue | Where-Object { try { $_.Path -ieq (Join-Path $dir 'Axo.exe') } catch { $false } }).Count -eq 0) 'uninstall left the tray app running'
    Assert (-not (Test-Path -LiteralPath (Join-Path $dir 'install-profile.json'))) 'uninstall left install profile'
    Assert ((Get-Content -LiteralPath $sentinel -Raw).Trim() -eq 'keep-me') 'uninstall removed server data'

    foreach ($pidBefore in $before) {
        Assert ((Get-Process -Id $pidBefore -ErrorAction SilentlyContinue) -ne $null) "uninstall stopped unrelated axod process $pidBefore"
    }
    Write-Output 'installer smoke passed'
} finally {
    if ($installed) {
        try { Invoke-Setup '/uninstall /quiet' | Out-Null } catch { }
    }
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
}
