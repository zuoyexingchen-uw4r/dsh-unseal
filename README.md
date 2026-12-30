# dsh-unseal

DeepSeek Harness (DSH) 插件：管理 Windows 工作区根目录的完整性标签（Low / Medium），解决工作区被贴上 Low 封条后 Electron/Chromium 程序启动即 `0x80000003` 静默崩溃的问题。

## 功能

- 对话输入框工具栏显示紧凑状态按钮（`FL` / `AL` / `AM` / `FM`），点击展开下拉菜单
- **强制 low**：工作区始终保持 Low 完整性
- **自动**（默认）：工作区有任意运行中 agent 时为 Low，全部停止后恢复 Medium；支持同工作区多 agent、多工作区并发
- **强制 med**：工作区始终保持 Medium
- **阻止内置标签添加**（默认开启）：DSH 内置「工作区内修改」等预设写入 Low 后自动按当前模式恢复标签
- 显示 `权限修改中，finished/total`（按工作区级 `icacls` 任务计数）
- 状态与模式按工作区持久化到 `~/.dsh/dsh-unseal/state.json`

## 安装

```sh
dsh plugin --profile web add "github:zuoyexingchen-uw4r/dsh-unseal#main"
```

也可以从本机检出目录安装（开发）：

```sh
dsh plugin --profile web add "<path-to-repo>/plugin"
```

本地开发 overlay：

```sh
dsh --profile web --patch "<path-to-repo>/etc/dev.patch.yml"
```

## 验证

```sh
node --check plugin/index.js
node --check plugin/client.js
node etc/client-selftest.mjs
node etc/selftest.mjs
```

## 目录

- `plugin/` — Host（`index.js`）与 Web Client（`client.js`）及 manifest
- `docs/` — `PLAN.md` 实施计划、`DESIGN.md` 设计说明
- `etc/` — 自测与集成测试脚本
- `assets/` — 服务端运行时（本插件为空）

## License

MIT
