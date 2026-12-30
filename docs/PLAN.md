# dsh-unseal 实施计划

> 插件名：`dsh-unseal`（中文名：**解封**）
> 目标：管理 DSH 工作区根目录的 Windows 完整性标签（Low / Medium），解决工作区被贴上 Low 封条后 Electron/Chromium 程序在工作区内启动即 `0x80000003` 崩溃的问题。

## 1. 需求

在对话输入框工具栏（`conversation.input.right`，order 75：fast-mode 闪电按钮 70 与急停按钮 80 之间）放一个紧凑下拉按钮，点开后菜单结构为：

```text
当前工作区状态：low / med
运行模式：强制 low | 自动 | 强制 med
权限修改中，<finished>/<all>   （仅修改进行中显示，按工作区任务计数）
```

运行模式语义（按工作区独立生效，持久化）：

| 模式 | 行为 |
|---|---|
| `force-low`（强制 Low） | 该工作区根目录始终保持 Low 完整性标签（无论是否有 agent 活动） |
| `auto`（自动，默认） | 该工作区存在任意运行中的 agent 时标签为 Low；该工作区所有 agent 停止后恢复为 Medium |
| `force-medium`（强制 Medium） | 该工作区根目录始终保持 Medium，不随 agent 活动变化 |

- 选项 **阻止内置标签添加**（默认开启，按工作区持久化）：DSH 内置权限预设「工作区内修改」会触发 `sandbox-windows-acl` 写入 Low 标签；开启时插件在 `tools/result`、`session/event`(`sandbox/mode`、`permission/preset`) 后按当前模式立即 reconcile，阻止内置 Low 标签残留；关闭时允许内置预设写 Low。

关键约束：

- 一个工作区可能有多个 agent（主会话 + 子 agent / 多会话）同时运行；
- 多个工作区可以同时各自有多个 agent 运行，互不影响；
- 切换模式后立即生效并持久化；
- 插件卸载 / DSH 正常退出时，`auto` 模式的工作区应恢复 Medium（不能留下封条）。

## 2. 架构

遵循 DSH 第三方插件（单包双半边）的成熟形态，不引入构建工具，纯 ESM JavaScript：

```text
dsh-unseal/
├── plugin/                 # 插件本体
│   ├── package.json        # dsh.bundle + dsh.client + exports
│   ├── cordis.patch.yml    # profile 插入一行：id=dsh-unseal, name=dsh-unseal
│   ├── index.js            # Host 半边：状态管理 + 完整性标签操作 + HTTP 路由 + agent 事件
│   └── client.js           # Client 半边：window.__ModuleLoader__.load 工厂，注册输入工具栏下拉菜单
├── docs/                   # 文档
│   ├── PLAN.md             # 本文件
│   └── DESIGN.md           # 设计说明 / API / 并发模型 / 测试与安装
├── etc/                    # 中间产物（测试脚本等）
└── assets/                 # 服务端运行时（本插件不需要，保留空目录）
```

### 2.1 Host 半边（`plugin/index.js`）

- `inject = ['agents', 'webServer']`，其余服务（`workspaceRegistry`、`sessions`、`connection`）用 `ctx.get()` 可选读取。
- 仅 Windows 生效；非 Windows 时状态接口返回 `supported: false`，不执行任何标签操作。
- 在 `webServer` 注册前缀路由 `/dsh-unseal`，`auth: 'required'`。
- 监听 `agent/status`、`agent/created`、`agent/disposed`，并在 `tools/pre-execute` 前置确保当前 agent 的工作区在需要时为 Low，避免 agent 工具在标签尚未切到 Low 时执行。
- 启动时读取 `workspaceRegistry.list()`、持久化状态和当前 live agents，对每个已知工作区执行一次 reconcile。
- 插件卸载时：`auto` 工作区恢复 Medium；`force-low` 保留 Low；`force-medium` 保持 Medium。

### 2.2 每个工作区的状态机

```
mode(workspace) ∈ { force-low, auto, force-medium }   # 持久化，默认 auto
activeAgents(workspace) = count(running agents whose session cwd → workspace)
desiredLabel = mode == force-low    ? low
             : mode == force-medium ? medium
             : activeAgents > 0     ? low : medium
```

- **并发引用计数**：每次事件都从 `ctx.agents.list()` 重新统计当前 running agents，而不是自增/自减计数，天然避免丢事件/重复事件造成计数漂移。
- **一个工作区多个 agent**：只有该工作区 activeAgents 从 0 → N 时才需要切 Low；N → 0 时才切 Medium；中间过程保持 Low。
- **多工作区多 agent**：按工作区路径分别维护独立的状态与串行队列（`Map<pathKey, Queue>`），互不阻塞、互不影响。
- **同工作区操作串行化**：每个工作区一条 Promise 队列 + dirty 标记；新事件到来时如果已有 reconcile 在跑，则只标记 dirty，在当前 pass 结束后用最新状态再跑一轮，避免旧 pass 的结果覆盖新状态。

### 2.3 完整性标签读写

- 读：`icacls <workspace>`，解析输出中的 `Low Mandatory Level` / `Medium Mandatory Level`；无标签行视为默认 Medium。
- 写：`icacls <workspace> /setintegritylevel (OI)(CI)Low|Medium`。
  - `(OI)(CI)` 让新文件/新子目录继承正确标签；Windows 会自动把新的继承标签传播到已有子项。
  - 若因缺少 `WRITE_OWNER` 返回 `Access is denied`：先用 `icacls <workspace> /grant <当前用户>:(OI)(CI)(F)` 补回 Full Control，再重试设置标签。该 ACE 保留，这也保证 DSH 的 `sandbox-windows-acl` 后续可以重新授权 workspace-write（它要求目录 owner 且授予 WRITE_OWNER）。
- 只修改工作区根目录的标签，不主动删除 DSH 的能力 SID ACE / Everyone 拒绝 ACE（避免与活动沙箱冲突；需要时仍可用诊断技能单独清理）。

### 2.4 持久化

- 路径：`$DSH_HOME/dsh-unseal/state.json`（默认 `~/.dsh/dsh-unseal/state.json`）。
- 内容：

```json
{
  "version": 1,
  "workspaces": {
    "d:\\workspaces\\example": {
      "path": "D:\\workspaces\\example",
      "mode": "auto",
      "updatedAt": "2026-12-30T00:00:00.000Z"
    }
  }
}
```

- 键为规范化小写绝对路径；仅保存非默认模式或所有已切换过的模式；原子写入（临时文件 + rename）。

### 2.5 会话 → 工作区解析

按优先级：

1. `ctx.agents.get(sessionId).session.header.cwd`
2. `ctx.sessions.get(sessionId).header.cwd`
3. `workspaceRegistry.list().find(w => w.sessionIds.includes(sessionId)).path`
4. 会话 cwd 向上匹配最近的已登记工作区；否则 cwd 自身就是工作区根（用于未登记工作区）。

路径统一用 `fs.realpathSync.native`（失败回退 `path.resolve`）并规范大小写，保证 Windows 下比较稳定。

### 2.6 HTTP API

所有路由挂在前缀 `/dsh-unseal` 下，`auth: 'required'`（DSH WebServer 认证 + 额外校验 loopback Host）。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/dsh-unseal/status?sessionId=...` | 返回该会话所属工作区的状态：`label`、`mode`、`activeAgents`、`desiredLabel`、`workspacePath`、`supported`、`lastError` 等 |
| POST | `/dsh-unseal/mode` | body `{ sessionId, mode }`，`mode ∈ { force-low, auto, force-medium }`；持久化并立即 reconcile，返回最新状态 |
| POST | `/dsh-unseal/block-builtin` | body `{ sessionId, enabled: boolean }`；设置“阻止内置标签添加”并立即 reconcile，返回最新状态 |
| GET | `/dsh-unseal/workspaces` | 诊断用：列出所有已知工作区的模式/实际标签/activeAgents |

错误统一返回 `{ ok: false, error }` 和合适 HTTP 状态码（400/403/404/405/500/503）。

### 2.7 Client 半边（`plugin/client.js`）

- 使用 `window.__ModuleLoader__.load({ id: "dsh-unseal", factory(require) { ... } })` 注册，兼容 DSH 0.2/0.3 的浏览器模块加载器。
- `exports.inject = ['slots']`；在 `apply(ctx)` 中：
  ```js
  ctx.slots.inject('conversation.input.right', () =>
    ctx.slots.register({
      name: 'conversation.input.right',
      id: 'dsh-unseal',
      order: 75,
      inject: (sessionId) => ({ unsealSessionId: sessionId }),
    }, UnsealMenu))
  ```
- `UnsealMenu` 从注入的 `unsealSessionId`（回退 `props.session.sessionId` / `props.sessionId`）取当前会话 id：
  - 挂载后立即 `GET /dsh-unseal/status?sessionId=...`，之后每 0.8 秒轮询刷新（组件卸载时清理定时器）。
  - 工具栏只显示紧凑按钮：`● Medium ▾` / `● Low ▾`，点击展开向上弹出的下拉菜单（`role="menu"`，点击外部或 Esc 关闭）。
  - 菜单内容：
    - `当前工作区状态：` + 状态色点 + `Medium` / `Low`（`unknown` 时 `未知`，活动 agent 数用徽章显示）
    - `运行模式：` + 三个纵向 `menuitemradio` 项：`强制 Low`、`自动`、`强制 Medium`
    - 修改进行中时显示 `权限修改中，<finished>/<all>`（`status.progress`，切换请求等待期间显示 `0/1`）
  - 点击模式项 `POST /dsh-unseal/mode`，请求期间禁用菜单项，成功后立即用返回状态刷新界面；失败显示简短错误提示。
  - 无 `sessionId` 时不发请求也不渲染；非 Windows 显示 `不支持`。
  - 用 `plugin/client.js` 内注入的 `<style>` + DSH 主题 CSS 变量（带 fallback），深浅色主题自适应。

## 3. 实施步骤

1. 创建目录结构与文档（本文件 + DESIGN.md）。 ✅ 当前步骤
2. `plugin/package.json`、`plugin/cordis.patch.yml`。
3. 实现 Host `plugin/index.js`：
   - 状态读写与持久化；
   - `icacls` 读写封装与错误处理；
   - 工作区解析、活跃 agent 统计；
   - 每工作区串行队列与 reconcile 状态机；
   - `agent/*`、`tools/pre-execute` 监听与启动/卸载清理；
   - HTTP 路由。
4. 实现 Client `plugin/client.js`：状态条组件 + 轮询 + 模式切换。
5. 测试：
   - `node --check` 语法检查；
   - Host 纯函数/标签读写的自测脚本（`etc/selftest.mjs`），使用临时目录验证 Low ↔ Medium 切换及继承；
   - 并发模拟测试（mock agents：同工作区多 agent、多工作区多 agent、模式切换）；
   - 尽量在本地 web profile 以 `--patch` 或 `dsh plugin` 加载验证路由与 UI（如果环境允许）。
6. 编写安装/使用说明（DESIGN.md / README）。
7. 可选：安装到 `~/.dsh/profiles/web` 并重启验证。

## 4. 验收标准

- 打开任一会话，输入框工具栏（闪电按钮与急停按钮之间）出现紧凑状态按钮，状态与当前工作区实际标签一致；点击展开下拉菜单。
- 切换到 `强制 Low`：`icacls <workspace>` 立即出现 `Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)`；新建文件继承 Low。
- 切换到 `强制 Medium`：Low 标签立即消失，显示 Medium；新文件/已有子项均为 Medium。
- 切换到 `自动`：
  - 该工作区无运行中 agent → Medium；
  - 启动一个 agent（发送消息）→ 运行期间 Low；
  - 同一工作区同时运行多个 agent：任一仍在运行则保持 Low，全部停止后恢复 Medium；
  - 两个工作区同时各自运行多个 agent：各自独立，互不干扰，各自最后一个 agent 停止后各自恢复 Medium。
- 模式持久化：重启 DSH 后保持上次模式；`auto` 工作区启动时若空闲为 Medium。
- 插件卸载/DSH 退出后不残留 `auto` 工作区的 Low 标签。
- 不影响未登记工作区（例如代码仓库之外的普通目录）。
