$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$configRoot = Join-Path $env:USERPROFILE ".gemini\config"
$skillDest = Join-Path $configRoot "skills\codex-orchestrator"
$pluginDest = Join-Path $configRoot "plugins\codex-tracker"

Write-Host "==> 1. 检查本地运行环境..." -ForegroundColor Cyan
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw "未检测到 Node.js，请先安装 Node.js 22.5+ 后再运行本脚本。"
}
if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
    Write-Warning "未检测到 Python 3，后续调度脚本 dispatch_codex.py 需要 Python 3.10+。"
}

New-Item -ItemType Directory -Force -Path $skillDest, $pluginDest | Out-Null

Write-Host "==> 2. 安装 codex-orchestrator 全局技能..." -ForegroundColor Cyan
Copy-Item -Path (Join-Path $repoRoot "skills\codex-orchestrator\*") -Destination $skillDest -Recurse -Force

Write-Host "==> 3. 安装 codex-tracker UI 插件..." -ForegroundColor Cyan
Copy-Item -Path (Join-Path $repoRoot "plugins\codex-tracker\*") -Destination $pluginDest -Recurse -Force

Write-Host "==> 4. 安装依赖并构建侧边栏前端..." -ForegroundColor Cyan
Push-Location $pluginDest
try {
    if (Test-Path "package-lock.json") {
        npm ci --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) {
            Write-Warning "npm ci 失败，尝试回退为 npm install..."
            npm install --no-audit --no-fund
        }
    } else {
        npm install --no-audit --no-fund
    }
    if ($LASTEXITCODE -ne 0) { throw "npm 依赖安装失败。" }

    npm run build
    if ($LASTEXITCODE -ne 0) { throw "前端构建失败。" }
}
finally {
    Pop-Location
}

Write-Host ""
Write-Host "安装完成！" -ForegroundColor Green
Write-Host "  - 全局技能路径：$skillDest"
Write-Host "  - UI 插件路径 ：$pluginDest"
Write-Host ""
Write-Host "下一步使用方式：" -ForegroundColor Yellow
Write-Host "  1. 新开一个 Antigravity 对话即可自动加载 codex-orchestrator 与 codex_board 工具。"
Write-Host "  2. 点击 Antigravity 右上角辅助面板的 '+' 按钮 -> 选择 'Codex 任务看板' 即可打开右侧监控窗口。"
Write-Host "  3. 对话里直接说 '交给 Codex 做……' 即可自动梳理需求并派单。"
