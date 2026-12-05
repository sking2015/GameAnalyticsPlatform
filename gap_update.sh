#!/usr/bin/env bash
set -Eeuo pipefail

usage() { echo '用法: ./gap_update.sh [--test | --production]'; }
target=test
case "${1:-}" in
  '') ;;
  --test) target=test ;;
  --production) target=production ;;
  -h|--help) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac
if (( $# > 1 )); then usage >&2; exit 2; fi
cd "$(dirname "$(readlink -f "$0")")"
root=$(pwd -P)
if [[ $target == test ]]; then
  service=game-analytics-test; binary=/opt/game-analytics/analytics-test
  dashboard=/opt/game-analytics/dashboard-test; base=/analytics-test/; port=18788
else
  service=game-analytics; binary=/opt/game-analytics/analytics
  dashboard=/opt/game-analytics/dashboard; base=/analytics/; port=18787
fi
if (( EUID == 0 )); then privileged=(); else privileged=(sudo); fi
for cmd in git go npm curl systemctl flock; do command -v "$cmd" >/dev/null || { echo "缺少命令: $cmd" >&2; exit 1; }; done
exec 9>/tmp/gap-update.lock
flock -n 9 || { echo '另一个 GAP 更新正在进行。' >&2; exit 1; }
[[ $(git branch --show-current) == main ]] || { echo '请先切换到 main 分支。' >&2; exit 1; }
git diff --quiet && git diff --cached --quiet || { echo '存在未提交的已跟踪文件变更，请先处理。' >&2; exit 1; }
echo "更新 $target 环境：获取最新代码"
git fetch origin main
git merge --ff-only origin/main
revision=$(git rev-parse --short HEAD)
mkdir -p "$root/.local"
stage=$(mktemp -d "$root/.local/gap-update.XXXXXXXX")
backup=''
deploy_started=0
success=0
cleanup() {
  status=$?
  trap - EXIT
  if (( deploy_started && ! success )); then
    echo '部署失败，正在恢复上一版本。' >&2
    "${privileged[@]}" systemctl stop "$service" || true
    if "${privileged[@]}" test -e "$dashboard"; then
      "${privileged[@]}" mv "$dashboard" "$backup/failed-dashboard" || true
    fi
    if ! "${privileged[@]}" cp -a "$backup/binary" "$binary" || ! "${privileged[@]}" cp -a "$backup/dashboard" "$dashboard"; then
      echo "恢复文件失败，备份位于 $backup" >&2
    elif ! "${privileged[@]}" systemctl start "$service"; then
      echo "恢复服务失败，备份位于 $backup" >&2
    else
      echo "已恢复原文件并启动服务，备份位于 $backup" >&2
    fi
  fi
  rm -rf -- "$stage"
  exit "$status"
}
trap cleanup EXIT
(cd server && go test ./... && go build -o "$stage/analytics" ./cmd/analytics)
(cd dashboard && npm ci && npm run build -- --base "$base" --configLoader native --outDir "$stage/dashboard")
"${privileged[@]}" systemctl cat "$service" >/dev/null
"${privileged[@]}" test -f "$binary"
"${privileged[@]}" test -d "$dashboard"
backup=$("${privileged[@]}" mktemp -d /opt/game-analytics/update-backup.XXXXXXXX)
"${privileged[@]}" cp -a "$binary" "$backup/binary"
"${privileged[@]}" cp -a "$dashboard" "$backup/dashboard"
echo "备份: $backup；正在更新 $service"
deploy_started=1
"${privileged[@]}" systemctl stop "$service"
"${privileged[@]}" install -m 755 "$stage/analytics" "$binary"
# Remove old assets as a whole, then install the matched frontend version.
"${privileged[@]}" mv "$dashboard" "$backup/previous-dashboard"
"${privileged[@]}" install -d -m 755 "$dashboard"
"${privileged[@]}" cp -a "$stage/dashboard/." "$dashboard/"
"${privileged[@]}" systemctl start "$service"
ready=0
for ((attempt=0; attempt<30; attempt++)); do
  if "${privileged[@]}" systemctl is-active --quiet "$service" && curl -fsS --max-time 3 -H 'X-Forwarded-Proto: https' "http://127.0.0.1:$port/health/live" >/dev/null && curl -fsS --max-time 3 -H 'X-Forwarded-Proto: https' "http://127.0.0.1:$port/health/ready" >/dev/null; then ready=1; break; fi
  sleep 1
done
(( ready )) || { echo '服务未通过健康检查。' >&2; exit 1; }
success=1
echo "部署完成：$target，版本 $revision，服务 $service 已就绪。"
