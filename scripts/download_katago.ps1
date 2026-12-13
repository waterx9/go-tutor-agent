# PowerShell 一键下载 KataGo 主权重与 humanSL 人类策略权重
$ErrorActionPreference = "Stop"
$EngineDir = Join-Path $PSScriptRoot "..\data\engine"
New-Item -ItemType Directory -Force -Path $EngineDir | Out-Null

$MainModelUrl = "https://media.katagotraining.org/uploaded/networks/models/kata1/kata1-b18c384nbt-s9996604416-d4316597426.bin.gz"
$HumanModelUrl = "https://github.com/lightvector/KataGo/releases/download/v1.15.0/b18c384nbt-humanv0.bin.gz"
$KataGoReleasePage = "https://github.com/lightvector/KataGo/releases/latest"

$MainDest = Join-Path $EngineDir "b18c384nbt.bin.gz"
$HumanDest = Join-Path $EngineDir "b18c384nbt-humanv0.bin.gz"

if (-not (Test-Path $MainDest)) {
    Write-Host "[1/2] 正在下载客观主模型 b18c384nbt (~140MB)..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri $MainModelUrl -OutFile $MainDest
} else {
    Write-Host "[1/2] 主模型已存在: $MainDest" -ForegroundColor Green
}

if (-not (Test-Path $HumanDest)) {
    Write-Host "[2/2] 正在下载人类策略模型 b18c384nbt-humanv0 (~140MB)..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri $HumanModelUrl -OutFile $HumanDest
} else {
    Write-Host "[2/2] 人类策略模型已存在: $HumanDest" -ForegroundColor Green
}

Write-Host "`n权重准备完毕！" -ForegroundColor Green
Write-Host "请从 $KataGoReleasePage 下载 Windows TensorRT (trt) 版或 OpenCL 版压缩包，将 katago.exe (及所需 DLL) 解压至: $EngineDir" -ForegroundColor Yellow
