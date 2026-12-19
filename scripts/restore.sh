#!/usr/bin/env bash
set -euo pipefail
umask 077
snapshot=$(realpath -e "${1:?请指定快照}")
dest=$(realpath -m "${2:?请指定尚不存在的恢复目录}")
[[ ! -e "$dest" && ! -L "$dest" && -f "$snapshot/.oneimg-verified" ]] || exit 1
stage=$(mktemp -d "$(dirname "$dest")/.restore.XXXXXXXX")
trap 'rm -r -- "$stage"' EXIT
cp -a "$snapshot/db" "$snapshot/uploads" "$stage/"
(cd "$stage"; sha256sum --quiet -c "$snapshot/SHA256SUMS")
node "$(dirname "$0")/check-data.mjs" "$stage" --strict
mv -Tn "$stage" "$dest"
[[ ! -e "$stage" ]]
trap - EXIT
echo "已恢复到 $dest，请检查服务账号的目录权限并单独配置外置密钥"
