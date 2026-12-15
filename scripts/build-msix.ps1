<#
.SYNOPSIS
  Builds a Store-compatible MSIX package (and .msixupload) from the Tauri
  release EXE. Prerequisites: Windows SDK (makeappx.exe) and a release
  build (`npm run build`) so src-tauri/target/release/mkcommander.exe exists.

.DESCRIPTION
  Stages the EXE, store logo assets and an AppxManifest.xml generated from
  the version in src-tauri/tauri.conf.json, then packs with makeappx.exe.
  Output: src-tauri/target/release/bundle/msix/MkCommander_<X.Y.Z.0>_x64.msix
  plus the same file zipped as .msixupload (the Store upload container).

  The default identity is the reservation from Microsoft Partner Center
  (Identity Name ConanCobra.MkCommander, Publisher
  CN=A4CCD9A1-BC58-4C2D-960C-DD76DDB8D1C9, Package Family Name
  ConanCobra.MkCommander_y4g9nsne36t6g); the Store re-signs the package,
  so no production certificate is needed here.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-msix.ps1
#>
# Default identity values are the ones reserved in Microsoft Partner
# Center for this app (Package Family Name:
# ConanCobra.MkCommander_y4g9nsne36t6g). Keep them in sync with Partner
# Center if the reservation ever changes.
param(
    [string]$Publisher = "CN=A4CCD9A1-BC58-4C2D-960C-DD76DDB8D1C9",
    [string]$PublisherDisplayName = "ConanCobra",
    [string]$IdentityName = "ConanCobra.MkCommander"
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $root "src-tauri\target\release\mkcommander.exe"
if (-not (Test-Path -LiteralPath $exe)) {
    throw "Release EXE not found at $exe - run 'npm run build' first."
}

$conf = Get-Content -Raw (Join-Path $root "src-tauri\tauri.conf.json") | ConvertFrom-Json
$stored = [string]$conf.version
$parts = $stored -split "\."
if ($parts.Count -ne 3) { throw "Unexpected version format in tauri.conf.json: $stored" }
$manifestVersion = "$stored.0"
$packageBase = "MkCommander_$manifestVersion`_x64"

$iconsDir = Join-Path $root "src-tauri\icons"
$outDir = Join-Path $root "src-tauri\target\release\bundle\msix"
$staging = Join-Path $outDir "staging"
$assets = Join-Path $staging "Assets"
if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
New-Item -ItemType Directory -Path $assets -Force | Out-Null

Copy-Item -LiteralPath $exe -Destination (Join-Path $staging "mkcommander.exe") -Force

# Language files travel inside the package next to the EXE. The Store
# install directory layout makes the working directory unreliable for
# finding locales/, and the backend searches <exe dir>\locales first
# (in addition to the en/de copies embedded in the binary itself).
$localesSrc = Join-Path $root "src\locales"
if (-not (Test-Path -LiteralPath (Join-Path $localesSrc "en.json"))) {
    throw "English locale missing at $localesSrc\en.json - cannot build the MSIX package without it."
}
$localesDest = Join-Path $staging "locales"
New-Item -ItemType Directory -Path $localesDest -Force | Out-Null
Copy-Item -Path (Join-Path $localesSrc "*.json") -Destination $localesDest -Force
foreach ($name in @("StoreLogo.png", "Square44x44Logo.png", "Square71x71Logo.png", "Square150x150Logo.png", "Square310x310Logo.png")) {
    $source = Join-Path $iconsDir $name
    if (-not (Test-Path -LiteralPath $source)) { throw "Icon missing: $source" }
    Copy-Item -LiteralPath $source -Destination (Join-Path $assets $name) -Force
}

# Wide310x150Logo is not part of the Tauri-generated icons: compose it from
# the square logo centered on a transparent 310x150 canvas.
Add-Type -AssemblyName System.Drawing
$widePath = Join-Path $assets "Wide310x150Logo.png"
$square = [System.Drawing.Image]::FromFile((Join-Path $iconsDir "Square310x310Logo.png"))
$canvas = New-Object System.Drawing.Bitmap 310, 150
$graphics = [System.Drawing.Graphics]::FromImage($canvas)
$graphics.Clear([System.Drawing.Color]::Transparent)
$graphics.DrawImage($square, 80, 0, 150, 150)
$canvas.Save($widePath, [System.Drawing.Imaging.ImageFormat]::Png)
$graphics.Dispose(); $canvas.Dispose(); $square.Dispose()

$manifest = @"
<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
         xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
         xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
         IgnorableNamespaces="uap rescap">
  <Identity Name="$IdentityName" Publisher="$Publisher" Version="$manifestVersion" ProcessorArchitecture="x64" />
  <Properties>
    <DisplayName>MkCommander</DisplayName>
    <PublisherDisplayName>$PublisherDisplayName</PublisherDisplayName>
    <Logo>Assets\StoreLogo.png</Logo>
  </Properties>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.17763.0" MaxVersionTested="10.0.26100.0" />
  </Dependencies>
  <Resources>
    <Resource Language="en-us" />
  </Resources>
  <Applications>
    <Application Id="MkCommander" Executable="mkcommander.exe" EntryPoint="Windows.FullTrustApplication">
      <uap:VisualElements DisplayName="MkCommander" Description="MkCommander dual-pane file manager" BackgroundColor="transparent" Square150x150Logo="Assets\Square150x150Logo.png" Square44x44Logo="Assets\Square44x44Logo.png">
        <uap:DefaultTile Wide310x150Logo="Assets\Wide310x150Logo.png" Square71x71Logo="Assets\Square71x71Logo.png" Square310x310Logo="Assets\Square310x310Logo.png" />
      </uap:VisualElements>
    </Application>
  </Applications>
  <Capabilities>
    <rescap:Capability Name="runFullTrust" />
    <Capability Name="internetClient" />
  </Capabilities>
</Package>
"@
Set-Content -LiteralPath (Join-Path $staging "AppxManifest.xml") -Value $manifest -Encoding UTF8

$makeAppx = Get-ChildItem "C:\Program Files (x86)\Windows Kits\10\bin\*\x64\makeappx.exe" |
    Sort-Object FullName -Descending |
    Select-Object -First 1 -ExpandProperty FullName
if (-not $makeAppx) { throw "makeappx.exe not found - install the Windows SDK." }

$msixPath = Join-Path $outDir "$packageBase.msix"
& $makeAppx pack /d $staging /p $msixPath /o
if ($LASTEXITCODE -ne 0) { throw "makeappx failed with exit code $LASTEXITCODE." }

$uploadPath = Join-Path $outDir "$packageBase.msixupload"
# Compress-Archive only accepts .zip destinations; .msixupload is a zip
# container, so pack to a .zip first and rename it.
$zipTemp = "$uploadPath.zip"
Compress-Archive -LiteralPath $msixPath -DestinationPath $zipTemp -Force
Move-Item -LiteralPath $zipTemp -Destination $uploadPath -Force

Write-Host "MSIX created:       $msixPath"
Write-Host "MSIXUPLOAD created: $uploadPath"
