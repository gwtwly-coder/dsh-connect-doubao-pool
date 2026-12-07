# 豆包账号池网关 · 启停脚本
#
#   powershell -File bin\gateway.ps1 start     起网关（后台，日志在 ~/.dsh/doubao-gateway.log）
#   powershell -File bin\gateway.ps1 stop      停掉
#   powershell -File bin\gateway.ps1 status    看状态和 key
#   powershell -File bin\gateway.ps1 restart
#
# 为什么要有这个：网关得一直挂着 ZCode 才能用，直接 node 跑会占一个终端窗口。

param(
    [Parameter(Position = 0)]
    [ValidateSet("start", "stop", "status", "restart")]
    [string]$Action = "status",

    [int]$Port = 0
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$logOut = Join-Path $env:USERPROFILE ".dsh\doubao-gateway.log"
$logErr = Join-Path $env:USERPROFILE ".dsh\doubao-gateway.err.log"
$configPath = Join-Path $env:USERPROFILE ".dsh\doubao-pool.gateway.json"

function Get-GatewayProcess {
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like "*doubao-gateway.mjs*" }
}

function Get-Key {
    if (-not (Test-Path $configPath)) { return $null }
    (Get-Content $configPath -Raw -Encoding UTF8 | ConvertFrom-Json).key
}

switch ($Action) {
    "start" {
        $existing = Get-GatewayProcess
        if ($existing) {
            Write-Host "网关已经在跑了（pid $($existing.ProcessId -join ', ')）。"
            break
        }
        $arguments = @((Join-Path $root "bin\doubao-gateway.mjs"))
        if ($Port -gt 0) { $arguments += @("--port", "$Port") }
        $proc = Start-Process -FilePath "node" -ArgumentList $arguments -WorkingDirectory $root `
            -WindowStyle Hidden -PassThru -RedirectStandardOutput $logOut -RedirectStandardError $logErr
        Start-Sleep -Seconds 3
        Write-Host "已启动（pid $($proc.Id)）"
        Get-Content $logOut -Encoding UTF8 -TotalCount 3 | ForEach-Object { Write-Host "  $_" }
    }
    "stop" {
        $existing = Get-GatewayProcess
        if (-not $existing) { Write-Host "网关没在跑。"; break }
        $existing | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
        Write-Host "已停掉 $($existing.Count) 个进程。"
    }
    "restart" {
        & $PSCommandPath stop
        Start-Sleep -Seconds 1
        & $PSCommandPath start
    }
    "status" {
        $existing = Get-GatewayProcess
        if ($existing) {
            Write-Host "运行中：pid $($existing.ProcessId -join ', ')"
        } else {
            Write-Host "未运行。用 `powershell -File bin\gateway.ps1 start` 起。"
        }
        $key = Get-Key
        if ($key) {
            $port = 8788
            if ($Port -gt 0) { $port = $Port }
            Write-Host "Base URL: http://127.0.0.1:$port/v1"
            Write-Host "API Key : $key"
        } else {
            Write-Host "还没有 key —— 先跑一次 node bin\doubao-gateway.mjs 生成。"
        }
        if (Test-Path $logOut) {
            Write-Host "最近日志："
            Get-Content $logOut -Encoding UTF8 -Tail 4 | ForEach-Object { Write-Host "  $_" }
        }
    }
}
