#!/usr/bin/env bash
# 单机快照。备份期间请暂停写入，跨文件提交不能靠 rsync 实现原子性。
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
trap 'rm -r -- "$stage"' EXIT
mkdir "$stage/db" "$stage/uploads"
cp -a "$source_root/db/"*.db "$stage/db/"
args=()
for previous in "$root"/20??????_??????; do
  if [[ -f "$previous/.oneimg-verified" && -d "$previous/uploads" ]]; then
    args=(--link-dest="$previous/uploads")
  fi
done
rsync -a "${args[@]}" "$source_root/uploads/" "$stage/uploads/"
node "$(dirname "$0")/check-data.mjs" "$stage" --strict
(
  cd "$stage"
  find db uploads -type f -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS
  sha256sum --quiet -c SHA256SUMS
)
touch "$stage/.oneimg-verified"
target="$root/$(date -u +%Y%m%d_%H%M%S)"
[[ ! -e "$target" ]]
mv -T "$stage" "$target"
trap - EXIT
# 只轮换本脚本完成并验证过的快照，至少保留上一个恢复点。
for old in "$root"/20??????_??????; do
  [[ "$old" != "$target" && ! -L "$old" && -f "$old/.oneimg-verified" ]] || continue
  [[ "${args[0]:-}" != "--link-dest=$old/uploads" ]] || continue
  if [[ -n "$(find "$old" -maxdepth 0 -mtime +7 -print)" ]]; then rm -r -- "$old"; fi
done
echo "备份完成 $target"
