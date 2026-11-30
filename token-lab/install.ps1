# 토큰 실험실(token-lab) 설치 스크립트 — Windows PowerShell 5.1 / PowerShell 7
# 실행: PowerShell 에서  irm https://raw.githubusercontent.com/woochoi/my-labs/main/token-lab/install.ps1 | iex
# 저장소: woochoi/my-labs 의 token-lab\ 폴더. 바꾸려면 TOKEN_LAB_REPO 와 TOKEN_LAB_SUBDIR(저장소 루트면 빈 값)를 쓴다.
#
# irm | iex 는 사용자의 셸 안에서 그대로 실행된다. 그래서 전체를 & { } 로 감싸 변수·설정이 셸에 남지 않게 하고,
# 실패해도 exit 대신 메시지만 보여 PowerShell 창이 닫히지 않게 한다.
& {
  $ErrorActionPreference = "Stop"
  # 주소가 틀렸거나 비공개 저장소여도 아이디/비밀번호를 묻지 말고 바로 실패하게 한다.
  $env:GIT_TERMINAL_PROMPT = '0'
  $Repo    = if ($env:TOKEN_LAB_REPO) { $env:TOKEN_LAB_REPO } else { "woochoi/my-labs" }
  # 저장소 전체를 app 폴더에 받고, 실제 앱은 그 안의 SubDir 폴더에 있다.
  $SubDir  = if ($null -ne $env:TOKEN_LAB_SUBDIR) { $env:TOKEN_LAB_SUBDIR } else { "token-lab" }
  $AppRel  = if ($SubDir) { "$SubDir\token_lab.mjs" } else { "token_lab.mjs" }
  $RepoUrl = if ($Repo -match "://" -or (Test-Path $Repo)) { $Repo } else { "https://github.com/$Repo.git" }
  # 데이터 폴더(config.json, vllm 기록)와 앱 폴더를 나눈다. 재설치해도 데이터 폴더는 건드리지 않는다.
  $HomeDir = Join-Path $HOME ".token-lab"
  $Dest    = Join-Path $HomeDir "app"
  $BinDir  = Join-Path $HOME ".local\bin"

  function Say($m) { Write-Host "[설치] " $m -ForegroundColor Cyan }
  function Fail($m, $detail) {
    if ($detail) { Write-Host $detail -ForegroundColor DarkGray }
    throw $m
  }

  # PATH 에서 .cmd / .exe 만 찾는다. .ps1 파일은 Windows 기본 실행 정책에서 막히므로 고르지 않는다.
  function Find-App($name) {
    $c = Get-Command "$name.cmd", "$name.exe" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { $c.Source } else { $null }
  }

  # 외부 프로그램 실행. git 은 정상 진행 안내도 stderr 로 내보내므로 여기서만 "Continue" 로 두고,
  # 출력은 모아 두었다가 실패했을 때만 보여 준다. 성패는 종료 코드로만 판단한다.
  function Run([string]$exe, [string[]]$argv) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      $out = (& $exe @argv 2>&1 | ForEach-Object { "$_" }) -join "`n"
      $code = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $prev
    }
    [pscustomobject]@{ Code = $code; Output = $out }
  }

  try {
    $git = Find-App git
    if (-not $git) { Fail "git이 없습니다. https://git-scm.com/downloads 에서 설치한 뒤 다시 실행해 주세요." }
    $node = Find-App node
    if (-not $node) { Fail "Node.js 가 없습니다. 바이브 코딩 모듈 1강의 개발 환경 설치(nvm-windows + Node.js LTS)를 먼저 마친 뒤 다시 실행해 주세요." }
    $nodeVersion = & $node --version
    if ([version]($nodeVersion -replace "^v", "") -lt [version]"18.14.0") { Fail "Node.js 18.14 이상이 필요합니다. Node.js LTS를 다시 설치해 주세요." }
    Say ("Node.js " + $nodeVersion + " 사용")

    # 앱 폴더만 갱신한다. 데이터 폴더(.token-lab 바로 아래)는 지우지 않는다.
    New-Item -ItemType Directory -Force -Path $HomeDir | Out-Null
    $NewDir = Join-Path $HomeDir "app.new"
    $ready = $false
    $hadApp = Test-Path (Join-Path $Dest ".git")
    if ($hadApp) {
      Say "이전 설치를 최신으로 갱신합니다."
      $r = Run $git @("-C", $Dest, "fetch", "--depth", "1", "--quiet", "origin", "HEAD")
      if ($r.Code -eq 0) { $r = Run $git @("-C", $Dest, "reset", "--hard", "--quiet", "FETCH_HEAD") }
      $ready = ($r.Code -eq 0) -and (Test-Path (Join-Path $Dest $AppRel))
    }
    if (-not $ready) {
      Say "도구를 내려받습니다."
      # 임시 폴더에 받아 두고, 성공했을 때만 앱 폴더를 바꿔 끼운다. 실패하면 기존 앱은 그대로 둔다.
      if (Test-Path $NewDir) { Remove-Item -Recurse -Force $NewDir }
      $r = Run $git @("clone", "--depth", "1", "--quiet", $RepoUrl, $NewDir)
      if ($r.Code -eq 0 -and (Test-Path (Join-Path $NewDir $AppRel))) {
        if (Test-Path $Dest) { Remove-Item -Recurse -Force $Dest }
        Move-Item -Path $NewDir -Destination $Dest
      } else {
        if (Test-Path $NewDir) { Remove-Item -Recurse -Force $NewDir }
        if ($hadApp -and (Test-Path (Join-Path $Dest $AppRel))) {
          Write-Host "    갱신에 실패했어요. 인터넷 연결을 확인해 주세요. 기존에 설치된 버전은 그대로 사용할 수 있어요." -ForegroundColor Yellow
        } else {
          Fail "내려받기에 실패했습니다. 인터넷 연결과 저장소 주소를 확인해 주세요." $r.Output
        }
      }
    }
    # 이 도구는 의존 패키지가 없어서 npm install 이 필요 없다.

    # token-lab.cmd 에는 사용자 폴더 경로를 직접 적지 않는다. 이 파일이 있는 폴더(%~dp0, 곧 <홈>\.local\bin)를
    # 기준으로 <홈>\.token-lab\app 을 찾으므로, 사용자 이름이 한글이어도 파일에는 ASCII 만 들어간다.
    New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
    $wrapper = "@echo off`r`n" + 'node "%~dp0..\..\.token-lab\app\' + $AppRel + '" --open %*'
    Set-Content -Path (Join-Path $BinDir "token-lab.cmd") -Value $wrapper -Encoding ASCII
    Say "한 줄 명령 등록: $BinDir\token-lab.cmd"

    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    if ($userPath -notlike "*$BinDir*") {
      [Environment]::SetEnvironmentVariable("Path", "$BinDir;$userPath", "User")
      Say "PATH 에 $BinDir 을 추가했습니다."
    }
    # 지금 이 창에서도 바로 token-lab 을 쓸 수 있게 한다.
    if ($env:Path -notlike "*$BinDir*") { $env:Path = "$BinDir;$env:Path" }

    Write-Host ""
    Say "설치가 끝났습니다."
    Write-Host "    token-lab  을 입력하면 브라우저에 화면이 뜹니다."
  } catch {
    Write-Host ""
    Write-Host "[실패] " $_.Exception.Message -ForegroundColor Red
    Write-Host "    이 창의 내용을 강사에게 보여 주세요." -ForegroundColor Red
  }
}
