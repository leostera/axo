param(
    [Parameter(Mandatory = $true)][string]$Target,
    [switch]$Test
)
$ErrorActionPreference = 'Stop'
$root = (git rev-parse --show-toplevel).Trim()
Set-Location $root
if ($Target -ne 'x86_64-pc-windows-msvc') { throw "unsupported Windows target: $Target" }
if ($Test) { ./windows/build.ps1 -Test } else { ./windows/build.ps1 }
$out = Join-Path $root 'target/release-ci/archives'
New-Item -ItemType Directory -Force -Path $out | Out-Null
$zip = Join-Path $out "axo-$Target.zip"
if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
Compress-Archive -Path 'dist/Axo-Windows/*' -DestinationPath $zip -Force
Write-Host "Packaged $Target into $out"
