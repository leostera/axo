param(
    [switch]$Test,
    [switch]$Headless,
    [switch]$ForkCodex,
    [switch]$Run
)
$ErrorActionPreference = 'Stop'
if ($Headless -and -not $Test) { throw '-Headless requires -Test; it selects the non-desktop integration lane.' }
if ($Headless -and $Run) { throw '-Headless cannot be combined with -Run.' }
$repo = Split-Path $PSScriptRoot -Parent
Push-Location $repo
try {
    $cargo = (Get-Command cargo -ErrorAction SilentlyContinue).Source
    if (-not $cargo) { $cargo = Join-Path $HOME '.cargo\bin\cargo.exe' }
    if (-not (Test-Path -LiteralPath $cargo)) { throw 'Install Rust/Cargo.' }
    $node = (Get-Command node -ErrorAction SilentlyContinue).Source
    if (-not $node) { throw 'Install Node.js.' }
    $dotnet = (Get-Command dotnet -ErrorAction SilentlyContinue).Source
    if (-not $dotnet) { $dotnet = Join-Path $env:ProgramFiles 'dotnet\dotnet.exe' }
    if (-not (Test-Path -LiteralPath $dotnet)) { throw 'Install the .NET 10 SDK.' }
    $git = (Get-Command git -ErrorAction Stop).Source
    $env:CARGO_NET_GIT_FETCH_WITH_CLI = 'true'
    $env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
    # Cua has paths beyond MAX_PATH. Cargo must use Git CLI and Git must accept long paths.
    if ((& $git config --get core.longpaths) -ne 'true') {
        throw 'Enable Git long paths first: git config --global core.longpaths true'
    }
    & $node tools/rust/prepare.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Preparing third-party Rust dependencies failed.' }
    # Failed builds must not retain a previous manifest beside newly published bytes.
    # This is generated candidate output, never an installed release or user state.
    $manifestPath = Join-Path $repo 'dist/Axo-Windows/build-manifest.json'
    if (Test-Path -LiteralPath $manifestPath) { Remove-Item -LiteralPath $manifestPath }
    & $cargo build --release -p axod --bin axod
    if ($LASTEXITCODE -ne 0) { throw 'The Rust axod build failed.' }
    if ($Test) {
        & $cargo build --release -p axo-agent --bin fake_codex
        if ($LASTEXITCODE -ne 0) { throw 'Building fake_codex failed.' }
        & $cargo test -p axo-protocol -p axo-agent -p axo-store -p axo-ipc -p axo-relay -p axo-server -p axo-computer -p axo-seal -p axo-questions -p axo-computer-use
        if ($LASTEXITCODE -ne 0) { throw 'The Rust tests failed.' }
    }
    $buildConfig=Get-Content -LiteralPath 'config.json' -Raw|ConvertFrom-Json
    $revision=& $git rev-parse HEAD
    & $dotnet publish windows/Axo/Axo.csproj -c Release --self-contained false -o dist/Axo-Windows --nologo "-p:Version=$($buildConfig.version).0" "-p:FileVersion=$($buildConfig.version).0.$($buildConfig.builds.axod)" "-p:InformationalVersion=$($buildConfig.version).0-windows.$($buildConfig.builds.axod)+$revision" '-p:IncludeSourceRevisionInInformationalVersion=false'
    if ($LASTEXITCODE -ne 0) { throw 'The desktop client build failed.' }
    Copy-Item -LiteralPath 'target\release\axod.exe' -Destination 'dist\Axo-Windows\axod.exe' -Force
    if ($ForkCodex) {
        $converter = Join-Path $repo 'dist\atxf-0.2.0'
        & $cargo install atxf --version '=0.2.0' --locked --root $converter --registry crates-io
        if ($LASTEXITCODE) { throw 'Could not install the pinned ATXF converter.' }
        Copy-Item -LiteralPath (Join-Path $converter 'bin\atxf.exe') -Destination 'dist\Axo-Windows\atxf-0.2.0.exe'
    }
    New-Item -ItemType Directory -Path 'dist/Axo-Windows/licenses' -Force | Out-Null
    if ($ForkCodex) {
        Copy-Item -LiteralPath 'third_party/atxf/LICENSE-0.2.0' -Destination 'dist/Axo-Windows/licenses/ATXF-LICENSE.txt' -Force
    }
    Copy-Item -LiteralPath 'third_party/cua/LICENSE.md' -Destination 'dist/Axo-Windows/licenses/Cua-LICENSE.md' -Force
    Copy-Item -LiteralPath 'third_party/cua/THIRD_PARTY_NOTICES.md' -Destination 'dist/Axo-Windows/licenses/Cua-THIRD_PARTY_NOTICES.md' -Force
    Copy-Item -LiteralPath 'windows/README.md' -Destination 'dist/Axo-Windows/README.md' -Force
    if ($Test) {
        $testArguments = @('target\release\axod.exe', 'target\release\fake_codex.exe')
        if ($Headless) { $testArguments += '--headless' }
        & $dotnet run --project windows/Tests/Tests.csproj -c Release -- @testArguments
        if ($LASTEXITCODE -ne 0) { throw 'Windows integration tests failed.' }
    }
    $packageRoot = (Resolve-Path 'dist/Axo-Windows').Path
    $packageFiles = @(Get-ChildItem -LiteralPath $packageRoot -File -Recurse | Where-Object { $_.Name -ne 'build-manifest.json' } | Sort-Object FullName | ForEach-Object {
        [ordered]@{ path = [IO.Path]::GetRelativePath($packageRoot, $_.FullName).Replace('\','/'); bytes = $_.Length; sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant() }
    })
    $manifest = [ordered]@{ version = "$($buildConfig.version).0"; axodBuild = $buildConfig.builds.axod; gitCommit = "$revision"; signature = 'NotSigned'; tests = $(if ($Test -and $Headless) { 'Windows Rust and headless integration checks passed; desktop/computer-use checks not run' } elseif ($Test) { 'Windows Rust and integration checks passed' } else { 'Not run by this build' }); files = $packageFiles }
    $manifest | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $packageRoot 'build-manifest.json') -Encoding utf8
    Write-Host "Built $(Join-Path $repo 'dist\Axo-Windows\Axo.exe')"
    if ($Run) { Start-Process -FilePath (Join-Path $repo 'dist\Axo-Windows\Axo.exe') }
}
finally { Pop-Location }
