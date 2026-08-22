# `@deepseek-ai/dsh-desktop`

[English](README.md) | 中文

DeepSeek Harness 的 Electron 桌面壳：它把 harness web sidecar（`dsh --profile web`）作为子进程启动在预留的本机回环端口上，等待就绪探测通过后，在桌面窗口中渲染随包发布的 web UI。[`src/main.ts`](src/main.ts) 负责窗口生命周期、单实例锁、外链移交、sidecar 崩溃重启与优雅退出；[`src/sidecar/`](src/sidecar/) 负责端口预留、启动计划解析（dev 源码入口与打包载荷两条路径）、就绪探测，以及 sidecar 进程控制器。

## 开发模式运行

```sh
pnpm run dev:desktop
```

脚本先构建 Electron 主进程 bundle，再以 `apps/desktop` 为应用目录启动 Electron。主进程以源码方式启动 sidecar（`node --import tsx/esm apps/cli/src/bin.ts --profile web --host 127.0.0.1 --port <空闲端口>`），因此无需装配载荷。web 前端需先构建一次（`pnpm run build:web`）——sidecar 服务的是 `apps/web/dist`。在开启实时杀毒扫描的机器上，源码模式首次启动可能超过一分钟；dev 模式的就绪预算为 120 秒正是为此。

网络受限的机器在 `pnpm install` 之前可能需要 Electron 二进制镜像：

```sh
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ pnpm install
```

## 打包应用

```sh
pnpm run build
pnpm run assemble:desktop-sidecar   # Node runtime + CLI production closure -> apps/desktop/.sidecar
pnpm --filter @deepseek-ai/dsh-desktop run dist   # electron-builder: NSIS (win), dmg (mac)
```

[`scripts/assemble-sidecar.mjs`](scripts/assemble-sidecar.mjs) 用 pnpm 从纯依赖的部署根 [`sidecar-runtime/`](sidecar-runtime/package.json) 部署 sidecar 运行时闭包（`--prod`、hoisted 布局、链接物化为真实文件）——与 Python runtime 同一技术。由于 `auto-install-peers=false` 会丢弃以 peer 身份骑行的 Service Definition 包，脚本随后机械化补全已部署闭包：凡是已部署包声明、且在 workspace 中存在的 peer 一律补入（`react` 等注册表 peer 保持缺席——浏览器 bundle 在 `apps/web/dist`，client 的 node 半边从不导入它们）。脚本下载固定版本的 Node 运行时（从 nodejs.org 下载并校验 sha256；`DSH_NODE_DIST_MIRROR` 可覆盖分发源），用载荷自带的 Node 冒烟执行 `dsh --version`，最后复原工作区的完整开发状态——否则 legacy deploy 会让 node_modules 被标记为待"生产模式修复"，下一次 `pnpm run` 将以剪掉 devDependencies 的方式执行修复。electron-builder 把 `.sidecar` 拷贝进 `extraResources` —— 置于 asar 之外，因为原生 `.node` 模块与子进程路径无法穿过 asar 虚拟文件系统。

## 架构

桌面壳维持 [desktop-shell Agent Note](../../.agents/notes/implemented/architecture/2026-08-22-desktop-shell-electron-sidecar.md) 记录的双进程模型：Electron 负责窗口与进程生命周期，harness sidecar 负责其余一切，窗口与 sidecar 之间的通信和浏览器完全一致——本机回环 HTTP/WebSocket。渲染器就是随包发布的 web UI，零改动——一枚最小 preload 桥把应用内主题镜像到窗口背景，使其跟随主题切换（原生边框保持系统主题，这本来也正是 Web UI 默认 `system` 偏好所遵循的）。会话数据落在 `$DSH_HOME`（默认 `~/.dsh`），与 CLI 共享同一份。

值得了解的行为细节：

- **就绪判定**：主进程轮询 `POST /api/host.describe`（`node:http` 上的一枚最小 `client-request` 信封）直到返回 2xx，然后才 `loadURL` 该源。探测走纯 Node socket 栈，不受任何系统代理影响。
- **崩溃恢复**：sidecar 意外退出后，冷却一秒即在同一端口重启，随后重载窗口；会话历史在磁盘上，视图可重建。连续三次重启失败则以错误对话框放弃。
- **退出**：`before-quit` 先停 sidecar —— POSIX 上走 SIGTERM→SIGKILL 阶梯；Windows 上走整树 `taskkill /T /F`，因为 Node 在 Windows 上把所有信号都映射为非优雅的 TerminateProcess，崩溃一致性由持久层（SQLite WAL、追加式会话日志）承担。
- **打包版 sidecar 日志**写入 `<userData>/sidecar.log`；dev 模式直接继承壳的控制台。
