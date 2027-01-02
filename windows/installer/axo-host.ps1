[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet('run', 'start', 'stop', 'register', 'uninstall', 'pair', 'status')]
    [string] $Command = 'status',
    [string] $Code = '',
    [switch] $Pause
)

$ErrorActionPreference = 'Stop'
$AppDir = $PSScriptRoot
$Axod = Join-Path $AppDir 'axod.exe'
$Axo = Join-Path $AppDir 'Axo.exe'
$ScriptPath = Join-Path $AppDir 'axo-host.ps1'
$RegPath = 'HKCU:\Software\Axo\Host'

function Get-Setting {
    param([string] $Name, [string] $Default = '')
    try {
        $value = (Get-ItemProperty -LiteralPath $RegPath -Name $Name -ErrorAction Stop).$Name
        if ($null -ne $value) { return [string] $value }
    } catch { }
    return $Default
}

$TaskName = (Get-Setting 'TaskName' 'Axo Host').Trim()
if (-not $TaskName) { $TaskName = 'Axo Host' }
$TrayTaskName = $TaskName + ' Tray'
$ServerDir = (Get-Setting 'ServerDir' '').Trim()
if (-not $ServerDir) { $ServerDir = Join-Path $env:LOCALAPPDATA 'Axo\server' }
$Pipe = (Get-Setting 'Pipe' '').Trim()
if (-not $Pipe) {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $Pipe = "\\.\pipe\Axo-$sid"
}
$Codex = (Get-Setting 'Codex' 'codex').Trim()
if (-not $Codex) { $Codex = 'codex' }
$RelayUrl = (Get-Setting 'RelayUrl' '').Trim()
$LogDir = Join-Path $ServerDir 'logs'
$OutLog = Join-Path $LogDir 'axod.out.log'
$ErrLog = Join-Path $LogDir 'axod.err.log'

function Get-PipeName {
    param([string] $FullPipe)
    $prefix = '\\.\pipe\'
    if ($FullPipe.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        return $FullPipe.Substring($prefix.Length)
    }
    return $FullPipe
}

function Quote-Arg {
    param([string] $Value)
    if ($Value -notmatch '[\s"]') { return $Value }
    $builder = New-Object System.Text.StringBuilder
    [void] $builder.Append('"')
    $backslashes = 0
    foreach ($character in $Value.ToCharArray()) {
        if ($character -eq '\') {
            $backslashes++
            continue
        }
        if ($character -eq '"') {
            [void] $builder.Append([char] '\', (2 * $backslashes + 1))
            $backslashes = 0
            [void] $builder.Append('"')
            continue
        }
        if ($backslashes -gt 0) {
            [void] $builder.Append([char] '\', $backslashes)
            $backslashes = 0
        }
        [void] $builder.Append($character)
    }
    if ($backslashes -gt 0) { [void] $builder.Append([char] '\', (2 * $backslashes)) }
    [void] $builder.Append('"')
    return $builder.ToString()
}

function Invoke-Rpc {
    param([string] $Method, [hashtable] $Params = @{}, [int] $TimeoutMs = 5000)
    $client = New-Object System.IO.Pipes.NamedPipeClientStream('.', (Get-PipeName $Pipe), [System.IO.Pipes.PipeDirection]::InOut, [System.IO.Pipes.PipeOptions]::Asynchronous)
    try {
        $client.Connect($TimeoutMs)
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        $writer = New-Object System.IO.StreamWriter($client, $utf8)
        $reader = New-Object System.IO.StreamReader($client, $utf8)
        try {
            $writer.AutoFlush = $true
            $request = @{ jsonrpc = '2.0'; id = 1; method = $Method; params = $Params } | ConvertTo-Json -Compress -Depth 10
            $writer.WriteLine($request)
            $read = $reader.ReadLineAsync()
            if (-not $read.Wait($TimeoutMs)) { throw 'The daemon did not reply in time.' }
            $line = $read.Result
            if ($null -eq $line) { throw 'The daemon closed the pipe without replying.' }
            $reply = $line | ConvertFrom-Json
            if ($null -ne $reply.error) {
                $message = 'RPC failed'
                if ($null -ne $reply.error.message) { $message = [string] $reply.error.message }
                throw $message
            }
            return $reply.result
        } finally {
            try { if ($null -ne $writer) { $writer.Dispose() } } catch { }
            try { if ($null -ne $reader) { $reader.Dispose() } } catch { }
        }
    } finally {
        try { $client.Dispose() } catch { }
    }
}

function Wait-Daemon {
    param([int] $Seconds = 60)
    $deadline = (Get-Date).AddSeconds($Seconds)
    do {
        try {
            $health = Invoke-Rpc 'axo.daemon.health' @{} 1000
            if ($null -ne $health -and $health.status -eq 'running') { return $health }
        } catch { }
        Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $deadline)
    return $null
}

function Get-OwnedDaemonProcesses {
    $owned = @()
    foreach ($process in @(Get-Process -Name axod -ErrorAction SilentlyContinue)) {
        try {
            if ($process.Path -and ($process.Path -ieq $Axod)) { $owned += $process }
        } catch { }
    }
    return $owned
}

function Get-OwnedTask {
    try {
        $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    } catch {
        return $null
    }
    foreach ($action in @($task.Actions)) {
        if ($action.Arguments -and ($action.Arguments.IndexOf($ScriptPath, [StringComparison]::OrdinalIgnoreCase) -ge 0)) {
            return $task
        }
    }
    return $null
}

function Get-OwnedTrayProcesses {
    $owned = @()
    foreach ($process in @(Get-Process -Name Axo -ErrorAction SilentlyContinue)) {
        try {
            if ($process.Path -and ($process.Path -ieq $Axo)) { $owned += $process }
        } catch { }
    }
    return $owned
}

function Get-OwnedTrayTask {
    try {
        $task = Get-ScheduledTask -TaskName $TrayTaskName -ErrorAction Stop
    } catch {
        return $null
    }
    foreach ($action in @($task.Actions)) {
        $command = [string] $action.Execute
        $arguments = [string] $action.Arguments
        if ($command.IndexOf($Axo, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
            $arguments.IndexOf($Axo, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
            ($command -ieq $Axo -and $arguments -match '--background')) {
            return $task
        }
    }
    return $null
}

function Stop-Tray {
    $task = Get-OwnedTrayTask
    if ($null -ne $task -and $task.State -eq 'Running') {
        try { Stop-ScheduledTask -TaskName $TrayTaskName -ErrorAction SilentlyContinue } catch { }
        & schtasks.exe /End /TN $TrayTaskName 2>$null | Out-Null
    }
    foreach ($process in @(Get-OwnedTrayProcesses)) {
        try { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue } catch { }
    }
}

function Start-Tray {
    if (-not (Test-Path -LiteralPath $Axo)) { return }
    if (@(Get-OwnedTrayProcesses).Count -gt 0) { return }
    $task = Get-OwnedTrayTask
    if ($null -eq $task) { throw "Scheduled task '$TrayTaskName' is not registered for $Axo." }
    & schtasks.exe /Run /TN $TrayTaskName 2>$null | Out-Null
    $deadline = (Get-Date).AddSeconds(12)
    while ((Get-Date) -lt $deadline) {
        if (@(Get-OwnedTrayProcesses).Count -gt 0) { return }
        Start-Sleep -Milliseconds 200
    }
    # Fall back to launching in the current interactive session when Task Scheduler
    # cannot attach to a desktop (for example a remote automation session).
    try { Start-Process -FilePath $Axo -ArgumentList ('--background --profile "' + $ProfilePath + '"') -WorkingDirectory $AppDir -WindowStyle Hidden | Out-Null } catch { }
    $deadline = (Get-Date).AddSeconds(8)
    while ((Get-Date) -lt $deadline) {
        if (@(Get-OwnedTrayProcesses).Count -gt 0) { return }
        Start-Sleep -Milliseconds 200
    }
    throw "Axo tray app did not start from $Axo."
}

function Stop-Daemon {
    $owned = @(Get-OwnedDaemonProcesses)
    if ($owned.Count -gt 0) {
        try { Invoke-Rpc 'axo.daemon.stop' | Out-Null } catch { }
        $deadline = (Get-Date).AddSeconds(10)
        while ((Get-Date) -lt $deadline) {
            if (@(Get-OwnedDaemonProcesses).Count -eq 0) { break }
            Start-Sleep -Milliseconds 200
        }
        foreach ($process in @(Get-OwnedDaemonProcesses)) {
            try { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue } catch { }
        }
    }
    $task = Get-OwnedTask
    if ($null -ne $task -and $task.State -eq 'Running') {
        try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch { }
        & schtasks.exe /End /TN $TaskName 2>$null | Out-Null
    }
}

function Start-Daemon {
    if (Wait-Daemon 1) {
        if (@(Get-OwnedDaemonProcesses).Count -gt 0) { return }
        throw "Another daemon is already using pipe $Pipe."
    }
    $task = Get-OwnedTask
    if ($null -eq $task) {
        throw "Scheduled task '$TaskName' is not registered for $AppDir. Run the Axo Host installer first."
    }
    & schtasks.exe /Run /TN $TaskName | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not start scheduled task '$TaskName'." }
    $health = Wait-Daemon 60
    if ($null -eq $health) {
        throw "Axod did not become ready. See $ErrLog and $OutLog."
    }
    if (@(Get-OwnedDaemonProcesses).Count -eq 0) {
        throw "Axod is running on pipe $Pipe but was not started from $Axod."
    }
}

function XmlEscape {
    param([string] $Value)
    return [System.Security.SecurityElement]::Escape($Value)
}

$ProfilePath = Join-Path $AppDir 'install-profile.json'

function Write-LaunchProfile {
    $desktop = Join-Path $env:LOCALAPPDATA 'Axo\desktop.json'
    $profile = [ordered]@{
        ServerDirectory = $ServerDir
        DesktopConfig = $desktop
        PipeName = (Get-PipeName $Pipe)
    }
    if ($Codex -and [IO.Path]::IsPathRooted($Codex)) { $profile.CodexExecutable = $Codex }
    [IO.File]::WriteAllText($ProfilePath, ($profile | ConvertTo-Json), (New-Object System.Text.UTF8Encoding($false)))
}

function Register-HostTask {
    if (-not (Test-Path -LiteralPath $Axod)) { throw "axod.exe was not found at $Axod." }
    if (-not (Test-Path -LiteralPath $ScriptPath)) { throw "axo-host.ps1 was not found at $ScriptPath." }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $user = $identity.Name
    $sid = $identity.User.Value
    $arguments = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $ScriptPath + '" run'
    $xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Axo Host daemon (axod) at user logon</Description>
  </RegistrationInfo>
  <Principals>
    <Principal id="Author">
      <UserId>$(XmlEscape $sid)</UserId>
      <LogonType>InteractiveToken</LogonType>
    </Principal>
  </Principals>
  <Settings>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <RestartOnFailure>
      <Count>999</Count>
      <Interval>PT1M</Interval>
    </RestartOnFailure>
    <StartWhenAvailable>true</StartWhenAvailable>
    <UseUnifiedSchedulingEngine>true</UseUnifiedSchedulingEngine>
  </Settings>
  <Triggers>
    <LogonTrigger>
      <UserId>$(XmlEscape $user)</UserId>
    </LogonTrigger>
  </Triggers>
  <Actions Context="Author">
    <Exec>
      <Command>$(XmlEscape (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'))</Command>
      <Arguments>$(XmlEscape $arguments)</Arguments>
      <WorkingDirectory>$(XmlEscape $AppDir)</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@
    $temp = Join-Path $env:TEMP ('axo-host-task-' + [Guid]::NewGuid().ToString('N') + '.xml')
    try {
        [IO.File]::WriteAllText($temp, $xml, [Text.Encoding]::Unicode)
        & schtasks.exe /Create /TN $TaskName /XML $temp /F | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Could not register scheduled task '$TaskName'." }
    } finally {
        Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
    }
    Write-LaunchProfile
    if (Test-Path -LiteralPath $Axo) { Register-TrayTask }
}

function Register-TrayTask {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $user = $identity.Name
    $sid = $identity.User.Value
    $xml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Axo tray and settings app at user logon</Description>
  </RegistrationInfo>
  <Principals>
    <Principal id="Author">
      <UserId>$(XmlEscape $sid)</UserId>
      <LogonType>InteractiveToken</LogonType>
    </Principal>
  </Principals>
  <Settings>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <RestartOnFailure>
      <Count>3</Count>
      <Interval>PT1M</Interval>
    </RestartOnFailure>
    <StartWhenAvailable>true</StartWhenAvailable>
    <UseUnifiedSchedulingEngine>true</UseUnifiedSchedulingEngine>
  </Settings>
  <Triggers>
    <LogonTrigger>
      <UserId>$(XmlEscape $user)</UserId>
    </LogonTrigger>
  </Triggers>
  <Actions Context="Author">
    <Exec>
      <Command>$(XmlEscape $Axo)</Command>
      <Arguments>$(XmlEscape ('--background --profile "' + $ProfilePath + '"'))</Arguments>
      <WorkingDirectory>$(XmlEscape $AppDir)</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@
    $temp = Join-Path $env:TEMP ('axo-tray-task-' + [Guid]::NewGuid().ToString('N') + '.xml')
    try {
        [IO.File]::WriteAllText($temp, $xml, [Text.Encoding]::Unicode)
        & schtasks.exe /Create /TN $TrayTaskName /XML $temp /F | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Could not register scheduled task '$TrayTaskName'." }
    } finally {
        Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
    }
}

switch ($Command) {
    'run' {
        if (Wait-Daemon 1) {
            Write-Output 'Axo daemon is already running.'
            exit 0
        }
        New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
        $axodArgs = @('--server-dir', $ServerDir, '--pipe', $Pipe, '--codex', $Codex)
        if ($RelayUrl) { $axodArgs += @('--relay-url', $RelayUrl) }
        $argLine = (@($axodArgs | ForEach-Object { Quote-Arg $_ }) -join ' ')
        $process = Start-Process -FilePath $Axod -ArgumentList $argLine -WorkingDirectory $AppDir -WindowStyle Hidden -RedirectStandardOutput $OutLog -RedirectStandardError $ErrLog -PassThru -Wait
        exit $process.ExitCode
    }
    'register' {
        Register-HostTask
        Write-Output "Registered scheduled task '$TaskName'."
    }
    'start' {
        Start-Daemon
        Start-Tray
        Write-Output "Axo daemon is running on $Pipe."
    }
    'stop' {
        Stop-Tray
        Stop-Daemon
        Write-Output "Stopped Axo Host '$TaskName'."
    }
    'uninstall' {
        Stop-Tray
        Stop-Daemon
        $task = Get-OwnedTask
        if ($null -ne $task) {
            & schtasks.exe /Delete /TN $TaskName /F | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "Could not delete scheduled task '$TaskName'." }
        } elseif (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
            Write-Warning "Scheduled task '$TaskName' exists but does not belong to $AppDir; leaving it unchanged."
        }
        $trayTask = Get-OwnedTrayTask
        if ($null -ne $trayTask) {
            & schtasks.exe /Delete /TN $TrayTaskName /F | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "Could not delete scheduled task '$TrayTaskName'." }
        } elseif (Get-ScheduledTask -TaskName $TrayTaskName -ErrorAction SilentlyContinue) {
            Write-Warning "Scheduled task '$TrayTaskName' exists but does not belong to $AppDir; leaving it unchanged."
        }
        Write-Output "Removed Axo Host '$TaskName'. Data under $ServerDir was preserved."
    }
    'pair' {
        if (-not $Code) {
            if ([Environment]::UserInteractive) {
                $Code = Read-Host 'Enter the XXXX-YYYY pairing code from your Axo account'
            } else {
                throw 'Pass -Code XXXX-YYYY.'
            }
        }
        $normalized = $Code.Trim().ToUpperInvariant()
        if ($normalized -notmatch '^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{4}-[0-9ABCDEFGHJKMNPQRSTVWXYZ]{4}$') {
            throw 'Pairing code must look like XXXX-YYYY.'
        }
        if (-not (Wait-Daemon 1)) { Start-Daemon }
        $result = Invoke-Rpc 'axo.relay.link' @{ code = $normalized }
        if ($result.linked) {
            Write-Output ("Linked this PC as " + $result.hostLabel + ".")
        } else {
            throw 'Pairing did not link this PC.'
        }
    }
    'status' {
        $version = Get-Setting 'Version' ''
        if ($version) { Write-Output "Axo Host $version" } else { Write-Output 'Axo Host' }
        Write-Output "Install: $AppDir"
        Write-Output "Task: $TaskName"
        Write-Output "Tray task: $TrayTaskName"
        Write-Output "Server: $ServerDir"
        Write-Output "Pipe: $Pipe"
        Write-Output "Codex: $Codex"
        $health = $null
        try { $health = Wait-Daemon 1 } catch { }
        if ($null -ne $health) {
            Write-Output ("Daemon: running (version " + $health.version + ", build " + $health.buildNumber + ", platform " + $health.platform + ")")
            try {
                $relay = Invoke-Rpc 'axo.relay.status'
                if ($relay.state -eq 'connected') {
                    Write-Output ("Account: connected as " + $relay.hostName)
                } else {
                    $line = "Account: " + $relay.state
                    if ($relay.lastError) { $line += " (" + $relay.lastError + ")" }
                    Write-Output $line
                    Write-Output ("Pair this PC: powershell -NoProfile -ExecutionPolicy Bypass -File `"" + $ScriptPath + "`" pair")
                }
            } catch {
                Write-Output ("Account: status unavailable (" + $_.Exception.Message + ")")
            }
        } else {
            Write-Output 'Daemon: not running'
        }
        if ($Pause) {
            Write-Output ''
            Read-Host 'Press Enter to close' | Out-Null
        }
    }
}
