# 跨机同步 + 掉线自愈（加速线A，2026-12-27）

新增模块（不改主线 core/main/renderer，待主线接线 IPC）：
- `src/sync-core.js` — 环境同步包与租约锁
- `src/heal.js` — 掉线检测 8 状态机与保险库重登适配器
- `test/sync-heal.test.js` — 7 项测试（与 core 合计 16/16）
- `scripts/verify-sync.mjs` — 实机验证（合成数据）

## 同步包
- 内容：cookies + 白名单 localStorage（`exportSession(port, origins)` /
  `importSession(port, payload)`，CDP 管线与 Phase 0 实测一致，含 `__Host-`
  cookie 处理、Fetch 虚拟页写 LS、注入后立即断 CDP）。
- E2EE：AES-256-GCM 信封，密钥 scrypt 由口令派生；同步目录只存密文，
  manifest 只含版本/时间/cookie 数/LS 源名，零知识。
- `SyncStore(dir, {hostId})`：`push/pull/versions/rollback`，保留 10 版，
  回滚切指针不删新版。dir 可放 NAS/VPS 同步目录实现跨机。
- 租约锁防双开：`acquireLease/heartbeat/releaseLease`，fencing token +
  5 分钟 TTL 心跳，他机占用抛 `LEASE_HELD`，被接管后旧持有者心跳抛
  `LEASE_LOST` 必须停手。强制接管 `acquireLease(id, {force:true})` 供
  界面「强制接管」二次确认后调用。

## 自愈
- 8 状态：IDLE→PREFLIGHT→LAUNCHING→ONLINE_HEALTHY→SESSION_SUSPECT→
  AUTO_RELOGIN→NEED_HUMAN/HEALED→ONLINE_HEALTHY；非法迁移抛错。
- `classifyPage({url,title,text})`：验证类（captcha/滑块/短信/checkpoint）
  优先判 `need_human`；登录页判 `logged_out`；其余 `healthy`。
- `HealController({check, relogin, notify, onState})`：`patrol(env)` 一轮
  巡检；掉线自动重登硬限 2 次；重登命中验证立即 `NEED_HUMAN` 红灯
  notify 真人；状态映射环境色点（healing/needs_verify/logged_in）。
- `vaultRunnerRelogin({command,args})`：调外部保险库 runner，只传
  `--env <id> --vault-entry <id>`，凭据不进本应用；runner stdout 最后一行
  JSON 结果码 `{"ok":true}` / `{"ok":false,"code":"need_human"|"failed"}`。

## 验证证据（2026-12-27 晚）
- 本机：`node --test test/sync-heal.test.js test/core.test.js` 16/16。
- 二号机实机：便携 Node v22.14.0 测试 7/7；`verify-sync.mjs` 双 CfT
  Profile 合成 cookie+LS 导出→加密入仓→租约冲突→回滚 v1→注入 B→
  cookie 名与 LS 值核对→自愈巡检，`VERIFY-SYNC PASS`。
  副本在二号机 `C:\MuseTest\browser-manager-sync\`。

## 主线接线（v0.3.0 已完成）
- `src/sync-heal-service.js` 服务层 + main.js IPC（sync:status/push/pull/
  rollback/lease/forceTakeover、heal:patrol/state、settings:get/set）+
  preload + 界面同步中心/保险库/设置三视图。
- 环境字段 `vaultEntryId`/`syncOrigins`/`autoHeal`/`anchorExitIp`；
  同步口令 safeStorage 加密落盘、永不回显；同步目录/runner/语言进 settings。
- 掉线探针经环境 CDP 端口读当前页 url/title/text 后 classifyPage；
  红灯系统通知 + 界面告警。剩余：同步目录指 VPS/NAS 部署。
