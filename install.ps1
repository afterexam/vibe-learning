# Vibe Learning：在 Windows 上安装或更新。两种用法：
#   1（默认）Antigravity 2.0 里原生用：装成 2.0 的插件，学习页嵌在 2.0 的面板里，由 2.0 自己的 agent 回答，不用装 agy，也不用装 Node
#   2 用 Antigravity CLI（agy）在后台回答，在浏览器里用
#
#   在 PowerShell 里运行：
#   iex ((irm https://raw.githubusercontent.com/afterexam/vibe-learning/main/install.ps1) -replace '^\uFEFF')
#
# 做的事：
#   1. 确认装了 Antigravity CLI（agy），并且登录过（在终端运行一次 agy 就会让你登录）
#   2. 找一个 18 版以上的 Node；没有就下载官方的一份，只放在 %USERPROFILE%\.vibe-learning\_node\，不动系统
#   3. 把程序放到 %LOCALAPPDATA%\vibe-learning\
#   4. 在数据目录的 settings.json 里写 "agent": "agy"
#   5. 问你要不要让它上网查资料（在 agy 的设置里放行 read_url(*)）
#   6. 桌面放一个「Vibe Learning」快捷方式，打开首页
# 学习记录在 %USERPROFILE%\.vibe-learning\，更新时不动。
#
# 环境变量（平时不用）：VIBE_LEARNING_SOURCE（从本地文件夹装）、VIBE_LEARNING_VERSION（固定 GitHub Releases 版本标签，如 v1.0.0）、
# VIBE_LEARNING_SHA256（归档 SHA-256 校验值）、VIBE_LEARNING_DIR（装到哪）、VIBE_LEARNING_HOME（数据目录）、
# VIBE_LEARNING_ALLOW_WEB（1 = 不问，直接放行上网；0 = 不放行）、VIBE_LEARNING_NO_OPEN（1 = 装完不打开）、
# VIBE_LEARNING_MODE（app 或 agy，不问直接选）

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Step($m) { Write-Host "`n> $m" -ForegroundColor Cyan }
function Fail($m) { Write-Host "`n没装好：$m" -ForegroundColor Red; throw $m }
$Utf8 = New-Object System.Text.UTF8Encoding($false)
function Read-JsonFile($f) {
  if (Test-Path $f) {
    try { $o = ((Get-Content -Raw -Encoding UTF8 $f) -replace '^\uFEFF', '') | ConvertFrom-Json; if ($o -is [PSCustomObject]) { return $o } } catch { }
  }
  return New-Object PSObject
}
function Write-JsonFile($f, $o) {
  New-Item -ItemType Directory -Force -Path (Split-Path $f) | Out-Null
  [IO.File]::WriteAllText($f, ($o | ConvertTo-Json -Depth 20), $Utf8)
}
function Set-Prop($o, $k, $v) {
  if ($o.PSObject.Properties[$k]) { $o.$k = $v } else { $o | Add-Member -NotePropertyName $k -NotePropertyValue $v }
}
function Get-RemoteText($Url) {
  $tmpFile = Join-Path $env:TEMP ('vl-sum-' + [guid]::NewGuid() + '.txt')
  try {
    Invoke-WebRequest -UseBasicParsing $Url -OutFile $tmpFile
    return (Get-Content -Raw -Encoding UTF8 $tmpFile)
  } finally {
    Remove-Item -Force -ErrorAction SilentlyContinue $tmpFile
  }
}
function Parse-Sha256Manifest($Content, $Target, [switch]$Suffix) {
  foreach ($line in ($Content -split "\r?\n")) {
    if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
      $hash = $Matches[1].ToLowerInvariant()
      $name = $Matches[2]
      if ($Suffix) {
        if ($name.EndsWith($Target)) { return @{ File = $name; Hash = $hash } }
      } elseif ($name -eq $Target) {
        return @{ File = $name; Hash = $hash }
      }
    }
  }
  return $null
}
function Assert-FileSha256($Path, $Expected) {
  $want = $Expected.Trim().ToLowerInvariant()
  $actual = (Get-FileHash -Path $Path -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $want) {
    Remove-Item -Force -ErrorAction SilentlyContinue $Path
    Fail "下载文件校验失败（期望 $want，实际 $actual）。"
  }
}

$Repo = 'afterexam/vibe-learning'
$Branch = 'main'
$NodeMajor = 22
$Dir = if ($env:VIBE_LEARNING_DIR) { $env:VIBE_LEARNING_DIR } else { Join-Path $env:LOCALAPPDATA 'vibe-learning' }
$Data = if ($env:VIBE_LEARNING_HOME) { $env:VIBE_LEARNING_HOME } else { Join-Path $HOME '.vibe-learning' }

# ---------- 选用法 ----------
$Mode = $env:VIBE_LEARNING_MODE
if (-not $Mode) {
  Write-Host "`n怎么用 Vibe Learning？"
  Write-Host '  1  在 Antigravity 2.0 里原生用（推荐）：2.0 的面板里打开，2.0 自己的 agent 回答'
  Write-Host '  2  用 agy 命令行在后台回答，在浏览器里用'
  $a = Read-Host '选 1 或 2（直接回车选 1）'
  $Mode = if ($a -eq '2') { 'agy' } else { 'app' }
}

function Get-Source {
  if ($env:VIBE_LEARNING_SOURCE) { return @{ Path = $env:VIBE_LEARNING_SOURCE; Temp = $null } }
  $version = $env:VIBE_LEARNING_VERSION
  $expectedSha = if ($env:VIBE_LEARNING_SHA256) { $env:VIBE_LEARNING_SHA256.Trim().ToLowerInvariant() } else { $null }
  if ($version) {
    $archiveName = "vibe-learning-$version.zip"
    $releaseBase = "https://github.com/$Repo/releases/download/$version"
    if (-not $expectedSha) {
      try {
        $sums = Get-RemoteText "$releaseBase/SHA256SUMS.txt"
      } catch {
        Fail "下载 $version 的 SHA256SUMS.txt 失败，看看版本号和网络。"
      }
      $entry = Parse-Sha256Manifest $sums $archiveName
      if (-not $entry) { Fail "在 SHA256SUMS.txt 中找不到 $archiveName 的校验值。" }
      $expectedSha = $entry.Hash
    }
    $zip = Join-Path $env:TEMP ('vl-' + [guid]::NewGuid() + '-' + $archiveName)
    try {
      Invoke-WebRequest -UseBasicParsing "$releaseBase/$archiveName" -OutFile $zip
    } catch {
      Remove-Item -Force -ErrorAction SilentlyContinue $zip
      Fail "下载 $version 失败，看看版本号和网络。"
    }
    Assert-FileSha256 $zip $expectedSha
  } else {
    $zip = Join-Path $env:TEMP ('vibe-learning-' + [guid]::NewGuid() + '.zip')
    try {
      Invoke-WebRequest -UseBasicParsing "https://codeload.github.com/$Repo/zip/refs/heads/$Branch" -OutFile $zip
    } catch {
      Remove-Item -Force -ErrorAction SilentlyContinue $zip
      Fail '下载失败，看看网络（上 GitHub 要开代理的话，先打开代理）。'
    }
    if ($expectedSha) { Assert-FileSha256 $zip $expectedSha }
  }
  $tmp = Join-Path $env:TEMP ('vl-src-' + [guid]::NewGuid())
  try {
    Expand-Archive $zip -DestinationPath $tmp
  } finally {
    Remove-Item -Force -ErrorAction SilentlyContinue $zip
  }
  $srcPath = if (Test-Path (Join-Path $tmp 'serve.mjs')) { $tmp } else { (Get-ChildItem $tmp | Select-Object -First 1).FullName }
  if (-not $srcPath -or -not (Test-Path (Join-Path $srcPath 'serve.mjs'))) {
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $tmp
    Fail '下载下来的东西不对。'
  }
  return @{ Path = $srcPath; Temp = $tmp }
}

if ($Mode -eq 'app') {
  # 整个程序就是一个 Antigravity 插件（plugin.json + mcp_config.json），放进全局插件目录
  $PluginDir = if ($env:VIBE_LEARNING_PLUGIN_DIR) { $env:VIBE_LEARNING_PLUGIN_DIR } else { Join-Path $HOME '.gemini\config\plugins\vibe-learning' }
  Step "装成 Antigravity 插件：$PluginDir"
  $src = Get-Source
  # 2.0 开着时，插件目录是 MCP 服务的工作目录，Windows 锁着它不让删：先关掉学习页服务，只清空目录里面的东西
  try {
    $st = Invoke-RestMethod -TimeoutSec 2 'http://127.0.0.1:4178/__vl'
    if ($st.app -eq 'vibe-learning' -and $st.pid) { Stop-Process -Id $st.pid -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 500 }
  } catch { }
  New-Item -ItemType Directory -Force -Path $PluginDir | Out-Null
  Get-ChildItem $PluginDir -Force | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  if (Get-ChildItem $PluginDir -Force) { Write-Host '  有些旧文件被占用删不掉，会直接覆盖。装完重启一下 Antigravity 2.0。' -ForegroundColor Yellow }
  Copy-Item -Recurse -Force (Join-Path $src.Path '*') $PluginDir
  if ($src.Temp) { Remove-Item -Recurse -Force $src.Temp }
  $sf = Join-Path $Data 'settings.json'
  $s = Read-JsonFile $sf
  Set-Prop $s 'agent' 'app'
  Write-JsonFile $sf $s
  Write-Host @"

装好了。
  · 重启 Antigravity 2.0（或在 Customizations > Installed 里确认 Vibe Learning 已启用）。
  · 打开：在对话里说「打开 Vibe Learning」，它在对话旁的侧栏打开（也可以从侧栏的 + 菜单或 ⋯ > Plugins 打开）。
  · 迟迟没出字：点开左边栏新生成的后台对话，看是不是在等你确认权限。
  · 每问一句，面板会在同一个项目里另开一个后台对话交给 agent 答，答完自动显示在学习页上。
    第一次 agent 调用 submit_answer 时会问你要不要允许，选「总是允许」，以后就不再问。
  · 面板要开着才有人答；没开面板，60 秒后会提示「没有人来答」。
  · 学习记录只存在这台电脑上（$Data）。更新：再运行一次安装命令。
"@
  return
}

# ---------- 1. Antigravity CLI ----------
Step '检查 Antigravity CLI（agy）'
$Agy = (Get-Command agy -ErrorAction SilentlyContinue | Select-Object -First 1).Source
$AgyPaths = @((Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'), (Join-Path $HOME '.gemini\bin\agy.exe'))
if (-not $Agy) { $Agy = $AgyPaths | Where-Object { Test-Path $_ } | Select-Object -First 1 }
if (-not $Agy) {
  # 只装了 Antigravity IDE / App 不够：后台回答要用命令行版 agy（和 IDE 共用同一个 Google 登录）
  Write-Host '  没找到 agy。Antigravity IDE 本身不能被别的程序调用，需要再装一个官方的命令行版 agy。'
  $a = Read-Host '  现在用官方安装命令装 agy 吗？(Y/n)'
  if ($a -match '^[nN]') { Fail '先装好 Antigravity CLI：irm https://antigravity.google/cli/install.ps1 | iex，在终端运行一次 agy 登录，再运行一次。' }
  Invoke-RestMethod 'https://antigravity.google/cli/install.ps1' | Invoke-Expression
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'User') + ';' + [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $Agy = (Get-Command agy -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (-not $Agy) { $Agy = $AgyPaths | Where-Object { Test-Path $_ } | Select-Object -First 1 }
  if (-not $Agy) { Fail 'agy 没装上。照 https://antigravity.google/docs/cli/getting-started 装好，再运行一次。' }
  Write-Host '  装好了。接下来会打开 agy 让你登录一次（用和 IDE 一样的 Google 账号），登录完输入 /exit 回来。'
  & $Agy
}
Write-Host "  找到了：$Agy"

# ---------- 2. Node ----------
Step '找 Node（18 版以上）'
$Node = $null
$n = Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1
if ($n) {
  $v = (& $n.Source -v) -replace '^v', ''
  if ([int]($v.Split('.')[0]) -ge 18) { $Node = $n.Source }
}
$Own = Join-Path $Data '_node\node.exe'
if (-not $Node -and (Test-Path $Own)) { $Node = $Own }
if (-not $Node) {
  Write-Host '  没有合适的 Node，下载一份只给 Vibe Learning 用的……'
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
  $mirrors = @(
    "https://nodejs.org/dist/latest-v$NodeMajor.x",
    "https://npmmirror.com/mirrors/node/latest-v$NodeMajor.x"
  )
  $got = $null
  # 官方源连不上时，换国内的镜像（内容一样，下面会对校验码）
  foreach ($base in $mirrors) {
    $hostName = ([Uri]$base).Host
    Write-Host "  尝试从 $hostName 下载 Node……"
    $sums = $null
    try {
      $sums = Get-RemoteText "$base/SHASUMS256.txt"
    } catch {
      continue
    }
    $entry = Parse-Sha256Manifest $sums "win-$arch.zip" -Suffix
    if (-not $entry) { continue }
    $zip = Join-Path $env:TEMP ('vl-' + [guid]::NewGuid() + '-' + $entry.File)
    try {
      Invoke-WebRequest -UseBasicParsing "$base/$($entry.File)" -OutFile $zip
    } catch {
      Remove-Item -Force -ErrorAction SilentlyContinue $zip
      continue
    }
    $actual = (Get-FileHash -Path $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $entry.Hash) {
      Write-Host '  校验码对不上，换一个源' -ForegroundColor Yellow
      Remove-Item -Force -ErrorAction SilentlyContinue $zip
      continue
    }
    $got = $zip
    break
  }
  if (-not $got) {
    Fail 'Node 下载失败，看看网络。也可以自己从 https://nodejs.org 装好 Node，再运行一次。'
  }
  $tmp = Join-Path $env:TEMP ('vl-node-' + [guid]::NewGuid())
  try {
    Expand-Archive $got -DestinationPath $tmp
  } finally {
    Remove-Item -Force -ErrorAction SilentlyContinue $got
  }
  $dst = Join-Path $Data '_node'
  if (Test-Path $dst) { Remove-Item -Recurse -Force $dst }
  New-Item -ItemType Directory -Force -Path $Data | Out-Null
  Move-Item (Get-ChildItem $tmp | Select-Object -First 1).FullName $dst
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $tmp
  $Node = $Own
}
Write-Host "  用这个：$Node"

# ---------- 3. 程序 ----------
Step "把程序放到 $Dir"
$src = Get-Source
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
Get-ChildItem $Dir -Force | Where-Object { $_.Name -ne 'local' } | Remove-Item -Recurse -Force
Copy-Item -Recurse -Force (Join-Path $src.Path '*') $Dir
if ($src.Temp) { Remove-Item -Recurse -Force $src.Temp }

# ---------- 4. 用 agy 回答 ----------
Step '设成用 Antigravity 回答'
$sf = Join-Path $Data 'settings.json'
$s = Read-JsonFile $sf
Set-Prop $s 'agent' 'agy'
Write-JsonFile $sf $s
Write-Host "  写进了 $sf"

# ---------- 5. 上网查资料 ----------
$agyCfg = Join-Path $HOME '.gemini\antigravity-cli\settings.json'
$allow = $env:VIBE_LEARNING_ALLOW_WEB
if (-not $allow) {
  Write-Host "`nagy 在后台回答时没人点「允许」，所以默认上不了网，只能凭自己知道的讲。"
  Write-Host "放行以后，agy 在任何地方读网页都不再问你（会改 $agyCfg）。"
  $a = Read-Host '要让它能上网查资料吗？(y/N)'
  $allow = if ($a -match '^[yY]') { '1' } else { '0' }
}
if ($allow -eq '1') {
  $g = Read-JsonFile $agyCfg
  if (-not $g.PSObject.Properties['permissions']) { Set-Prop $g 'permissions' (New-Object PSObject) }
  $list = @()
  if ($g.permissions.PSObject.Properties['allow']) { $list = @($g.permissions.allow) }
  if ($list -notcontains 'read_url(*)') { $list += 'read_url(*)' }
  Set-Prop $g.permissions 'allow' $list
  Write-JsonFile $agyCfg $g
  Write-Host "  已放行 read_url(*)。想收回，从 $agyCfg 的 permissions.allow 里删掉它。"
}

# ---------- 6. 快捷方式，打开 ----------
Step '桌面放快捷方式'
$desk = [Environment]::GetFolderPath('Desktop')
$lnk = Join-Path $desk 'Vibe Learning.lnk'
$sh = New-Object -ComObject WScript.Shell
$sc = $sh.CreateShortcut($lnk)
$sc.TargetPath = $Node
$sc.Arguments = '"' + (Join-Path $Dir 'serve.mjs') + '"'
$sc.WorkingDirectory = $Dir
$sc.WindowStyle = 7
$sc.Description = 'Vibe Learning'
$sc.Save()
Write-Host "  $lnk"

if ($env:VIBE_LEARNING_NO_OPEN -ne '1') { & $Node (Join-Path $Dir 'serve.mjs') }

Write-Host @"

装好了。
  · 打开：双击桌面上的「Vibe Learning」，浏览器里会开 http://127.0.0.1:4178/
  · 回答用的是你自己 Antigravity CLI（agy）的登录和额度，一个回答一般要一两分钟。
  · 学习记录只存在这台电脑上（$Data）。
  · 更新：再运行一次安装命令。关掉服务：& "$Node" "$Dir\serve.mjs" stop
"@
