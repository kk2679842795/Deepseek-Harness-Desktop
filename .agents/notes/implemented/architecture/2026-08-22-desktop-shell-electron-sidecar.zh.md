# Agent Note: 桌面壳 = Electron + sidecar —— 双进程、单一回环源

Status: implemented

[English](2026-08-22-desktop-shell-electron-sidecar.md) | 中文

## Problem

仓库需要一个可分发的桌面应用，承载 harness 的 web UI，形态对标 Codex 类桌面产品：一个窗口、聊天驱动的任务、本地工具执行、审批交互、会话历史。web UI、RPC 协议、持久化与审批流程均已存在且有测试覆盖（`apps/web`、`packages/host/apiproxy`、`packages/session`）；缺的是把浏览器界面变成桌面产品的壳，且不重写任何分层。

约束条件：harness 要求 Node `^22.19 || >=24`（含 `node:sqlite`）；`node-pty` 携带绑定运行 Node ABI 的原生模块；agent 崩溃不能带走 UI；GUI 分层 note（[2026-07-19](2026-07-19-gui-layering-and-rpc-protocol.md)）早已把 Electron 客户端预留为"另一个 `doFetch` 子类"，IPC carrier 被推迟。

## Decision

新增应用 `apps/desktop`（`@deepseek-ai/dsh-desktop`）：一个 Electron 壳，罩在未改动的 harness 之上。主进程预留空闲回环端口，把 `dsh --profile web --host 127.0.0.1 --port <port>` 作为子进程启动，轮询 `POST /api/host.describe`（一枚最小 `client-request` 信封）直到返回 2xx，才 `loadURL` 该源。渲染器就是随包发布的 web UI，零 Electron 集成 —— v1 不向页面暴露任何 API 面，但挂载了一枚最小 preload 桥，把应用内主题（`data-ds-dark-theme` body 属性）单向镜像到主进程，让窗口背景跟随它。壳从不触碰 `nativeTheme`，因为这会反向喂给渲染进程的 `prefers-color-scheme` 媒体查询并引发循环；原生边框保持系统主题。现有包零改动；这个壳纯粹是新的客户端形态与分发外壳，遵循分层 note 的"apps 持有装配"规则。

### 进程模型与生命周期

- **端口归属**：壳选端口（`net` 监听 0、读出、释放），经 `--port` 显式传入；sidecar 从不回报。sidecar 重启复用同一端口，窗口因此只需重载。
- **就绪判定**：`POST /api/host.describe` 走 `node:http`，刻意不用 `fetch` —— 探测留在纯 Node socket 栈上，独立于 Chromium 网络服务与任何系统代理。dev 启动（tsx 源码）拿 120 秒就绪预算，因为实时杀毒扫描可以把源码启动推过 30 秒；打包载荷秒级启动，维持 30 秒。
- **崩溃恢复**：意外退出后冷却一秒即在同一端口重启 sidecar 并重载窗口 —— 会话历史在磁盘上，视图可从 `session.list` 重建。连续三次重启失败则以错误对话框放弃。
- **退出**：`before-quit` 先停 sidecar 再退出应用。POSIX 走 SIGTERM→SIGKILL 阶梯；Windows 走整树 `taskkill /T /F`，因为 Node 在 Windows 上把所有信号映射为非优雅的 TerminateProcess，且裸 kill 会遗孤 sidecar 自己的子进程。崩溃一致性由持久层（SQLite WAL、追加式会话日志）承担；基于 Job Object 的整树保证留作后续。
- **打包身份**：壳强制 `session.setProxy({ mode: 'direct' })` —— 应用自身流量永不离开回环，任何机器代理都不得横在窗口与 sidecar 源之间。

### 两条启动路径

`planSidecarSpawn` 按模式解析唯一的启动计划。dev 以仓库根为 cwd 启动 `node --import tsx/esm apps/cli/src/bin.ts`（`pnpm run dev:desktop` 先构建主 bundle）。打包应用用 `<resources>/sidecar/node/<binary>` 执行 `<resources>/sidecar/app/node_modules/@deepseek-ai/dsh/lib/bin.js`，其中 `apps/desktop/scripts/assemble-sidecar.mjs` 已从纯依赖的部署根 `apps/desktop/sidecar-runtime` 部署运行时闭包（pnpm deploy `--legacy --prod --config.node-linker=hoisted`，链接物化为真实文件 —— 与 Python runtime 同一技术）。由于 `auto-install-peers=false` 会丢弃以 peer 身份骑行的 Service Definition 包，脚本机械化补全已部署闭包：凡是已部署包声明、且在 workspace 中存在的 peer 一律补入，而注册表 peer（`react`）保持缺席——浏览器 bundle 在 `apps/web/dist`，client 的 node 半边从不导入它们。脚本附加校验 sha256 的 Node 运行时（固定 `v24.19.0`，受限网络可用 `DSH_NODE_DIST_MIRROR`），用载荷自带的 Node 冒烟执行 `dsh --version`，最后复原工作区的完整开发状态：legacy deploy 会让 node_modules 被标记为待"生产模式修复"，下一次 `pnpm run` 将以剪掉 devDependencies 的方式执行修复，因此装配以一次普通 `pnpm install` 复原。载荷置于 electron-builder 的 `extraResources`、asar 之外，因为原生 `.node` 模块与子进程路径无法穿过 asar 虚拟文件系统。

### 工程接入

包以其他 app 的方式接入工作区：`dsh` 发布家族的成员（版本共享，npm tarball 只携带 `lib/*.js` —— 装配出的 sidecar 载荷是安装产物，绝不进 npm）；来自 `tsconfig.host.json` 的一个 project reference，测试进入 host 聚合的 include；包内 `tsdown.config.ts` 把 `lib/types/main.js` 打成单入口 `lib/main.js`（electron external）；knip 覆盖 `src/main.ts`、装配脚本与测试，部署根如同 `python/sdk-runtime` 一样被忽略。两处安装门禁变更：`allowBuilds` 放行 `electron`（其脚本下载运行时二进制）、拒绝 `electron-winstaller`（永不构建的 Squirrel target）。`minimumReleaseAgeExclude` 携带固定版本的 Electron。

## Testing

无 key 单测覆盖 sidecar 主干（`apps/desktop/tests/`）：端口预留；针对真实回环监听的探测行为（迟绑定、非 2xx、截止、中止）；两种模式的启动计划解析含失败即报错路径；控制器的跟踪、停止阶梯与崩溃通知（stub 与真实子进程并用）。两条流程均在 Windows 上端到端验证过。dev：spawn → 探测 → 窗口加载；手动杀 sidecar → 同端口重启 → 窗口重载；关窗口 → 退出且无 node 进程残留。打包：装配出的载荷独立启动（自带 Node 运行部署的 CLI，探测与前端均返回 200），electron-builder 的 `win-unpacked` 应用在其 sidecar 源上打开窗口，退出干净无残留进程。

## Consequences

桌面产品以现有包零改动的方式存在，代价是安装包里的第二份运行时（连同 Electron 与 Node sidecar 约 200–250 MB），以及设计上即强制的 Windows 停止路径。回环 webserver 保留（尚无 IPC carrier），暴露面是"本机任意进程可达该端口"—— web-app bundle 已拒绝绑定 `0.0.0.0`，carrier 迁移路径经 `AbstractApiClient` 的 transport 缝隙保持敞开。dev 源码启动在杀毒扫描下可能很慢，120 秒预算吸收了它，但每个开发者都会感受到。签名、公证、自动更新、Linux 桌面包与原生目录选择器 provider 缝隙留作后续。

## Alternatives considered

### 为什么不是 Tauri + sidecar？

harness 是 Node 进程，任何壳都必须随包分发 Node 运行时；Tauri 更小的下载量在 sidecar 的 Node 面前失去意义，而 Rust 工具链对本仓库是净增成本。

### 为什么不在 Electron 内嵌运行 harness？

Node 版本耦合（harness 要求 `^22.19 || >=24` 且用 `node:sqlite`；Electron 内嵌自己的 Node）；`node-pty` 需按 Electron ABI 重编；agent 崩溃会带走整个窗口。sidecar 把崩溃隔离到可重启的子进程。

### 为什么 v1 不做 IPC carrier（分层 note 的目标形态）？

IPC carrier 只替换 `doFetch`，但随包发布的 web UI 是经 HTTP 服务的浏览器应用；v1 保留 localhost webserver（它已拒绝绑定 `0.0.0.0`），换来零改动外壳。transport 缝隙为迁移保持敞开。

### 为什么不让 sidecar 回报绑定端口？

那需要 web-app bundle 增加机器可读的就绪信号（约十行改动加 keyless snapshot）。壳经 `--port` 显式传参保持现有包零改动；该信号仍是可选优化。

### 为什么致命错误用模态 `showErrorBox`？

桌面应用必须把启动失败呈现给可能没盯控制台的人。对话框阻塞退出直到被确认 —— 无人值守场景下烦人，但静默死亡更糟。

### 为什么不把 sidecar 打进 asar 归档？

原生 `.node` 模块无法从 asar 虚拟文件系统加载，sidecar 自己的子进程也需要真实路径。`extraResources` 正是 electron-builder 为这类载荷预留的位置。
