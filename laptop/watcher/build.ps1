$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$src = Join-Path $scriptDir 'MuseWatcher.cs'
$out = Join-Path $scriptDir 'MuseWatcher.exe'
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'

if (-not (Test-Path $csc)) {
    throw "csc.exe not found at $csc"
}

& $csc /nologo /target:winexe /optimize+ /out:$out $src
if ($LASTEXITCODE -ne 0) {
    throw "csc.exe failed with exit code $LASTEXITCODE"
}

$info = Get-Item $out
Write-Host "Built: $($info.FullName) ($($info.Length) bytes)"
