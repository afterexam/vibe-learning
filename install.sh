#!/bin/bash
# Vibe Learning：安装，或者更新到最新（只支持 Mac）。
#
#   curl -fsSL https://raw.githubusercontent.com/afterexam/vibe-learning/main/install.sh | bash
#
# 做的事：
#   1. 确认这台 Mac 上装了 Claude Code
#   2. 把程序放到 ~/.claude/skills/vibe-learning/（它同时是一个 Claude Code skill，打 /vibe-learning 就能用）
#   3. 找一个 18 版以上的 Node；没有就下载官方的一份，只放在 ~/.vibe-learning/_node/，不动系统
#   4. 运行 setup.mjs：在「应用程序」里做 Vibe Learning 图标、桌面放一个快捷方式、打开首页
# 学习记录在 ~/.vibe-learning/，更新时不动。
#
# 测试用的环境变量（平时不用）：VIBE_LEARNING_SOURCE（从本地文件夹装，不下载）、VIBE_LEARNING_VERSION（固定 GitHub Releases 版本标签，如 v1.0.0）、
# VIBE_LEARNING_SHA256（归档 SHA-256 校验值）、VIBE_LEARNING_DIR（装到哪）、VIBE_LEARNING_HOME（数据目录）、
# VIBE_LEARNING_APP_DIR、VIBE_LEARNING_DESKTOP、VIBE_LEARNING_NO_OPEN、VIBE_LEARNING_NODE_DOWNLOAD
set -euo pipefail

# 整个脚本包在 main 里：用 curl … | bash 运行时，bash 先读完整个脚本再执行
main() {

  REPO="afterexam/vibe-learning"
  BRANCH="main"
  VERSION="${VIBE_LEARNING_VERSION:-}"
  EXPECTED_SHA256="${VIBE_LEARNING_SHA256:-}"
  DIR="${VIBE_LEARNING_DIR:-$HOME/.claude/skills/vibe-learning}"
  DATA="${VIBE_LEARNING_HOME:-$HOME/.vibe-learning}"
  NODE_MAJOR=22
  TMP=""
  TMPN=""

  cleanup() {
    if [ -n "$TMP" ]; then rm -rf "$TMP"; fi
    if [ -n "$TMPN" ]; then rm -rf "$TMPN"; fi
  }
  trap cleanup EXIT

  step() { printf '\n▶ %s\n' "$*"; }
  fail() { printf '\n✗ 没装好：%s\n' "$*" >&2; exit 1; }
  normalize_sha256() { printf '%s' "$1" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]'; }
  sha256_file() { shasum -a 256 "$1" | awk '{print tolower($1)}'; }
  parse_sha256_manifest() {
    printf '%s\n' "$1" | tr -d '\r' | awk -v f="$2" '{ sub(/^\*/, "", $2); if ($2 == f) { print tolower($1); exit } }'
  }
  verify_archive_sha256() {
    local file="$1" want actual
    want="$(normalize_sha256 "$2")"
    [ -n "$want" ] || { rm -f "$file"; fail "缺少期望的 SHA-256 校验值。"; }
    actual="$(sha256_file "$file")"
    if [ "$actual" != "$want" ]; then
      rm -f "$file"
      fail "下载文件校验失败（期望 $want，实际 $actual）。"
    fi
  }

  [ "$(uname -s)" = "Darwin" ] || fail "Vibe Learning 目前只支持 Mac。"

  # ---------- 1. Claude Code ----------
  step "检查 Claude Code"
  CLAUDE="$(command -v claude 2>/dev/null || true)"
  for c in "$HOME/.local/bin/claude" "$HOME/.claude/local/claude" /opt/homebrew/bin/claude /usr/local/bin/claude; do
    if [ -z "$CLAUDE" ] && [ -x "$c" ]; then CLAUDE="$c"; fi
  done
  [ -n "$CLAUDE" ] || fail "这台电脑上找不到 Claude Code。先装好它并登录（https://claude.com/claude-code），再运行一次。"
  # 图标会记下现在的 PATH，确保里面有 claude
  export PATH="$(dirname "$CLAUDE"):$PATH"
  echo "  找到了：$CLAUDE"

  # ---------- 2. 程序 ----------
  step "下载 Vibe Learning"
  mkdir -p "$(dirname "$DIR")"
  if [ -e "$DIR" ] && [ ! -f "$DIR/serve.mjs" ]; then
    fail "$DIR 已经有别的东西了（不是 Vibe Learning）。挪走它再运行一次。"
  fi
  can_git() { /usr/bin/xcode-select -p >/dev/null 2>&1 && command -v git >/dev/null 2>&1; }
  if [ -n "${VIBE_LEARNING_SOURCE:-}" ]; then
    mkdir -p "$DIR"
    rsync -a --delete --exclude .git --exclude local "$VIBE_LEARNING_SOURCE/" "$DIR/"
    echo "  从 $VIBE_LEARNING_SOURCE 复制好了"
  elif [ -n "$VERSION" ]; then
    TMP="$(mktemp -d)"
    ARCHIVE="vibe-learning-${VERSION}.tar.gz"
    RELEASE_BASE="https://github.com/$REPO/releases/download/$VERSION"
    want="$(normalize_sha256 "$EXPECTED_SHA256")"
    if [ -z "$want" ]; then
      sums="$(curl -fsSL --retry 3 --retry-delay 2 --retry-all-errors --max-time 60 "$RELEASE_BASE/SHA256SUMS.txt")" \
        || fail "下载 $VERSION 的 SHA256SUMS.txt 失败，看看版本号和网络。"
      want="$(parse_sha256_manifest "$sums" "$ARCHIVE")"
      [ -n "$want" ] || fail "在 SHA256SUMS.txt 中找不到 $ARCHIVE 的校验值。"
    fi
    curl -fsSL --retry 3 --retry-delay 2 --retry-all-errors --max-time 300 -o "$TMP/$ARCHIVE" "$RELEASE_BASE/$ARCHIVE" \
      || { rm -f "$TMP/$ARCHIVE"; fail "下载 $VERSION 失败，看看版本号和网络。"; }
    verify_archive_sha256 "$TMP/$ARCHIVE" "$want"
    tar -xzf "$TMP/$ARCHIVE" -C "$TMP" || { rm -f "$TMP/$ARCHIVE"; fail "解压 $ARCHIVE 失败。"; }
    rm -f "$TMP/$ARCHIVE"
    if [ -f "$TMP/serve.mjs" ]; then
      SRC="$TMP"
    else
      SRC="$(find "$TMP" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
    fi
    [ -n "$SRC" ] && [ -f "$SRC/serve.mjs" ] || fail "下载下来的东西不对。"
    mkdir -p "$DIR"
    rsync -a --delete --exclude .git --exclude local "$SRC/" "$DIR/"
    echo "  已校验并下载 $VERSION"
  elif [ -n "$EXPECTED_SHA256" ]; then
    TMP="$(mktemp -d)"
    ARCHIVE="vibe-learning.tar.gz"
    curl -fsSL --retry 3 --retry-delay 2 --retry-all-errors --max-time 300 -o "$TMP/$ARCHIVE" "https://codeload.github.com/$REPO/tar.gz/refs/heads/$BRANCH" \
      || { rm -f "$TMP/$ARCHIVE"; fail "下载失败，看看网络（上 GitHub 要开代理的话，先打开代理）。"; }
    verify_archive_sha256 "$TMP/$ARCHIVE" "$EXPECTED_SHA256"
    tar -xzf "$TMP/$ARCHIVE" -C "$TMP" || { rm -f "$TMP/$ARCHIVE"; fail "解压失败。"; }
    rm -f "$TMP/$ARCHIVE"
    SRC="$(find "$TMP" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
    [ -n "$SRC" ] && [ -f "$SRC/serve.mjs" ] || fail "下载下来的东西不对。"
    mkdir -p "$DIR"
    rsync -a --delete --exclude .git --exclude local "$SRC/" "$DIR/"
    echo "  已校验并下载好了"
  elif [ -d "$DIR/.git" ] && can_git; then
    git -C "$DIR" pull --ff-only --quiet || fail "$DIR 里的文件改过，没法自动更新。用 git 自己合并一下，或者删掉这个文件夹再装。"
    echo "  更新好了"
  elif [ ! -e "$DIR" ] && can_git; then
    git clone --quiet --depth 1 -b "$BRANCH" "https://github.com/$REPO.git" "$DIR" || fail "下载失败，看看网络（上 GitHub 要开代理的话，先打开代理）。"
    echo "  下载好了"
  else
    # 没有 git（新 Mac 上常见）：下载压缩包
    TMP="$(mktemp -d)"
    curl -fsSL "https://codeload.github.com/$REPO/tar.gz/refs/heads/$BRANCH" | tar -xz -C "$TMP" \
      || fail "下载失败，看看网络（上 GitHub 要开代理的话，先打开代理）。"
    SRC="$(find "$TMP" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
    [ -f "$SRC/serve.mjs" ] || fail "下载下来的东西不对。"
    mkdir -p "$DIR"
    rsync -a --delete --exclude .git --exclude local "$SRC/" "$DIR/"
    echo "  下载好了"
  fi

  # ---------- 3. Node ----------
  step "检查 Node"
  node_ok() { [ -x "$1" ] && [ "$("$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 18 ]; }
  NODE=""
  # VIBE_LEARNING_NODE_DOWNLOAD=1：测试用，不管有没有 Node 都下载一份
  if [ -z "${VIBE_LEARNING_NODE_DOWNLOAD:-}" ]; then
    for n in "$DATA/_node/bin/node" "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node; do
      if [ -z "$NODE" ] && [ -n "$n" ] && node_ok "$n"; then NODE="$n"; fi
    done
  fi
  if [ -z "$NODE" ]; then
    case "$(uname -m)" in arm64) ARCH=arm64 ;; x86_64) ARCH=x64 ;; *) fail "不认识这台 Mac 的芯片：$(uname -m)" ;; esac
    TMPN="$(mktemp -d)"
    got=""
    # 官方源连不上时，换国内的镜像（内容一样，下面会对校验码）
    for base in "https://nodejs.org/dist/latest-v$NODE_MAJOR.x" "https://npmmirror.com/mirrors/node/latest-v$NODE_MAJOR.x"; do
      echo "  没有合适的 Node，从 $(echo "$base" | cut -d/ -f3) 下载一份（只给 Vibe Learning 用）"
      sums="$(curl -fsSL --retry 3 --retry-delay 2 --retry-all-errors --max-time 60 "$base/SHASUMS256.txt")" || continue
      file="$(printf '%s\n' "$sums" | tr -d '\r' | awk -v a="darwin-$ARCH.tar.gz" '{ sub(/^\*/, "", $2); if ($2 ~ a"$") { print $2; exit } }')"
      want="$(parse_sha256_manifest "$sums" "$file")"
      [ -n "$file" ] && [ -n "$want" ] || continue
      curl -fsSL --retry 3 --retry-delay 2 --retry-all-errors --max-time 900 -o "$TMPN/$file" "$base/$file" || { rm -f "$TMPN/$file"; continue; }
      [ "$(sha256_file "$TMPN/$file")" = "$want" ] || { echo "  校验码对不上，换一个源"; rm -f "$TMPN/$file"; continue; }
      got="$TMPN/$file"; break
    done
    [ -n "$got" ] || fail "Node 下载失败，看看网络。也可以自己从 https://nodejs.org 装好 Node，再运行一次。"
    rm -rf "$DATA/_node"; mkdir -p "$DATA/_node"
    tar -xzf "$got" -C "$DATA/_node" --strip-components 1
    rm -rf "$TMPN"; TMPN=""
    NODE="$DATA/_node/bin/node"
    node_ok "$NODE" || fail "Node 装上了却运行不了：$NODE"
  fi
  echo "  用这个：${NODE}（$("$NODE" -v)）"

  # ---------- 4. 图标、快捷方式、打开 ----------
  step "做图标，打开首页"
  "$NODE" "$DIR/setup.mjs"
}

main "$@"
