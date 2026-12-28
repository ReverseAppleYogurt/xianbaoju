#!/usr/bin/env bash
# 容器出站闸门（幂等 / 可回滚）。
#   Usage: sudo bash deploy/egress-guard.sh apply|rollback|check
#
# 为什么要精确到 /32：腾讯云内网镜像源 mirrors.tencentyun.com 解析到 169.254.0.3，
# 与云元数据 169.254.169.254 同属 169.254.0.0/16。粗暴封整个网段会让
# apt / npm 构建源不可达（Dockerfile 的 APT_MIRROR / NPM_REGISTRY 全靠它）。
# 同理 172.16.0.0/12 含 docker 网桥 172.18.0.0/16，必须先 RETURN 放行再 DROP。
#
# 只作用于 FORWARD 的 DOCKER-USER 链：宿主机自身访问 127.0.0.1:3000（nginx 反代）
# 走 OUTPUT/INPUT，不受影响；容器访问公网采集源也不受影响。
set -u

MODE="${1:-check}"
MARK="xbj-egress"

# @reboot cron 的 PATH 只有 /usr/bin:/bin，而 ip / docker / iptables 在 /usr/sbin：
# 脚本自己解析绝对路径，避免依赖调用方环境（独立评审 B2）。
IP_BIN="$(command -v ip || echo /usr/sbin/ip)"
DOCKER_BIN="$(command -v docker || echo /usr/bin/docker)"
IPTABLES_BIN="$(command -v iptables || echo /usr/sbin/iptables)"

resolve_net() {
  BRIDGE="$("$IP_BIN" -o link show 2>/dev/null | awk -F': ' '/br-[0-9a-f]+/{print $2; exit}' | cut -d@ -f1)"
  SUBNET="$("$DOCKER_BIN" network inspect xianbaoju_default --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}' 2>/dev/null || true)"
}
BRIDGE=""
SUBNET=""
if [ "$MODE" = "apply" ]; then
  # @reboot 时 docker.service 可能晚起，最多等 3 分钟；两个值必须同时拿到，缺一即失败。
  for _i in $(seq 1 90); do
    resolve_net
    [ -n "$BRIDGE" ] && [ -n "$SUBNET" ] && break
    sleep 2
  done
else
  # check / rollback 要快：解析一次，拿不到就由 check 的断言如实报 FAIL。
  resolve_net
fi

del_all() {
  # 按规则编号倒序删除，避开 iptables -S 对 -m comment / -j 的规范化差异。
  local nums
  nums="$("$IPTABLES_BIN" -L DOCKER-USER -n --line-numbers 2>/dev/null | awk '/\/\* '"$MARK"' \*\//{print $1}' | sort -rn)"
  for n in $nums; do
    "$IPTABLES_BIN" -D DOCKER-USER "$n" 2>/dev/null || true
  done
}

add_rule() {
  local spec="$1"
  "$IPTABLES_BIN" -A DOCKER-USER $spec -m comment --comment "$MARK" || {
    echo "FAIL  iptables -A failed for: $spec" >&2
    return 1
  }
}

# 先构建完整期望规则集再切换：只有全部 -A 成功才离开切换阶段。
# 任一失败时由调用方删除半套新规则并回放备份，不会留下「旧规则已 del_all、
# 新规则只装了一半」的半套出站闸门（元数据 DROP / RFC1918 DROP 丢失）。
apply_expected() {
  del_all
  local spec
  for spec in "$@"; do
    add_rule "$spec" || return 1
  done
}

# 回放 iptables -S 备份的 $MARK 规则，恢复切换前的规则集与顺序。
restore_rules() {
  local backup="$1" line
  del_all
  while IFS= read -r line; do
    case "$line" in
      "-A DOCKER-USER "*)
        # 去掉 -S 输出里的引号（变量展开不会二次剥引号），避免注释被回放成 ""xbj-egress""
        line="${line//\"/}"
        # iptables -S 输出须按空格拆词展开（-m comment --comment "xbj-egress"）
        # shellcheck disable=SC2086
        "$IPTABLES_BIN" -A ${line#-A } >/dev/null 2>&1 || echo "WARN  failed to restore rule: $line" >&2
        ;;
    esac
  done <<< "$backup"
}

case "$MODE" in
  apply)
    set -e
    if [ -z "$BRIDGE" ] || [ -z "$SUBNET" ]; then
      echo "FAIL  docker bridge/subnet not ready (bridge='$BRIDGE' subnet='$SUBNET')"
      exit 1
    fi
    # 切换前备份当前 $MARK 规则集（-S 行可直接按 -A 参数回放）
    backup="$("$IPTABLES_BIN" -S DOCKER-USER 2>/dev/null | grep -F -- "--comment \"$MARK\"" || true)"
    # 顺序即优先级：容器网桥内部通信先放行，再逐段 DROP。
    expected=(
      "-i $BRIDGE -d $SUBNET -j RETURN"
      "-i $BRIDGE -d 169.254.169.254/32 -j DROP"
      "-i $BRIDGE -d 10.0.0.0/8 -j DROP"
      "-i $BRIDGE -d 172.16.0.0/12 -j DROP"
      "-i $BRIDGE -d 192.168.0.0/16 -j DROP"
    )
    if ! apply_expected "${expected[@]}"; then
      restore_rules "$backup"
      echo "FAIL  egress-guard apply failed; previous rules restored" >&2
      exit 1
    fi
    echo "APPLIED bridge=$BRIDGE subnet=$SUBNET"
    "$IPTABLES_BIN" -S DOCKER-USER | grep "$MARK"
    ;;
  rollback)
    del_all
    echo "ROLLED_BACK"
    "$IPTABLES_BIN" -S DOCKER-USER | grep "$MARK" || echo "NO_XBJ_RULES_LEFT"
    ;;
  check)
    fail=0
    # 子网解析失败时 SUBNET='' 会让下面的 "-d $SUBNET" 退化成 "-d " 匹配任意 RETURN 规则而假绿
    # （2026-11-17 扫描 M1）：docker 未就绪必须如实 FAIL，不能当通过。
    if [ -z "$BRIDGE" ] || [ -z "$SUBNET" ]; then
      echo "FAIL  docker bridge/subnet not resolvable (bridge='$BRIDGE' subnet='$SUBNET')"
      exit 1
    fi
    rules="$("$IPTABLES_BIN" -S DOCKER-USER)"
    if echo "$rules" | grep -F -- "169.254.169.254/32" | grep -q -- "-j DROP"; then
      echo "PASS  metadata 169.254.169.254/32 blocked"
    else
      echo "FAIL  metadata egress not blocked"; fail=1
    fi
    for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do
      if echo "$rules" | grep -F -- "-d $net" | grep -q -- "-j DROP"; then
        echo "PASS  RFC1918 $net blocked"
      else
        echo "FAIL  RFC1918 $net not blocked"; fail=1
      fi
    done
    # 同一条规则里同时含子网与 RETURN，避免「两条不同规则各自命中」的假绿。
    if echo "$rules" | grep -F -- "-d $SUBNET" | grep -q -- "-j RETURN"; then
      echo "PASS  docker subnet preserved ($SUBNET)"
    else
      echo "FAIL  docker subnet not preserved"; fail=1
    fi
    # 只阻断 /32，内网 apt 镜像源必须仍在且不等于元数据地址。
    mirror="$(getent hosts mirrors.tencentyun.com | awk '{print $1}' | head -1)"
    if [ -n "$mirror" ] && [ "$mirror" != "169.254.169.254" ]; then
      echo "PASS  internal apt mirror preserved ($mirror)"
    else
      echo "FAIL  internal apt mirror broken"; fail=1
    fi
    # 重启持久化：cron.d 必须显式声明 PATH/SHELL，否则 /usr/sbin 的 ip/docker/iptables 找不到。
    cron=/etc/cron.d/xianbaoju-egress
    if [ -f "$cron" ] && grep -q '^PATH=' "$cron" && grep -q '^SHELL=' "$cron" && grep -q '@reboot' "$cron"; then
      echo "PASS  reboot persistence configured"
    else
      echo "FAIL  reboot persistence missing or incomplete"; fail=1
    fi
    exit "$fail"
    ;;
  *)
    echo "unknown mode: $MODE (apply|rollback|check)"; exit 2
    ;;
esac
