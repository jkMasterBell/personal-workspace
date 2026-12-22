param([switch]$NoBrowser)

# 注意：本文件必须保存为 UTF-8 with BOM。Windows PowerShell 5.1 对无 BOM 的 UTF-8
# 会按 GBK 解码，中文注释会变成乱码并破坏语法，导致整个脚本静默不执行。
$ErrorActionPreference = 'Stop'

# 根目录由脚本自身位置推导，克隆到任意路径都能启动
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $root) { $root = (Get-Location).Path }
$url  = 'http://127.0.0.1:8080/'
$logFile = Join-Path $root 'autostart.log'

function Write-Log {
    param([string]$Level, [string]$Message)
    $line = '[{0}] [{1}] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Level, $Message
    Write-Output $line
    # 用 UTF-8 无 BOM 追加：避免 PowerShell 5.1 的 Add-Content -Encoding UTF8
    # 每次写入 BOM 造成中文乱码；文件被占用时短重试，失败仅提示不中断启动。
    $text = $line + [Environment]::NewLine
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $lastErr = ''
    for ($i = 0; $i -lt 3; $i++) {
        try {
            [System.IO.File]::AppendAllText($logFile, $text, $utf8NoBom)
            return
        } catch {
            $lastErr = $_.Exception.Message
            Start-Sleep -Milliseconds 100
        }
    }
    Write-Output ("[WARN] 无法写入日志文件: " + $lastErr)
}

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

# 优先用 /api/health 判断服务真正就绪（ok:true），端口监听只作回退：
# 端口可能被无关进程占用，或旧版服务没有 health 接口。
function Test-Health {
    param([int]$Port)
    try {
        $resp = Invoke-RestMethod -Uri ('http://127.0.0.1:{0}/api/health' -f $Port) -Method Get -TimeoutSec 3 -ErrorAction Stop
        return [bool]($resp -and $resp.ok)
    } catch {
        return $false
    }
}

function Wait-Health {
    param([int]$Port, [int]$TimeoutMs)
    $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
    while ((Get-Date) -lt $deadline) {
        if (Test-Health $Port) { return $true }
        Start-Sleep -Milliseconds 300
    }
    return (Test-Health $Port)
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

Write-Log 'INFO' '===== 启动脚本开始 ====='

try {
    if (-not (Test-Path -LiteralPath (Join-Path $root 'index.html'))) {
        throw "PersonalWorkspace 根目录无效（缺少 index.html）: $root"
    }
    Write-Log 'INFO' "根目录: $root"

    $nodeExe = Resolve-NodeExe
    if (-not $nodeExe) { throw '未找到 node.exe，无法启动服务' }
    Write-Log 'INFO' "Node: $nodeExe"

    $serveJs = Join-Path $root 'lib/serve.js'
    $p8080 = Test-Port 8080
    $p8081 = Test-Port 8081
    $h8080 = Test-Health 8080
    $h8081 = Test-Health 8081
    Write-Log 'INFO' "启动前端口状态: 8080=$p8080 8081=$p8081；健康状态: 8080=$h8080 8081=$h8081"

    if ((Test-Path -LiteralPath $serveJs) -and $nodeExe) {
        if ((-not $p8080) -or (-not $p8081)) {
            Write-Log 'INFO' '启动 lib/serve.js（一键拉起 8080 + 8081）'
            Start-Process -FilePath $nodeExe -WindowStyle Hidden -WorkingDirectory $root -ArgumentList @('lib/serve.js')
            $okH8080 = Wait-Health 8080 15000
            $okH8081 = Wait-Health 8081 10000
            $ok8080 = $okH8080 -or (Wait-Port 8080 1000)
            $ok8081 = $okH8081 -or (Wait-Port 8081 1000)
            Write-Log 'INFO' "等待结果: health 8080=$okH8080 8081=$okH8081；端口回退 8080=$ok8080 8081=$ok8081"
            if ((-not $ok8080) -or (-not $ok8081)) {
                throw ('服务启动后未就绪: 8080=' + $ok8080 + ' 8081=' + $ok8081)
            }
        } elseif ($h8080 -and $h8081) {
            Write-Log 'INFO' '两个服务健康检查通过，跳过启动（复用现有服务）'
        } else {
            Write-Log 'WARN' '端口在监听但 health 未通过，复用现有服务（可能是旧版服务或端口被占用）'
        }
    } else {
        Write-Log 'WARN' '未找到 lib/serve.js，降级为仅启动静态服务'
        if (-not $p8080) {
            Start-Process -FilePath 'cmd.exe' -WindowStyle Hidden -WorkingDirectory $root -ArgumentList @('/c','npx.cmd','http-server','.','-p','8080','-a','127.0.0.1','-c-1')
            if (-not (Wait-Port 8080 15000)) { throw '降级静态服务 8080 启动失败' }
            Write-Log 'WARN' '降级静态服务已启动（无 8081 文件桥接）'
        }
    }

    if (-not $NoBrowser) {
        Write-Log 'INFO' "打开浏览器: $url"
        Start-Process 'explorer.exe' -ArgumentList $url
    }
    Write-Log 'INFO' '===== 启动完成（成功）====='
} catch {
    $msg = $_.Exception.Message
    Write-Log 'ERROR' ("启动失败: " + $msg)
    $trace = $_.ScriptStackTrace
    if ($trace) { Write-Log 'ERROR' ("调用栈: " + ($trace -replace "`r?`n", ' | ')) }
    throw
}
