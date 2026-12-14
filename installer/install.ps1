# dsh-yuyuan-m 插件 —— DeepSeek Harness 一键安装程序（Windows）
# 用法（PowerShell）:
#   .\install.ps1
#   .\install.ps1 -Profile web
#   .\install.ps1 -WithSetup
#   .\install.ps1 -DshBin "C:\path\to\dsh.cmd"
param(
  [string]$Profile = "",
  [string]$Package = "",
  [string]$DshBin = "",
  [switch]$WithSetup
)

$ErrorActionPreference = "Stop"
$PkgName = "dsh-yuyuan-m"
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path

function Say($msg) { Write-Host "[Metasteer] $msg" -ForegroundColor Cyan }
function Fail($msg) { Write-Host "[Metasteer] 安装失败: $msg" -ForegroundColor Red; exit 1 }

# ---------- 1. 安装包 ----------
if (-not $Package) {
  $cand = Get-ChildItem -LiteralPath $Here -Filter "*.tgz" -File -ErrorAction SilentlyContinue |
          Sort-Object Name | Select-Object -First 1
  if ($cand) { $Package = $cand.FullName }
}
if (-not $Package -or -not (Test-Path -LiteralPath $Package)) {
  Fail "未找到 .tgz 安装包（可与 install.ps1 放在同一目录，或用 -Package 指定）"
}
$Package = (Resolve-Path -LiteralPath $Package).Path

# ---------- 2. 找 dsh ----------
function Resolve-Dsh {
  param([string]$Explicit)
  if ($Explicit) {
    if (Test-Path -LiteralPath $Explicit) { return $Explicit }
    Fail "指定的 dsh 不存在: $Explicit"
  }
  $cmd = Get-Command dsh -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }

  $roots = @(
    (Join-Path $env:LOCALAPPDATA "Programs\DeepSeek Harness"),
    (Join-Path $env:LOCALAPPDATA "DeepSeek Harness"),
    (Join-Path $env:ProgramFiles "DeepSeek Harness"),
    (Join-Path ${env:ProgramFiles(x86)} "DeepSeek Harness"),
    (Join-Path $env:APPDATA "DeepSeek Harness")
  ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }

  foreach ($r in $roots) {
    $cmdFile = Join-Path $r "resources\runtime\cli\bin\dsh.cmd"
    if (Test-Path -LiteralPath $cmdFile) { return $cmdFile }
    $shell = Join-Path $r "resources\runtime\cli\bin\dsh"
    if (Test-Path -LiteralPath $shell) { return $shell }
    $exe = Join-Path $r "DeepSeek Harness.exe"
    if (Test-Path -LiteralPath $exe) { return $exe }
  }
  return $null
}

$Dsh = Resolve-Dsh -Explicit $DshBin
if (-not $Dsh) {
  Fail "没有找到 DeepSeek Harness。请先安装，或用 -DshBin 指向 dsh.cmd / DeepSeek Harness.exe。"
}

# ---------- 3. 组装执行器 ----------
# 如果拿到的是应用 exe，需要以 Node 模式运行 app.asar 内的 CLI。
$UseExeNode = $Dsh -like "*.exe"
if ($UseExeNode) {
  $appRoot = Split-Path -Parent $Dsh
  $cliJs = Join-Path $appRoot "resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js"
  $env:ELECTRON_RUN_AS_NODE = "1"
  $Prefix = @($Dsh, "--expose-internals", $cliJs)
} elseif ($Dsh -like "*.cmd") {
  $Prefix = @($Dsh)
} else {
  # .ps1 无法直接执行 sh 脚本；Windows 下这种情况只可能是 MSYS/Git Bash 环境
  $Prefix = @("sh", $Dsh)
}

function Invoke-Dsh {
  param([string[]]$CliArgs)
  $all = @($Prefix) + @($CliArgs)
  $exe = $all[0]
  $rest = if ($all.Count -gt 1) { $all[1..($all.Count - 1)] } else { @() }
  & $exe @rest
  if ($LASTEXITCODE -ne 0) { throw "dsh 退出码 $LASTEXITCODE" }
}

# ---------- 4. profile ----------
$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME ".dsh" }
if (-not $Profile) {
  if (Test-Path -LiteralPath (Join-Path $DshHome "profiles\desktop")) { $Profile = "desktop" } else { $Profile = "web" }
}

Say "dsh      : $Dsh"
Say "profile  : $Profile"
Say "安装包   : $(Split-Path -Leaf $Package)"

# ---------- 5. 安装 ----------
# 0.2 起包名改为 dsh-yuyuan-m；所有旧包注册同一套网关，先卸载避免重复监听端口。
foreach ($old in @("dsh-mobile-apple", "yuyuan-host")) {
  try {
    Invoke-Dsh @("plugin", "--profile", $Profile, "why", $old) | Out-Null
    Say "检测到旧版 $old，正在卸载……"
    try { Invoke-Dsh @("plugin", "--profile", $Profile, "remove", $old) }
    catch { Say "旧版卸载未完成，请稍后手动执行: dsh plugin --profile $Profile remove $old" }
  } catch { }
}
try {
  Invoke-Dsh @("plugin", "--profile", $Profile, "add", "file:$Package")
} catch {
  Fail "插件安装命令执行失败（$_）。可改用 DeepSeek Harness 的插件页面手动安装。"
}
Say "已安装 $PkgName 到 profile `"$Profile`"。"

if ($WithSetup) {
  Say "执行移动访问初始化（可能请求防火墙权限）……"
  try { Invoke-Dsh @("plugin", "--profile", $Profile, "exec", $PkgName, "setup") }
  catch { Say "初始化未完成，可在插件面板中重试。" }
}

Write-Host ""
Write-Host "完成。请完全退出并重新打开 DeepSeek Harness，使插件生效。" -ForegroundColor Green
Write-Host "如需修改地址/端口: dsh plugin --profile $Profile exec $PkgName setup --help"
