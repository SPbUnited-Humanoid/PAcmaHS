param([Parameter(Mandatory = $true)][ValidateSet('stage', 'bundle', 'check')][string]$Step)
$ErrorActionPreference = 'Stop'

$root = Resolve-Path (Join-Path $PSScriptRoot '../..')
$target = 'x86_64-pc-windows-msvc'
$tauri = Join-Path $root 'src-tauri'
$stage = Join-Path $tauri 'target/k1-windows-stage'
$release = Join-Path $tauri "target/$target/release"
$payload = Join-Path $release 'inno-payload'
$version = (Get-Content (Join-Path $tauri 'tauri.conf.json') -Raw | ConvertFrom-Json).version
$output = Join-Path $release 'bundle/inno'

Push-Location $root
try {
    if ($Step -eq 'stage') {
        node scripts/build-k1-windows-reader.mjs
        if ($LASTEXITCODE -ne 0) { throw 'Windows K1 reader build failed.' }
        npm exec --no -- tauri build --target $target --no-bundle --ci -- --locked
        if ($LASTEXITCODE -ne 0) { throw 'Windows Tauri build failed.' }
        New-Item -ItemType Directory -Force (Join-Path $payload 'licenses') | Out-Null
        Copy-Item (Join-Path $release 'pacmahs.exe') $payload
        Copy-Item (Join-Path $stage "pacmahs-k1-sdk-reader-$target.exe") (Join-Path $payload 'pacmahs-k1-sdk-reader.exe')
        Copy-Item (Join-Path $stage 'cyclonedds-*') (Join-Path $payload 'licenses')
        return
    }

    $scratch = Join-Path ([System.IO.Path]::GetTempPath()) ([System.IO.Path]::GetRandomFileName())
    New-Item -ItemType Directory $scratch | Out-Null
    try {
        $tool = Join-Path $scratch 'innosetup-6.7.4.exe'
        Invoke-WebRequest 'https://github.com/jrsoftware/issrc/releases/download/is-6_7_4/innosetup-6.7.4.exe' -UseBasicParsing -OutFile $tool
        $checksum = 'a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c'
        if ((Get-FileHash $tool).Hash -ne $checksum) { throw 'Unexpected Inno Setup compiler checksum.' }
        $toolDir = Join-Path $scratch 'inno'
        $install = Start-Process $tool -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/PORTABLE=1', '/CURRENTUSER', "/DIR=`"$toolDir`"") -PassThru -Wait
        if ($install.ExitCode -ne 0) { throw "Inno Setup compiler installation failed ($($install.ExitCode))." }
        $iscc = Join-Path $toolDir 'ISCC.exe'

        $webview = Join-Path $scratch 'MicrosoftEdgeWebView2RuntimeInstallerX64.exe'
        $compilerOptions = @()
        if ($Step -eq 'check') {
            # Check the real script with tiny fixtures and compiler output disabled.
            $compilerOptions += '-o-'
            $payload = Join-Path $scratch 'fixture'
            $output = Join-Path $scratch 'output'
            New-Item -ItemType Directory (Join-Path $payload 'licenses') -Force | Out-Null
            foreach ($path in @('pacmahs.exe', 'pacmahs-k1-sdk-reader.exe', 'licenses/notice.txt')) {
                Set-Content -LiteralPath (Join-Path $payload $path) -Value 'compiler fixture'
            }
            Set-Content -LiteralPath $webview -Value 'compiler fixture'
        } else {
            Invoke-WebRequest 'https://go.microsoft.com/fwlink/?linkid=2124701' -UseBasicParsing -OutFile $webview
            $signature = Get-AuthenticodeSignature -LiteralPath $webview
            if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -ne 'Microsoft Corporation') {
                throw 'The downloaded WebView2 installer lacks a valid Microsoft Authenticode signature.'
            }
        }

        & $iscc @compilerOptions "/DVersion=$version" "/DPayload=$payload" "/DOutputDir=$output" "/DWebViewInstaller=$webview" (Join-Path $PSScriptRoot 'windows.iss')
        if ($LASTEXITCODE -ne 0) { throw 'Inno Setup packaging failed.' }
    } finally {
        Remove-Item -LiteralPath $scratch -Recurse -Force
    }
} finally {
    Pop-Location
}
