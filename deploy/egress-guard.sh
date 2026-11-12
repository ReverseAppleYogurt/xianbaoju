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

BRIDGE=""
for _i in $(seq 1 30); do
  BRIDGE="$(ip -o link show 2>/dev/null | awk -F': ' '/br-[0-9a-f]+/{print $2; exit}' | cut -d@ -f1)"
  [ -n "$BRIDGE" ] && break
  sleep 2
done
SUBNET="$(docker network inspect xianbaoju_default --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}' 2>/dev/null || true)"
[ -z "$SUBNET" ] && SUBNET="172.18.0.0/16"

del_all() {
  # 按规则编号倒序删除，避开 iptables -S 对 -m comment / -j 的规范化差异。
  local nums
  nums="$(iptables -L DOCKER-USER -n --line-numbers 2>/dev/null | awk '/\/\* '"$MARK"' \*\//{print $1}' | sort -rn)"
  for n in $nums; do
    iptables -D DOCKER-USER "$n" 2>/dev/null || true
  done
}

case "$MODE" in
  apply)
    if [ -z "$BRIDGE" ]; then echo "FAIL  docker bridge not found"; exit 1; fi
    del_all
    # 顺序即优先级：容器网桥内部通信先放行，再逐段 DROP。
    iptables -A DOCKER-USER -i "$BRIDGE" -d "$SUBNET" -j RETURN -m comment --comment "$MARK"
    iptables -A DOCKER-USER -i "$BRIDGE" -d 169.254.169.254/32 -j DROP -m comment --comment "$MARK"
    iptables -A DOCKER-USER -i "$BRIDGE" -d 10.0.0.0/8 -j DROP -m comment --comment "$MARK"
    iptables -A DOCKER-USER -i "$BRIDGE" -d 172.16.0.0/12 -j DROP -m comment --comment "$MARK"
    iptables -A DOCKER-USER -i "$BRIDGE" -d 192.168.0.0/16 -j DROP -m comment --comment "$MARK"
    echo "APPLIED bridge=$BRIDGE subnet=$SUBNET"
    iptables -S DOCKER-USER | grep "$MARK"
    ;;
  rollback)
    del_all
    echo "ROLLED_BACK"
    iptables -S DOCKER-USER | grep "$MARK" || echo "NO_XBJ_RULES_LEFT"
    ;;
  check)
    fail=0
    if iptables -S DOCKER-USER | grep -q '169\.254\.169\.254/32'; then
      echo "PASS  metadata 169.254.169.254/32 blocked"
    else
      echo "FAIL  metadata egress not blocked"; fail=1
    fi
    if iptables -S DOCKER-USER | grep -q '10\.0\.0\.0/8' &&
       iptables -S DOCKER-USER | grep -q '172\.16\.0\.0/12' &&
       iptables -S DOCKER-USER | grep -q '192\.168\.0\.0/16'; then
      echo "PASS  RFC1918 egress blocked"
    else
      echo "FAIL  RFC1918 egress not blocked"; fail=1
    fi
    # iptables -S 会把 -m comment 规范化到 -j 之前，所以两段分开判断，不做连写匹配
    if iptables -S DOCKER-USER | grep -q -- "-d $SUBNET" &&
       iptables -S DOCKER-USER | grep -q -- "-j RETURN"; then
      echo "PASS  docker subnet preserved ($SUBNET)"
    else
      echo "FAIL  docker subnet not preserved"; fail=1
    fi
    # 内网 apt 镜像源必须仍可解析，且不能被 /32 规则误伤。
    mirror="$(getent hosts mirrors.tencentyun.com | awk '{print $1}' | head -1)"
    if [ -n "$mirror" ] && [ "$mirror" != "169.254.169.254" ]; then
      echo "PASS  internal apt mirror preserved ($mirror)"
    else
      echo "FAIL  internal apt mirror broken"; fail=1
    fi
    exit "$fail"
    ;;
  *)
    echo "unknown mode: $MODE (apply|rollback|check)"; exit 2
    ;;
esac
