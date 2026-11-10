# 线报局 · 零成本临时公网预览（本机 Windows）
# 免费、无需注册账号、无需域名、无需备案。
#
# 优先用 Cloudflare Quick Tunnel（若本机已装 cloudflared）；
# 否则自动用 localhost.run 的 SSH 隧道 —— Windows 自带 ssh.exe，零下载。
# 本机 GitHub 直连会被重置、镜像下载又极慢，所以默认走 SSH 方案。
#
# 只适合临时给手机/别人看效果；正式上线仍走 deploy/setup-server.sh。
# 前提：本机已启动站点（npm run dev:restart，端口 3000）。
# 可选安装 cloudflared：
# https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe

param(
  [string]$Cloudflared = "",
  [int]$Port = 3000
)

$ErrorActionPreference = "Stop"

# 公开隧道会把 /admin 一起暴露：没有强口令就别开，避免用文档里的默认口令被扫
$envFile = Join-Path $PSScriptRoot '..\.env.local'
if ((Test-Path $envFile) -and -not (Select-String -Path $envFile -Pattern '^ADMIN_PASSWORD=.+' -Quiet)) {
  Write-Host "安全拦截：.env.local 没有 ADMIN_PASSWORD，公网会暴露默认后台口令。" -ForegroundColor Red
  Write-Host "先在 .env.local 里加一个随机密码再跑本脚本。"
  exit 1
}

# dotenv accepts quotes and trailing comments; parse values instead of bare literals.
if (Test-Path $envFile) {
  $raw = Get-Content -LiteralPath $envFile -Raw
  $insecure = [regex]::Match($raw, '(?m)^\s*ALLOW_INSECURE_DEV\s*=\s*([^\r\n#]+)').Groups[1].Value.Trim().Trim('"').Trim("'")
  $worker = [regex]::Match($raw, '(?m)^\s*WORKER_TOKEN\s*=\s*([^\r\n#]+)').Groups[1].Value.Trim().Trim('"').Trim("'")
  if ($insecure -eq '1') {
    Write-Host "Blocked: ALLOW_INSECURE_DEV=1 must not be used with a public tunnel." -ForegroundColor Red
    exit 1
  }
  if ([string]::IsNullOrWhiteSpace($worker)) {
    Write-Host "Blocked: .env.local has no WORKER_TOKEN; worker APIs would be exposed." -ForegroundColor Red
    exit 1
  }
}

try {
  $client = New-Object System.Net.Sockets.TcpClient
  $client.Connect("127.0.0.1", $Port)
  $client.Close()
} catch {
  Write-Host "本机 $Port 端口没起来，先在项目目录跑：npm run dev:restart" -ForegroundColor Yellow
  exit 1
}

$exe = $Cloudflared
if (-not $exe) {
  $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($cmd) {
    $exe = $cmd.Source
  } else {
    # 默认下载位置（无需管理员权限，也不用改 PATH）
    $fallback = Join-Path $env:LOCALAPPDATA 'Programs\cloudflared\cloudflared.exe'
    if (Test-Path $fallback) { $exe = $fallback }
  }
}

if ($exe -and (Test-Path $exe)) {
  Write-Host "正在建立 Cloudflare 免费临时隧道，输出里的 https://xxx.trycloudflare.com 就是公网地址。" -ForegroundColor Green
  Write-Host "按 Ctrl+C 关闭（临时域名随即失效）。" -ForegroundColor Gray
  & $exe tunnel --url "http://127.0.0.1:$Port"
  exit 0
}

$sshCmd = Get-Command ssh -ErrorAction SilentlyContinue
if (-not $sshCmd) {
  Write-Host "没找到 cloudflared，也没有 ssh.exe。" -ForegroundColor Yellow
  Write-Host "装一个 cloudflared.exe 后用 -Cloudflared 参数指定路径，或安装 OpenSSH 客户端。"
  exit 1
}

Write-Host "正在建立 localhost.run 免费 SSH 隧道（零下载、无需注册）。" -ForegroundColor Green
Write-Host "稍候输出里的 https://xxx.lhr.life 就是公网地址；按 Ctrl+C 关闭。" -ForegroundColor Gray
& $sshCmd.Source -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=NUL `
  -o ServerAliveInterval=60 -o ExitOnForwardFailure=yes `
  -R "80:127.0.0.1:$Port" nokey@localhost.run
