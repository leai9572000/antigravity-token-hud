$ErrorActionPreference = 'Stop'
$source = (Resolve-Path (Split-Path -Parent $MyInvocation.MyCommand.Path)).Path
$pluginRoot = Join-Path $env:USERPROFILE '.gemini\config\plugins'
$dest = Join-Path $pluginRoot 'antigravity-token-hud'

New-Item -ItemType Directory -Force -Path $dest | Out-Null
Get-ChildItem -Force $source | Where-Object { $_.Name -notin @('install.ps1', '.backup', '.git') } | ForEach-Object {
  if ($_.PSIsContainer) {
    $rootDst = Join-Path $dest $_.Name
    New-Item -ItemType Directory -Force -Path $rootDst | Out-Null
    Get-ChildItem -Recurse -Force $_.FullName | ForEach-Object {
      $rel = $_.FullName.Substring($source.Length).TrimStart('\', '/')
      $dstPath = Join-Path $dest $rel
      if ($_.PSIsContainer) {
        New-Item -ItemType Directory -Force -Path $dstPath | Out-Null
      } else {
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dstPath) | Out-Null
        Copy-Item -Force $_.FullName $dstPath
      }
    }
  } else {
    Copy-Item -Force $_.FullName (Join-Path $dest $_.Name)
  }
}
Write-Host ''
Write-Host "Token HUD 已复制到: $dest" -ForegroundColor Green
Write-Host '接下来:'
Write-Host '  1. 打开 Antigravity → Plugins / Customizations → Installed'
Write-Host '  2. 找到 Token HUD 并点 Enable（如果是升级覆盖，请重启 Antigravity 或禁用再启用插件让 sidecar 重载）'
Write-Host '  3. 在右侧 Auxiliary Pane 的 + 菜单里打开 Token HUD'
Write-Host ''
