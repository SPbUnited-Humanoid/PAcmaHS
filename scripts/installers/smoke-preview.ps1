param([Parameter(Mandatory = $true)][string]$PackageDir, [switch]$RequireSignature)
$ErrorActionPreference = 'Stop'

function Invoke-Installer($Path, $Arguments) {
    $process = Start-Process -FilePath $Path -ArgumentList $Arguments -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "$Path exited with $($process.ExitCode)." }
}

function Assert-Signature($Path) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne 'Valid' -or -not $signature.TimeStamperCertificate) {
        throw "Missing a valid timestamped Authenticode signature on $Path."
    }
}

function Test-InstalledLayout($Path, $Mode) {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try {
        $port = $listener.LocalEndpoint.Port
    } finally {
        $listener.Stop()
    }
    $app = Start-Process -FilePath $Path -WorkingDirectory (Split-Path $Path) -PassThru -Environment @{
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-address=127.0.0.1 --remote-debugging-port=$port"
    }
    try {
        node (Join-Path $PSScriptRoot 'windows-layout-smoke.mjs') $port $Mode
        if ($LASTEXITCODE -ne 0) { throw "Installed layout check ($Mode) failed with $LASTEXITCODE." }
        $app.Refresh()
        if ($app.HasExited) { throw "App exited early with $($app.ExitCode)." }
    } finally {
        $app.Refresh()
        if (-not $app.HasExited -and (-not $app.CloseMainWindow() -or -not $app.WaitForExit(5000))) {
            Stop-Process -Id $app.Id
            if (-not $app.WaitForExit(5000)) { throw 'The smoke-test app did not stop.' }
        }
    }
}

$installers = @(Get-ChildItem -LiteralPath $PackageDir -File -Filter '*-setup.exe')
if ($installers.Count -ne 1) { throw 'Expected exactly one Inno Setup installer.' }
if ($installers[0].Length -gt 64MB) { throw 'Preview exceeds 64 MiB; check that it does not embed the full WebView2 Runtime.' }
Write-Output ("Inno installer: {0:N1} MiB" -f ($installers[0].Length / 1MB))
$installer = $installers[0].FullName
if ($RequireSignature) { Assert-Signature $installer }

$registry = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$legacyKey = Join-Path $registry 'PAcmaHS'
$innoKey = Join-Path $registry 'local.pacmahs.desktop_is1'
if ((Test-Path $legacyKey) -or (Test-Path $innoKey)) { throw 'Use a clean Windows profile for the installer smoke test.' }

$scratch = Join-Path $env:RUNNER_TEMP 'pacmahs-installer-check'
$currentDir = Join-Path $scratch 'inno'
$legacyDir = Join-Path $scratch 'Legacy NSIS'
$legacy = Join-Path $scratch 'legacy.exe'
$legacyBinary = Join-Path $legacyDir 'pacmahs.exe'
$profilePath = Join-Path $env:LOCALAPPDATA 'local.pacmahs.desktop'
$profileMarker = Join-Path $profilePath 'installer-smoke-marker.txt'
if (Test-Path -LiteralPath $profilePath) { throw 'Use a clean WebView profile for the installer smoke test.' }
New-Item -ItemType Directory -Force $scratch | Out-Null

Invoke-WebRequest 'https://github.com/SPbUnited-Humanoid/PAcmaHS/releases/download/v0.2.0/PAcmaHS_0.2.0_x64-setup.exe' -UseBasicParsing -OutFile $legacy
if ((Get-FileHash $legacy).Hash -ne 'e0f48d7f49ea231c7de1ebc5db96793ec0d9dd30c8aa1aefaac1ca84794883fe') {
    throw 'The downloaded NSIS migration fixture has an unexpected checksum.'
}
Invoke-Installer $legacy "/S /D=$legacyDir"
if (-not (Test-Path $legacyKey)) { throw 'The public NSIS installer did not register the application.' }
Test-InstalledLayout $legacyBinary 'seed'
Set-Content -LiteralPath $profileMarker -Value 'preserve-layout-profile' -NoNewline

$argsForSetup = "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR=`"$currentDir`" /LOG=`"$scratch\setup.log`""
try {
    Invoke-Installer $installer $argsForSetup
    if (-not (Select-String -LiteralPath (Join-Path $scratch 'setup.log') -Pattern 'WebView2 Runtime is already installed; skipping bootstrapper.' -SimpleMatch -Quiet) -or
        (Select-String -LiteralPath (Join-Path $scratch 'setup.log') -Pattern 'starting the Microsoft bootstrapper' -SimpleMatch -Quiet)) {
        throw 'Migration did not reuse the existing WebView2 Runtime.'
    }
    if ((Test-Path $legacyKey) -or (Test-Path -LiteralPath $legacyBinary) -or
        (Test-Path -LiteralPath (Join-Path $legacyDir 'uninstall.exe'))) {
        throw 'Migration left the previous NSIS installation registered or installed.'
    }
    $entries = @(Get-ChildItem -LiteralPath $registry | Where-Object { $_.GetValue('DisplayName') -match '^PAcmaHS\b' })
    if ($entries.Count -ne 1 -or $entries[0].PSChildName -ne 'local.pacmahs.desktop_is1') {
        throw 'Migration did not leave exactly one Inno Setup uninstall entry.'
    }
    if (Select-String -LiteralPath (Join-Path $scratch 'setup.log') -Pattern 'CurStepChanged raised an exception' -SimpleMatch -Quiet) {
        throw 'Setup logged an error during migration.'
    }

    $binary = Join-Path $currentDir 'pacmahs.exe'
    $reader = Join-Path $currentDir 'pacmahs-k1-sdk-reader.exe'
    foreach ($path in @($binary, $reader, (Join-Path $currentDir 'licenses/cyclonedds-LICENSE'), (Join-Path $currentDir 'licenses/cyclonedds-NOTICE.md'))) {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Missing installed file $path." }
    }
    node (Join-Path $PSScriptRoot 'bundle-resources.mjs') verify $currentDir
    if ($LASTEXITCODE -ne 0) { throw 'Installed Inno resources do not match the Tauri manifest.' }
    if ($RequireSignature) { Assert-Signature $binary; Assert-Signature $reader }
    if ((& $reader --protocol-version) -ne '1' -or $LASTEXITCODE -ne 0) { throw 'The installed K1 helper did not report protocol v1.' }

    Test-InstalledLayout $binary 'verify'
    Invoke-Installer $installer $argsForSetup
    Test-InstalledLayout $binary 'verify'
    if ((Get-Content -LiteralPath $profileMarker -Raw) -ne 'preserve-layout-profile') { throw 'Update changed the existing profile.' }

    $uninstaller = (Get-ItemProperty -LiteralPath $innoKey -Name UninstallString).UninstallString.Trim('"')
    Invoke-Installer $uninstaller '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART'
    if ((Test-Path $innoKey) -or (Test-Path $binary) -or (Test-Path $reader)) { throw 'Uninstall left files or the registered app.' }
    if (-not (Test-Path -LiteralPath $profileMarker)) { throw 'Uninstall removed the user profile.' }
    Write-Output 'NSIS migration, reinstallation, helper and removal checks passed.'
} catch {
    if (Test-Path (Join-Path $scratch 'setup.log')) { Get-Content (Join-Path $scratch 'setup.log') }
    throw
} finally {
    Remove-Item -LiteralPath $profileMarker -ErrorAction SilentlyContinue
}
