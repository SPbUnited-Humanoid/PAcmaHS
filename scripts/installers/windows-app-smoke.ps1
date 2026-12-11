param([Parameter(Mandatory = $true)][string]$Path, [ValidateSet('ready', 'seed', 'verify')][string]$Mode = 'ready')
$ErrorActionPreference = 'Stop'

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
    if ($app.MainWindowHandle -eq [IntPtr]::Zero) { throw 'PAcmaHS did not open a main window.' }
} finally {
    $app.Refresh()
    if (-not $app.HasExited -and (-not $app.CloseMainWindow() -or -not $app.WaitForExit(5000))) {
        Stop-Process -Id $app.Id
        if (-not $app.WaitForExit(5000)) { throw 'The smoke-test app did not stop.' }
    }
}
