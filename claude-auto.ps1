# Your normal Claude Code (your account, your settings), with Instinct on WhatsApp as the fallback.
#
#   claude-auto.ps1                      automatic: when the Claude limit is reached, Instinct answers by itself
#   claude-auto.ps1 -Ask                 ask first: Claude Code shows its own limit menu (press Esc), then use the
#                                        "Switch to Instinct" button above the prompt, or type /instinct
#   claude-auto.ps1 -Instinct -Continue  Claude Code already closed: reopen the last conversation on Instinct, now
#   claude-auto.ps1 -Resume <session id>  reopen that conversation (as a copy, the original stays as it is)
#   claude-auto.ps1 -Continue            reopen the last conversation in this folder
#
# Run it from your project folder, as: powershell -NoProfile -ExecutionPolicy Bypass -File <path>\claude-auto.ps1
# The bridge must be running (npm start). If Claude Code closes after the limit was reached, this script offers
# to reopen the same conversation on Instinct. The instinct MCP tools are added too (-NoMcp to skip them).
#
# Privacy: while on Instinct, everything Claude Code sends (the conversation, your CLAUDE.md and memory, files it
# reads) goes to Instinct's operator. Use -Ask if you want to decide each time, and neither on confidential projects.
param([string]$Prompt, [switch]$Ask, [switch]$Instinct, [switch]$Continue, [string]$Resume, [switch]$NoMcp)

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$bridge = 'http://127.0.0.1:8787'
$keyFile = if ($env:WA_KEY_FILE) { $env:WA_KEY_FILE } else { Join-Path $here '.api-key' }
if (-not (Test-Path $keyFile)) { Write-Error "API key not found: $keyFile (start the bridge first: npm start)"; exit 1 }
$key = (Get-Content $keyFile -Raw).Trim()
try { $status = Invoke-RestMethod -Uri "$bridge/fallback-status" -TimeoutSec 10 }
catch { Write-Error 'The bridge is not running (or is an old version). Start it with: npm start'; exit 1 }

function Set-Instinct([bool]$On) {
    $null = Invoke-RestMethod -Uri "$bridge/fallback-switch" -Method Post -Headers @{ 'x-wa-key' = $key } -ContentType 'application/json' -Body (@{ on = $On } | ConvertTo-Json)
}

$env:ANTHROPIC_BASE_URL = "$bridge/fallback"
$env:ANTHROPIC_CUSTOM_HEADERS = "x-wa-key: $key"
if ($Ask) { $env:ANTHROPIC_CUSTOM_HEADERS += "`nx-wa-mode: ask" }
$env:WA_BRIDGE_KEY = $key
$env:API_TIMEOUT_MS = '900000'       # Instinct answers can take minutes
$env:MCP_TOOL_TIMEOUT = '1500000'    # reverse engineering can take ~20 minutes

$common = @('--plugin-dir', (Join-Path $here 'mod\instinct-switch'))
$cfg = Join-Path $env:TEMP "instinct-mcp-$PID.json"
if (-not $NoMcp) {
    $json = @{ mcpServers = @{ instinct = @{ command = 'node'; args = @((Join-Path $here 'mcp\instinct-server.mjs')); env = @{ INSTINCT_API_KEY = $key } } } } | ConvertTo-Json -Depth 6
    [IO.File]::WriteAllText($cfg, $json)   # no BOM
    $common += @('--mcp-config', $cfg)
}

$cont = [bool]$Continue
$first = $Prompt
$resumeId = $Resume
if ($Instinct) { Set-Instinct $true }
try {
    while ($true) {
        $run = @()
        if ($first) { $run += $first }
        if ($resumeId) { $run += @('--resume', $resumeId, '--fork-session') }
        elseif ($cont) { $run += '--continue' }
        Write-Host "Claude Code + Instinct ($(if ($Ask) { 'ask first' } else { 'automatic' })). Status: $bridge/fallback-status" -ForegroundColor Yellow
        & claude @run @common

        # Claude Code closed. If that was because of the limit, offer to carry on right away.
        try { $status = Invoke-RestMethod -Uri "$bridge/fallback-status" -TimeoutSec 10 } catch { break }
        if (-not $status.quota_hit -or $status.on_instinct) { break }
        $answer = Read-Host 'Claude limit reached. Continue this conversation with Instinct? [y/N]'
        if ($answer -notmatch '^y') { break }
        Set-Instinct $true
        $cont = $true
        $first = ''
        $resumeId = ''
    }
}
finally { Remove-Item $cfg -Force -ErrorAction SilentlyContinue }
