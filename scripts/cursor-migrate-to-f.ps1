# Cursor data migration D: -> F:  (independent task, 2026-12-02)
#
# WHY NOT robocopy: the source is an 80 GB NTFS-compressed SQLite file. robocopy /Z and /J copy raw
# clusters, and three attempts produced copies that were the right SIZE but reported
# "database disk image is malformed" when read. sqlite's own .backup copies page by page, so
# consistency is guaranteed by the database, and an interrupted run leaves no false "done".
#
# WHY A SEPARATE PROCESS: a single foreground/background job is killed at the 30 minute cap, while
# this step needs 40-90 minutes. Start-Process detaches it; the log is written to a file, and the
# script is idempotent - re-running it just starts over with a fresh target file.
#
# NOTE: ASCII ONLY. PowerShell 5.1 reads .ps1 as ANSI without a BOM; non-ASCII text becomes mojibake
# and breaks the parser (this cost an hour once - see AGENTS.md "Known traps").
$ErrorActionPreference = 'Continue'
$log = 'D:\AGI\she-agent-cloud\.she\cursor-migrate.log'
function Log($m) { $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'); "$ts  $m" | Tee-Object -FilePath $log -Append }

$src  = 'D:\CursorData'
$dst  = 'F:\CursorData'
$link = Join-Path $env:APPDATA 'Cursor\User\globalStorage'
$sqlite = 'C:\Users\Administrator\AppData\Local\Microsoft\WinGet\Links\sqlite3.exe'

Log '=== start: Cursor migrate D -> F ==='

if (Get-Process -Name Cursor -ErrorAction SilentlyContinue) {
  Log 'ABORT: Cursor is running. Quit it completely and re-run.'
  exit 1
}
if (-not (Test-Path $sqlite)) { Log "ABORT: sqlite3 not found at $sqlite"; exit 1 }

New-Item -ItemType Directory -Force -Path $dst | Out-Null
robocopy $src $dst /E /XF state.vscdb /R:1 /W:1 /NJH /NFL /NDL /NP | Out-Null
Log 'small files copied (state.vscdb excluded)'

$fSrc = Join-Path $src 'globalStorage\state.vscdb'
$fDst = Join-Path $dst 'globalStorage\state.vscdb'
New-Item -ItemType Directory -Force -Path (Split-Path $fDst -Parent) | Out-Null
if (Test-Path $fDst) { Remove-Item $fDst -Force }
$srcGb = [math]::Round((Get-Item $fSrc).Length/1GB, 2)
Log "starting sqlite .backup (source $srcGb GB) ..."
$t0 = Get-Date
& $sqlite $fSrc ".backup '$fDst'"
Log ("backup finished in " + [math]::Round(((Get-Date)-$t0).TotalMinutes,1) + " min, exit=" + $LASTEXITCODE)
if ($LASTEXITCODE -ne 0) { Log 'BACKUP FAILED - D original untouched, junction unchanged'; exit 1 }

$q = 'PRAGMA query_only=1; SELECT count(*) FROM ItemTable; SELECT count(*) FROM composerHeaders;'
$a = (& $sqlite $fSrc $q 2>&1) -join ','
$b = (& $sqlite $fDst $q 2>&1) -join ','
Log "verify: source=$a target=$b"
if ($a -ne $b) { Log 'MISMATCH - keeping D original, junction unchanged'; exit 1 }

if (Test-Path $link) {
  $item = Get-Item $link -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    $item.Delete()
    Log 'old junction removed (D data untouched)'
  } else {
    Log 'ABORT: globalStorage is a real directory, not a junction - needs manual review'; exit 1
  }
}
New-Item -ItemType Junction -Path $link -Target (Join-Path $dst 'globalStorage') | Out-Null
Log "junction now points to $dst\globalStorage"

$c = (& $sqlite (Join-Path $link 'state.vscdb') 'PRAGMA query_only=1; SELECT count(*) FROM composerHeaders;' 2>&1) -join ','
Log "read through junction: $c"
if ($c -notmatch '^\d+') { Log 'WARN: read through junction failed - check manually'; exit 1 }

Log '=== DONE. D:\CursorData kept as-is; delete it by hand once Cursor opens fine ==='
