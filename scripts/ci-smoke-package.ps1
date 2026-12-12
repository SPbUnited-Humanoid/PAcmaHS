param([Parameter(Mandatory = $true)][string]$PackageDir)
$ErrorActionPreference = 'Stop'
$installers = @(Get-ChildItem -LiteralPath $PackageDir -File -Filter '*-setup.exe')
if ($installers.Count -ne 1) { throw 'Expected exactly one NSIS installer' }
if ((Test-Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\PAcmaHS') -or
    (Test-Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\local.pacmahs.desktop_is1') -or
    (Test-Path (Join-Path $env:LOCALAPPDATA 'local.pacmahs.desktop'))) { throw 'Use a clean Windows profile for NSIS smoke.' }
$location = Join-Path $env:RUNNER_TEMP 'pacmahs-smoke'
$installer = Start-Process -FilePath $installers[0].FullName -ArgumentList "/S /D=$location" -Wait -PassThru
if ($installer.ExitCode -ne 0) { throw "NSIS exited with $($installer.ExitCode)" }
$binary = Join-Path $location 'pacmahs.exe'
if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) { throw "Executable not found: $binary" }
$reader = Join-Path $location 'pacmahs-k1-sdk-reader.exe'
if (-not (Test-Path -LiteralPath $reader -PathType Leaf) -or (& $reader --protocol-version) -ne '1' -or $LASTEXITCODE -ne 0) {
    throw 'Missing or incompatible Windows K1 reader.'
}
& (Join-Path $PSScriptRoot 'installers/windows-app-smoke.ps1') $binary 'ready'
