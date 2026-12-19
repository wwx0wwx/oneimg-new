#!/usr/bin/env bash
# 单机快照。备份期间请暂停写入，跨文件提交不能靠 rsync 实现原子性。
# 增量复用前按内容校验（--checksum），并在暂存副本上用独立源站 SHA-256 清单逐项核对，
# 防止历史快照静默损坏经 --link-dest 污染新快照。
set -euo pipefail
umask 077
source_root=$(realpath -e "${ONEIMG_DATA_DIR:-/app}")
root=$(realpath -m "${BACKUP_ROOT:-/root/oneimg-backups}")
[[ "$root" != "$source_root" && "$root/" != "$source_root/"* ]] || exit 1
[[ -d "$source_root/uploads" && -d "$source_root/db" ]] || exit 1
if [[ "${ALLOW_LIVE_BACKUP:-0}" != "1" ]]; then
  for pid_dir in /proc/[0-9]*; do
    [[ -r "$pid_dir/cmdline" && -r "$pid_dir/environ" ]] || continue
    if tr '\0' ' ' < "$pid_dir/cmdline" 2>/dev/null | grep -q 'output/server/index\.mjs'; then
      data_env=$(tr '\0' '\n' < "$pid_dir/environ" 2>/dev/null | sed -n 's/^ONEIMG_DATA_DIR=//p' | head -n 1 || true)
      pid_root=$(realpath -m "${data_env:-/app}" 2>/dev/null || echo "/app")
      if [[ "$pid_root" == "$source_root" ]]; then
        echo "警告：检测到 OneImg 进程正在使用 $source_root，请先停写后备份（确认安全时可设 ALLOW_LIVE_BACKUP=1）" >&2
        exit 1
      fi
    fi
  done
fi
mkdir -p "$root"
exec 9>"$root/.lock"
flock -n 9
stage=$(mktemp -d "$root/.building.XXXXXXXX")
source_sums=$(mktemp "$root/.source-sums.XXXXXXXX")
trap 'rm -rf -- "$stage" "$source_sums"' EXIT

# 1. 在停写的健康源上独立生成内容清单（含 db/*.db 与 uploads/*）
(
  cd "$source_root"
  find db -maxdepth 1 -type f -name '*.db' -print0
  find uploads -type f -print0
) | sort -z | (cd "$source_root" && xargs -0 -r sha256sum) > "$source_sums"

mkdir "$stage/db" "$stage/uploads"
cp -a "$source_root/db/"*.db "$stage/db/"

# 2. 选取最近一个已验证快照作为硬链接候选；rsync 必须按内容校验（--checksum），
#    避免历史快照发生同大小/同时间戳静默损坏后被错误复用。
args=()
prev_dir=""
for previous in "$root"/20??????_??????; do
  if [[ ! -L "$previous" && -f "$previous/.oneimg-verified" && -d "$previous/uploads" ]]; then
    prev_dir="$previous"
    args=(--checksum --link-dest="$previous/uploads")
  fi
done
rsync -a "${args[@]}" "$source_root/uploads/" "$stage/uploads/"

# 3. 与源站独立 SHA-256 清单逐项比对（防止源在备份中被改写或历史硬链接损坏渗入）
(
  cd "$stage"
  sha256sum --quiet -c "$source_sums"
)
# 确保 stage 没有多出未列入源清单的文件
stage_files=$(cd "$stage" && { find db -maxdepth 1 -type f -name '*.db' -print0; find uploads -type f -print0; } | sort -z | tr '\0' '\n')
source_files=$(sed -E 's/^[0-9a-f]{64}  //' "$source_sums" | sort)
if [[ "$stage_files" != "$source_files" ]]; then
  echo "备份校验失败：暂存文件集合与源清单不一致" >&2
  exit 1
fi

# 4. 数据库结构与内容一致性检查
node "$(dirname "$0")/check-data.mjs" "$stage" --strict

# 5. 写入并自检快照清单（内容已与源站独立清单完全一致）
cp "$source_sums" "$stage/SHA256SUMS"
(
  cd "$stage"
  sha256sum --quiet -c SHA256SUMS
)
touch "$stage/.oneimg-verified"
target="$root/$(date -u +%Y%m%d_%H%M%S)"
[[ ! -e "$target" ]]
mv -T "$stage" "$target"
rm -f -- "$source_sums"
trap - EXIT

# 只轮换本脚本完成并验证过的快照，至少保留上一个恢复点。
for old in "$root"/20??????_??????; do
  [[ "$old" != "$target" && ! -L "$old" && -f "$old/.oneimg-verified" ]] || continue
  [[ "$prev_dir" != "$old" ]] || continue
  if [[ -n "$(find "$old" -maxdepth 0 -mtime +7 -print)" ]]; then rm -r -- "$old"; fi
done
echo "备份完成 $target"
