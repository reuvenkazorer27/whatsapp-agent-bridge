# Runs Claude Code with the WhatsApp agent as its model (through the local API on 127.0.0.1:8787).
# Usage, from any project folder:
#   powershell -NoProfile -ExecutionPolicy Bypass -File <path>\claude-wa.ps1 "optional first prompt"
#
# - Uses its own config folder (.claude-wa-config) so your normal Claude Code settings,
#   memory and CLAUDE.md files are not sent to the WhatsApp agent.
# - The environment variables only exist inside this run; your normal `claude` is unaffected.
# - Claude Code still asks for your approval before every edit or command.
#
# MCP servers: add -McpConfig <file.json> (same format as Claude Code: {"mcpServers": {...}}).
#   Example: -McpConfig mcp\inventory.example.json  (small test server in mcp/)
#   MCP tools are then sent to the agent directly (tool search is turned off), because every
#   extra round trip through WhatsApp costs 10-30 seconds.
param([string]$Prompt, [string]$McpConfig)

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$keyFile = Join-Path $here '.api-key'
if (-not (Test-Path $keyFile)) { Write-Error "API key not found: $keyFile (is the bot running?)"; exit 1 }

try {
    $health = Invoke-RestMethod -Uri 'http://127.0.0.1:8787/health' -TimeoutSec 10
} catch {
    Write-Error 'The WhatsApp API is not ready. Start it with: node supervise.js'
    exit 1
}

$env:ANTHROPIC_BASE_URL = 'http://127.0.0.1:8787'
$env:ANTHROPIC_API_KEY = (Get-Content $keyFile -Raw).Trim()
$env:ANTHROPIC_MODEL = 'whatsapp-agent'
$env:ANTHROPIC_DEFAULT_HAIKU_MODEL = 'whatsapp-agent'
$env:ANTHROPIC_DEFAULT_SONNET_MODEL = 'whatsapp-agent'
$env:ANTHROPIC_DEFAULT_OPUS_MODEL = 'whatsapp-agent'
$env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
$env:API_TIMEOUT_MS = '900000'
$env:CLAUDE_CONFIG_DIR = Join-Path $here '.claude-wa-config'

$claudeArgs = @()
if ($Prompt) { $claudeArgs += $Prompt }
if ($McpConfig) {
    if (-not (Test-Path $McpConfig)) { Write-Error "MCP config not found: $McpConfig"; exit 1 }
    $env:ENABLE_TOOL_SEARCH = 'false'
    $claudeArgs += @('--mcp-config', (Resolve-Path $McpConfig).Path)
}

Write-Host 'Claude Code -> WhatsApp agent (whatsapp-agent). Each step takes ~10-30 s.' -ForegroundColor Yellow
& claude @claudeArgs
