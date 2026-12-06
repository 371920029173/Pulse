# Retry the two folders whose source deletion failed on long paths (2026-12-02)
#
# WHY: Remove-Item cannot delete paths over 260 chars ("Could not find a part of the path ...").
# robocopy can (it uses \\?\ internally), so the deletion is done by mirroring an EMPTY directory
# onto the source. That is the documented way to purge long-path trees with built-in tools.
#
# ASCII ONLY (PowerShell 5.1 ANSI trap).

$ErrorActionPreference = 'Continue'
$log = 'D:\AGI\she-agent-cloud\.she\move-to-d.log'
function Log($m) { $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'); "$ts  $m" | Tee-Object -FilePath $log -Append }

$empty = Join-Path $env:TEMP ('empty-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $empty | Out-Null

$pairs = @(
  @{ Src = "$env:APPDATA\Cursor"; Dst = 'D:\Redirected\Roaming\Cursor' },
  @{ Src = "$env:APPDATA\npm";    Dst = 'D:\Redirected\Roaming\npm' }
)

Log '=== retry long-path moves ==='
foreach ($p in $pairs) {
  $src = $p.Src; $dst = $p.Dst
  if (-not (Test-Path $src)) { Log "SKIP (missing): $src"; continue }
  $item = Get-Item $src -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Log "SKIP (already a link): $src"; continue }

  $before = (Get-ChildItem $src -Recurse -File -Force | Measure-Object Length -Sum)
  Log "src $src = $($before.Count) files / $([math]::Round($before.Sum/1GB,2)) GB"

  New-Item -ItemType Directory -Force -Path $dst | Out-Null
  robocopy $src $dst /E /R:1 /W:1 /NJH /NFL /NDL /NP /XJ | Out-Null
  if ($LASTEXITCODE -ge 8) { Log "ABORT: copy failed ($LASTEXITCODE)"; continue }

  $after = (Get-ChildItem $dst -Recurse -File -Force | Measure-Object Length -Sum)
  if ($after.Count -lt $before.Count) { Log "ABORT: copied $($after.Count) of $($before.Count)"; continue }

  # long-path safe delete: mirror an empty dir onto the source
  robocopy $empty $src /MIR /R:0 /W:0 /NJH /NFL /NDL /NP /XJ | Out-Null
  if (Test-Path $src) {
    try { Remove-Item $src -Recurse -Force -ErrorAction SilentlyContinue } catch { }
  }
  if (Test-Path $src) { Log "ABORT: source still exists, junction NOT created"; continue }

  New-Item -ItemType Junction -Path $src -Target $dst | Out-Null
  $check = (Get-ChildItem $src -Recurse -File -Force | Measure-Object Length -Sum)
  Log "done: junction $src -> $dst (visible $($check.Count) files)"
}

Remove-Item $empty -Recurse -Force -ErrorAction SilentlyContinue
Log '=== retry done ==='
