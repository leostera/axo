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
$shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'Axo Host.lnk'
$before = @(Get-CimInstance Win32_Process -Filter "name='axod.exe'" | Select-Object -ExpandProperty ProcessId)

function Invoke-Setup([string] $Arguments) {
    $process = Start-Process -FilePath $installer -ArgumentList $Arguments -Wait -PassThru
    return $process.ExitCode
}

function Assert([bool] $Condition, [string] $Message) {
    if (-not $Condition) { throw $Message }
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
    foreach ($name in @('axod.exe', 'axo-host.ps1', 'Axo.ico', 'README.md', 'unins000.exe')) {
        Assert (Test-Path -LiteralPath (Join-Path $dir $name)) "missing installed file $name"
    }
    Assert (Test-Path -LiteralPath $shortcut) 'missing Start menu shortcut'
    Assert ((Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) -ne $null) 'missing scheduled task'
    $reg = Get-ItemProperty -LiteralPath 'HKCU:\Software\Axo\Host'
    Assert ($reg.TaskName -eq $task) 'registry task name differs'
    Assert ($reg.ServerDir -eq $server) 'registry server dir differs'
    Assert ($reg.Pipe -eq $pipe) 'registry pipe differs'
    $status = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $dir 'axo-host.ps1') status
    Assert ($LASTEXITCODE -eq 0) 'status failed after install'
    Assert (($status -join "`n") -match 'Daemon: running') 'daemon is not running after install'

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
