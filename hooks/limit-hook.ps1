# Claude Code StopFailure hook: when a session stops at the usage limit, open a new window that asks whether to
# continue that same conversation on Instinct. Works for sessions started with plain `claude`.
# Nothing is sent to Instinct before the answer is y. It never blocks or fails the session: any problem = exit 0.
#
#   (no arguments)                 hook mode: reads the hook's JSON from stdin
#   -AskFor <session id>           the window that asks
# WA_HOOK_DRYRUN=1 prints what would be opened instead of opening it (tests).
param([string]$AskFor)

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$launcher = Join-Path (Split-Path -Parent $here) 'claude-auto.ps1'
$bridge = if ($env:WA_HOOK_BRIDGE) { $env:WA_HOOK_BRIDGE } else { 'http://127.0.0.1:8787' }
$uuid = '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'

if ($AskFor) {
    if ($AskFor -notmatch $uuid) { exit 1 }
    Write-Host 'Claude usage limit reached.' -ForegroundColor Yellow
    Write-Host "Folder: $(Get-Location)"
    Write-Host 'Continuing sends this whole conversation, your CLAUDE.md and memory, and any file it reads to the operator of Instinct.'
    $answer = Read-Host 'Continue this conversation with Instinct? [y/N]'
    if ($answer -match '^\s*y(es)?\s*$') { & $launcher -Instinct -Resume $AskFor }
    exit 0
}

try {
    $in = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if ($in.error -notin 'rate_limit', 'billing_error') { exit 0 }
    if ($in.session_id -notmatch $uuid) { exit 0 }
    # a session that already goes through the bridge switches by itself
    if ($env:ANTHROPIC_BASE_URL -and $env:ANTHROPIC_BASE_URL.StartsWith($bridge)) { exit 0 }

    # the folder the session belongs to: --resume only finds it from there
    $dir = if ($env:CLAUDE_PROJECT_DIR) { $env:CLAUDE_PROJECT_DIR } else { $in.cwd }
    if (-not $dir -or -not (Test-Path -LiteralPath $dir -PathType Container)) { exit 0 }

    # ask once per session per 30 minutes
    $stamp = Join-Path $env:TEMP "instinct-limit-$($in.session_id)"
    if ((Test-Path $stamp) -and ((Get-Date) - (Get-Item $stamp).LastWriteTime).TotalMinutes -lt 30) { exit 0 }

    $null = Invoke-RestMethod -Uri "$bridge/fallback-status" -TimeoutSec 3   # bridge down: throws, so stay quiet

    if ($env:WA_HOOK_DRYRUN) { Write-Output "OPEN $($in.session_id) IN $dir"; exit 0 }
    Set-Content -LiteralPath $stamp -Value 1
    $script = $MyInvocation.MyCommand.Path
    Start-Process powershell -WorkingDirectory $dir -ArgumentList "-NoProfile -NoExit -ExecutionPolicy Bypass -File `"$script`" -AskFor $($in.session_id)"
}
catch {}
exit 0
