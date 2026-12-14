#!/usr/bin/env node

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const DEFAULT_PLUGIN = 'local.plan-panel'
const DEFAULT_PANEL = 'plan-panel'
const MAX_TITLE_LENGTH = 200
const MAX_PROMPT_LENGTH = 20_000
const DEFAULT_TIMEOUT_MS = 60_000
// Orca answers `plugin dev request` up to 30s after its own --timeout-ms (worker
// cold start). Killing the child sooner hides the platform's precise error and can
// turn a write that already committed into a "timeout, retry" duplicate.
const ORCA_GRACE_MS = 25_000
const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)))

function printUsage() {
  console.log(`Orca 计划栏写入入口

用法:
  node scripts/plan-cli.mjs add --title "<精简标题>" --prompt "<详细提示词>"
  node scripts/plan-cli.mjs add --title "<精简标题>" --prompt-file <UTF-8 文件>
  node scripts/plan-cli.mjs add --data-file <JSON 文件>
  node scripts/plan-cli.mjs list [--project <项目 ID、名称或 unassigned>] [--host <主机 ID>]
  node scripts/plan-cli.mjs move --id <计划 ID> [--project <目标项目或 unassigned>] [--host <主机 ID>]
  node scripts/plan-cli.mjs update --id <计划 ID> [--title "<新标题>"] [--prompt "<新提示词>"] [--prompt-file <UTF-8 文件>] [--status todo|doing|done] [--done true|false]
  node scripts/plan-cli.mjs remove --id <计划 ID>
  node scripts/plan-cli.mjs open

可选:
  --project <ID 或名称>   list、add 和 move 默认使用聚焦工作区的项目，无项目时使用未关联；
                          update 和 remove 只在该项目内按 ID 定位，跨项目必须显式给 --project
  --host <主机 ID>        同一 ID 或名称跨主机重复时可限定主机
  --session <会话 ID>     读写该聊天的独立计划，和 --project 互斥
  --from-session <会话 ID>  从会话移动计划到项目
  --from-project <项目>   可为 move 校验来源项目，配合 --from-host <主机 ID>
                          update 和 remove 按 ID 定位，可用 --project 和 --host 校验归属
  --environment <选择器>   指定 Orca 环境；默认使用当前环境或 local
  --plugin <插件 key>      默认 ${DEFAULT_PLUGIN}；找不到时按插件 id 自动匹配（兼容其他 publisher）
  --panel <面板 id>        默认 ${DEFAULT_PANEL}
  --status <todo|doing|done>  计划状态；--done 仍可用，等价于 done 或 todo
  --timeout-ms <毫秒>      默认 ${DEFAULT_TIMEOUT_MS}
  --json                   保留给机器调用；本入口始终输出 JSON

示例:
  node scripts/plan-cli.mjs add --project "应用项目" --title "修复登录回归" --prompt "复现登录失败，补充测试并修复。"
  node scripts/plan-cli.mjs move --id "<id>" --project unassigned
  node scripts/plan-cli.mjs update --id "<id>" --title "修复登录回归（补充）" --done false

该入口只调用 Orca 开发插件 ${DEFAULT_PLUGIN} 的 worker，不会直接改 storage.json，
也不会在找不到目标时改写到其他文件。`)
}

export function parseArgs(argv) {
  const args = { __proto__: null, _: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '-h') {
      args.help = true
      continue
    }
    if (!token.startsWith('--')) {
      args._.push(token)
      continue
    }
    const key = token.slice(2)
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) {
      args[key] = true
    } else {
      args[key] = next
      index += 1
    }
  }
  return args
}

function emit(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function fail(code, message, extra = {}) {
  emit({ ok: false, code, message, ...extra })
  process.exitCode = 1
}

function orcaCommand() {
  return process.env.ORCA_CLI_COMMAND || process.env.ORCA_CLI_PATH || 'orca'
}

function environmentArgs(args) {
  return typeof args.environment === 'string' && args.environment.trim()
    ? ['--environment', args.environment.trim()]
    : []
}

function targetLabel(args) {
  if (typeof args.environment === 'string' && args.environment.trim()) return args.environment.trim()
  return process.env.ORCA_ENVIRONMENT || 'local'
}

export function readTimeoutMs(value) {
  if (typeof value !== 'string' || !value.trim()) return DEFAULT_TIMEOUT_MS
  const parsed = Number(value.trim())
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TIMEOUT_MS
  return Math.min(Math.max(Math.round(parsed), 1_000), 120_000)
}

function timeoutMs(args) {
  return readTimeoutMs(args['timeout-ms'])
}

function execFileAsync(file, args, options) {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = typeof stdout === 'string' ? stdout : String(stdout ?? '')
        error.stderr = typeof stderr === 'string' ? stderr : String(stderr ?? '')
        rejectPromise(error)
        return
      }
      resolvePromise({
        stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
        stderr: typeof stderr === 'string' ? stderr : String(stderr ?? '')
      })
    })
  })
}

function parseJson(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return null
  const objectStart = trimmed.indexOf('{')
  const candidate = objectStart >= 0 ? trimmed.slice(objectStart) : trimmed
  try {
    return JSON.parse(candidate)
  } catch {
    const lines = trimmed.split(/\r?\n/u).filter((line) => line.trim().length > 0)
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        return JSON.parse(lines[index])
      } catch {
        // Try the next line.
      }
    }
    return null
  }
}

function unwrapResult(value) {
  let current = value
  for (let pass = 0; pass < 4; pass += 1) {
    if (current && typeof current === 'object' && current.ok === true && 'result' in current) {
      current = current.result
      continue
    }
    if (
      current &&
      typeof current === 'object' &&
      'pluginKey' in current &&
      'name' in current &&
      'result' in current
    ) {
      current = current.result
      continue
    }
    break
  }
  return current
}

async function runOrca(argv, args) {
  try {
    const { stdout, stderr } = await execFileAsync(orcaCommand(), argv, {
      encoding: 'utf8',
      timeout: timeoutMs(args) + ORCA_GRACE_MS,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true
    })
    return { stdout, stderr }
  } catch (error) {
    const stdout = typeof error.stdout === 'string' ? error.stdout : String(error.stdout ?? '')
    const stderr = typeof error.stderr === 'string' ? error.stderr : String(error.stderr ?? '')
    const parsed = parseJson(stdout)
    const failure = parsed?.error ?? parsed
    const requestCode =
      failure && failure.data && typeof failure.data.requestCode === 'string'
        ? failure.data.requestCode
        : ''
    const code =
      requestCode ||
      (failure && typeof failure.code === 'string' && failure.code) ||
      (typeof error.code === 'string' && error.code) ||
      (error.killed ? 'timeout' : 'orca_failed')
    const message =
      (failure && typeof failure.message === 'string' && failure.message) ||
      stderr.trim() ||
      error.message ||
      'Orca CLI 调用失败'
    const wrapped = new Error(message)
    wrapped.code = code
    wrapped.stdout = stdout
    wrapped.stderr = stderr
    throw wrapped
  }
}

function explainOrcaError(error) {
  const code = String(error.code || '')
  if (code === 'ETIMEDOUT' || code === 'timeout' || code === 'request_timeout') {
    return {
      code: 'timeout',
      message: '计划栏响应超时，写入结果未知：请先运行 list 核对，确认没有再重试（不要直接重试）。'
    }
  }
  if (code === 'unknown_method') {
    return {
      code: 'entry_not_loaded',
      message:
        '计划栏 worker 没有注册 add-plan。请先运行 orca plugin dev reload <项目目录>，并确认使用的是最新插件。'
    }
  }
  if (code === 'unavailable' || code === 'plugin_unavailable') {
    return {
      code: 'entry_unavailable',
      message: '计划栏 worker 当前不可用。请确认插件已启用并正在运行。'
    }
  }
  if (code === 'approval_required' || code === 'approval_stale') {
    return {
      code: 'approval_required',
      message: '计划栏插件的访问权限需要重新确认。请在 Orca 中完成审批后再试。'
    }
  }
  if (code === 'plugin_invalid' || code === 'plugin_not_found' || code === 'not_found') {
    return {
      code: 'target_not_found',
      message: '找不到可写的计划栏插件。没有写入任何地方；请确认 Orca 窗口/环境或先加载插件。'
    }
  }
  return {
    code: 'orca_failed',
    message: error.message || 'Orca CLI 调用失败'
  }
}

async function request(plugin, name, data, args) {
  const payload = JSON.stringify(data ?? {})
  const argv = [
    'plugin',
    'dev',
    'request',
    plugin,
    name,
    '--data',
    payload,
    '--timeout-ms',
    String(timeoutMs(args)),
    '--json',
    ...environmentArgs(args)
  ]
  let result
  try {
    result = await runOrca(argv, args)
  } catch (error) {
    const explained = explainOrcaError(error)
    throw Object.assign(new Error(explained.message), {
      code: explained.code,
      cause: error
    })
  }
  const parsed = parseJson(result.stdout)
  if (!parsed) {
    throw Object.assign(new Error('计划栏返回了无法解析的结果。没有再次写入。'), {
      code: 'invalid_response'
    })
  }
  if (parsed.ok === false) {
    const failure = parsed.error ?? parsed
    throw Object.assign(new Error(failure.message || '计划栏拒绝了请求。'), {
      code: failure.code || 'request_failed'
    })
  }
  const unwrapped = unwrapResult(parsed)
  if (unwrapped === undefined || unwrapped === null) {
    throw Object.assign(new Error('计划栏没有返回结果。'), { code: 'empty_response' })
  }
  return unwrapped
}

async function checkTarget(plugin, args, options = {}) {
  const target = targetLabel(args)
  let result
  try {
    result = await runOrca(
      ['plugin', 'list', '--json', ...environmentArgs(args)],
      args
    )
  } catch (error) {
    const explained = explainOrcaError(error)
    fail(explained.code, `${explained.message}（目标：${target}）`, {
      target: { environment: target }
    })
    return null
  }
  const parsed = parseJson(result.stdout)
  const list = unwrapResult(parsed)
  const plugins = Array.isArray(list?.plugins) ? list.plugins : null
  if (!plugins) {
    fail('target_unreadable', `无法读取 Orca 插件列表（目标：${target}）。没有写入任何地方。`, {
      target: { environment: target }
    })
    return null
  }
  const found = plugins.find((entry) => entry?.pluginKey === plugin)
  if (!found) {
    fail(
      'target_not_found',
      `找不到计划栏插件 ${plugin}（目标：${target}）。没有写入任何地方。请先打开计划栏或加载插件，或用 --environment 指定正确的 Orca 环境。`,
      { target: { environment: target, pluginKey: plugin } }
    )
    return null
  }
  if (found.isDev !== true && options.requireDev !== false) {
    fail(
      'target_not_dev',
      `计划栏 ${found.pluginKey} 已安装但不是开发插件（目标：${target}）。Orca 只允许调用开发插件的 worker，安装版无法被本入口写入。修复：把插件源码目录注册为开发文件夹 —— orca plugin dev load "<源码目录>"（先用 --json 运行，按返回的 --approve <fingerprint> 重试；当前入口所在目录：${PLUGIN_DIR}）。没有写入任何地方。`,
      { target: { environment: target, pluginKey: found.pluginKey } }
    )
    return null
  }
  return {
    environment: target,
    pluginKey: found.pluginKey,
    name: typeof found.name === 'string' && found.name.trim() ? found.name : '计划栏'
  }
}

export function normalizeTitle(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/gu, ' ').trim()
}

export function normalizePrompt(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\r\n?/g, '\n').trim()
}

async function readTextFile(path, label) {
  try {
    const text = await readFile(resolve(path), 'utf8')
    return text.replace(/^\uFEFF/u, '')
  } catch (error) {
    fail('file_unreadable', `无法读取${label}：${path}`, {
      cause: error instanceof Error ? error.message : String(error)
    })
    return null
  }
}

async function buildAddPayload(args) {
  let source
  if (typeof args.data === 'string') {
    try {
      source = JSON.parse(args.data)
    } catch {
      fail('invalid_data', '--data 不是有效的 JSON。未写入任何计划。')
      return null
    }
  } else if (typeof args['data-file'] === 'string') {
    const text = await readTextFile(args['data-file'], ' JSON 文件')
    if (text === null) return null
    try {
      source = JSON.parse(text)
    } catch {
      fail('invalid_data', '--data-file 不是有效的 JSON。未写入任何计划。')
      return null
    }
  } else {
    source = {}
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    fail('invalid_data', '计划数据必须是一个 JSON 对象。未写入任何计划。')
    return null
  }

  let title = normalizeTitle(source.title ?? args.title)
  let prompt = normalizePrompt(source.prompt ?? args.prompt)
  if (!prompt && typeof args['prompt-file'] === 'string') {
    const text = await readTextFile(args['prompt-file'], '提示词文件')
    if (text === null) return null
    prompt = normalizePrompt(text)
  }

  if (!title) {
    fail('missing_title', '缺少计划标题。请提供一条精简标题后再写入。')
    return null
  }
  if (title.length > MAX_TITLE_LENGTH) {
    fail('title_too_long', `计划标题过长，最多 ${MAX_TITLE_LENGTH} 个字符。`)
    return null
  }
  if (!prompt) {
    fail('missing_prompt', '缺少详细提示词。请提供要交给 bot 的完整提示词后再写入。')
    return null
  }
  if (prompt.length > MAX_PROMPT_LENGTH) {
    fail('prompt_too_long', `提示词过长，最多 ${MAX_PROMPT_LENGTH} 个字符。`)
    return null
  }
  let status = ''
  const statusValue = source.status ?? args.status
  if (statusValue !== undefined && statusValue !== null && statusValue !== '') {
    status = normalizeStatusArg(statusValue)
    if (!status) {
      fail('invalid_status', '--status 只能是 todo、doing 或 done。')
      return null
    }
  }
  return status ? { title, prompt, status } : { title, prompt }
}

export function normalizeStatusArg(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim().toLowerCase()
  return text === 'todo' || text === 'doing' || text === 'done' ? text : ''
}

function projectArgs(args) {
  if (args.session) return { projectKey: `session:${args.session}` }
  return { project: args.project, host: args.host }
}

async function commandAdd(plugin, args) {
  const target = await checkTarget(plugin, args)
  if (!target) return
  const payload = await buildAddPayload(args)
  if (!payload) return
  let result
  try {
    result = await request(plugin, 'add-plan', { ...payload, ...projectArgs(args) }, args)
  } catch (error) {
    fail(error.code || 'add_failed', error.message, { target })
    return
  }
  if (!result || result.ok !== true || !result.plan || typeof result.plan.id !== 'string') {
    fail(
      result?.code || 'add_failed',
      result?.message || '计划栏没有确认写入。没有再次写入。',
      { target, result }
    )
    return
  }

  let listed
  try {
    listed = await request(plugin, 'list-plans', { projectKey: result.projectKey }, args)
  } catch (error) {
    fail('verify_failed', `写入已返回，但读取计划栏失败：${error.message}`, {
      target,
      planId: result.plan.id
    })
    return
  }
  const found = Array.isArray(listed?.plans)
    ? listed.plans.find((plan) => plan?.id === result.plan.id)
    : null
  if (!found) {
    fail(
      'verify_failed',
      '写入已返回，但计划栏列表里没有找到这条计划。请打开计划栏核对；不要重复写入。',
      { target, planId: result.plan.id }
    )
    return
  }
  if (found.title !== payload.title || found.prompt !== payload.prompt) {
    fail(
      'verify_failed',
      '写入已返回，但读回的内容与提交内容不一致。请打开计划栏核对；不要重复写入。',
      { target, planId: result.plan.id }
    )
    return
  }
  emit({
    ok: true,
    verified: true,
    target,
    plan: found,
    project: listed.project,
    count: typeof listed.count === 'number' ? listed.count : listed.plans.length
  })
}

export function parseDoneValue(value) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return false
  }
  return null
}

async function buildUpdatePayload(args) {
  let source = {}
  if (typeof args.data === 'string') {
    try {
      source = JSON.parse(args.data)
    } catch {
      fail('invalid_data', '--data 不是有效的 JSON。未写入任何更新。')
      return null
    }
  } else if (typeof args['data-file'] === 'string') {
    const text = await readTextFile(args['data-file'], ' JSON 文件')
    if (text === null) return null
    try {
      source = JSON.parse(text)
    } catch {
      fail('invalid_data', '--data-file 不是有效的 JSON。未写入任何更新。')
      return null
    }
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    fail('invalid_data', '计划数据必须是一个 JSON 对象。未写入任何更新。')
    return null
  }

  const id = normalizeTitle(source.id ?? args.id)
  if (!id) {
    fail('missing_id', '缺少要更新的计划 ID（--id）。')
    return null
  }

  const payload = { id }
  let hasChange = false

  const titleValue = source.title ?? args.title
  if (titleValue !== undefined && titleValue !== null && titleValue !== '') {
    const title = normalizeTitle(titleValue)
    if (!title) {
      fail('missing_title', '计划标题不能为空。')
      return null
    }
    if (title.length > MAX_TITLE_LENGTH) {
      fail('title_too_long', `计划标题过长，最大 ${MAX_TITLE_LENGTH} 个字符。`)
      return null
    }
    payload.title = title
    hasChange = true
  }

  let promptValue = source.prompt ?? args.prompt
  if (
    (promptValue === undefined || promptValue === null || promptValue === '') &&
    typeof args['prompt-file'] === 'string'
  ) {
    const text = await readTextFile(args['prompt-file'], '提示词文件')
    if (text === null) return null
    promptValue = text
  }
  if (promptValue !== undefined && promptValue !== null && promptValue !== '') {
    const prompt = normalizePrompt(promptValue)
    if (!prompt) {
      fail('missing_prompt', '计划提示词不能为空。')
      return null
    }
    if (prompt.length > MAX_PROMPT_LENGTH) {
      fail('prompt_too_long', `提示词过长，最大 ${MAX_PROMPT_LENGTH} 个字符。`)
      return null
    }
    payload.prompt = prompt
    hasChange = true
  }

  const doneValue = source.done ?? args.done
  if (doneValue !== undefined && doneValue !== null) {
    const done = parseDoneValue(doneValue)
    if (done === null) {
      fail('invalid_done', '--done 只能是 true 或 false。')
      return null
    }
    payload.done = done
    payload.status = done ? 'done' : 'todo'
    hasChange = true
  }

  const statusValue = source.status ?? args.status
  if (statusValue !== undefined && statusValue !== null && statusValue !== '') {
    const status = normalizeStatusArg(statusValue)
    if (!status) {
      fail('invalid_status', '--status 只能是 todo、doing 或 done。')
      return null
    }
    payload.status = status
    payload.done = status === 'done'
    hasChange = true
  }

  if (!hasChange) {
    fail('missing_change', '没有要更新的字段。请提供 --title、--prompt/--prompt-file 或 --done。')
    return null
  }
  return payload
}

async function commandUpdate(plugin, args) {
  const target = await checkTarget(plugin, args)
  if (!target) return
  const payload = await buildUpdatePayload(args)
  if (!payload) return
  let result
  try {
    result = await request(plugin, 'update-plan', { ...payload, ...projectArgs(args) }, args)
  } catch (error) {
    fail(error.code || 'update_failed', error.message, { target, planId: payload.id })
    return
  }
  if (!result || result.ok !== true || !result.plan || typeof result.plan.id !== 'string') {
    fail(
      result?.code || 'update_failed',
      result?.message || '计划栏没有确认更新。没有再次写入。',
      { target, planId: payload.id, result }
    )
    return
  }

  let listed
  try {
    // get-plan now checks the plan belongs to the scope it is read in, so the
    // read-back carries the same --project/--host the update used.
    listed = await request(plugin, 'get-plan', { id: payload.id, ...projectArgs(args) }, args)
  } catch (error) {
    fail('verify_failed', `更新已返回，但读取计划栏失败：${error.message}`, {
      target,
      planId: payload.id
    })
    return
  }
  const found = listed?.ok === true ? listed.plan : null
  if (!found) {
    fail('verify_failed', '更新已返回，但计划栏列表里找不到这条计划。请打开计划栏核对；不要重复写入。', {
      target,
      planId: payload.id
    })
    return
  }
  const mismatch =
    (payload.title !== undefined && found.title !== payload.title) ||
    (payload.prompt !== undefined && found.prompt !== payload.prompt) ||
    (payload.done !== undefined && found.done !== payload.done)
  if (mismatch) {
    fail('verify_failed', '更新已返回，但读回的内容与提交内容不一致。请打开计划栏核对；不要重复写入。', {
      target,
      planId: payload.id
    })
    return
  }
  emit({
    ok: true,
    verified: true,
    target,
    plan: found,
    project: listed.project,
    count: listed.count
  })
}

async function commandList(plugin, args) {
  const target = await checkTarget(plugin, args)
  if (!target) return
  let result
  try {
    result = await request(plugin, 'list-plans', projectArgs(args), args)
  } catch (error) {
    fail(error.code || 'list_failed', error.message, { target })
    return
  }
  if (!result || result.ok !== true || !Array.isArray(result.plans)) {
    fail(result?.code || 'list_failed', result?.message || '计划栏没有返回列表。', {
      target,
      result
    })
    return
  }
  emit({
    ok: true,
    target,
    project: result.project,
    removed: result.removed,
    plans: result.plans,
    count: typeof result.count === 'number' ? result.count : result.plans.length
  })
}

async function commandRemove(plugin, args) {
  const id = typeof args.id === 'string' ? args.id.trim() : ''
  if (!id) {
    fail('missing_id', '缺少要删除的计划 ID（--id）。')
    return
  }
  const target = await checkTarget(plugin, args)
  if (!target) return
  let result
  try {
    result = await request(plugin, 'remove-plan', { id, ...projectArgs(args) }, args)
  } catch (error) {
    fail(error.code || 'remove_failed', error.message, { target, planId: id })
    return
  }
  if (!result || result.ok !== true) {
    fail(result?.code || 'remove_failed', result?.message || '计划栏没有确认删除。', {
      target,
      planId: id,
      result
    })
    return
  }
  let listed
  try {
    listed = await request(plugin, 'get-plan', { id, ...projectArgs(args) }, args)
  } catch (error) {
    fail('verify_failed', `删除已返回，但读取计划栏失败：${error.message}`, {
      target,
      planId: id
    })
    return
  }
  if (listed?.ok !== false || listed.code !== 'not_found') {
    fail('verify_failed', '删除已返回，但列表里仍能找到该计划。请打开计划栏核对。', {
      target,
      planId: id
    })
    return
  }
  emit({ ok: true, verified: true, target, removed: id, project: result.project, count: result.count })
}

async function commandMove(plugin, args) {
  const id = typeof args.id === 'string' ? args.id.trim() : ''
  if (!id) return fail('missing_id', '缺少要移动的计划 ID（--id）。')
  const target = await checkTarget(plugin, args)
  if (!target) return

  let result
  try {
    result = await request(plugin, 'move-plan', {
      id,
      ...projectArgs(args),
      fromProjectKey: args['from-session'] ? `session:${args['from-session']}` : undefined,
      fromProject: args['from-project'],
      fromHost: args['from-host']
    }, args)
  } catch (error) {
    return fail(error.code || 'move_failed', error.message, { target, planId: id })
  }
  if (result?.ok !== true || result.plan?.id !== id) {
    return fail(result?.code || 'move_failed', result?.message || '计划栏没有确认移动。', { target, planId: id })
  }

  let listed
  try {
    listed = await request(plugin, 'list-plans', { projectKey: result.projectKey }, args)
  } catch (error) {
    return fail('verify_failed', `移动已返回，但读取目标项目失败：${error.message}`, { target, planId: id })
  }
  const found = listed?.plans?.find((plan) => plan.id === id)
  if (!found || found.done !== result.plan.done || found.createdAt !== result.plan.createdAt) {
    return fail('verify_failed', '移动已返回，但目标项目没有读回同一条计划。', { target, planId: id })
  }
  emit({ ok: true, verified: true, target, plan: found, project: listed.project, count: listed.count })
}

async function commandOpen(plugin, panel, args) {
  const target = await checkTarget(plugin, args, { requireDev: false })
  if (!target) return
  try {
    await runOrca(
      ['plugin', 'open', plugin, '--panel', panel, '--json', ...environmentArgs(args)],
      args
    )
  } catch (error) {
    const explained = explainOrcaError(error)
    fail(explained.code, explained.message, { target })
    return
  }
  emit({ ok: true, target, opened: true, panel })
}

export function pluginIdOf(key) {
  return typeof key === 'string' ? key.slice(key.lastIndexOf('.') + 1) : ''
}

export function matchPluginKey(requested, plugins) {
  if (!Array.isArray(plugins)) return requested
  if (plugins.some((entry) => entry?.pluginKey === requested)) return requested
  const bareId = pluginIdOf(requested)
  const sameId = plugins.filter((entry) => pluginIdOf(entry?.pluginKey) === bareId)
  if (sameId.length === 1) return sameId[0].pluginKey
  if (sameId.length > 1) {
    const dev = sameId.find((entry) => entry.isDev === true)
    if (dev) return dev.pluginKey
  }
  return requested
}

async function resolvePluginKey(requested, args) {
  let plugins
  try {
    const result = await runOrca(['plugin', 'list', '--json', ...environmentArgs(args)], args)
    const list = unwrapResult(parseJson(result.stdout))
    plugins = Array.isArray(list?.plugins) ? list.plugins : null
  } catch {
    return requested
  }
  return matchPluginKey(requested, plugins)
}

const COMMAND_FLAGS = {
  add: ['title', 'prompt', 'prompt-file', 'data', 'data-file', 'status', 'project', 'host', 'session'],
  list: ['project', 'host', 'session'],
  update: [
    'id',
    'title',
    'prompt',
    'prompt-file',
    'data',
    'data-file',
    'done',
    'status',
    'session',
    'project',
    'host'
  ],
  move: ['id', 'project', 'host', 'session', 'from-project', 'from-host', 'from-session'],
  remove: ['id', 'project', 'host', 'session'],
  rm: ['id', 'project', 'host', 'session'],
  open: ['panel']
}
const COMMON_FLAGS = ['environment', 'plugin', 'panel', 'timeout-ms', 'json', 'help', 'h']

export function unknownFlags(command, args) {
  const allowed = new Set([...(COMMAND_FLAGS[command] ?? []), ...COMMON_FLAGS])
  return Object.keys(args).filter((key) => key !== '_' && !allowed.has(key))
}

function validateFlags(command, args) {
  const unknown = unknownFlags(command, args)
  if (unknown.length === 0) return true
  fail(
    'invalid_arguments',
    `未知参数：${unknown.map((key) => '--' + key).join('、')}。运行 --help 查看支持的命令与参数。`
  )
  return false
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const command = typeof args._[0] === 'string' ? args._[0] : ''
  const requestedPlugin =
    typeof args.plugin === 'string' && args.plugin.trim() ? args.plugin.trim() : DEFAULT_PLUGIN
  const panel =
    typeof args.panel === 'string' && args.panel.trim() ? args.panel.trim() : DEFAULT_PANEL

  const wantsHelp = args.help === true || command === 'help'
  if (!command || wantsHelp) {
    printUsage()
    if (!command && !wantsHelp) process.exitCode = 1
    return
  }
  if (!validateFlags(command, args)) return
  for (const prefix of ['', 'from-']) {
    const session = args[prefix + 'session']
    if (session === undefined) continue
    if (typeof session !== 'string' || !/^[\w.-]{1,200}$/.test(session) ||
        args[prefix + 'project'] !== undefined || args[prefix + 'host'] !== undefined) {
      fail('invalid_arguments', `--${prefix}session 需要有效会话 ID，且不能同时指定项目或主机。`)
      return
    }
  }
  const usesData = typeof args.data === 'string' || typeof args['data-file'] === 'string'
  const usesFields =
    typeof args.title === 'string' ||
    typeof args.prompt === 'string' ||
    typeof args['prompt-file'] === 'string'
  if (usesData && usesFields) {
    fail(
      'invalid_arguments',
      '--data/--data-file 不能与 --title/--prompt/--prompt-file 同时使用（JSON 会覆盖显式参数）。'
    )
    return
  }
  if (typeof args.host === 'string' && typeof args.project !== 'string') {
    fail('invalid_arguments', '--host 需要与 --project 一起使用。')
    return
  }
  if (args['timeout-ms'] === true) {
    fail('invalid_arguments', '--timeout-ms 需要一个毫秒数。')
    return
  }
  const plugin = await resolvePluginKey(requestedPlugin, args)
  if (command === 'add') {
    await commandAdd(plugin, args)
    return
  }
  if (command === 'list') {
    await commandList(plugin, args)
    return
  }
  if (command === 'move') {
    await commandMove(plugin, args)
    return
  }
  if (command === 'update') {
    await commandUpdate(plugin, args)
    return
  }
  if (command === 'remove' || command === 'rm') {
    await commandRemove(plugin, args)
    return
  }
  if (command === 'open') {
    await commandOpen(plugin, panel, args)
    return
  }
  fail('unknown_command', `未知命令：${command}。运行 --help 查看用法。`)
}

// Importing this file (e.g. from the plugin's own tests) must not run the CLI.
function invokedDirectly() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return pathToFileURL(entry).href.toLowerCase() === import.meta.url.toLowerCase()
  } catch {
    return false
  }
}

if (invokedDirectly()) {
  main().catch((error) => {
    fail('unexpected_error', error instanceof Error ? error.message : String(error))
  })
}
