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

$installers = @(Get-ChildItem -LiteralPath $PackageDir -File -Filter '*-setup.exe')
if ($installers.Count -ne 1) { throw 'Expected exactly one Inno Setup installer.' }
$installer = $installers[0].FullName
if ($RequireSignature) { Assert-Signature $installer }

$registry = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$legacyKey = Join-Path $registry 'PAcmaHS'
$innoKey = Join-Path $registry 'local.pacmahs.desktop_is1'
if ((Test-Path $legacyKey) -or (Test-Path $innoKey)) { throw 'Use a clean Windows profile for the installer smoke test.' }

$scratch = Join-Path $env:RUNNER_TEMP 'pacmahs-installer-check'
$currentDir = Join-Path $scratch 'inno'
$legacyDir = Join-Path $scratch 'nsis'
$legacy = Join-Path $scratch 'legacy.exe'
$profilePath = Join-Path $env:LOCALAPPDATA 'local.pacmahs.desktop'
$profileMarker = Join-Path $profilePath 'installer-smoke-marker.txt'
New-Item -ItemType Directory -Force $scratch, $profilePath | Out-Null

Invoke-WebRequest 'https://github.com/SPbUnited-Humanoid/PAcmaHS/releases/download/v0.2.0/PAcmaHS_0.2.0_x64-setup.exe' -UseBasicParsing -OutFile $legacy
if ((Get-FileHash $legacy).Hash -ne 'e0f48d7f49ea231c7de1ebc5db96793ec0d9dd30c8aa1aefaac1ca84794883fe') {
    throw 'The downloaded NSIS migration fixture has an unexpected checksum.'
}
Invoke-Installer $legacy "/S /D=$legacyDir"
if (-not (Test-Path $legacyKey)) { throw 'The public NSIS installer did not register the application.' }
Set-Content -LiteralPath $profileMarker -Value 'preserve-layout-profile' -NoNewline

$argsForSetup = "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR=`"$currentDir`" /LOG=`"$scratch\setup.log`""
try {
    Invoke-Installer $installer $argsForSetup
    if ((Test-Path $legacyKey) -or (Test-Path (Join-Path $legacyDir 'pacmahs.exe'))) {
        throw 'Migration left the previous NSIS installation registered or installed.'
    }
    if (-not (Test-Path $innoKey)) { throw 'The installer did not register PAcmaHS.' }

    $binary = Join-Path $currentDir 'pacmahs.exe'
    $reader = Join-Path $currentDir 'pacmahs-k1-sdk-reader.exe'
    foreach ($path in @($binary, $reader, (Join-Path $currentDir 'licenses/cyclonedds-LICENSE'), (Join-Path $currentDir 'licenses/cyclonedds-NOTICE.md'))) {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Missing installed file $path." }
    }
    if ($RequireSignature) { Assert-Signature $binary; Assert-Signature $reader }
    if ((& $reader --protocol-version) -ne '1' -or $LASTEXITCODE -ne 0) { throw 'The installed K1 helper did not report protocol v1.' }

    $app = Start-Process -FilePath $binary -WorkingDirectory $currentDir -PassThru
    try {
        Start-Sleep -Seconds 5
        $app.Refresh()
        if ($app.HasExited) { throw "App exited early with $($app.ExitCode)." }
        Write-Output 'Packaged PAcmaHS started without Vite.'
    } finally {
        $app.Refresh()
        if (-not $app.HasExited) {
            if (-not $app.CloseMainWindow() -or -not $app.WaitForExit(5000)) { Stop-Process -Id $app.Id }
        }
    }

    Invoke-Installer $installer $argsForSetup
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
