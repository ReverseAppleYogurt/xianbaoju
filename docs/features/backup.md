# 备份与恢复（backup）

## 入口

- 备份：`scripts/backup.mjs`（`npm run db:backup`），由 `docker-compose.yml` 的 `backup` sidecar 每日执行一次；容器内 `/app/data` 只读挂载，备份写到 `/backups`。
- 恢复演练：`scripts/backup-drill.mjs`（`npm run db:drill`），只读校验最新备份可恢复、损坏备份必须判红。
- 部署验收：`deploy/verify-deployment.sh` 的 `backup files not world/group readable` 检查 `/srv/xianbaoju/backups` 下 `zhxb-*.db` 不得带 group/world 权限位。

## 命令

```bash
npm run db:backup                                  # 生成 zhxb-<时间戳>.db，保留最近 7 份
npm run db:drill -- --out-dir=artifacts            # 恢复演练
```

## 不变量（改动前必读）

1. **备份文件从创建起就是 0600**：`scripts/backup.mjs` 在 `handle.backup(dest)` 之前执行 `process.umask(0o077)`，让在线复制进行中的 `zhxb-*.db` 与 SQLite 附属文件创建即 0600；末尾 `fs.chmodSync(dest, 0o600)` 仅作完成后兜底。默认 umask 022 会让复制窗口（生产大库可达数十分钟）出现 0644 文件，`verify-deployment.sh` 判 FAIL，部署验收随之失败。对应测试：`tests/backup-drill.test.ts` 的「备份脚本」两条用例。
2. **必须走 SQLite 在线备份 API**（`handle.backup(dest)`），不能改回 `copyFileSync`：WAL 模式下最新写入还在 `-wal`，只复制主库会得到落后或不一致的快照。
3. 备份目录必须 0700（`mkdirSync` 的 mode 只对新建生效，脚本每次显式 `chmodSync(dir, 0o700)` 收紧已存在目录），只保留最近 7 份 `zhxb-*.db`；`./data` 对 backup sidecar 只读挂载（`:ro`），备份进程改不到业务库。

## 已知坑

- **backup sidecar 不随蓝绿部署重建**：`deploy/scheduled-deploy.sh` 只 `build web web-g backup` 并启动 standby web 服务（`web`/`web-g`），不会重建 `ciying-backup` 容器；改了 `scripts/backup.mjs` 后需要手动 `docker compose ... up -d --no-deps backup` 才会跑新镜像（会立即触发一次备份）。
- 部署验收若正好撞上备份复制窗口，修好前会因进行中的目标文件是 0644 判 FAIL（2026-12-21 实证，见证据 `artifacts/backup-perm-20261221/`）；修好后该窗口内文件仍为 0600。
- 备份日志出现 `SqliteError: attempt to write a readonly database` 属失败重试路径（sidecar 每 5 分钟重试、连续 3 次退回 24 小时），不要误以为备份成功；以日志里的「已备份到」为准。
