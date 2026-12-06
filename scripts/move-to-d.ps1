# Move selected C: folders to D: and leave a junction behind (2026-12-02)
#
# WHY JUNCTIONS: the app keeps using its original path, so nothing in its config has to change,
# and the bytes live on D. Deleting the junction later restores an empty folder - the data on D is
# never touched by that.
#
# SAFETY ORDER: copy -> verify file count -> delete source -> create junction -> verify through it.
# If the copy is short, we STOP and keep the source: a half-moved folder that the app still points
# at is worse than a full C: drive.
#
# ASCII ONLY (PowerShell 5.1 reads .ps1 as ANSI without BOM; non-ASCII breaks the parser).

$ErrorActionPreference = 'Stop'
$log = 'D:\AGI\she-agent-cloud\.she\move-to-d.log'
function Log($m) { $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'); "$ts  $m" | Tee-Object -FilePath $log -Append }

$pairs = @(
  @{ Src = "$env:APPDATA\Cursor";                       Dst = 'D:\Redirected\Roaming\Cursor' },
  @{ Src = "$env:APPDATA\npm";                          Dst = 'D:\Redirected\Roaming\npm' },
  @{ Src = "$env:APPDATA\Tencent";                      Dst = 'D:\Redirected\Roaming\Tencent' },
  @{ Src = "$env:LOCALAPPDATA\pnpm";                    Dst = 'D:\Redirected\Local\pnpm' },
  @{ Src = "$env:USERPROFILE\.cargo";                   Dst = 'D:\Redirected\dot\cargo' }
)

Log '=== start move-to-D ==='
$freed0 = (Get-PSDrive C).Free

foreach ($p in $pairs) {
  $src = $p.Src; $dst = $p.Dst
  if (-not (Test-Path $src)) { Log "SKIP (missing): $src"; continue }
  $item = Get-Item $src -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Log "SKIP (already a link): $src"; continue }

  $before = (Get-ChildItem $src -Recurse -File -Force | Measure-Object Length -Sum)
  $gb = [math]::Round($before.Sum/1GB, 2)
  Log "moving $src ($gb GB / $($before.Count) files) -> $dst"

  New-Item -ItemType Directory -Force -Path $dst | Out-Null
  robocopy $src $dst /E /R:1 /W:1 /NJH /NFL /NDL /NP /XJ | Out-Null
  $rc = $LASTEXITCODE
  if ($rc -ge 8) { Log "ABORT: robocopy exit $rc for $src (source kept)"; continue }

  $after = (Get-ChildItem $dst -Recurse -File -Force | Measure-Object Length -Sum)
  if ($after.Count -lt $before.Count) {
    Log "ABORT: copied $($after.Count) of $($before.Count) files - source kept, no junction"
    continue
  }

  try {
    Remove-Item $src -Recurse -Force
  } catch {
    Log "ABORT: cannot remove source ($($_.Exception.Message)) - junction NOT created"
    continue
  }
  New-Item -ItemType Junction -Path $src -Target $dst | Out-Null
  $check = (Get-ChildItem $src -Recurse -File -Force | Measure-Object Length -Sum)
  Log "done: junction $src -> $dst (visible $($check.Count) files)"
}

$freed1 = (Get-PSDrive C).Free
Log ('C free: ' + [math]::Round($freed0/1GB,2) + ' -> ' + [math]::Round($freed1/1GB,2) + ' GB (freed ' + [math]::Round(($freed1-$freed0)/1GB,2) + ' GB)')
Log '=== done ==='
