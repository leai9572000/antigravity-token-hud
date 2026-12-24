$ErrorActionPreference = 'Stop'
$source = Split-Path -Parent $MyInvocation.MyCommand.Path
$pluginRoot = Join-Path $env:USERPROFILE '.gemini\config\plugins'
$dest = Join-Path $pluginRoot 'antigravity-token-hud'

New-Item -ItemType Directory -Force -Path $pluginRoot | Out-Null
if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Get-ChildItem -Force $source | Where-Object { $_.Name -notin @('install.ps1', '.backup', '.git') } | ForEach-Object {
  Copy-Item -Recurse -Force $_.FullName (Join-Path $dest $_.Name)
}
Write-Host ''
Write-Host "Token HUD 已复制到: $dest" -ForegroundColor Green
Write-Host '接下来:'
Write-Host '  1. 打开 Antigravity → Plugins / Customizations → Installed'
Write-Host '  2. 找到 Token HUD 并点 Enable'
Write-Host '  3. 在右侧 Auxiliary Pane 的 + 菜单里打开 Token HUD'
Write-Host ''
