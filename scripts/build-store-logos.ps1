<#
.SYNOPSIS
  Generates the Microsoft Store artwork from src-tauri/icons/icon.png:
    - packaging/box art 1:1:        1080x1080, 2160x2160
    - poster artwork 9:16 (Xbox):   720x1080, 1440x2160
  Output: store-assets/MkCommander_<Kind>_<W>x<H>.png

.DESCRIPTION
  The square artwork centers the app icon (72% of the canvas) on the app's
  dark frame color; the poster centers it at 80% of the canvas width.
  If the source icon edge is opaque, its sampled corner color is used as
  the background so artwork and icon blend seamlessly.
#>
$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$sourcePath = Join-Path $root "src-tauri\icons\icon.png"
if (-not (Test-Path -LiteralPath $sourcePath)) { throw "Source icon not found: $sourcePath" }

$outDir = Join-Path $root "store-assets"
New-Item -ItemType Directory -Path $outDir -Force | Out-Null

Add-Type -AssemblyName System.Drawing
$source = [System.Drawing.Image]::FromFile($sourcePath)

# Background: sampled icon edge color when opaque, else the app frame color.
$corner = $source.GetPixel(2, 2)
if ($corner.A -gt 16) {
    $background = $corner
} else {
    $background = [System.Drawing.Color]::FromArgb(255, 35, 40, 46)
}

function New-Artwork([string]$Name, [int]$Width, [int]$Height, [double]$IconFraction) {
    $canvas = New-Object System.Drawing.Bitmap $Width, $Height
    $graphics = [System.Drawing.Graphics]::FromImage($canvas)
    $graphics.Clear($background)
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality

    $iconSize = [int][Math]::Min($Width, $Height) * 1.0
    if ($Width -lt $Height) { $iconSize = $Width * $IconFraction } else { $iconSize = $Width * $IconFraction }
    $iconSize = [int]$iconSize
    $x = [int](($Width - $iconSize) / 2)
    $y = [int](($Height - $iconSize) / 2)
    $graphics.DrawImage($source, $x, $y, $iconSize, $iconSize)

    $path = Join-Path $outDir $Name
    $canvas.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $graphics.Dispose(); $canvas.Dispose()
    Write-Host "Created: $path (${Width}x${Height})"
}

New-Artwork "MkCommander_BoxArt_1080x1080.png" 1080 1080 0.72
New-Artwork "MkCommander_BoxArt_2160x2160.png" 2160 2160 0.72
New-Artwork "MkCommander_Poster_720x1080.png" 720 1080 0.80
New-Artwork "MkCommander_Poster_1440x2160.png" 1440 2160 0.80

$source.Dispose()
