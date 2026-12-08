param(
  [string]$Since = 'v0.6.5'
)

$repo = (git rev-parse --show-toplevel 2>$null | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($repo)) {
  throw 'Run this script inside the dsh-auto-retry Git repository.'
}

$range = "$Since..HEAD"
$commitLines = @(git -C $repo -c core.quotepath=false log --format='%h%x09%s' $range)
if ($LASTEXITCODE -ne 0) { throw "Unable to read Git range $range" }

$commits = @($commitLines | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
if ($commits.Count -eq 0) { throw "No commits found in $range; metrics must not silently scan an empty history." }
$fixes = @($commits | Where-Object { $_ -match '^\S+\s+fix(?:\(|:)' })
$paths = @(git -C $repo -c core.quotepath=false log --name-only --format= $range | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
if ($LASTEXITCODE -ne 0) { throw "Unable to read changed paths for $range" }
if ($paths.Count -eq 0) { throw "No changed paths found in $range; metrics must not silently scan an empty file set." }

Write-Output "Baseline: $Since"
Write-Output "Head: $((git -C $repo rev-parse --short HEAD | Out-String).Trim())"
Write-Output "Commits since baseline: $($commits.Count)"
Write-Output "Fix commits: $($fixes.Count)"
Write-Output 'Recent subjects:'
$commits | Select-Object -First 15 | ForEach-Object { Write-Output "  $_" }
Write-Output 'Most frequently touched files:'
$paths | Group-Object | Sort-Object Count -Descending | Select-Object -First 12 | ForEach-Object {
  Write-Output ("  {0,3} {1}" -f $_.Count, $_.Name)
}
