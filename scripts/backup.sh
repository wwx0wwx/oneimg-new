#!/usr/bin/env bash
# 单机快照。备份期间请暂停写入，跨文件提交不能靠 rsync 实现原子性。
set -euo pipefail
umask 077
source_root=$(realpath -e "${ONEIMG_DATA_DIR:-/app}")
root=$(realpath -m "${BACKUP_ROOT:-/root/oneimg-backups}")
[[ "$root" != "$source_root" && "$root/" != "$source_root/"* ]] || exit 1
[[ -d "$source_root/uploads" && -d "$source_root/db" ]] || exit 1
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
