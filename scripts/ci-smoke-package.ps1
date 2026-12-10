param([Parameter(Mandatory = $true)][string]$PackageDir)
$ErrorActionPreference = 'Stop'
$installers = @(Get-ChildItem -LiteralPath $PackageDir -File -Filter '*-setup.exe')
if ($installers.Count -ne 1) { throw 'Expected exactly one NSIS installer' }
$location = Join-Path $env:RUNNER_TEMP 'pacmahs-smoke'
$installer = Start-Process -FilePath $installers[0].FullName -ArgumentList "/S /D=$location" -Wait -PassThru
if ($installer.ExitCode -ne 0) { throw "NSIS exited with $($installer.ExitCode)" }
$binary = Join-Path $location 'pacmahs.exe'
if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) { throw "Executable not found: $binary" }
$process = Start-Process -FilePath $binary -WorkingDirectory $location -PassThru
try {
    Start-Sleep -Seconds 5
    $process.Refresh()
    if ($process.HasExited) { throw "App exited early with $($process.ExitCode)" }
    Write-Output 'Packaged PAcmaHS started without Vite.'
} finally {
    $process.Refresh()
    if (-not $process.HasExited) { Stop-Process -Id $process.Id }
}
