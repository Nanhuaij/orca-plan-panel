# Orca Plan Panel (`plan-panel`)

右侧栏计划清单插件：记录计划，开始写入草稿，编辑计划并直接发送到当前聊天。

An Orca right-sidebar plan checklist plugin for tracking plans, drafting, and sending edited plans directly to the active chat.

## Requirements

- Orca `>= 1.4.259`
- Windows (uses PowerShell UI Automation helper `src/uia-helper.ps1` for chat input integration)

## Install from GitHub

```bash
orca plugin install Nanhuaij/orca-plan-panel
```

First-time installation requires capability approval (`storage:own`, `workspace:read`); follow the `--approve <fingerprint>` command printed by Orca CLI to enable it.

## Project Structure

- `orca-plugin.json` — Orca plugin manifest (`id`: `plan-panel`, `version`: `0.2.0`)
- `src/worker.ts` — Trusted worker backend
- `src/uia-helper.ps1` — PowerShell UIA helper
- `panel/index.html` — Sidebar panel UI
- `scripts/plan-cli.mjs` — Plan CLI helper

## License

[MIT](./LICENSE)
