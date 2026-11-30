#!/usr/bin/env bash
# 토큰 실험실(token-lab) 설치 스크립트 (macOS / 리눅스 / WSL / Git Bash)
# 설치 후 "token-lab" 한 명령으로 웹 화면을 띄웁니다.
# 저장소: woochoi/my-labs 의 token-lab/ 폴더. 바꾸려면 TOKEN_LAB_REPO(계정/저장소 또는 git 주소 전체)와
# TOKEN_LAB_SUBDIR(저장소 안의 앱 폴더, 저장소 루트면 빈 값)를 쓴다.
set -euo pipefail

REPO="${TOKEN_LAB_REPO:-woochoi/my-labs}"
SUBDIR="${TOKEN_LAB_SUBDIR-token-lab}"
# 데이터 폴더(config.json, vllm 기록)와 앱 폴더를 나눈다. 재설치해도 데이터 폴더는 건드리지 않는다.
HOME_DIR="${HOME}/.token-lab"
DEST="${HOME_DIR}/app"
# 저장소 전체를 DEST 에 받고, 실제 앱은 그 안의 SUBDIR 에 있다.
APP_REL="${SUBDIR:+$SUBDIR/}token_lab.mjs"
NVM_VERSION="v0.40.8"

case "$REPO" in
  *://*|/*) REPO_URL="$REPO" ;;
  *)        REPO_URL="https://github.com/${REPO}.git" ;;
esac

say()  { printf '\033[1;34m[설치]\033[0m %s\n' "$*"; }
fail() { TOKEN_LAB_FAILED=1; printf '\033[1;31m[실패]\033[0m %s\n' "$*" >&2; exit 1; }

# set -e 로 중간에 끝나더라도 아무 말 없이 끝나지 않도록 마지막에 알린다.
# 130·143 은 Ctrl+C 등으로 직접 멈춘 경우라 알리지 않는다.
on_exit() {
  local code=$?
  case "$code" in 0|130|143) return ;; esac
  if [ -z "${TOKEN_LAB_FAILED:-}" ]; then
    printf '\033[1;31m[실패]\033[0m 설치가 중간에 멈췄습니다 (종료 코드 %s). 이 메시지와 위 출력을 강사에게 보여 주세요.\n' "$code" >&2
  fi
}
trap on_exit EXIT

command -v git >/dev/null 2>&1 || fail "git이 없습니다. https://git-scm.com/downloads 에서 설치한 뒤 다시 실행해 주세요."

# ---- Node.js 18.14 이상 확인 (nvm 으로 설치된 환경이라면 새 셸에서 로드) ----
load_nvm() {
  local nvm_dir="${NVM_DIR:-$HOME/.nvm}"
  # shellcheck disable=SC1091
  if [ -s "$nvm_dir/nvm.sh" ]; then . "$nvm_dir/nvm.sh"; fi
}
load_nvm

have_node() {
  command -v node >/dev/null 2>&1 || return 1
  node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 18 || (major === 18 && minor >= 14) ? 0 : 1)'
}

if ! have_node; then
  if [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ] || [ -s "$HOME/.nvm/nvm.sh" ]; then
    say "nvm 으로 Node.js LTS 를 설치합니다."
    nvm install --lts >/dev/null
    nvm use --lts >/dev/null
  else
    say "Node.js LTS 를 nvm 으로 설치합니다. (공식 설치 스크립트)"
    curl -o- "https://raw.githubusercontent.com/nvm-sh/nvm/${NVM_VERSION}/install.sh" | bash
    load_nvm
    nvm install --lts >/dev/null
    nvm use --lts >/dev/null
  fi
fi
have_node || fail "Node.js 18.14 이상이 필요합니다. 바이브 코딩 모듈 1강의 개발 환경 설치를 먼저 마친 뒤 다시 실행해 주세요."
say "Node.js $(node --version) 사용"

# ---- 내려받기 (앱 폴더만 다룬다. 데이터 폴더는 지우지 않는다) ----
# 주소가 틀렸거나 비공개 저장소여도 아이디/비밀번호를 묻지 말고 바로 실패하게 한다.
export GIT_TERMINAL_PROMPT=0
mkdir -p "$HOME_DIR"
NEW_DIR="${HOME_DIR}/app.new"
fresh_clone() { # 임시 폴더에 받아 두고, 성공했을 때만 앱 폴더를 바꿔 끼운다
  rm -rf "$NEW_DIR"
  if git clone --depth 1 "$REPO_URL" "$NEW_DIR" >/dev/null 2>&1 && [ -f "$NEW_DIR/$APP_REL" ]; then
    rm -rf "$DEST"
    mv "$NEW_DIR" "$DEST"
    return 0
  fi
  rm -rf "$NEW_DIR"
  return 1
}
if [ -d "$DEST/.git" ]; then
  say "이전 설치를 최신으로 갱신합니다."
  if ! git -C "$DEST" pull --ff-only >/dev/null 2>&1 || [ ! -f "$DEST/$APP_REL" ]; then
    say "갱신이 안 돼서 새로 내려받습니다."
    if ! fresh_clone; then
      echo "    갱신에 실패했어요. 인터넷 연결을 확인해 주세요. 기존에 설치된 버전은 그대로 사용할 수 있어요." >&2
    fi
  fi
else
  say "도구를 내려받습니다."
  fresh_clone || fail "내려받기에 실패했습니다. 인터넷 연결과 저장소 주소를 확인해 주세요."
fi
# 이 도구는 의존 패키지가 없어서 npm install 이 필요 없다.

# ---- 한 줄 명령 등록 ----
BIN_DIR="${HOME}/.local/bin"
mkdir -p "$BIN_DIR"
# 설치할 때 쓴 node 위치를 적어 둔다. 새 터미널 PATH 에 node 가 없을 때 이 경로로 실행한다.
NODE_FALLBACKS="$(printf '%q ' "$(command -v node)" "$(node -p 'process.execPath')")"
cat > "$BIN_DIR/token-lab" <<WRAP
#!/usr/bin/env bash
# 토큰 실험실 실행기
export PATH="\${NVM_DIR:-\$HOME/.nvm}/versions/node/\$(ls -1 "\${NVM_DIR:-\$HOME/.nvm}/versions/node" 2>/dev/null | sort -V | tail -1)/bin:\$PATH"
node_cmd=node
if ! command -v node >/dev/null 2>&1; then
  node_cmd=
  for candidate in $NODE_FALLBACKS; do
    if [ -x "\$candidate" ]; then node_cmd="\$candidate"; break; fi
  done
  if [ -z "\$node_cmd" ]; then
    echo "[실패] Node.js 를 찾지 못했습니다. 'node --version' 이 되는 터미널에서 token-lab 을 실행하거나, 설치 명령을 다시 실행해 주세요." >&2
    exit 1
  fi
fi
exec "\$node_cmd" "\$HOME/.token-lab/app/$APP_REL" --open "\$@"
WRAP
chmod +x "$BIN_DIR/token-lab" "$DEST/$APP_REL"

# 기본 Mac(zsh)에서는 ~/.local/bin 이 PATH 에 없다. 설정 파일에 한 줄을 넣어 둔다(이미 있으면 건너뜀).
# 설치 스크립트는 bash 로 실행되므로 로그인 셸은 SHELL 로 확인한다.
NEED_PATH_NOTE=""
register_launcher_path() {
  case ":$PATH:" in
    *":$BIN_DIR:"*) return ;;
  esac
  NEED_PATH_NOTE=1
  local rc path_line='export PATH="$HOME/.local/bin:$PATH"'
  case "${SHELL:-}" in
    */zsh|zsh) rc="$HOME/.zshrc" ;;
    */bash|bash)
      rc="$HOME/.bashrc"
      if [ "$(uname -s)" = Darwin ]; then
        rc="$HOME/.bash_profile"
        # 로그인 셸이 이미 읽는 파일을 새 파일로 가리지 않는다.
        if [ ! -f "$rc" ]; then
          if [ -f "$HOME/.bash_login" ]; then rc="$HOME/.bash_login"
          elif [ -f "$HOME/.profile" ]; then rc="$HOME/.profile"; fi
        fi
      fi
      ;;
    *) rc="$HOME/.profile" ;;
  esac
  if [ ! -f "$rc" ] || ! grep -Fqx "$path_line" "$rc"; then
    printf '\n%s\n' "$path_line" >> "$rc"
  fi
  PATH_RC="$rc"
}
register_launcher_path

echo
say "설치가 끝났습니다."
if [ -n "$NEED_PATH_NOTE" ]; then
  echo "    PATH 설정을 ${PATH_RC} 에 추가했습니다. 새 터미널을 열면 바로 token-lab 을 쓸 수 있어요."
  echo '    지금 이 창에서 바로 실행하려면 "$HOME/.local/bin/token-lab"을 입력하세요.'
  echo '    (새 터미널에서도 안 되면 이 한 줄을 터미널 설정 파일에 직접 추가하세요: export PATH="$HOME/.local/bin:$PATH")'
fi
echo "    새 터미널에서 token-lab을 입력하면 브라우저에 화면이 뜹니다."
echo "    이미 token-lab 이 실행 중이면 포트가 자동으로 옆 번호로 옮겨 갑니다."
