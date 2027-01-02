param(
    [switch]$Test,
    [switch]$ForkCodex,
    [switch]$Installer,
    [string]$InnoCompiler = ''
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
Push-Location $repo
try {
    $cargo = (Get-Command cargo -ErrorAction SilentlyContinue).Source
    if (-not $cargo) { $cargo = Join-Path $HOME '.cargo\bin\cargo.exe' }
    if (-not (Test-Path -LiteralPath $cargo)) { throw 'Install Rust/Cargo.' }
    $node = (Get-Command node -ErrorAction SilentlyContinue).Source
    if (-not $node) { throw 'Install Node.js.' }
    $git = (Get-Command git -ErrorAction Stop).Source
    $env:CARGO_NET_GIT_FETCH_WITH_CLI = 'true'
    # Cua has paths beyond MAX_PATH. Cargo must use Git CLI and Git must accept long paths.
    if ((& $git config --get core.longpaths) -ne 'true') {
        throw 'Enable Git long paths first: git config --global core.longpaths true'
    }
    & $node tools/rust/prepare.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Preparing third-party Rust dependencies failed.' }
    # Failed builds must not retain a previous manifest beside newly built bytes.
    # This is generated candidate output, never an installed release or user state.
    $outDir = Join-Path $repo 'dist/Axo-Windows'
    $manifestPath = Join-Path $outDir 'build-manifest.json'
    if (Test-Path -LiteralPath $manifestPath) { Remove-Item -LiteralPath $manifestPath }
    & $cargo build --release -p axod --bin axod -p axo-cli --bin axo
    if ($LASTEXITCODE -ne 0) { throw 'The Rust axod/axo build failed.' }
    if ($Test) {
        & $cargo build --release -p axo-agent --bin fake_codex
        if ($LASTEXITCODE -ne 0) { throw 'Building fake_codex failed.' }
        & $cargo test -p atxf -p axo-protocol -p axo-agent -p axo-store -p axo-ipc -p axo-relay -p axo-server -p axo-computer -p axo-seal -p axo-questions -p axo-computer-use -p axo-cli
        if ($LASTEXITCODE -ne 0) { throw 'The Rust tests failed.' }
    }
    $buildConfig = Get-Content -LiteralPath 'config.json' -Raw | ConvertFrom-Json
    $revision = & $git rev-parse HEAD
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
    Copy-Item -LiteralPath 'target\release\axod.exe' -Destination (Join-Path $outDir 'axod.exe') -Force
    Copy-Item -LiteralPath 'target\release\axo.exe' -Destination (Join-Path $outDir 'axo.exe') -Force
    if ($ForkCodex) {
        & $cargo build --release -p atxf --bin atxf
        if ($LASTEXITCODE) { throw 'The ATXF converter build failed.' }
        Copy-Item -LiteralPath 'target\release\atxf.exe' -Destination (Join-Path $outDir 'atxf-0.2.0.exe') -Force
    }
    New-Item -ItemType Directory -Path (Join-Path $outDir 'licenses') -Force | Out-Null
    if ($ForkCodex) {
        Copy-Item -LiteralPath 'crates/atxf/LICENSE' -Destination (Join-Path $outDir 'licenses/ATXF-LICENSE.txt') -Force
    }
    Copy-Item -LiteralPath 'third_party/cua/LICENSE.md' -Destination (Join-Path $outDir 'licenses/Cua-LICENSE.md') -Force
    Copy-Item -LiteralPath 'third_party/cua/THIRD_PARTY_NOTICES.md' -Destination (Join-Path $outDir 'licenses/Cua-THIRD_PARTY_NOTICES.md') -Force
    Copy-Item -LiteralPath 'windows/README.md' -Destination (Join-Path $outDir 'README.md') -Force
    $packageRoot = (Resolve-Path $outDir).Path
    $packageFiles = @(Get-ChildItem -LiteralPath $packageRoot -File -Recurse | Where-Object { $_.Name -ne 'build-manifest.json' } | Sort-Object FullName | ForEach-Object {
        [ordered]@{ path = [IO.Path]::GetRelativePath($packageRoot, $_.FullName).Replace('\','/'); bytes = $_.Length; sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant() }
    })
    $manifest = [ordered]@{
        version = "$($buildConfig.version).0"
        axodBuild = $buildConfig.builds.axod
        gitCommit = "$revision"
        signature = 'NotSigned'
        tests = $(if ($Test) { 'Windows Rust checks passed' } else { 'Not run by this build' })
        files = $packageFiles
    }
    $manifest | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $manifestPath -Encoding utf8
    Write-Host "Built $(Join-Path $outDir 'axod.exe') and $(Join-Path $outDir 'axo.exe')"
    if ($Installer) {
        $installerArgs = @{
            PayloadDir = $outDir
            Version = [string]$buildConfig.version
            Commit = "$revision"
        }
        if ($InnoCompiler) { $installerArgs.InnoCompiler = $InnoCompiler }
        & (Join-Path $PSScriptRoot 'installer/build.ps1') @installerArgs
        if (-not $?) { throw 'The Windows installer build failed.' }
    }
}
finally { Pop-Location }
