param(
    [Parameter(Mandatory = $true)][string]$Target,
    [switch]$Test
)
$ErrorActionPreference = 'Stop'
$root = (git rev-parse --show-toplevel).Trim()
Set-Location $root
if ($Target -ne 'x86_64-pc-windows-msvc') { throw "unsupported Windows target: $Target" }
$cargo = (Get-Command cargo -ErrorAction SilentlyContinue).Source
if (-not $cargo) { $cargo = Join-Path $HOME '.cargo\bin\cargo.exe' }
if (-not (Test-Path -LiteralPath $cargo)) { throw 'Install Rust/Cargo.' }
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'Install Node.js.' }
$git = (Get-Command git -ErrorAction Stop).Source
$env:CARGO_NET_GIT_FETCH_WITH_CLI = 'true'
if ((& $git config --get core.longpaths) -ne 'true') {
    throw 'Enable Git long paths first: git config --global core.longpaths true'
}
& $node tools/rust/prepare.mjs
if ($LASTEXITCODE -ne 0) { throw 'Preparing third-party Rust dependencies failed.' }

# windows/build.ps1 still asks Cargo for axo-cli, which links Unix PTY/attach
# code and is documented as not yet portable on Windows. Build the portable
# axod.exe host runtime only (the artifact published by tools/release/publish_host.sh).
$outDir = Join-Path $root 'dist/Axo-Windows'
$manifestPath = Join-Path $outDir 'build-manifest.json'
if (Test-Path -LiteralPath $manifestPath) { Remove-Item -LiteralPath $manifestPath }
& $cargo build --release -p axod --bin axod
if ($LASTEXITCODE -ne 0) { throw 'The Rust axod build failed.' }

$buildConfig = Get-Content -LiteralPath 'config.json' -Raw | ConvertFrom-Json
$revision = (& $git rev-parse HEAD).Trim()
New-Item -ItemType Directory -Path $outDir -Force | Out-Null
Copy-Item -LiteralPath 'target\release\axod.exe' -Destination (Join-Path $outDir 'axod.exe') -Force
New-Item -ItemType Directory -Path (Join-Path $outDir 'licenses') -Force | Out-Null
Copy-Item -LiteralPath 'third_party/cua/LICENSE.md' -Destination (Join-Path $outDir 'licenses/Cua-LICENSE.md') -Force
Copy-Item -LiteralPath 'third_party/cua/THIRD_PARTY_NOTICES.md' -Destination (Join-Path $outDir 'licenses/Cua-THIRD_PARTY_NOTICES.md') -Force
Copy-Item -LiteralPath 'windows/README.md' -Destination (Join-Path $outDir 'README.md') -Force
$packageRoot = (Resolve-Path $outDir).Path
$packageFiles = @(Get-ChildItem -LiteralPath $packageRoot -File -Recurse |
    Where-Object { $_.Name -ne 'build-manifest.json' } |
    Sort-Object FullName |
    ForEach-Object {
        [ordered]@{
            path = [IO.Path]::GetRelativePath($packageRoot, $_.FullName).Replace('\', '/')
            bytes = $_.Length
            sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        }
    })
if ($Test) {
    # Windows-compilable crates only: axod's Unix test harness and the axo CLI do not
    # build here yet.
    & $cargo build -p axo-agent --bin fake_codex
    if ($LASTEXITCODE -ne 0) { throw 'Building fake_codex failed.' }
    & $cargo test -p atxf -p axo-protocol -p axo-agent -p axo-store -p axo-ipc -p axo-relay -p axo-server -p axo-computer -p axo-seal -p axo-questions -p axo-computer-use
    if ($LASTEXITCODE -ne 0) { throw 'The Windows Rust tests failed.' }
}
$manifest = [ordered]@{
    version = "$($buildConfig.version).0"
    axodBuild = $buildConfig.builds.axod
    gitCommit = "$revision"
    signature = 'NotSigned'
    tests = $(if ($Test) { 'Windows Rust tests passed' } else { 'Not run by this build' })
    files = $packageFiles
}
$manifest | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $manifestPath -Encoding utf8

$out = Join-Path $root 'target/release-ci/archives'
New-Item -ItemType Directory -Force -Path $out | Out-Null
$zip = Join-Path $out "axo-$Target.zip"
if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
Compress-Archive -Path 'dist/Axo-Windows/*' -DestinationPath $zip -Force

# The installer bundles Pi with a pinned Bun, which GitHub runners do not preinstall.
$bunVersion = '1.4.5'
$bunSha256 = '815ab45ec7f549abf87e6869584b506eab088e24225683957b7e150b47d6de30'
$bunRoot = Join-Path $root "target/release-ci/bun-$bunVersion"
$bunExe = Join-Path $bunRoot 'bun-windows-x64/bun.exe'
if (Test-Path -LiteralPath $bunRoot) { Remove-Item -LiteralPath $bunRoot -Recurse -Force }
New-Item -ItemType Directory -Force -Path $bunRoot | Out-Null
$bunZip = Join-Path $bunRoot 'bun.zip'
Invoke-WebRequest -Uri "https://github.com/oven-sh/bun/releases/download/bun-v$bunVersion/bun-windows-x64.zip" `
    -OutFile $bunZip -MaximumRetryCount 3 -RetryIntervalSec 5
$actualSha256 = (Get-FileHash -LiteralPath $bunZip -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualSha256 -ne $bunSha256) { throw "Bun $bunVersion checksum mismatch: $actualSha256" }
Expand-Archive -LiteralPath $bunZip -DestinationPath $bunRoot -Force

# Per-user Windows host installer (Inno Setup 6.3+ preinstalled on GitHub runners).
& (Join-Path $root 'windows/installer/build.ps1') `
    -PayloadDir $outDir -Version ([string]$buildConfig.version) -Commit $revision -Bun $bunExe
if (-not $?) { throw 'The Windows installer build failed.' }
$installer = Join-Path $root "windows/installer/dist/axo-setup-$($buildConfig.version)-$($revision.Substring(0, 12))-x86_64-pc-windows-gnu.exe"
if (-not (Test-Path -LiteralPath $installer)) { throw "Windows installer not found: $installer" }
Copy-Item -LiteralPath $installer -Destination (Join-Path $out 'axo-setup-x86_64-pc-windows-gnu.exe') -Force
& (Join-Path $root 'windows/installer/smoke.ps1') -Installer $installer
if (-not $?) { throw 'The Windows installer smoke test failed.' }
Write-Host "Packaged $Target into $out"
