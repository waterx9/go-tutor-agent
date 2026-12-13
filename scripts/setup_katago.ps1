# One-click KataGo Dual-Model Setup Script for Windows (OpenCL GPU)
# Downloads official KataGo OpenCL binary + b18c384nbt + humanv0 weights into data/engine/

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$EngineDir = Join-Path $RepoRoot "data\engine"
New-Item -ItemType Directory -Path $EngineDir -Force | Out-Null

Write-Host "========================================================" -ForegroundColor Cyan
Write-Host "  Go Tutor Agent - KataGo Dual-Model Setup (Windows)" -ForegroundColor Cyan
Write-Host "  Target directory: $EngineDir" -ForegroundColor Cyan
Write-Host "========================================================" -ForegroundColor Cyan

# 1. Download KataGo OpenCL Windows x64 binary
$KataGoZipUrl = "https://github.com/lightvector/KataGo/releases/download/v1.16.0/katago-v1.16.0-opencl-windows-x64.zip"
$ZipPath = Join-Path $EngineDir "katago_opencl.zip"
$ExePath = Join-Path $EngineDir "katago.exe"

if (-not (Test-Path $ExePath)) {
    Write-Host "[1/3] Downloading KataGo OpenCL Windows x64..." -ForegroundColor Yellow
    Invoke-WebRequest -Uri $KataGoZipUrl -OutFile $ZipPath -UseBasicParsing
    Expand-Archive -Path $ZipPath -DestinationPath $EngineDir -Force
    Remove-Item $ZipPath -Force -ErrorAction SilentlyContinue
    Write-Host "      Done: katago.exe ready." -ForegroundColor Green
} else {
    Write-Host "[1/3] katago.exe already exists, skipping." -ForegroundColor Green
}

# 2. Download b18c384nbt main strength model (~93 MB)
$MainModelUrl = "https://media.katagotraining.org/uploaded/networks/models/kata1/kata1-b18c384nbt-s9996604416-d4316597426.bin.gz"
$MainModelPath = Join-Path $EngineDir "b18c384nbt.bin.gz"

if (-not (Test-Path $MainModelPath)) {
    Write-Host "[2/3] Downloading b18c384nbt.bin.gz (~93 MB)..." -ForegroundColor Yellow
    Invoke-WebRequest -Uri $MainModelUrl -OutFile $MainModelPath -UseBasicParsing
    Write-Host "      Done: b18c384nbt.bin.gz ready." -ForegroundColor Green
} else {
    Write-Host "[2/3] b18c384nbt.bin.gz already exists, skipping." -ForegroundColor Green
}

# 3. Download b18c384nbt-humanv0 HumanSL model (~94 MB)
$HumanModelUrl = "https://github.com/lightvector/KataGo/releases/download/v1.15.0/b18c384nbt-humanv0.bin.gz"
$HumanModelPath = Join-Path $EngineDir "b18c384nbt-humanv0.bin.gz"

if (-not (Test-Path $HumanModelPath)) {
    Write-Host "[3/3] Downloading b18c384nbt-humanv0.bin.gz (~94 MB)..." -ForegroundColor Yellow
    Invoke-WebRequest -Uri $HumanModelUrl -OutFile $HumanModelPath -UseBasicParsing
    Write-Host "      Done: b18c384nbt-humanv0.bin.gz ready." -ForegroundColor Green
} else {
    Write-Host "[3/3] b18c384nbt-humanv0.bin.gz already exists, skipping." -ForegroundColor Green
}

Write-Host ""
Write-Host "All KataGo files are ready! Double-click start.bat to launch Go Tutor Agent." -ForegroundColor Green
Write-Host "Note: On first GPU launch, KataGo will auto-tune OpenCL for 1-2 minutes." -ForegroundColor Gray
