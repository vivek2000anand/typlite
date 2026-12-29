$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$hostTriple = (rustc -vV | Select-String "^host:").ToString().Split(":")[1].Trim()
if ($hostTriple -like "*-windows-gnu") {
    $miniDlltool = Join-Path $PSScriptRoot "tools\mini-dlltool.exe"
    if (-not (Test-Path $miniDlltool)) {
        Write-Host "Building pure-Rust mini-dlltool helper for windows-gnu..."
        rustc -O (Join-Path $PSScriptRoot "tools\mini-dlltool.rs") -o $miniDlltool
    }
    $env:RUSTFLAGS = "-C dlltool=$miniDlltool"
}

Write-Host "Building typlite (release) for $hostTriple..."
cargo build --release

$dist = Join-Path $PSScriptRoot "dist"
New-Item -ItemType Directory -Force $dist | Out-Null
Copy-Item "target\release\typlite.exe" (Join-Path $dist "typlite.exe") -Force

$wv2 = Join-Path $PSScriptRoot "target\release\WebView2Loader.dll"
if (Test-Path $wv2) {
    Copy-Item $wv2 (Join-Path $dist "WebView2Loader.dll") -Force
}

Write-Host "`nRelease package ready in: $dist"
Get-ChildItem $dist | Select-Object Name, Length
