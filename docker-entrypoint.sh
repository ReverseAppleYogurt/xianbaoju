#!/bin/sh
# 线报局 · 容器入口（必须兼容 POSIX sh，基础镜像是 Debian，没有 bash 依赖）
set -e

# —— 为什么需要这个脚本 ——
# Dockerfile 里的 `chown -R app:app /app` 只会写进镜像层。
# docker-compose 用 `./data:/app/data` 把宿主目录 bind mount 到 /app/data，
# mount 会在运行时「覆盖」镜像里那一层的属主和权限：容器内的 app(uid 999)
# 对宿主目录通常没有写权限，于是 sql.js 首次落盘就 EACCES，
# 而 /api/health 只要进程活着就绿 —— 表现为「容器 healthy，但永远没有数据」。
# 因此以 root 启动时先修属主，再降权到 app 运行；镜像里不再使用 `USER app`。
# ——

# DATA_DIR 跟随 DB_PATH 推导（compose 里是 DB_PATH=/app/data/zhxb.db → /app/data）
if [ -z "$DATA_DIR" ]; then
  if [ -n "$DB_PATH" ]; then
    DATA_DIR=$(dirname "$DB_PATH")
  else
    DATA_DIR=/app/data
  fi
fi
export DATA_DIR

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"

  # 备份目录允许挂在另一个卷上（BACKUP_DIR=/backups）。
  # 它和业务库不是同一块盘，chown 失败（NFS root squash 之类）不该拖垮启动，所以容错。
  if [ -n "$BACKUP_DIR" ]; then
    mkdir -p "$BACKUP_DIR"
    chown -R app:app "$BACKUP_DIR" 2>/dev/null || true
  fi

  # 数据目录修不好就别启动：宁可启动失败，也不要 healthy 却写不进库
  chown -R app:app "$DATA_DIR"
  # 目录 700：库文件是 0644 时，目录权限是唯一的穿越保护；防新机 mkdir 0755 后启动即同机可读
  chmod 700 "$DATA_DIR" 2>/dev/null || true

  # su-exec(Alpine) 的 Debian 等价物是 gosu：不 fork 父进程，exec 后 PID 1 就是 node，
  # SIGTERM 能直达 node，容器 stop 时才会把内存里的 sql.js 库 flush 到磁盘。
  exec gosu app "$@"
fi

# 已经是非 root（例如 compose 里指定了 user:）就直接跑
exec "$@"
