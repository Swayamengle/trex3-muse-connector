$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$out = Join-Path $scriptDir 'MuseConnector.exe'
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'

if (-not (Test-Path $csc)) {
    throw "csc.exe not found at $csc"
}

$manifest = Join-Path $scriptDir 'app.manifest'
$sources = @(
    (Join-Path $scriptDir 'QrCode.cs'),
    (Join-Path $scriptDir 'MuseConnectorApp.cs')
)

& $csc /nologo /target:winexe /optimize+ /win32manifest:$manifest /out:$out `
    /r:System.dll `
    /r:System.Drawing.dll `
    /r:System.Windows.Forms.dll `
    /r:System.Security.dll `
    /r:System.Web.Extensions.dll `
    $sources

if ($LASTEXITCODE -ne 0) {
    throw "csc.exe failed with exit code $LASTEXITCODE"
}

$info = Get-Item $out
Write-Host "Built: $($info.FullName) ($($info.Length) bytes)"
