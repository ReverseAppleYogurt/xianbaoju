# syntax=docker/dockerfile:1
# 线报局 · 生产镜像（Next.js standalone）
# 基础镜像：Debian bookworm-slim → 降权工具用 gosu（Alpine 才是 su-exec）

FROM node:22-bookworm-slim AS deps
WORKDIR /app
# better-sqlite3 无可用预编译包时需要 node-gyp 本地编译；slim 镜像不带 python3/make/g++
# 容器内 Debian 源默认 deb.debian.org，国内极慢，切腾讯云内网镜像。
# 该镜像只在腾讯云主机可解析；干净 runner（GitHub Actions）解析失败时 apt-get update
# 会 exit 100，因此下面三段都带「回退官方源」分支，避免 docker workflow 假失败。
RUN (sed -i 's|deb.debian.org|mirrors.tencentyun.com|g' /etc/apt/sources.list.d/debian.sources 2>/dev/null \
     || sed -i 's|deb.debian.org|mirrors.tencentyun.com|g' /etc/apt/sources.list) \
  && (apt-get update \
      || (sed -i 's|mirrors.tencentyun.com|deb.debian.org|g' /etc/apt/sources.list.d/debian.sources 2>/dev/null \
          || sed -i 's|mirrors.tencentyun.com|deb.debian.org|g' /etc/apt/sources.list; \
          apt-get update)) \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
# 国内构建默认走镜像源；海外可用 --build-arg NPM_REGISTRY=https://registry.npmjs.org 覆盖
ARG NPM_REGISTRY=https://registry.npmmirror.com
COPY package.json package-lock.json ./
RUN npm config set registry "$NPM_REGISTRY" && npm ci --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim AS builder
WORKDIR /app
# better-sqlite3 在 Linux 上若没命中预编译二进制会回退 node-gyp 源码编译，
# 而 slim 镜像不带 Python 与编译器（CI 实测 gyp ERR! find Python → 构建失败）。
# 显式装齐构建工具：只影响 builder 层，不进最终 runner 镜像。
RUN (sed -i 's|deb.debian.org|mirrors.tencentyun.com|g' /etc/apt/sources.list.d/debian.sources 2>/dev/null \
     || sed -i 's|deb.debian.org|mirrors.tencentyun.com|g' /etc/apt/sources.list) \
  && (apt-get update \
      || (sed -i 's|mirrors.tencentyun.com|deb.debian.org|g' /etc/apt/sources.list.d/debian.sources 2>/dev/null \
          || sed -i 's|mirrors.tencentyun.com|deb.debian.org|g' /etc/apt/sources.list; \
          apt-get update)) \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
ARG NPM_REGISTRY=https://registry.npmmirror.com
COPY package.json package-lock.json ./
RUN npm config set registry "$NPM_REGISTRY" && npm ci --no-audit --no-fund
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# NEXT_PUBLIC_* 会在 build 时内联进客户端 bundle：只在 compose 的 env_file 里配运行时变量，
# 页面里的 SITE_URL / 推送公钥仍会是 localhost。必须由 build-arg 传进来
# （deploy/setup-server.sh 用 `docker compose --env-file .env.local` 完成插值）。
ARG NEXT_PUBLIC_SITE_URL=http://localhost:3000
ARG NEXT_PUBLIC_VAPID_PUBLIC_KEY=
# 站点展示信息同样是 NEXT_PUBLIC_*，必须一并作为 build-arg 注入，
# 否则只写进运行时 env_file 时镜像里恒为 undefined，重填配置 + --build 也修不好。
ARG NEXT_PUBLIC_SITE_NAME=
ARG NEXT_PUBLIC_LEGAL_ENTITY=
ARG NEXT_PUBLIC_CONTACT_EMAIL=
ARG NEXT_PUBLIC_ICP_NUMBER=
ARG NEXT_PUBLIC_OG_IMAGE_URL=
ARG NEXT_PUBLIC_GROUP_NUMBER=
ARG NEXT_PUBLIC_GROUP_QR_URL=
ARG NEXT_PUBLIC_FRIEND_LINKS=
ENV NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL
ENV NEXT_PUBLIC_VAPID_PUBLIC_KEY=$NEXT_PUBLIC_VAPID_PUBLIC_KEY
ENV NEXT_PUBLIC_SITE_NAME=$NEXT_PUBLIC_SITE_NAME
ENV NEXT_PUBLIC_LEGAL_ENTITY=$NEXT_PUBLIC_LEGAL_ENTITY
ENV NEXT_PUBLIC_CONTACT_EMAIL=$NEXT_PUBLIC_CONTACT_EMAIL
ENV NEXT_PUBLIC_ICP_NUMBER=$NEXT_PUBLIC_ICP_NUMBER
ENV NEXT_PUBLIC_OG_IMAGE_URL=$NEXT_PUBLIC_OG_IMAGE_URL
ENV NEXT_PUBLIC_GROUP_NUMBER=$NEXT_PUBLIC_GROUP_NUMBER
ENV NEXT_PUBLIC_GROUP_QR_URL=$NEXT_PUBLIC_GROUP_QR_URL
ENV NEXT_PUBLIC_FRIEND_LINKS=$NEXT_PUBLIC_FRIEND_LINKS
RUN npm run build

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 TZ=Asia/Shanghai

# gosu：entrypoint 里以 root 修完数据卷属主后降权到 app，且不额外 fork 进程（PID 1 仍是 node，SIGTERM 可直达）
# 与 deps/builder 一致切国内 Debian 源，否则这一层会卡在 deb.debian.org
RUN (sed -i 's|deb.debian.org|mirrors.tencentyun.com|g' /etc/apt/sources.list.d/debian.sources 2>/dev/null \
     || sed -i 's|deb.debian.org|mirrors.tencentyun.com|g' /etc/apt/sources.list) \
  && (apt-get update \
      || (sed -i 's|mirrors.tencentyun.com|deb.debian.org|g' /etc/apt/sources.list.d/debian.sources 2>/dev/null \
          || sed -i 's|mirrors.tencentyun.com|deb.debian.org|g' /etc/apt/sources.list; \
          apt-get update)) \
  && apt-get install -y --no-install-recommends gosu \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -r -g 999 app && useradd -r -u 999 -g app app

# standalone 运行所需文件
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public

# 兼容遗留依赖：v0.9.10 起实际数据层是 better-sqlite3（已在 serverExternalPackages 声明，
# standalone 会带上原生模块）；sql.js 仍留在 package.json 里，这行只为兼容旧脚本。
COPY --from=builder /app/node_modules/sql.js ./node_modules/sql.js

# 备份脚本：runner 只带运行期需要的那一个，运维/测试脚本与固定 CI 凭据不进镜像
COPY --from=builder /app/scripts/backup.mjs ./scripts/backup.mjs

# 入口脚本：以 root 启动 → chown 数据卷 → gosu 降权。原因见脚本头部注释
# （bind mount ./data:/app/data 会覆盖镜像里 chown 好的属主，不修就是 EACCES）
COPY docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod +x /app/docker-entrypoint.sh

# 镜像内的默认属主（仅在没有 bind mount 时生效，有 mount 时由 entrypoint 补）
RUN mkdir -p /app/data && chown -R app:app /app

# 刻意不写 `USER app`：属主必须在运行时修，非 root 进程 chown 不了 bind mount 的宿主目录。
# 降权在 entrypoint 里做（gosu app），容器最终仍以 uid 999 跑业务进程。
EXPOSE 3000

# 健康检查走不带 token 的公开分支：它自己会 `SELECT 1` + 检查 DATA_DIR 可写，
# 正好能抓到「数据卷只读 / 落盘 EACCES」这类「进程活着但写不进库」的故障；
# 带 WORKER_TOKEN 才会返回 counts/stalledSources 等明细，健康检查不需要那些，也就不把 token 塞进进程参数（ps 可见）。
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "server.js"]
