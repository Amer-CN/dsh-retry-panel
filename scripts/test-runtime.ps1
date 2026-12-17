$ErrorActionPreference = 'Stop'
if (-not $env:DSH_INSTALL_DIR -or -not $env:DSH_NODE_EXECUTABLE) {
  throw 'Run from DSH with DSH_INSTALL_DIR and DSH_NODE_EXECUTABLE set.'
}
$test = Join-Path (Split-Path $PSScriptRoot -Parent) 'tests\runtime-contract.mjs'
$start = [System.Diagnostics.ProcessStartInfo]::new($env:DSH_NODE_EXECUTABLE)
$start.ArgumentList.Add($test)
$start.Environment['ELECTRON_RUN_AS_NODE'] = '1'
$start.UseShellExecute = $false
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.StandardOutputEncoding = [System.Text.UTF8Encoding]::new($false)
$start.StandardErrorEncoding = [System.Text.UTF8Encoding]::new($false)
$process = [System.Diagnostics.Process]::Start($start)
$stderr = $process.StandardError.ReadToEndAsync()
$stdout = $process.StandardOutput.ReadToEnd()
$process.WaitForExit()
[Console]::Out.Write($stdout)
[Console]::Error.Write($stderr.Result)
exit $process.ExitCode
