# 指纹浏览器管家

<img src="build/icon.png" width="96" alt="指纹浏览器管家 logo">

一账号一独立浏览器环境：隔离 Profile + 每环境代理 + 批量启动/平铺 + 状态一览。
界面按易修哥 2026-12-27 批准的列表版（横向表格、一行一个环境，对标 AdsPower/比特浏览器）。

## 选型理由

Electron（与易修下载器、账号池同底座）：团队已有 Electron 打包/自动更新经验，
核心逻辑抽成纯 Node 模块 `src/core.js`，桌面端与命令行验证共用，方便实机测试。
浏览器内核用锁定版 Chrome for Testing，不魔改内核（老师结论）。

## 运行

```bash
npm install        # 装 Electron
npm start          # 启动桌面应用
npm test           # 核心逻辑测试（环境/代理探测/平铺/启停）
```

环境变量：
- `CHROME_PATH`：Chrome for Testing 可执行文件路径（不设则自动找常见位置）
- `BROWSER_MANAGER_DATA`：数据目录（默认应用 userData/data，含 store.json 与 profiles/）

## 已实现（v0.1 骨架）

- 环境列表：横向表格、搜索、分组/状态筛选、分页（50/页）、状态色点与统计
- 新建/编辑/复制/删除环境，每环境独立 Profile 目录
- 每环境代理（HTTP/SOCKS5）：启动前出口探测，不通不启动并标红；编辑弹窗可测代理
- 启动/关闭、批量勾选启动/关闭、窗口平铺（网格定位）
- 掉线状态位：running/logged_in/healing/needs_verify/stopped（检测与自愈接线二期）
- 代理管理模块：代理池添加/删除/单个与全部测活/健康灯/延迟，核心可绑环境
- 主宿主机锚定：环境锚定创建机器，非主宿主机启动二次警告（批量自动跳过待确认），
  列表徽标区分，抽屉可改锚定本机（老师护栏）
- 底部浮动批量条（勾选浮出：批量启动/启动并平铺/批量关闭/取消选择，错峰启动）
- 右侧编辑抽屉（替代弹窗，含代理/指纹/锚定）
- 代理批量导入：多格式粘贴（URL/host:port/host:port:user:pass|地区/CSV），去重+错误行报告
- 窗口模块：已开窗口列表、Win32 SetWindowPos 平铺已开窗口、聚焦、关闭
- 指纹对齐：按代理地区派生时区（TZ）/语言（--lang）/分辨率，UA 可选，
  WebRTC 禁非代理 UDP；抽屉可手动覆盖
- Windows 出包：electron-builder win zip v0.5.0（未签名）

- 同步中心（v0.3.0 接线）：环境 vaultEntryId/syncOrigins/autoHeal/anchorExitIp 字段、
  同步目录+口令设置（口令 safeStorage 加密存、永不回显）、推送/拉取/回滚/租约/强制接管
- 掉线自愈接线：CDP 探针 classifyPage + 8 状态机 + 保险库 runner（硬限 2 次，
  验证命中红灯系统通知+界面告警）；环境启动带本机 CDP 端口供同步/探针
- 本地代理桥：带账密 HTTP/SOCKS5 经 127.0.0.1 桥鉴权转发，Fail-Closed 不回退直连；
  双源出口检测 + 锚定出口 IP 漂移阻断
- 三语界面 zh/en/it（286+ 词条，设置页切换即时生效并持久化）

## 待做（按 product-plan 分期）

- 群控真人节奏调优
- VPS SFTP 实际挂载/同步通道部署（需易修哥定执行机目录与密钥）
- 代码签名（待定）

## 实机验证

`scripts/verify.mjs`：建 2 个测试环境 → 批量平铺启动 → 查进程/状态 → 批量关闭，
全程只开 example.com，不登录任何账号。用法见脚本头注释。

- v0.4.0：代理账密 safeStorage 加密落盘（明文 store 自动迁移，CLI 无 safeStorage 时本机密钥文件 AES-256-GCM）
- CfT 托管下载锁定版 159.0.8154.112 + SHA256 记录/校验，设置页一键下载，启动优先托管版
- 同步目标预设：本机/NAS 共享/执行机 VPS SFTP（不存密码、不直连生产），设置页连通测试+一键应用
- 自动更新：启动自动检查 GitHub Release，有新版顶部横幅一键「立即更新」→ 自动下载 + SHA256 校验 + 替换重启（保留 data）；本地更新包导入保留
- 群控同步 v1.1 原型：主窗点击/键盘/滚动/文本镜像子窗（CDP 转发、坐标缩放、随机延迟、失败隔离），窗口页一键启动

- v0.5.0：内置 RFC6455 WebSocket 客户端（`src/ws-client.js`，零依赖），群控与
  会话同步 CDP 不再依赖全局 WebSocket，Electron 33（Node 20）界面点群控实机可用
- 窗口缩略图墙：窗口页一键抓各已开环境页面缩略图（CDP captureScreenshot，
  5 秒自动刷新、点卡聚焦、单窗失败隔离），三语
- CfT 锁定版真下载验证（2026-12-28）：linux64 全量下载解压 `--version` 输出
  159.0.8154.112，win64 zip 全量下载；双平台 SHA256 固化默认强制校验

- v0.6.0：多屏/缩放平铺矩阵、群控真人节奏开关（默认关）、二号机试用版部署
- v0.6.1：改名「指纹浏览器管家」+ 彩色指纹 logo，exe 改名 `指纹浏览器管家.exe`
- v0.6.2：修复 v0.6.1 在开启 Smart App Control 的 Windows 上被拦（未签名 exe 被改图标后无信誉）；exe 保持原版 Electron 二进制，彩色 logo 走快捷方式图标（包内 `icon.ico`）+ 窗口/任务栏图标 + 界面左上角。从 v0.6.0 升级请整包替换并删旧 exe、更新桌面快捷方式（旧版更新脚本只认旧 exe 名）

## 仓库与发布

- 源码仓库（公开）：https://github.com/yixiulab/YixiuBrowserManager
- 发布：GitHub Release 附 Windows zip 与 SHA256SUMS.txt；应用内自动更新
  默认检查该仓库 Release（设置页可改 updateRepo）。仓库已转公开，未登录即可检查更新与下载 Release。
- 出包：`npm run dist`（electron-builder win zip，未签名，SmartScreen
  首次运行需手动放行）。

- v0.6.3：一键自动更新（启动自动检查、横幅提示、下载校验替换重启一条龙）+ 桌面快捷方式自愈 + 左下角显示版本号

- v0.6.4：环境编辑可直接从代理池下拉选择已存代理（密码不经界面往返）；设置页显示数据存放位置 + 一键打开文件夹

- v0.6.6：更新替换脚本改 PowerShell 隐藏运行（无黑框、无乱码、自动重启自删）

- v0.6.7：时区默认自动按代理出口 IP 地理位置确定（启动检测 + CDP 强制覆盖），手动模式保留

- v0.6.8：修复删除环境后新建抽屉输入框打不进字（原生 confirm 抢焦点，改应用内确认框 + 打开抽屉自动聚焦）

- v0.6.9：更新 staging 每次全新目录，残留目录不再挡更新（ENOTEMPTY 修复）

- v0.7.0：更新加固（staging 改系统临时目录、替换脚本等退出 120 秒、强制退出、防重复点）

- v0.7.1：WebRTC 防泄漏双保险（参数+Profile 偏好）；时区覆盖每个标签页持续生效
