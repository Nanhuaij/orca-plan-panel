# Orca Plan Panel (`plan-panel`)

右侧栏计划清单插件：记录计划，开始写入草稿，编辑计划并直接发送到当前聊天。

An Orca right-sidebar plan checklist plugin for tracking plans, drafting, and sending edited plans directly to the active chat.

## Requirements

- Orca `>= 1.4.259`
- Windows. The UIA helper matches the composer by its placeholder or the attach button, in Chinese and English (随心输入 / Ask anything, 附加文件 / Attach, 折叠 / Collapse)。
- Windows (uses PowerShell UI Automation helper `src/uia-helper.ps1` for chat input integration)

## 安装

### 方式 A：开发文件夹（完整功能，推荐）

```bash
git clone https://github.com/Nanhuaij/orca-plan-panel.git
orca plugin dev load "orca-plan-panel"
# 首次会返回 approval_required，按提示追加 --approve <fingerprint> 重试
```

- 开发文件夹的 publisher 固定为 `local`，插件 key 即 `local.plan-panel`，与 `scripts/plan-cli.mjs` 默认值一致。
- 之后改这个目录里的代码会自动热重载，不需要重新批准；新增权限、提高执行等级或改版本号才需要新的 `--approve`。
- 卸载：`orca plugin dev unload "orca-plan-panel"`。

### 方式 B：直接安装（仅面板可用）

```bash
orca plugin install Nanhuaij/orca-plan-panel
```

面板本身可正常读写计划（UI 走 Orca 内部 API），但 **agent/脚本通过 `scripts/plan-cli.mjs` 写入会失败**：Orca `1.4.308` 的 `orca plugin dev request` 明确拒绝安装版插件（`installed plugin; dev request only reaches development plugins`），而目前没有等价的稳定版调用入口。若需要「编辑计划 → 自动同步回计划栏」这个闭环，请用方式 A。

**不要 A + B 同时安装**：会同时存在 `local.plan-panel` 与 `nanhuaij.plan-panel` 两个 key、两个同名面板。已装 B 的话先执行 `orca plugin uninstall nanhuaij.plan-panel`。

## Project Structure

- `orca-plugin.json` — Orca plugin manifest (`id`: `plan-panel`, `version`: `0.2.12`)
- `src/worker.ts` — Trusted worker backend
- `src/uia-helper.ps1` — PowerShell UIA helper
- `panel/index.html` — Sidebar panel UI
- `scripts/plan-cli.mjs` — Plan CLI helper

## Plan CLI

```bash
node scripts/plan-cli.mjs list  --project <项目 ID> --host local
node scripts/plan-cli.mjs add   --project <项目 ID> --host local --title "<精简标题>" --prompt "<详细提示词>"
node scripts/plan-cli.mjs update --id <计划 ID> --status todo|doing|done   # --done true|false 仍可用
node scripts/plan-cli.mjs remove --id <计划 ID>
```

- CLI 的纯逻辑（参数解析、`--done`/`--status`、插件 key 匹配、参数白名单、超时解析）在 `src/plan-cli.test.ts` 里有表驱动测试；`scripts/plan-cli.mjs` 被 import 时不会执行命令。
- `--plugin` 默认 `local.plan-panel`；找不到时会按插件 id 自动匹配（兼容其他 publisher），存在多个同 id 条目时优先开发插件。
- 成功写入返回 `ok:true` 且 `verified:true`（会回读校验）；失败不重写、不落到其他存储。

## 说明

- 删除是"先隐藏、6 秒后真正删除"：这 6 秒内状态条上有「撤销」；面板若在窗口内关闭，计划不会被删。
- 勾选、标记完成等操作后键盘焦点会回到同一条计划的同一个控件；点按条目打开详情弹窗看完整提示词（悬停提示不会再挡住下方条目的点击）。
- 批量导入一次最多 500 条、合计 2 MiB（标题+提示词）；超出返回 `batch_too_large`，整批不写入。
- 更新和删除按「当前项目」定位：只给 `--id` 时不会跨项目改到别处，跨项目必须显式给 `--project`/`--host`（或先切换项目），否则返回 `plan_not_in_project`。
- 计划有三种状态：**待办 / 进行中 / 已完成**。点某一行的「开始」会先把提示词写进当前聊天输入框，再把该计划移入进行中；进行中的行有「退回」可移回待办；勾选框标记完成。
- 鼠标悬停在计划条目上会浮出详情：完整标题、状态、所属项目、创建时间与详细提示词（多行原样显示，过长可滚动）。

- 计划数据存放在插件自己的 storage（`plugins-data/<插件 key>/storage.json`）。
- UIA helper 只在点「编辑计划」时读取当前聊天窗口，用于把提示词贴进输入框。
- 需要在本机 Orca 运行时可达的权限下执行 CLI（受限沙箱内连接会被拒绝）。

## License

[MIT](./LICENSE)