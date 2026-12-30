# dsh-unseal

DeepSeek Harness (DSH) 插件：管理 Windows 工作区根目录的完整性标签（Low / Medium），解决 DSH 限制模式遗留 Low 封条导致工作区内 Electron/Chromium 程序以 `0x80000003` 静默崩溃的问题。

## 功能

在对话输入框工具栏（`conversation.input.right`，闪电按钮与急停按钮之间）显示一个紧凑下拉按钮（`● FL ▾` / `● AL ▾` / `● AM ▾` / `● FM ▾`，分别对应 force low / auto low / auto med / force med），点开后菜单为：

```text
当前工作区状态：● low / med
运行模式：✓ 强制 low / 自动 / 强制 med
权限修改中，<finished>/<all>   （修改进行中显示，按工作区任务计数）
```

- **强制 Low**：工作区始终保持 Low 完整性（新建文件/子目录继承 Low）。
- **自动**（默认）：该工作区有任意运行中的 agent 时为 Low；全部停止后恢复 Medium。同工作区多 agent 按引用计数处理，多工作区独立并发。
- **强制 Medium**：工作区始终保持 Medium（清除 Low 封条）。
- **阻止内置标签添加**（默认开启）：DSH 内置权限预设（如「工作区内修改」）写入 Low 后，插件会在工具结果 / 权限切换事件后按当前模式自动恢复标签（模式允许 Medium 时恢复 Medium）。

模式按工作区持久化到 `$DSH_HOME/dsh-unseal/state.json`（默认 `~/.dsh/dsh-unseal/state.json`）。插件加载时会按模式 reconcile；卸载时 `auto` 工作区恢复 Medium。

## 目录

- `index.js` — Host 半边：agent 状态监听、完整性标签读写、HTTP 路由 `/dsh-unseal/*`
- `client.js` — Web Client 半边：`conversation.input.right` 下拉菜单组件
- `cordis.patch.yml` — bundle 配置层
- `package.json` — manifest（`dsh.bundle` + `dsh.client` + `exports["./client"]`）

## 安装

从 GitHub 安装：

```sh
dsh plugin --profile web add "github:zuoyexingchen-uw4r/dsh-unseal#main"
```

从本机检出目录重新安装：

```sh
dsh plugin --profile web add "<path-to-repo>/plugin"
```

本地开发可使用 overlay（不修改 profile）：

```sh
dsh --profile web --patch <path-to-repo>/etc/dev.patch.yml
```

## 验证

```sh
node --check plugin/index.js
node --check plugin/client.js
node etc/client-selftest.mjs
node etc/selftest.mjs
```
