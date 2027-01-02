param(
    [string] $PayloadDir = '',
    [string] $Version = '',
    [string] $Commit = '',
    [string] $OutputDir = '',
    [string] $InnoCompiler = '',
    [string] $Target = '',
    [string] $ArtifactTarget = 'x86_64-pc-windows-gnu',
    [string] $SignTool = '',
    [string] $SignOuter = ''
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
