#!/bin/bash
# 整个服务持锁；业务进程降权，root只执行固定路径的发布助手。
set -euo pipefail
case "${1:-}" in
  daily|weekly|health) ;;
  *) printf '%s\n' 'unsupported-maintenance-kind' >&2; exit 64 ;;
esac
unset LD_PRELOAD LD_LIBRARY_PATH PYTHONPATH PYTHONHOME NODE_OPTIONS BASH_ENV ENV
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
cd /srv/china-underground-idol/maintenance/workspace/work/phase3-20260909
if ! /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 IDOL_MEDIA_VAULT="${IDOL_MEDIA_VAULT:-0}" /usr/bin/python3 -I /usr/local/libexec/idol-maintenance-publish.py --check-maintenance; then
  # 暂停健康入口只读报告；绝不继续调用 publisher 或消费发布回执。
  if [ "$1" = health ]; then
    /usr/sbin/runuser -u idol-maint -- /usr/bin/env PATH=/srv/china-underground-idol/maintenance/vendor/node-v22.23.4/bin:/srv/china-underground-idol/maintenance/vendor/npm-10.9.9/bin:/usr/sbin:/usr/bin:/sbin:/bin /srv/china-underground-idol/maintenance/vendor/node-v22.23.4/bin/node --experimental-strip-types private/server/runner.ts health
    exit 0
  fi
  exit 75
fi
/usr/sbin/runuser -u idol-maint -- /usr/bin/env PATH=/srv/china-underground-idol/maintenance/vendor/node-v22.23.4/bin:/srv/china-underground-idol/maintenance/vendor/npm-10.9.9/bin:/usr/sbin:/usr/bin:/sbin:/bin /srv/china-underground-idol/maintenance/vendor/node-v22.23.4/bin/node --experimental-strip-types private/server/runner.ts "$1"
/usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG=C.UTF-8 IDOL_MEDIA_VAULT="${IDOL_MEDIA_VAULT:-0}" /usr/bin/python3 -I /usr/local/libexec/idol-maintenance-publish.py
/usr/sbin/runuser -u idol-maint -- /usr/bin/env PATH=/srv/china-underground-idol/maintenance/vendor/node-v22.23.4/bin:/srv/china-underground-idol/maintenance/vendor/npm-10.9.9/bin:/usr/sbin:/usr/bin:/sbin:/bin /srv/china-underground-idol/maintenance/vendor/node-v22.23.4/bin/node --experimental-strip-types private/server/runner.ts publish-result
