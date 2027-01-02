param(
    [string] $PayloadDir = '',
    [string] $Version = '',
    [string] $Commit = '',
    [string] $OutputDir = '',
    [string] $InnoCompiler = '',
    [string] $Target = '',
    [string] $ArtifactTarget = 'x86_64-pc-windows-gnu',
    [string] $SignTool = '',
    [string] $SignOuter = '',
    [string] $DesktopDir = '',
    [string] $PiBundle = '',
    [string] $Bun = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
if (-not $PayloadDir) { $PayloadDir = Join-Path $root 'dist/Axo-Windows' }
if (-not $OutputDir) { $OutputDir = Join-Path $PSScriptRoot 'dist' }
if (-not (Test-Path -LiteralPath $PayloadDir)) { throw "Payload directory not found: $PayloadDir" }
$payload = (Resolve-Path -LiteralPath $PayloadDir).Path
if (-not $Version) {
    $config = Get-Content -LiteralPath (Join-Path $root 'config.json') -Raw | ConvertFrom-Json
    $Version = [string] $config.version
}
if ($Version -notmatch '^\d+\.\d+$') { throw 'Version must be major.minor, matching config.json.' }
if ($ArtifactTarget -notmatch '^x86_64-pc-windows-(gnu|msvc)$') { throw 'ArtifactTarget must be x86_64-pc-windows-gnu or x86_64-pc-windows-msvc.' }
$appVersion = "$Version.0"
$versionInfo = "$Version.0.0"
if (-not $Commit) {
    $git = (Get-Command git -ErrorAction Stop).Source
    $Commit = (& $git -C $root rev-parse HEAD).Trim()
}
if ($Commit -notmatch '^[a-f0-9]{40}$') { throw 'Commit must be a full 40-character lowercase git SHA.' }
$sha12 = $Commit.Substring(0, 12)
$configPath = Join-Path $root 'config.json'
$config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
$axodBuild = [string] $config.builds.axod

$manifestPath = Join-Path $payload 'build-manifest.json'
if (Test-Path -LiteralPath $manifestPath) {
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    if ($manifest.gitCommit -ne $Commit) {
        throw "Payload build-manifest.json was built from $($manifest.gitCommit), not $Commit."
    }
}

$axod = Join-Path $payload 'axod.exe'
if (-not (Test-Path -LiteralPath $axod -PathType Leaf)) { throw "Missing payload executable: $axod" }
$stream = [IO.File]::OpenRead($axod)
try {
    $header = New-Object byte[] 2
    if ($stream.Read($header, 0, 2) -ne 2 -or $header[0] -ne 0x4d -or $header[1] -ne 0x5a) {
        throw "Payload is not a Windows PE executable: $axod"
    }
} finally { $stream.Dispose() }
$readme = Join-Path $payload 'README.md'
if (-not (Test-Path -LiteralPath $readme -PathType Leaf)) { throw "Missing payload README: $readme" }
$licenses = Join-Path $payload 'licenses'
if (-not (Test-Path -LiteralPath $licenses -PathType Container)) { throw "Missing payload licenses: $licenses" }
if (@(Get-ChildItem -LiteralPath $licenses -File -Recurse).Count -eq 0) { throw "Payload licenses directory is empty: $licenses" }

if (-not $InnoCompiler) {
    $candidates = @()
    $command = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    if ($command) { $candidates += $command.Source }
    if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Programs/Inno Setup 6/ISCC.exe') }
    if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6/ISCC.exe') }
    if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'Inno Setup 6/ISCC.exe') }
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) { $InnoCompiler = $candidate; break }
    }
}
if (-not $InnoCompiler -or -not (Test-Path -LiteralPath $InnoCompiler)) {
    throw 'Install Inno Setup 6.3 or newer, or pass -InnoCompiler with the path to ISCC.exe.'
}

$staging = Join-Path $PSScriptRoot '.payload'
$innerDir = Join-Path $PSScriptRoot '.inner'
foreach ($path in @($staging, $innerDir)) {
    if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force }
}
New-Item -ItemType Directory -Path $staging -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $staging 'licenses') -Force | Out-Null
Copy-Item -LiteralPath $axod -Destination (Join-Path $staging 'axod.exe')
Copy-Item -LiteralPath $readme -Destination (Join-Path $staging 'README.md')
Copy-Item -Path (Join-Path $licenses '*') -Destination (Join-Path $staging 'licenses') -Recurse -Force

if ($DesktopDir) {
    if (-not (Test-Path -LiteralPath $DesktopDir -PathType Container)) { throw "Desktop build directory not found: $DesktopDir" }
    Copy-Item -Path (Join-Path $DesktopDir '*') -Destination $staging -Recurse -Force
} elseif (Test-Path -LiteralPath (Join-Path $payload 'Axo.exe')) {
    Copy-Item -Path (Join-Path $payload '*') -Destination $staging -Recurse -Force
} else {
    $desktopProject = Join-Path $root 'windows/Axo/Axo.csproj'
    if (-not (Test-Path -LiteralPath $desktopProject)) { throw 'Missing windows/Axo/Axo.csproj; pass -DesktopDir with a published desktop build.' }
    $dotnet = (Get-Command dotnet -ErrorAction SilentlyContinue).Source
    if (-not $dotnet) { $dotnet = Join-Path $env:ProgramFiles 'dotnet\dotnet.exe' }
    if (-not (Test-Path -LiteralPath $dotnet)) { throw 'Install the .NET 10 SDK to build the Windows desktop app, or pass -DesktopDir.' }
    & $dotnet publish $desktopProject -c Release -r win-x64 --self-contained true -o $staging --nologo '-p:SatelliteResourceLanguages=en'
    if ($LASTEXITCODE -ne 0) { throw 'The Windows desktop app publish failed.' }
}
if (-not (Test-Path -LiteralPath (Join-Path $staging 'Axo.exe') -PathType Leaf)) { throw 'The installer payload is missing Axo.exe.' }

$piDestination = Join-Path $staging 'AxoPi'
if ($PiBundle) {
    if (-not (Test-Path -LiteralPath $PiBundle -PathType Container)) { throw "Pi bundle directory not found: $PiBundle" }
    Copy-Item -LiteralPath $PiBundle -Destination $piDestination -Recurse -Force
} elseif ($Bun) {
    & (Join-Path $root 'windows/tools/stage-pi.ps1') -Bun $Bun -Destination $piDestination
} elseif (Test-Path -LiteralPath (Join-Path $payload 'AxoPi')) {
    Copy-Item -LiteralPath (Join-Path $payload 'AxoPi') -Destination $piDestination -Recurse -Force
} else {
    $bunPath = ''
    $command = Get-Command bun.exe -ErrorAction SilentlyContinue
    if ($command) { $bunPath = $command.Source }
    if (-not $bunPath -and $env:USERPROFILE) {
        $candidate = Join-Path $env:USERPROFILE '.bun\bin\bun.exe'
        if (Test-Path -LiteralPath $candidate) { $bunPath = $candidate }
    }
    if (-not $bunPath) { throw 'Pass -Bun with Bun 1.4.5 for Windows, or -PiBundle with a staged AxoPi directory.' }
    & (Join-Path $root 'windows/tools/stage-pi.ps1') -Bun $bunPath -Destination $piDestination
}
$piBun = Join-Path $piDestination 'bun.exe'
$piCli = Join-Path $piDestination 'node_modules/@earendil-works/pi-coding-agent/dist/cli.js'
if (-not (Test-Path -LiteralPath $piBun -PathType Leaf) -or -not (Test-Path -LiteralPath $piCli -PathType Leaf)) {
    throw 'The installer payload is missing the bundled AxoPi runtime.'
}

$issccArgs = @(
    '/Q',
    "/DAxoVersion=$Version",
    "/DAxoAppVersion=$appVersion",
    "/DAxoVersionInfo=$versionInfo",
    "/DAxoCommit=$Commit",
    "/DAxoCommit12=$sha12",
    "/DAxoAxodBuild=$axodBuild"
)
if ($SignTool) {
    $issccArgs += "/Saxo=$SignTool"
    $issccArgs += '/DAxoSign=1'
}
$issccArgs += (Join-Path $PSScriptRoot 'AxoHost.iss')
& $InnoCompiler @issccArgs
if ($LASTEXITCODE -ne 0) { throw 'Inno Setup compilation failed.' }
$innerExe = Join-Path $innerDir 'AxoHost-Setup.exe'
if (-not (Test-Path -LiteralPath $innerExe)) { throw "Inno Setup did not produce $innerExe" }

$cargo = (Get-Command cargo -ErrorAction SilentlyContinue).Source
if (-not $cargo) { $cargo = Join-Path $HOME '.cargo\bin\cargo.exe' }
if (-not (Test-Path -LiteralPath $cargo)) { throw 'Install Rust/Cargo to build the setup launcher.' }
if (-not $Target) {
    if ($env:OS -eq 'Windows_NT') { $Target = '' } else { $Target = 'x86_64-pc-windows-gnu' }
}
$cargoArgs = @('build', '--release', '--manifest-path', (Join-Path $PSScriptRoot 'launcher/Cargo.toml'))
if ($Target) { $cargoArgs += @('--target', $Target) }
& $cargo @cargoArgs
if ($LASTEXITCODE -ne 0) { throw 'Setup launcher build failed.' }
if ($Target) {
    $launcherExe = Join-Path $PSScriptRoot "launcher/target/$Target/release/axo-setup-launcher.exe"
} else {
    $launcherExe = Join-Path $PSScriptRoot 'launcher/target/release/axo-setup-launcher.exe'
}
if (-not (Test-Path -LiteralPath $launcherExe)) { throw "Cargo did not produce $launcherExe" }

New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
$final = Join-Path $OutputDir "axo-setup-$Version-$sha12-$ArtifactTarget.exe"
$launcherBytes = [IO.File]::ReadAllBytes($launcherExe)
$innerBytes = [IO.File]::ReadAllBytes($innerExe)
$out = [IO.File]::Open($final, [IO.FileMode]::Create)
try {
    $out.Write($launcherBytes, 0, $launcherBytes.Length)
    $out.Write($innerBytes, 0, $innerBytes.Length)
    $lengthBytes = [BitConverter]::GetBytes([uint64] $innerBytes.Length)
    $out.Write($lengthBytes, 0, $lengthBytes.Length)
    $magic = [Text.Encoding]::ASCII.GetBytes('AXOSETU1')
    $out.Write($magic, 0, $magic.Length)
} finally { $out.Dispose() }
if ($SignOuter) {
    $quotedFinal = '"' + ($final -replace '"', '\"') + '"'
    $signCommand = $SignOuter.Replace('$f', $quotedFinal)
    & cmd.exe /d /s /c $signCommand
    if ($LASTEXITCODE -ne 0) { throw 'Signing the public installer failed.' }
}
$hash = (Get-FileHash -LiteralPath $final -Algorithm SHA256).Hash.ToLowerInvariant()
$size = (Get-Item -LiteralPath $final).Length
Write-Host "Built $final ($size bytes, sha256 $hash)"
