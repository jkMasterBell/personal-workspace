param([switch]$NoBrowser)

$ErrorActionPreference = 'SilentlyContinue'

# 根目录由脚本自身位置推导，克隆到任意路径都能启动
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $root) { $root = (Get-Location).Path }
$url  = 'http://127.0.0.1:8080/'

function Test-Port {
    param([int]$Port)
    return [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
}

function Wait-Port {
    param([int]$Port, [int]$TimeoutMs)
    $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
    while ((Get-Date) -lt $deadline) {
        if (Test-Port $Port) { return $true }
        Start-Sleep -Milliseconds 300
    }
    return (Test-Port $Port)
}

function Resolve-NodeExe {
    $cmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue
    if ($cmd) {
        $source = @($cmd.Source) | Select-Object -First 1
        if ($source) { return $source }
    }

    $candidates = @(
        'C:\Program Files\nodejs\node.exe',
        'C:\Program Files (x86)\nodejs\node.exe',
        (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) { return $candidate }
    }
    return $null
}

if (-not (Test-Path -LiteralPath (Join-Path $root 'index.html'))) {
    throw "PersonalWorkspace root not found (index.html missing): $root"
}

# 优先用 Node 一键启动器（纯内置模块，零依赖）拉起 8080 + 8081
$nodeExe = Resolve-NodeExe
if ($nodeExe -and (Test-Path -LiteralPath (Join-Path $root 'lib/serve.js'))) {
    if (-not (Test-Port 8080) -or -not (Test-Port 8081)) {
        Start-Process -FilePath $nodeExe -WindowStyle Hidden -WorkingDirectory $root -ArgumentList @('lib/serve.js')
        $null = Wait-Port 8080 15000
        $null = Wait-Port 8081 10000
    }
} else {
    # 降级：仅静态服务（npx 会在首次临时下载 http-server）
    if (-not (Test-Port 8080)) {
        Start-Process -FilePath 'cmd.exe' -WindowStyle Hidden -WorkingDirectory $root -ArgumentList @('/c','npx.cmd','http-server','.','-p','8080','-a','127.0.0.1','-c-1')
        $null = Wait-Port 8080 15000
    }
}

if (-not $NoBrowser) {
    Start-Process 'explorer.exe' -ArgumentList $url
}
