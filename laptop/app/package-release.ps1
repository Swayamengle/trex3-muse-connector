param(
    [switch]$IncludeEmbedPython
)

$ErrorActionPreference = 'Stop'

$appDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$laptopDir = Split-Path -Parent $appDir
$repoRoot = Split-Path -Parent $laptopDir
$distDir = Join-Path $appDir 'dist'
$stageDir = Join-Path $distDir 'MuseConnector'
$zipPath = Join-Path $distDir 'MuseConnector-win-x64.zip'

# Build latest MuseConnector.exe
powershell -ExecutionPolicy Bypass -File (Join-Path $appDir 'build.ps1')

if (Test-Path $stageDir) { Remove-Item $stageDir -Recurse -Force }
if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $stageDir 'laptop') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $stageDir 'docs') | Out-Null

Copy-Item (Join-Path $appDir 'MuseConnector.exe') (Join-Path $stageDir 'MuseConnector.exe')
Copy-Item (Join-Path $laptopDir 'connector.py') (Join-Path $stageDir 'laptop\connector.py')
Copy-Item (Join-Path $laptopDir 'requirements.txt') (Join-Path $stageDir 'laptop\requirements.txt')
Copy-Item (Join-Path $repoRoot 'README.md') (Join-Path $stageDir 'README.md')
Copy-Item (Join-Path $repoRoot 'docs\CLOUD-DEPLOY.md') (Join-Path $stageDir 'docs\CLOUD-DEPLOY.md')

if ($IncludeEmbedPython) {
    $pyVer = '3.11.9'
    $embedUrl = "https://www.python.org/ftp/python/$pyVer/python-$pyVer-embed-amd64.zip"
    $embedZip = Join-Path $distDir "python-$pyVer-embed-amd64.zip"
    $embedDir = Join-Path $stageDir 'python'
    Write-Host "Downloading embeddable Python $pyVer..."
    Invoke-WebRequest -Uri $embedUrl -OutFile $embedZip
    New-Item -ItemType Directory -Force -Path $embedDir | Out-Null
    Expand-Archive -Path $embedZip -DestinationPath $embedDir -Force
    Remove-Item $embedZip -Force
}

Compress-Archive -Path (Join-Path $stageDir '*') -DestinationPath $zipPath -Force
$info = Get-Item $zipPath
Write-Host "Packaged: $($info.FullName) ($($info.Length) bytes)"
