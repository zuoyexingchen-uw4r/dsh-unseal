# dsh-unseal 设计说明

## 1. 背景

DSH 的 Windows 沙箱（`@deepseek-ai/dsh-sandbox-windows-acl`）在 `workspace-write` 授权时，会对工作区根目录调用 `grantWrite()`：一次写入能力 SID ACE、Everyone 删除拒绝 ACE 和 `Low` 完整性标签（`(OI)(CI)(NW)`）。

`dispose()` 只撤销临时授权，**刻意保留工作区级的 standing 授权**（ACE + Low 标签）。这导致：

- 会话结束、切到「完全权限」后，工作区及其新建文件仍带 Low 标签；
- 从工作区启动的 Electron/Chromium 程序以 Low 完整性运行，`CreateAltWindowStation` 被拒绝 → Chromium `NOTREACHED()` → `0x80000003` 静默崩溃；
- 只需要 Medium 回归即可恢复（`icacls <workspace> /setintegritylevel Medium`）。

`dsh-unseal` 在插件层接管工作区根的完整性标签，提供可见状态与三种运行模式，并在空闲时自动恢复 Medium。

## 2. 目录

```text
dsh-unseal/
├── plugin/
│   ├── package.json
│   ├── cordis.patch.yml
│   ├── index.js          # Host
│   └── client.js         # Web Client
├── docs/
│   ├── PLAN.md
│   └── DESIGN.md
├── etc/                  # 自测脚本/中间产物
└── assets/               # 空（无服务端运行时）
```

## 3. Host 细节

### 3.1 依赖与注入

```js
export const name = 'dsh-unseal'
export const inject = ['agents', 'webServer']
```

- `agents`：`ctx.agents.get(sessionId)`、`ctx.agents.list()`、`agent.status`、`agent.session.header.cwd`。
- `webServer`：`ctx.webServer.register({ kind: 'prefix', path: '/dsh-unseal', auth: 'required', handler })`。
- 可选 `ctx.get('workspaceRegistry')`、`ctx.get('sessions')`、`ctx.get('connection')`。
- 兼容 0.2.x：若 `connection.requestRejection(req)` 存在则先调用它；否则只做 Host 头 loopback 校验（0.3.x 由 WebServer `auth: 'required'` 在 handler 之前完成认证）。

### 3.2 持久化

`state.json` 位于 `$DSH_HOME/dsh-unseal/state.json`，默认 `~/.dsh/dsh-unseal/state.json`。

```json
{
  "version": 1,
  "workspaces": {
    "d:\\workspaces\\example": { "path": "D:\\workspaces\\example", "mode": "auto", "updatedAt": "..." }
  }
}
```

- `mode` 默认 `auto`，未出现的路径按 `auto` 处理。
- 写入采用同目录临时文件 + `renameSync` 原子替换。

### 3.3 工作区识别

- 规范化：`fs.realpathSync.native`（目录不存在时回退 `path.resolve`），key 为小写规范化路径。
- 会话 cwd 解析顺序：
  1. `ctx.agents.get(sessionId).session.header.cwd`
  2. `ctx.sessions.get(sessionId).header.cwd`
  3. `workspaceRegistry.list().find(w => w.sessionIds.includes(sessionId))?.path`
- cwd → 工作区：先精确匹配 `workspaceRegistry.list()`，再找最深的祖先工作区，否则 cwd 自身作为工作区根。
- `workspaceRegistry` 不存在时只管理 live agents 的 cwd 与已持久化路径。

### 3.4 标签读写

读取：

```js
execFile('icacls', [workspacePath], ...)
```

- 输出包含 `Low Mandatory Level` → `low`
- 输出包含 `Medium Mandatory Level` → `medium`
- 其他（无显式标签行）→ `medium`（Windows 默认）
- 出错 → `unknown`

写入：

```js
execFile('icacls', [workspacePath, '/setintegritylevel', '(OI)(CI)Low' | '(OI)(CI)Medium'], ...)
```

失败且错误为 `Access is denied` / exit 非 0 时：

1. `icacls <path> /grant <user>:(OI)(CI)(F)`（`user` 取 `USERDOMAIN\USERNAME`，域环境下可回退 `USERNAME`）；
2. 重试 `setintegritylevel`。

说明：DSH 的 `grantWrite()` 要求工作区目录 grant WRITE_OWNER（Full Control 可满足）。清理 Low 标签时 `icacls /reset` 可能移除原本的显式用户 Full Control ACE，因此插件保留自己补回的 Full Control，保证后续 DSH workspace-write 仍可授权。

`(OI)(CI)` 让标签可继承；当根标签变化时，Windows 会把新的继承标签传播到已有子目录/文件（已实测 75,370 项的工作区可正常刷新）。

### 3.5 状态机与并发

每个工作区 key 对应：

```js
entry = {
  workspacePath,
  running: false,
  dirty: false,
  promise: Promise | null,
  lastError: string | null,
}
```

`scheduleReconcile(workspacePath)`：

1. 置 `dirty = true`；
2. 如果 `running`，返回当前 `promise`（当前 pass 的 `while (dirty)` 循环会用最新状态再跑）；
3. 否则启动一个异步循环，每次消费 `dirty` 后调用 `reconcileOnce(workspacePath)`，直到某轮 `dirty` 为 false。

`reconcileOnce(path)`：

1. 计算 `desired = desiredLabel(path)`：
   - `force-low` → `low`
   - `force-medium` → `medium`
   - `auto` → `countRunningAgentsInWorkspace(path) > 0 ? 'low' : 'medium'`
2. 读取实际标签（带 400ms 缓存）；如果与 desired 不同，执行写操作；
3. 更新缓存、`lastError`、`updatedAt`。

`countRunningAgentsInWorkspace(path)` 每次遍历 `ctx.agents.list()`，只统计 `status === 'running'` 且其 session cwd 解析到该工作区的 agent。这样：

- 同工作区多 agent 只有一个停止时，计数仍 > 0，保持 Low；
- 最后一个停止，计数变 0，切 Medium；
- 不同工作区各自独立统计与串行队列，不共享状态。

### 3.6 事件与启动/卸载

- 插件加载时：
  - 加载 `state.json`；
  - 收集已知工作区（registry + 持久化 + live agents），对每个调度 reconcile（`auto` 且空闲 → Medium）。
- `ctx.on('agent/status', ...)`：状态变化时对相关会话工作区 `scheduleReconcile`。
- `ctx.on('agent/created', ...)`、`ctx.on('agent/disposed', ...)`：对工作区 `scheduleReconcile`。
- `ctx.on('tools/result', (exec) => ...)`：工具（包括 built-in `workspace-write` 沙箱写入 Low 的工具）完成后，若该工作区开启“阻止内置标签添加”，立即 `scheduleReconcile` 按当前模式恢复标签。
- `ctx.on('session/event', (session, event) => ...)`：当事件为 `sandbox/mode` 或 `permission/preset` 时，若开启“阻止内置标签添加”，在 0/300/1200ms 后各 reconcile 一次，覆盖内置预设切换时点。
- `ctx.on('tools/result', (exec) => ...)`：工具（包括内置 `workspace-write` 沙箱写入 Low 的工具）完成后，若该工作区开启“阻止内置标签添加”，立即 `scheduleReconcile` 按当前模式恢复标签。
- `ctx.on('session/event', (session, event) => ...)`：当事件为 `sandbox/mode` 或 `permission/preset` 时，若开启“阻止内置标签添加”，在 0/300/1200ms 后各 reconcile 一次，覆盖内置预设切换时点。
- `ctx.on('tools/pre-execute', async (exec, next) => { ... })`：
  - 若 `exec.agent` 存在，取其 session cwd 解析工作区；
  - 若该工作区 mode 是 `auto` 或 `force-low`（不是 `force-medium`），`await scheduleReconcile(workspacePath)`，确保工具执行前标签已是 Low；
  - 然后 `return next()`。
- 插件卸载 (`ctx.effect` cleanup)：
  - 对所有模式为 `auto` 的已知工作区，若当前标签为 Low，则同步执行 `icacls` 设为 Medium；
  - `force-low` / `force-medium` 不变；
  - 停止所有缓存/定时器。

## 4. HTTP API

路由前缀 `/dsh-unseal`，`auth: 'required'`。处理器额外校验 `Host` 仅 loopback（`127.0.0.1`/`localhost`/`[::1]`，可带端口），并调用 `connection.requestRejection?.(req)`（若存在）。

### GET `/dsh-unseal/status?sessionId=<id>`

成功响应：

```json
{
  "ok": true,
  "supported": true,
  "sessionId": "session-...",
  "workspacePath": "D:\\workspaces\\example",
  "workspaceName": "REA",
  "label": "low",
  "mode": "auto",
  "activeAgents": 1,
  "desiredLabel": "low",
  "lastError": null
}
```

- 缺少 `sessionId` → 400。
- 无法解析工作区 → 404。
- 非 Windows → 200 且 `supported: false`、`label: "unknown"`。

### POST `/dsh-unseal/mode`

请求：

```json
{ "sessionId": "session-...", "mode": "force-low" }
```

`mode` 必须是 `force-low`、`auto`、`force-medium` 之一。成功持久化并等待一次 reconcile 后返回与 status 相同的结构。非法 body/mode → 400；未知会话 → 404。

### POST `/dsh-unseal/block-builtin`

请求：`{ "sessionId": "session-...", "enabled": true | false }`。保存工作区的 `blockBuiltin` 设置；开启时立即 reconcile，返回与 status 相同的结构。非法 body → 400；未知会话 → 404。

### GET `/dsh-unseal/workspaces`

返回：

```json
{
  "ok": true,
  "supported": true,
  "workspaces": [
    { "workspacePath": "...", "label": "medium", "mode": "auto", "activeAgents": 0, "desiredLabel": "medium", "lastError": null }
  ]
}
```

## 5. Client 细节

`plugin/client.js`：

```js
window.__ModuleLoader__.load({
  id: 'dsh-unseal',
  factory: (require) => {
    const React = require('react')
    const { useEffect, useRef, useState } = React
    // ...
    return module.exports
  },
})
```

`module.exports` 导出：

- `name = 'dsh-unseal'`
- `inject = ['slots']`
- `apply(ctx)`：注入 `dsh-unseal/menu.css` 样式，并通过 `ctx.slots.inject('conversation.input.right', ...)` 注册 `UnsealMenu`（`order: 75`，位于 fast-mode 闪电按钮 70 与 task-control 急停按钮 80 之间）；`inject: (sessionId) => ({ unsealSessionId: sessionId })`。

### 组件行为

- 会话 id 取 `props.unsealSessionId`，回退 `props.session?.sessionId` / `props.sessionId`。
- 无会话 id：不发请求、不渲染。
- 轮询：挂载/切换会话时立即请求一次，然后 `setInterval` 800ms；组件卸载时 `clearInterval`。
- 工具栏触发器：`● FL ▾` / `● AL ▾` / `● AM ▾` / `● FM ▾` 组合简写按钮（FL=force low、AL=auto low、AM=auto med、FM=force med；未知/不支持为 `A?`/`--`），`aria-haspopup="menu"` / `aria-expanded`；完整状态与模式写在 `title` 与展开菜单中。
- 下拉菜单（绝对定位在按钮上方右侧，`z-index: 80`）：
  - `当前工作区状态：` + 状态色点 + `Medium`/`Low`；有运行中 agent 时显示 `活动 agent N` 徽章。
  - `运行模式：` + 三个纵向 `menuitemradio`：`强制 low`、`自动`、`强制 med`，当前项带 ✓。
  - `阻止内置标签添加` 开关（默认开）：POST `/dsh-unseal/block-builtin`；开启时拦截内置 low 标签残留，关闭时放行。
  - 进度行：`权限修改中，<finished>/<all>`，数据来自 Host `status.progress`（按工作区级 `icacls` 任务计数，不是文件数：一次 `icacls (OI)(CI)` 处理整棵树，因此单工作区为 `0/1`）；模式切换 POST 等待期间也显示 `0/1`。
  - 错误行、工作区名。
- 关闭：点击组件外部（document pointerdown 捕获）或 Esc（并把焦点还给触发器）。
- 使用 `data-dsh-unseal`、`data-dsh-unseal-trigger`、`data-dsh-unseal-menu`、`data-dsh-unseal-mode`、`data-dsh-unseal-progress` 等属性便于测试；样式由注入的 CSS + DSH 主题变量 fallback 提供。

## 6. 安装方式

开发/验证阶段：

```sh
# 方式 A（推荐）：从 GitHub 安装（会修改 ~/.dsh/profiles/web）
dsh plugin --profile web add "github:zuoyexingchen-uw4r/dsh-unseal#main"

# 方式 B：从本机检出安装
dsh plugin --profile web add <repo>/plugin

# 方式 C：--patch overlay（不写入 profile）
dsh --profile web --patch <repo>/etc/dev.patch.yml
```

注意：`cordis.patch.yml` 使用裸包名 `dsh-unseal`，因此通过 `dsh plugin add` 安装时要求 `plugin/package.json` 的 `name` 为 `dsh-unseal`，并且安装到 profile 的 `node_modules` 后由 Node 解析。若只用 `--patch` 加载单文件，也可在 patch 中写绝对路径 `index.js`（本插件按 bundle 形态设计，推荐 `dsh plugin add`）。

## 7. 测试计划

- `node --check plugin/index.js plugin/client.js`
- `etc/selftest.mjs`：
  - 导出/加载 Host 内部纯函数（通过 `__internals` 或单独工具模块）测试 `canonicalKey`、工作区解析、模式状态机；
  - 对临时目录执行 Low ↔ Medium 切换，验证 `icacls` 输出与新建文件继承；
  - 用 mock `agents` / `webServer` / `workspaceRegistry`/`ctx` 加载 Host 插件，模拟：
    - 同工作区两个 agent 一前一后停止 → 只在最后一个停止后变 Medium；
    - 两个工作区各自两个 agent 交替停止 → 各自独立；
    - 模式切换 `force-low` / `force-medium` / `auto` 立即生效并持久化。
- 若本地可启动 DSH web，则 `--patch` 加载后访问 `/dsh-unseal/workspaces` 和页面验证。

## 8. 已知边界

- 仅 Windows 生效。
- 只管理工作区根标签；不会主动撤销 DSH 的能力 ACE/Everyone 拒绝 ACE（不影响 Electron 启动问题的核心 Low 标签）。
- 与 DSH 内置沙箱的交互：`auto` 模式在 agent 活动期间强制 Low，工具调用前会等待标签就绪，因此内建 `workspace-write` 的 Low 子进程仍可写；`force-medium` 模式在 DSH 受限会话运行时会阻止受限子进程写工作区（用户主动选择 Medium 的结果）。
- 多 DSH 进程同时操作同一工作区时没有跨进程锁；每个进程按各自模式覆盖标签，最后写入者生效（单机单 DSH 实例场景为常态）。
- `icacls` 输出按英文标签文本解析（当前环境为英文标签输出）。
