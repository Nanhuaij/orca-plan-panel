import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { env as processEnv, platform } from 'node:process'
import { fileURLToPath } from 'node:url'
import type { HostResult } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'

export interface StartPlanTimings {
  totalMs: number
  locateMs: number
  readMs: number
  writeMs: number
  focusMs: number
  clipboardMs: number
  cached: boolean
}

export const PLAN_STORAGE_KEY = 'plans.v1'
export const MAX_PLAN_TITLE_LENGTH = 200
export const MAX_PLAN_PROMPT_LENGTH = 20_000
/** One import request may not carry more than this many plans. */
export const MAX_IMPORT_ITEMS = 500
/** ...nor more than this many bytes of titles plus prompts together. */
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024

export type PlanStatus = 'todo' | 'doing' | 'done'

export type StoredPlan = {
  id: string
  title: string
  prompt: string
  status: PlanStatus
  /** Kept in sync with `status === 'done'` so older readers keep working. */
  done: boolean
  createdAt: number
}

export type AddPlanInput = {
  title: string
  prompt: string
  status?: PlanStatus
}

export function normalizeStatus(value: unknown, done = false): PlanStatus {
  if (value === 'todo' || value === 'doing' || value === 'done') return value
  return done ? 'done' : 'todo'
}

type AddPlanParseResult =
  | { ok: true; value: AddPlanInput }
  | { ok: false; code: string; message: string }

type StartPlanResult =
  | {
      ok: true
      mode: 'input'
      appended: boolean
      source: 'focus' | 'single'
      focused: boolean
      timings: StartPlanTimings
    }
  | { ok: true; mode: 'clipboard'; message: string; timings: StartPlanTimings }
  | { ok: false; message: string; timings?: StartPlanTimings }

export interface ChatTarget {
  sessionId: string
  title: string
  workspace?: string
  home: boolean
}

export interface BotChatRow {
  id: string
  title: string
  home?: boolean
  self?: boolean
  closed?: boolean
}

export interface WorkspaceChatRow {
  orcaSessionId: string
  title: string
  workspace?: string
  worktreeId?: string
}

export interface ChatContextInfo {
  ok: boolean
  reason?: string
  message?: string
  activeTabTitle?: string
  activeTabDescription?: string
  activeRowTitle?: string
  botName?: string
  workspaceId?: string
  chatInputs?: number
  hasComposer?: boolean
}

type ChatTargetResult = ({ ok: true; chat: ChatTarget } | { ok: false; code: string; message: string }) & {
  choices?: ChatTarget[]
}

interface HelperResponse {
  id: number | null
  ok: boolean
  [key: string]: unknown
}

const HELPER_SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'uia-helper.ps1')
const PLAN_CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'plan-cli.mjs')
const WARM_TIMEOUT_MS = 6_000
const PING_TIMEOUT_MS = 2_000
const WRITE_TIMEOUT_MS = 5_000
const CLIPBOARD_TIMEOUT_MS = 3_000
const CHAT_CONTEXT_TIMEOUT_MS = 4_000
const CHAT_SEND_TIMEOUT_MS = 20_000
const ORCA_QUERY_TIMEOUT_MS = 12_000
const EDIT_SEND_DEBOUNCE_MS = 2_000
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

export function normalizePromptValue(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.replace(/\r\n?/g, '\n').trim()
  return normalized.length > 0 ? normalized : null
}

export function normalizePlanTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.replace(/\s+/gu, ' ').trim()
  return normalized.length > 0 ? normalized : null
}

export function sanitizePlanList(value: unknown): StoredPlan[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: StoredPlan[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const title = normalizePlanTitle(record.title)
    const prompt = normalizePromptValue(record.prompt)
    if (!title || !prompt) continue
    const id =
      typeof record.id === 'string' && record.id.trim().length > 0
        ? record.id.trim()
        : randomUUID()
    if (seen.has(id)) continue
    seen.add(id)
    const createdAt =
      typeof record.createdAt === 'number' && Number.isFinite(record.createdAt)
        ? record.createdAt
        : Date.now()
    const status = normalizeStatus(record.status, record.done === true)
    const plan: StoredPlan = {
      id,
      title,
      prompt,
      status,
      done: status === 'done',
      createdAt
    }
    result.push(plan)
  }
  return result
}

export function parseAddPlanInput(input: unknown): AddPlanParseResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, code: 'invalid_input', message: '缺少计划内容。' }
  }
  const record = input as Record<string, unknown>
  const title = normalizePlanTitle(record.title)
  if (!title) {
    return {
      ok: false,
      code: 'missing_title',
      message: '缺少计划标题。请提供一条精简标题后再写入。'
    }
  }
  if (title.length > MAX_PLAN_TITLE_LENGTH) {
    return {
      ok: false,
      code: 'title_too_long',
      message: `计划标题过长，最多 ${MAX_PLAN_TITLE_LENGTH} 个字符。`
    }
  }
  const prompt = normalizePromptValue(record.prompt)
  if (!prompt) {
    return {
      ok: false,
      code: 'missing_prompt',
      message: '缺少详细提示词。请提供要交给 bot 的完整提示词后再写入。'
    }
  }
  if (prompt.length > MAX_PLAN_PROMPT_LENGTH) {
    return {
      ok: false,
      code: 'prompt_too_long',
      message: `提示词过长，最多 ${MAX_PLAN_PROMPT_LENGTH} 个字符。`
    }
  }
  let status: PlanStatus = 'todo'
  if (record.status !== undefined && record.status !== null) {
    if (record.status !== 'todo' && record.status !== 'doing' && record.status !== 'done') {
      return { ok: false, code: 'invalid_status', message: '状态只能是 todo、doing 或 done。' }
    }
    status = record.status
  }
  return { ok: true, value: { title, prompt, status } }
}

type Project = { projectId: string; hostId: string; name: string }
type Bucket = { project: Project | null; plans: StoredPlan[]; updatedAt: number }
type PlanStore = { version: 2; buckets: Record<string, Bucket> }
type ProjectEntry = {
  key: string
  project: Project | null
  removed: boolean
  count: number
  updatedAt: number
  isBot?: boolean
  botName?: string
  memberKeys?: string[]
}

export type WorktreePsRow = {
  workspaceKind?: string
  worktreeId?: string
  repoId?: string
  hostId?: string
  repo?: string
  path?: string
  displayName?: string
  parentWorktreeId?: string | null
  childWorktreeIds?: string[]
  worktreeInstanceId?: string | null
  identity?: { instanceId?: string | null } | null
  workspaceLineage?: {
    parentWorkspaceKey?: string | null
    parentInstanceId?: string | null
  } | null
}

const UNASSIGNED = 'unassigned'

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function projectKey(project: Project | null): string {
  return project ? JSON.stringify([project.hostId, project.projectId]) : UNASSIGNED
}

function normalizeProject(value: unknown): Project | null {
  const record = asRecord(value)
  const hostId = typeof record.hostId === 'string' ? record.hostId.trim() : ''
  const projectId = typeof record.projectId === 'string' ? record.projectId.trim() : ''
  if (!hostId || !projectId) return null
  const name = typeof record.name === 'string' && record.name.trim() ? record.name : projectId
  return { projectId, hostId, name }
}

function decodeStore(value: unknown): PlanStore {
  if (value === null || value === undefined) return { version: 2, buckets: {} }
  if (Array.isArray(value)) {
    return {
      version: 2,
      buckets: { [UNASSIGNED]: { project: null, plans: sanitizePlanList(value), updatedAt: Date.now() } }
    }
  }
  const record = asRecord(value)
  if (record.version !== 2 || !record.buckets || typeof record.buckets !== 'object' ||
      Array.isArray(record.buckets)) {
    throw new Error('无法识别计划存储格式。')
  }
  // v2 is trusted by no one: every bucket and plan is normalized so one bad row
  // cannot make every handler throw, and ids stay unique across buckets.
  const buckets: Record<string, Bucket> = {}
  const seen = new Set<string>()
  for (const [key, rawBucket] of Object.entries(record.buckets as Record<string, unknown>)) {
    if (typeof key !== 'string' || !key) continue
    const bucket = asRecord(rawBucket)
    const plans = sanitizePlanList(bucket.plans).filter((plan) => {
      if (seen.has(plan.id)) return false
      seen.add(plan.id)
      return true
    })
    const updatedAt =
      typeof bucket.updatedAt === 'number' && Number.isFinite(bucket.updatedAt)
        ? bucket.updatedAt
        : Date.now()
    buckets[key] = { project: normalizeProject(bucket.project), plans, updatedAt }
  }
  return { version: 2, buckets }
}

function findPlan(store: PlanStore, id: string) {
  for (const [key, bucket] of Object.entries(store.buckets)) {
    const index = bucket.plans.findIndex((plan) => plan.id === id)
    if (index !== -1) return { key, bucket, index, plan: bucket.plans[index]! }
  }
  return null
}

function putBucketAt(
  store: PlanStore,
  key: string,
  project: Project | null,
  plans: StoredPlan[]
) {
  store.buckets[key] = { project, plans, updatedAt: Date.now() }
}

function failure(code: string, message: string) {
  return { ok: false as const, code, message }
}

type ProjectCatalog = {
  entries: ProjectEntry[]
  workspaceId: string | null
  currentKey: string | null
}

function isBotPath(pathValue: string | null | undefined): boolean {
  return typeof pathValue === 'string' && /[\\/]\.orca[\\/]bots(?:[\\/]|$)/i.test(pathValue)
}

function isBotFolderProjectId(projectId: string | null | undefined, projectName: string | null | undefined): boolean {
  return (
    (typeof projectId === 'string' && projectId.startsWith('folder-workspace:')) ||
    projectName === 'Bots'
  )
}

function isBotWorkspaceCandidate(
  workspaceId: string | null,
  workspace: HostResult<'workspace.list'>['workspaces'][number] | undefined
): boolean {
  if (!workspaceId) return false
  const isFolder = workspace?.kind === 'folder' || workspaceId.startsWith('folder:')
  if (!isFolder) return false
  return (
    !workspace?.projectId ||
    isBotFolderProjectId(workspace.projectId, workspace.project) ||
    isBotPath(workspace?.path)
  )
}

export function collectBotProjects(
  botWorkspaceId: string,
  worktrees: readonly WorktreePsRow[],
  workspaces: readonly HostResult<'workspace.list'>['workspaces'][number][] = [],
  fallbackBotName?: string | null
): { botName: string; projects: Project[] } | null {
  const byWorktreeId = new Map<string, WorktreePsRow>()
  for (const wt of worktrees) {
    if (typeof wt.worktreeId === 'string' && wt.worktreeId) {
      byWorktreeId.set(wt.worktreeId, wt)
    }
  }
  const byWorkspaceId = new Map<string, HostResult<'workspace.list'>['workspaces'][number]>()
  for (const ws of workspaces) {
    if (typeof ws.id === 'string' && ws.id) {
      byWorkspaceId.set(ws.id, ws)
    }
  }

  const botRow = byWorktreeId.get(botWorkspaceId)
  const botWs = byWorkspaceId.get(botWorkspaceId)
  const isConfirmedBot =
    botRow?.repo === 'Bots' ||
    isBotPath(botRow?.path) ||
    isBotPath(botWs?.path) ||
    botWs?.kind === 'folder' ||
    botWorkspaceId.startsWith('folder:')
  if (!isConfirmedBot) return null

  const visitedIds = new Set<string>([botWorkspaceId])
  const visitedInstances = new Set<string>()
  const addInstance = (value: string | null | undefined) => {
    if (typeof value === 'string' && value.trim()) visitedInstances.add(value.trim())
  }
  if (botWorkspaceId.startsWith('folder:')) {
    addInstance(botWorkspaceId.slice('folder:'.length))
  }
  addInstance(botRow?.worktreeInstanceId)
  addInstance(botRow?.identity?.instanceId)

  let grew = true
  while (grew) {
    grew = false
    for (const wt of worktrees) {
      const id = typeof wt.worktreeId === 'string' ? wt.worktreeId : ''
      if (!id || visitedIds.has(id)) continue
      const parentMatched =
        (typeof wt.parentWorktreeId === 'string' && visitedIds.has(wt.parentWorktreeId)) ||
        (typeof wt.workspaceLineage?.parentWorkspaceKey === 'string' &&
          visitedIds.has(wt.workspaceLineage.parentWorkspaceKey)) ||
        (typeof wt.workspaceLineage?.parentInstanceId === 'string' &&
          visitedInstances.has(wt.workspaceLineage.parentInstanceId))
      if (parentMatched) {
        visitedIds.add(id)
        addInstance(wt.worktreeInstanceId)
        addInstance(wt.identity?.instanceId)
        grew = true
      }
    }
    for (const id of [...visitedIds]) {
      const row = byWorktreeId.get(id)
      if (!Array.isArray(row?.childWorktreeIds)) continue
      for (const childId of row.childWorktreeIds) {
        if (typeof childId === 'string' && childId && !visitedIds.has(childId)) {
          visitedIds.add(childId)
          const child = byWorktreeId.get(childId)
          addInstance(child?.worktreeInstanceId)
          addInstance(child?.identity?.instanceId)
          grew = true
        }
      }
    }
  }

  const projectsByKey = new Map<string, Project>()
  for (const id of visitedIds) {
    if (id === botWorkspaceId) continue
    const wt = byWorktreeId.get(id)
    const ws = byWorkspaceId.get(id)
    const projectId = wt?.repoId || ws?.projectId || null
    if (!projectId || isBotFolderProjectId(projectId, wt?.repo ?? ws?.project)) continue
    const hostId = wt?.hostId || ws?.hostId || 'local'
    const name = wt?.repo || ws?.project || projectId
    const project: Project = { projectId, hostId, name }
    projectsByKey.set(projectKey(project), project)
  }

  const botName =
    (typeof botRow?.displayName === 'string' && botRow.displayName.trim()) ||
    (typeof botWs?.name === 'string' && botWs.name.trim()) ||
    (typeof fallbackBotName === 'string' && fallbackBotName.trim()) ||
    'Bot'

  return { botName, projects: [...projectsByKey.values()] }
}

async function listWorktreesForBotScan(): Promise<WorktreePsRow[]> {
  const res = await runOrcaJson(['worktree', 'ps', '--json'], ORCA_QUERY_TIMEOUT_MS)
  if (!res.ok) return []
  return Array.isArray(res.result.worktrees) ? (res.result.worktrees as WorktreePsRow[]) : []
}

async function loadProjectCatalog(orca: OrcaWorkerApi, store: PlanStore): Promise<ProjectCatalog> {
  const [context, projectList] = await Promise.all([
    orca.host.call('workspace.readContext'),
    orca.host.call('project.list')
  ])
  const workspaceId = context?.workspaceId ?? null
  const workspaceList: HostResult<'workspace.list'> | null = workspaceId
    ? await orca.host.call('workspace.list')
    : null
  const workspace = workspaceList?.workspaces.find((row) => row.id === workspaceId)
  const entries = new Map<string, ProjectEntry>()

  function add(project: Project | null, removed: boolean) {
    const key = projectKey(project)
    const bucket = store.buckets[key]
    entries.set(key, {
      project, key, removed,
      count: bucket?.plans.length ?? 0,
      updatedAt: bucket?.updatedAt ?? 0
    })
    return key
  }

  add(null, false)
  for (const row of projectList.projects) {
    add({ projectId: row.id, hostId: row.hostId ?? 'local', name: row.name }, false)
  }
  for (const [key, bucket] of Object.entries(store.buckets)) {
    if (bucket.project && !entries.has(key)) add(bucket.project, !projectList.truncated)
  }

  let currentKey: string | null = UNASSIGNED
  if (isBotWorkspaceCandidate(workspaceId, workspace)) {
    const worktrees = await listWorktreesForBotScan()
    const collected = workspaceId
      ? collectBotProjects(workspaceId, worktrees, workspaceList?.workspaces ?? [], context?.displayName)
      : null
    if (collected && collected.projects.length > 0) {
      const memberKeys: string[] = []
      for (const project of collected.projects) {
        const key = projectKey(project)
        if (!entries.has(key)) add(project, !projectList.truncated)
        memberKeys.push(key)
      }
      const botKey = `bot:${workspaceId}`
      const count = memberKeys.reduce((sum, key) => sum + (store.buckets[key]?.plans.length ?? 0), 0)
      const updatedAt = memberKeys.reduce(
        (latest, key) => Math.max(latest, store.buckets[key]?.updatedAt ?? 0),
        0
      )
      entries.set(botKey, {
        key: botKey,
        project: null,
        removed: false,
        count,
        updatedAt,
        isBot: true,
        botName: collected.botName,
        memberKeys
      })
      currentKey = botKey
    }
  } else if (workspace?.projectId) {
    const project = {
      projectId: workspace.projectId,
      hostId: workspace.hostId ?? 'local',
      name: workspace.project || workspace.projectId
    }
    const key = projectKey(project)
    currentKey = entries.has(key) ? key : add(project, !projectList.truncated)
  } else if (workspaceId && !workspace && workspaceList?.truncated) {
    currentKey = null
  }
  return { entries: [...entries.values()], workspaceId, currentKey }
}

function resolveProject(catalog: ProjectCatalog, input: Record<string, unknown>) {
  const { projectKey: key, project, host } = input
  if (typeof key === 'string' && key.startsWith('session:')) {
    if (!/^session:[\w.-]{1,200}$/.test(key) || project !== undefined || host !== undefined) {
      return failure('invalid_session', '请选择有效的聊天会话。')
    }
    const entry: ProjectEntry = { key, project: null, removed: false, count: 0, updatedAt: 0 }
    return { ok: true as const, entry }
  }
  if ((key !== undefined && (typeof key !== 'string' || !key)) ||
      (project !== undefined && (typeof project !== 'string' || !project.trim())) ||
      (host !== undefined && (typeof host !== 'string' || !host.trim() || project === undefined))) {
    return failure('invalid_project', '请提供有效的项目 ID 或名称。')
  }

  let matches: ProjectEntry[]
  if (key !== undefined || project === UNASSIGNED || project === undefined) {
    const wanted = key ?? (project === UNASSIGNED ? UNASSIGNED : catalog.currentKey)
    if (wanted === null) return failure('workspace_not_found', '无法确认当前工作区的项目，请明确指定项目。')
    matches = catalog.entries.filter((entry) => entry.key === wanted)
  } else {
    const candidates = catalog.entries.filter((entry) =>
      entry.project && (host === undefined || entry.project.hostId === host)
    )
    matches = candidates.filter((entry) => entry.project?.projectId === project)
    if (matches.length === 0) matches = candidates.filter((entry) => entry.project?.name === project)
  }
  if (matches.length > 1) return failure('ambiguous_project', '项目匹配到多条记录，请用项目 ID 和 --host 指定。')
  const entry = matches[0]
  if (!entry) return failure('project_not_found', '找不到指定项目，请核对项目 ID、名称和主机。')
  return { ok: true as const, entry }
}

function nextPlanCreatedAt(plans: readonly StoredPlan[]): number {
  const newest = plans.reduce((latest, plan) => Math.max(latest, plan.createdAt), 0)
  return Math.max(Date.now(), newest + 1)
}

export function parseStartPlanInput(input: unknown): string | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  return normalizePromptValue((input as Record<string, unknown>).prompt)
}

export type UpdatePlanInput = {
  id: string
  title?: string
  prompt?: string
  done?: boolean
  status?: PlanStatus
}

type UpdatePlanParseResult =
  | { ok: true; value: UpdatePlanInput }
  | { ok: false; code: string; message: string }

export function parseUpdatePlanInput(input: unknown): UpdatePlanParseResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, code: 'invalid_input', message: '缺少要更新的计划。' }
  }
  const record = input as Record<string, unknown>
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  if (!id) {
    return { ok: false, code: 'missing_id', message: '缺少要更新的计划 ID。' }
  }

  const value: UpdatePlanInput = { id }
  let hasChange = false

  if (record.title !== undefined && record.title !== null) {
    const title = normalizePlanTitle(record.title)
    if (!title) {
      return { ok: false, code: 'missing_title', message: '计划标题不能为空。' }
    }
    if (title.length > MAX_PLAN_TITLE_LENGTH) {
      return {
        ok: false,
        code: 'title_too_long',
        message: `计划标题过长，最大 ${MAX_PLAN_TITLE_LENGTH} 个字符。`
      }
    }
    value.title = title
    hasChange = true
  }

  if (record.prompt !== undefined && record.prompt !== null) {
    const prompt = normalizePromptValue(record.prompt)
    if (!prompt) {
      return { ok: false, code: 'missing_prompt', message: '计划提示词不能为空。' }
    }
    if (prompt.length > MAX_PLAN_PROMPT_LENGTH) {
      return {
        ok: false,
        code: 'prompt_too_long',
        message: `提示词过长，最大 ${MAX_PLAN_PROMPT_LENGTH} 个字符。`
      }
    }
    value.prompt = prompt
    hasChange = true
  }

  if (record.status !== undefined && record.status !== null) {
    if (record.status !== 'todo' && record.status !== 'doing' && record.status !== 'done') {
      return { ok: false, code: 'invalid_status', message: '状态只能是 todo、doing 或 done。' }
    }
    value.status = record.status
    value.done = record.status === 'done'
    hasChange = true
  } else if (record.done !== undefined && record.done !== null) {
    if (typeof record.done !== 'boolean') {
      return { ok: false, code: 'invalid_done', message: 'done 必须是 true 或 false。' }
    }
    value.done = record.done
    value.status = record.done ? 'done' : 'todo'
    hasChange = true
  }

  if (!hasChange) {
    return {
      ok: false,
      code: 'missing_change',
      message: '没有要更新的字段。请提供标题、提示词或完成状态。'
    }
  }

  return { ok: true, value }
}

function execFileText(
  file: string,
  args: readonly string[],
  timeout: number,
  extraEnv?: Record<string, string | undefined>
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        encoding: 'utf8',
        timeout,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
        ...(extraEnv ? { env: { ...processEnv, ...extraEnv } } : {})
      },
      (error, stdout) => {
        if (error) {
          reject(error)
          return
        }
        resolve(typeof stdout === 'string' ? stdout : String(stdout ?? ''))
      }
    )
  })
}

function orcaCliCommand(): string {
  const configured = processEnv.ORCA_CLI_COMMAND || processEnv.ORCA_CLI_PATH
  if (configured) return configured
  if (platform === 'win32' && processEnv.LOCALAPPDATA) {
    const bundled = join(processEnv.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
    if (existsSync(bundled)) return bundled
  }
  return 'orca'
}

function parseJsonCandidate(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const start = trimmed.indexOf('{')
  const candidate = start >= 0 ? trimmed.slice(start) : trimmed
  try {
    const parsed = JSON.parse(candidate) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    const lines = trimmed.split(/\r?\n/u).filter((line) => line.trim().length > 0)
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        const parsed = JSON.parse(lines[index] ?? '') as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        // Try the next line.
      }
    }
    return null
  }
}

type OrcaJsonResult =
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; code: string; message: string }

function runOrcaJson(args: readonly string[], timeout: number): Promise<OrcaJsonResult> {
  return new Promise((resolve) => {
    execFile(
      orcaCliCommand(),
      args,
      {
        encoding: 'utf8',
        timeout,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : String(stdout ?? '')
        const err = typeof stderr === 'string' ? stderr : String(stderr ?? '')
        const parsed = parseJsonCandidate(out) ?? parseJsonCandidate(err)
        if (error) {
          const failure =
            parsed && parsed.error && typeof parsed.error === 'object'
              ? (parsed.error as Record<string, unknown>)
              : parsed
          const code =
            failure && typeof failure.code === 'string' && failure.code
              ? failure.code
              : error.killed
                ? 'timeout'
                : typeof error.code === 'string'
                  ? error.code
                  : 'orca_failed'
          const message =
            failure && typeof failure.message === 'string' && failure.message
              ? failure.message
              : err.trim() || error.message || 'Orca CLI 调用失败。'
          resolve({ ok: false, code, message })
          return
        }
        if (!parsed) {
          resolve({ ok: false, code: 'invalid_response', message: 'Orca CLI 返回了无法解析的结果。' })
          return
        }
        if (parsed.ok === false) {
          const failure =
            parsed.error && typeof parsed.error === 'object'
              ? (parsed.error as Record<string, unknown>)
              : parsed
          resolve({
            ok: false,
            code:
              typeof failure.code === 'string' && failure.code
                ? failure.code
                : 'orca_failed',
            message:
              typeof failure.message === 'string' && failure.message
                ? failure.message
                : 'Orca CLI 拒绝了请求。'
          })
          return
        }
        const result =
          parsed.result && typeof parsed.result === 'object' && !Array.isArray(parsed.result)
            ? (parsed.result as Record<string, unknown>)
            : parsed
        resolve({ ok: true, result })
      }
    )
  })
}

function describeError(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error) || 'unknown error'
  const record = error as Record<string, unknown>
  const code = record.code === undefined || record.code === null ? '' : `code ${String(record.code)}`
  const message =
    typeof record.message === 'string' ? record.message.split(/\r?\n/u)[0] ?? '' : ''
  return [code, message].filter(Boolean).join(', ') || 'unknown error'
}

export type UiaHelperOptions = {
  /** Injection point for tests: spawns the helper process. */
  spawnImpl?: typeof spawn
  helperPath?: string
}

export class UiaHelperClient {
  private child: ChildProcessWithoutNullStreams | null = null
  private nextId = 1
  private readonly pending = new Map<
    number,
    {
      proc: ChildProcessWithoutNullStreams
      resolve: (value: HelperResponse) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  private readonly log: (message: string) => void
  private readonly spawnImpl: typeof spawn
  private readonly helperPath: string

  constructor(log: (message: string) => void, options: UiaHelperOptions = {}) {
    this.log = log
    this.spawnImpl = options.spawnImpl ?? spawn
    this.helperPath = options.helperPath ?? HELPER_SCRIPT_PATH
  }

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child
    }

    const proc = this.spawnImpl(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.helperPath],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      }
    )

    this.child = proc

    // The line buffer belongs to this process. A dying helper must never leave a
    // half line behind that mangles the first reply of the process replacing it.
    let stdoutBuffer = ''
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk
      let nl = stdoutBuffer.indexOf('\n')
      while (nl !== -1) {
        const line = stdoutBuffer.slice(0, nl).trim()
        stdoutBuffer = stdoutBuffer.slice(nl + 1)
        if (line) this.handleLine(proc, line)
        nl = stdoutBuffer.indexOf('\n')
      }
    })

    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (chunk: string) => {
      const text = chunk.trim()
      if (text) this.log(`[uia-helper] stderr: ${text.slice(0, 500)}`)
    })

    proc.on('error', (error) => {
      this.log(`[uia-helper] process error: ${describeError(error)}`)
      this.cleanupProcess(proc, error)
    })

    proc.on('close', (code, signal) => {
      this.log(`[uia-helper] exited (code=${String(code)}, signal=${String(signal)})`)
      this.cleanupProcess(proc, new Error(`UIA 助手已退出 (code=${String(code)})`))
    })

    return proc
  }

  private handleLine(proc: ChildProcessWithoutNullStreams, line: string): void {
    let parsed: HelperResponse
    try {
      parsed = JSON.parse(line) as HelperResponse
    } catch {
      this.log(`[uia-helper] invalid json: ${line.slice(0, 200)}`)
      return
    }
    const id = typeof parsed.id === 'number' ? parsed.id : null
    if (id === null) return
    const waiter = this.pending.get(id)
    // Only the process that received the request may answer it.
    if (!waiter || waiter.proc !== proc) return
    this.pending.delete(id)
    clearTimeout(waiter.timer)
    waiter.resolve(parsed)
  }

  /**
   * End the helper and settle everything that was queued on it. A helper runs its
   * ops one after another, so a timed-out op would still be executed later: killing
   * the process is the only way a stuck write cannot land after the caller already
   * fell back to pasting the prompt by hand.
   */
  private abortProcess(proc: ChildProcessWithoutNullStreams, reason: Error): void {
    if (this.child === proc) this.child = null
    for (const [id, waiter] of [...this.pending.entries()]) {
      if (waiter.proc !== proc) continue
      clearTimeout(waiter.timer)
      waiter.reject(reason)
      this.pending.delete(id)
    }
    proc.exitCode ??= 1
    try {
      proc.kill()
    } catch {
      // The process may already be gone; nothing left to stop.
    }
  }

  private cleanupProcess(proc: ChildProcessWithoutNullStreams, reason: Error): void {
    if (this.child === proc) {
      this.child = null
    }
    for (const [id, waiter] of [...this.pending.entries()]) {
      // Requests queued for the replacement process must survive: only this
      // process's own waiters are lost with it.
      if (waiter.proc !== proc) continue
      clearTimeout(waiter.timer)
      waiter.reject(reason)
      this.pending.delete(id)
    }
  }

  request(op: string, payload: Record<string, unknown>, timeoutMs: number): Promise<HelperResponse> {
    if (platform !== 'win32') {
      return Promise.reject(new Error('UIA 助手仅支持 Windows'))
    }
    const proc = this.ensureProcess()
    const id = this.nextId++
    const line = `${JSON.stringify({ id, op, ...payload })}\n`

    return new Promise<HelperResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        const current = this.pending.get(id)
        if (!current || current.proc !== proc) return
        this.abortProcess(proc, new Error(`UIA 助手响应超时 (${op}, ${timeoutMs}ms)`))
      }, timeoutMs)

      this.pending.set(id, { proc, resolve, reject, timer })
      proc.stdin.write(line, 'utf8', (error) => {
        if (!error) return
        const waiter = this.pending.get(id)
        if (!waiter || waiter.proc !== proc) return
        this.abortProcess(proc, error)
      })
    })
  }

  dispose(): void {
    const proc = this.child
    this.child = null
    if (!proc) return
    try {
      proc.stdin.write(`${JSON.stringify({ id: this.nextId++, op: 'exit' })}\n`)
      proc.stdin.end()
    } catch {
      // ignore
    }
    setTimeout(() => {
      if (proc.exitCode === null && !proc.killed) {
        try {
          proc.kill()
        } catch {
          // ignore
        }
      }
    }, 300)
  }
}

async function copyPromptToClipboard(prompt: string, timeout: number): Promise<void> {
  if (platform !== 'win32') throw new Error('剪贴板回退仅支持 Windows')
  await execFileText(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Set-Clipboard -Value $env:ORCA_PLAN_PANEL_PROMPT'
    ],
    timeout,
    { ORCA_PLAN_PANEL_PROMPT: prompt }
  )
}

async function readChatContext(helper: UiaHelperClient): Promise<ChatContextInfo> {
  try {
    const res = await helper.request('chat-context', {}, CHAT_CONTEXT_TIMEOUT_MS)
    const context: ChatContextInfo = { ok: res.ok === true }
    if (typeof res.reason === 'string') context.reason = res.reason
    if (typeof res.message === 'string') context.message = res.message
    if (typeof res.activeTabTitle === 'string') context.activeTabTitle = res.activeTabTitle
    if (typeof res.activeTabDescription === 'string') {
      context.activeTabDescription = res.activeTabDescription
    }
    if (typeof res.activeRowTitle === 'string') context.activeRowTitle = res.activeRowTitle
    if (typeof res.botName === 'string') context.botName = res.botName
    if (typeof res.chatInputs === 'number') context.chatInputs = res.chatInputs
    if (typeof res.hasComposer === 'boolean') context.hasComposer = res.hasComposer
    return context
  } catch (error) {
    return { ok: false, reason: 'helper_failed', message: describeError(error) }
  }
}

export function chooseBotChatTarget(
  context: Pick<ChatContextInfo, 'activeTabTitle' | 'activeRowTitle'>,
  chats: readonly BotChatRow[]
): ChatTargetResult {
  const open = chats.filter(
    (chat) =>
      chat &&
      typeof chat.id === 'string' &&
      chat.id.trim().length > 0 &&
      typeof chat.title === 'string' &&
      chat.closed !== true
  )
  if (open.length === 0) {
    return {
      ok: false,
      code: 'no_chat',
      message: '当前 bot 没有打开的聊天。请先打开一个聊天，再点「编辑计划」。'
    }
  }

  const tabTitle = (context.activeRowTitle || context.activeTabTitle || '').trim()
  if (tabTitle === '主聊天' || tabTitle === 'Home') {
    const home = open.find((chat) => chat.home === true)
    if (home) {
      return {
        ok: true,
        chat: {
          sessionId: home.id,
          title: '主聊天',
          home: true
        }
      }
    }
  }

  const titles = [context.activeTabTitle, context.activeRowTitle]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter((value) => value.length > 0)
  for (const title of titles) {
    const matches = open.filter((chat) => chat.title.trim() === title)
    if (matches.length === 1) {
      const match = matches[0]!
      return {
        ok: true,
        chat: {
          sessionId: match.id,
          title: match.title,
          home: match.home === true
        }
      }
    }
    if (matches.length > 1) {
      return {
        ok: false,
        code: 'ambiguous_chat',
        message: `当前 bot 有多个聊天都叫「${title}」，无法确定要发到哪一个。请先点选目标聊天，再点「编辑计划」。`
      }
    }
  }

  if (open.length === 1) {
    const only = open[0]!
    return {
      ok: true,
      chat: {
        sessionId: only.id,
        title: only.home === true ? '主聊天' : only.title,
        home: only.home === true
      }
    }
  }

  return {
    ok: false,
    code: 'ambiguous_chat',
    message: '无法确定当前打开的聊天。请先在左侧点选目标聊天并保持其标签页在前台，再点「编辑计划」。'
  }
}

function workspaceTarget(row: WorkspaceChatRow): ChatTarget {
  const chat: ChatTarget = {
    sessionId: row.orcaSessionId,
    title: row.title.trim() || '当前聊天',
    home: false
  }
  if (row.workspace && row.workspace.trim()) chat.workspace = row.workspace.trim()
  return chat
}

function stripTrailingEllipsis(value: string): string {
  return value.replace(/(?:\.\.\.|…)+$/u, '').trim()
}

export function chooseWorkspaceChatTarget(
  context: Pick<ChatContextInfo, 'activeTabTitle' | 'activeRowTitle' | 'workspaceId'>,
  chats: readonly WorkspaceChatRow[]
): ChatTarget | null {
  const activeTitle = (context.activeTabTitle || context.activeRowTitle || '').trim()
  if (!activeTitle) return null

  const byId = new Map<string, WorkspaceChatRow>()
  for (const chat of chats) {
    const id = typeof chat.orcaSessionId === 'string' ? chat.orcaSessionId.trim() : ''
    if (!id || typeof chat.title !== 'string' || !chat.title.trim()) continue
    if (!byId.has(id)) byId.set(id, chat)
  }
  let usable = [...byId.values()]
  if (context.workspaceId && usable.some((chat) => typeof chat.worktreeId === 'string' && chat.worktreeId.length > 0)) {
    usable = usable.filter((chat) => chat.worktreeId === context.workspaceId)
  }
  if (usable.length === 0) return null

  const exact = usable.filter((chat) => chat.title.trim() === activeTitle)
  if (exact.length === 1) return workspaceTarget(exact[0]!)
  if (exact.length > 1) return null

  const activeHasEllipsis = /(?:\.\.\.|…)+$/u.test(activeTitle)
  const activePrefix = activeHasEllipsis ? stripTrailingEllipsis(activeTitle) : ''

  const scored: { chat: WorkspaceChatRow; score: number }[] = []
  for (const chat of usable) {
    const rawTitle = chat.title.trim()
    const prefix = stripTrailingEllipsis(rawTitle)
    if (prefix.length >= 2 && activeTitle.includes(prefix)) {
      scored.push({ chat, score: prefix.length })
    } else if (activePrefix.length >= 2 && rawTitle.startsWith(activePrefix)) {
      scored.push({ chat, score: activePrefix.length })
    }
  }
  if (scored.length === 0) return null
  const longest = Math.max(...scored.map((item) => item.score))
  const best = scored.filter((item) => item.score === longest)
  return best.length === 1 ? workspaceTarget(best[0]!.chat) : null
}

async function resolveChatById(sessionId: string): Promise<ChatTargetResult> {
  const normalized = sessionId.startsWith('orca_session_id:')
    ? sessionId.slice('orca_session_id:'.length)
    : sessionId
  if (!normalized.trim()) {
    return { ok: false, code: 'missing_chat', message: '没有指定目标聊天。' }
  }
  const shown = await runOrcaJson(
    ['agent', 'show', `orca_session_id:${normalized.trim()}`, '--json'],
    ORCA_QUERY_TIMEOUT_MS
  )
  if (!shown.ok) {
    return {
      ok: false,
      code: shown.code === 'not_found' ? 'no_chat' : shown.code,
      message: `找不到目标聊天：${shown.message}`
    }
  }
  const places = Array.isArray(shown.result.places) ? shown.result.places : []
  const place =
    places.find(
      (item) => item && typeof item === 'object' && (item as Record<string, unknown>).kind === 'chat'
    ) ?? places[0]
  const record =
    place && typeof place === 'object' ? (place as Record<string, unknown>) : shown.result
  if (record.kind !== 'chat') {
    return { ok: false, code: 'not_chat', message: '目标不是 Orca 聊天，未发送编辑提示词。' }
  }
  const chat: ChatTarget = {
    sessionId: normalized.trim(),
    title:
      typeof record.title === 'string' && record.title.trim()
        ? record.title.trim()
        : '当前聊天',
    home: false
  }
  if (typeof record.workspace === 'string' && record.workspace.trim()) {
    chat.workspace = record.workspace.trim()
  }
  return { ok: true, chat }
}

async function resolveCurrentChat(
  helper: UiaHelperClient,
  overrideSessionId: string | null,
  orca: OrcaWorkerApi,
  current?: ChatContextInfo
): Promise<ChatTargetResult> {
  if (overrideSessionId) return resolveChatById(overrideSessionId)

  const [context, workspaceContext] = await Promise.all([
    current ?? readChatContext(helper),
    orca.host.call('workspace.readContext').catch(() => null)
  ])
  const canFollow = context.ok && context.hasComposer && context.chatInputs !== 0

  const workspaceId =
    typeof workspaceContext?.workspaceId === 'string' && workspaceContext.workspaceId.trim()
      ? workspaceContext.workspaceId.trim()
      : undefined
  if (workspaceId) context.workspaceId = workspaceId
  const isNonBotWorkspace = !!workspaceId && !workspaceId.startsWith('folder:')

  if (context.botName && !isNonBotWorkspace) {
    const listed = await runOrcaJson(
      ['bot', 'chats', '--bot', context.botName, '--all', '--json'],
      ORCA_QUERY_TIMEOUT_MS
    )
    if (!listed.ok) {
      return {
        ok: false,
        code: listed.code,
        message: `无法读取 bot「${context.botName}」的聊天列表，未发送：${listed.message}`
      }
    }
    const chats = Array.isArray(listed.result.chats)
      ? (listed.result.chats as BotChatRow[])
      : []
    const choices = chats.filter(row => !row.closed && row.id).map(row => ({
      sessionId: row.id, title: row.home ? '主聊天' : row.title, home: !!row.home
    }))
    if (!canFollow) return { ...failure('no_chat', '请选择目标会话。'), choices }
    const chosen = chooseBotChatTarget(context, chats)
    if (chosen.ok) {
      chosen.chat.workspace = context.botName
    }
    return { ...chosen, choices }
  }

  if (!workspaceId) return failure('no_workspace', '请先打开工作区。')
  const [agents, hostAgents] = await Promise.all([
    runOrcaJson(['agent', 'list', '--worktree', workspaceId, '--json'], ORCA_QUERY_TIMEOUT_MS),
    orca.host.call('agents.list', { workspaceId }).catch(() => null)
  ])
  if (!agents.ok) {
    return {
      ok: false,
      code: agents.code,
      message: `无法读取 Orca 聊天列表，未发送：${agents.message}`
    }
  }
  const hostTitleBySession = new Map<string, string>()
  if (hostAgents && Array.isArray(hostAgents.agents)) {
    for (const item of hostAgents.agents) {
      if (typeof item.sessionId === 'string' && item.sessionId.trim() && typeof item.title === 'string' && item.title.trim()) {
        hostTitleBySession.set(item.sessionId.trim(), item.title.trim())
      }
    }
  }

  const rows = Array.isArray(agents.result.agents) ? agents.result.agents : []
  const chats = rows.filter(
    (row): row is Record<string, unknown> =>
      !!row &&
      typeof row === 'object' &&
      (row as Record<string, unknown>).kind === 'chat' &&
      typeof (row as Record<string, unknown>).orcaSessionId === 'string'
  ).map((row): WorkspaceChatRow => {
    const sessionId = String(row.orcaSessionId)
    const cliTitle = typeof row.title === 'string' ? row.title : ''
    const hostTitle = hostTitleBySession.get(sessionId)
    return {
      orcaSessionId: sessionId,
      title: hostTitle && hostTitle.length > stripTrailingEllipsis(cliTitle).length ? hostTitle : cliTitle,
      workspace: typeof row.workspace === 'string' ? row.workspace : undefined
    }
  })

  const choices = [...new Map(chats.map(row => [row.orcaSessionId, workspaceTarget(row)])).values()]
  if (chats.length === 0) {
    return {
      ok: false,
      code: 'no_chat',
      message: '当前 Orca 窗口没有打开的聊天。请先打开一个聊天，再点「编辑计划」。'
    }
  }
  if (!canFollow) return { ...failure('no_chat', '请选择目标会话。'), choices }
  if (choices.length === 1) return { ok: true, chat: choices[0]!, choices }
  const chosen = chooseWorkspaceChatTarget(context, chats)
  if (chosen) return { ok: true, chat: chosen, choices }
  return {
    ok: false,
    choices,
    code: 'ambiguous_chat',
    message: '请选择目标会话，再点「编辑计划」。'
  }
}

function oneLine(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/gu, ' ').trim()
  return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 1)}…`
}

export type EditPromptMember = {
  projectKey: string
  projectName: string
  project: Project | null
}

export function buildEditPlanPrompt(
  plans: readonly StoredPlan[],
  chat: ChatTarget,
  project: Project | null = null,
  members: readonly EditPromptMember[] = [],
  sessionMode = false
): string {
  const sorted = [...plans].sort((a, b) => a.createdAt - b.createdAt)
  const shown = sorted.slice(0, 40)
  const memberById = new Map<string, EditPromptMember>()
  for (const member of members) memberById.set(member.projectKey, member)
  const usableMembers = members.filter((member) => member.project)
  // A bot groups several projects: one project selector for the whole list is a
  // lie, so every plan is scoped to the project that actually holds it.
  const grouped = usableMembers.length > 0 && !project

  const scopeOf = (plan: StoredPlan): string => {
    const record = plan as StoredPlan & { projectKey?: string; projectName?: string }
    const member = record.projectKey ? memberById.get(record.projectKey) : undefined
    const name = member?.projectName || member?.project?.name || record.projectName || ''
    if (!name) return ''
    const id = member?.project ? `，projectId=${member.project.projectId}` : ''
    return name + id
  }

  const lines = shown.map((plan, index) => {
    const status = plan.status === 'doing' ? '进行中' : plan.done ? '已完成' : '待办'
    const scope = grouped && scopeOf(plan) ? ` | 项目：${scopeOf(plan)}` : ''
    return `${index + 1}. id=${plan.id} | ${status}${scope} | 标题：${oneLine(plan.title, 120)}`
  })
  const more =
    sorted.length > shown.length
      ? `\n（另有 ${sorted.length - shown.length} 条未列出；执行前请先用 list 查看全部。）`
      : ''
  const empty = sorted.length === 0 ? '（当前计划栏为空）' : lines.join('\n')
  const chatLabel = chat.title || '当前聊天'
  const cli = `node ${JSON.stringify(PLAN_CLI_PATH)}`

  const memberLines = grouped
    ? `\n可用项目（命令里的 <项目参数> 请原样替换成下面其中一行）：\n${usableMembers
        .map(
          (member) =>
            `- ${member.projectName || member.project!.name}：--project ${JSON.stringify(
              member.project!.projectId
            )} --host ${JSON.stringify(member.project!.hostId)}`
        )
        .join('\n')}\n`
    : ''

  const projectArgs = sessionMode ? `--session ${JSON.stringify(chat.sessionId)}` : grouped
    ? '<项目参数>'
    : project
      ? `--project ${JSON.stringify(project.projectId)} --host ${JSON.stringify(project.hostId)}`
      : '--project unassigned'
  const projectLabel = sessionMode ? `会话「${chatLabel}」的独立计划` : grouped
    ? `bot 汇总视图（共 ${usableMembers.length} 个项目，计划分散在下列项目中，每条计划后标注了所属项目）`
    : project
      ? `${oneLine(project.name, 200)}（projectId=${project.projectId}，hostId=${project.hostId}）`
      : '未关联'
  const moveSource = sessionMode ? `--from-session ${JSON.stringify(chat.sessionId)}` : grouped
    ? '<来源项目参数>'
    : projectArgs.replace('--project', '--from-project').replace('--host', '--from-host')
  const rule3 = sessionMode
    ? `3. 会话边界：只同步当前会话的计划。所有读写命令都须带 ${projectArgs}，移动时用 ${moveSource} 指定来源。先 list 校验 ID，仅在用户明确要求时移动到项目。`
    : grouped
    ? '3. 项目边界与 ID 校验：当前是 bot 汇总视图，计划分散在多个项目。先用该计划所属项目的 <项目参数> 执行 list 确认 ID 仍属于该项目；update、remove 必须带上该计划所属项目的 <项目参数>；add 必须落到上面列出的某个具体项目，禁止使用 unassigned；不要按标题猜 ID。仅在用户明确指定移动目标时才执行 move。'
    : '3. 项目边界与 ID 校验：只操作当前项目的计划。先用带项目参数的 list 确认 ID 仍在本项目，再按 ID 更新、删除或移动；不要按标题猜 ID。仅在用户明确指定移动目标时才执行 move。'

  return `【计划栏编辑指令｜由「编辑计划」按钮发送到「${chatLabel}」】
这是编辑指令，不是一条计划。不要把这段提示词、按钮名或“编辑计划”本身新增到计划栏。
请阅读本聊天最近的完整对话，优先落实用户已明确提出的计划修改要求，同时主动总结对话中的待办任务、后续步骤及已完成事项，直接增量同步到 Orca 计划栏的真实数据；不要只给建议或示例。

当前${sessionMode ? '范围' : '项目'}：${projectLabel}
当前${sessionMode ? '会话' : '项目'}的计划（共 ${sorted.length} 条）：
${empty}${more}
${memberLines}
可用命令（在终端执行；路径是绝对路径）：
- 查看全部：${cli} list ${projectArgs}
- 新增：${cli} add ${projectArgs} --title "<精简标题>" --prompt "<详细提示词>"
- 更新：${cli} update --id "<计划 ID>" ${projectArgs} [--title "<新标题>"] [--prompt "<新提示词>"] [--status todo|doing|done] [--done true|false]
- 删除：${cli} remove --id "<计划 ID>" ${projectArgs}
- 移动：${cli} move --id "<计划 ID>" ${moveSource} --project "<用户明确指定的目标项目 ID 或 unassigned>" [--host "<目标主机 ID>"]

执行规则：
1. 主动总结并同步：不必等用户显式说出修改要求才执行。主动从本聊天最近的完整对话中提炼待办任务、后续步骤及已完成事项，直接同步到计划栏；仅当本聊天为空或完全没有可提炼的任务/计划信息时，才不要改任何计划，直接用中文简短询问用户需要记录或修改什么计划。
2. 增量同步与去重：对照当前计划列表逐项比对后再操作：
   - 对话中已完成的已有计划，按 ID 用 update 标 --done true；
   - 已有计划在对话中补充了新细节或需求变更，按 ID 用 update 更新标题或提示词（不涉及状态变化时不带 --done，不得改变原勾选状态）；
   - 当前列表未覆盖的新待办或后续步骤，用 add 新增，不重复添加同义条目；
   - 不随意删除与本轮对话无关的旧计划，保留未涉及条目的标题、提示词、勾选状态和创建顺序；仅在用户明确要求删除时执行 remove。
${rule3}
4. 标题与提示词格式：--title 保持一行精简（使用动宾短语，如“修复登录空表单校验”）；--prompt 须包含对话中的关键上下文、目标文件/模块与验收标准，写成可直接执行的指令，可含中文和多行。
5. 写入校验：命令须返回 ok:true，写入还须返回 verified:true；失败就停止并报告 message，不要重复写入或改用其他存储。
6. 回读确认：完成后用 list 回读确认，并在本聊天用中文简短报告实际新增、更新、标记完成或删除了哪些条目；不要声称改了未改的条目。`
}
async function sendChatMessage(
  sessionId: string,
  text: string
): Promise<
  | { ok: true; accepted: boolean; requestId?: string }
  | { ok: false; code: string; message: string }
> {
  const id = sessionId.startsWith('orca_session_id:')
    ? sessionId
    : `orca_session_id:${sessionId.trim()}`
  const sent = await runOrcaJson(['agent', 'send', id, text, '--json'], CHAT_SEND_TIMEOUT_MS)
  if (!sent.ok) {
    return {
      ok: false,
      code: sent.code,
      message: `发送到当前聊天失败，未写入计划：${sent.message}`
    }
  }
  const receipt =
    sent.result.receipt && typeof sent.result.receipt === 'object'
      ? (sent.result.receipt as Record<string, unknown>)
      : null
  const requestId =
    typeof sent.result.requestId === 'string'
      ? sent.result.requestId
      : typeof sent.result.request_id === 'string'
        ? sent.result.request_id
        : receipt && typeof receipt.requestId === 'string'
          ? receipt.requestId
          : undefined
  const status = typeof sent.result.status === 'string' ? sent.result.status : ''
  const accepted =
    sent.result.accepted === true ||
    status === 'accepted' ||
    status === 'queued' ||
    status === 'admitted'
  return { ok: true, accepted, requestId }
}

function emptyTimings(): StartPlanTimings {
  return {
    totalMs: 0,
    locateMs: 0,
    readMs: 0,
    writeMs: 0,
    focusMs: 0,
    clipboardMs: 0,
    cached: false
  }
}

async function copyFallback(
  prompt: string,
  message: string,
  log: (message: string) => void,
  started: number,
  timings: StartPlanTimings
): Promise<StartPlanResult> {
  const clipboardStarted = Date.now()
  try {
    await copyPromptToClipboard(prompt, CLIPBOARD_TIMEOUT_MS)
    timings.clipboardMs = Date.now() - clipboardStarted
    timings.totalMs = Date.now() - started
    log(`[start-plan] total ${JSON.stringify({ ...timings, mode: 'clipboard' })}`)
    return { ok: true, mode: 'clipboard', message, timings }
  } catch (error) {
    timings.clipboardMs = Date.now() - clipboardStarted
    timings.totalMs = Date.now() - started
    log(
      `[start-plan] clipboard failed: ${describeError(error)} ${JSON.stringify({ ...timings, mode: 'failed' })}`
    )
    return { ok: false, message: '写入聊天输入框失败，也无法复制到剪贴板', timings }
  }
}

async function startPlan(
  prompt: string,
  helper: UiaHelperClient,
  log: (message: string) => void,
  clipboardOnly: boolean
): Promise<StartPlanResult> {
  const started = Date.now()
  const timings = emptyTimings()

  if (clipboardOnly || platform !== 'win32') {
    return copyFallback(prompt, '已复制，按 Ctrl+V 粘贴', log, started, timings)
  }

  try {
    const res = await helper.request('write', { prompt }, WRITE_TIMEOUT_MS)
    timings.locateMs = typeof res.locateMs === 'number' ? res.locateMs : 0
    timings.readMs = typeof res.readMs === 'number' ? res.readMs : 0
    timings.writeMs = typeof res.writeMs === 'number' ? res.writeMs : 0
    timings.focusMs = typeof res.focusMs === 'number' ? res.focusMs : 0
    timings.cached = res.source === 'focus'

    if (res.ok === true) {
      timings.totalMs = Date.now() - started
      const source = res.source === 'focus' ? 'focus' : 'single'
      const appended = res.appended === true
      const focused = res.focused === true
      log(`[start-plan] total ${JSON.stringify({ ...timings, mode: 'input', source, appended, focused })}`)
      return {
        ok: true,
        mode: 'input',
        appended,
        source,
        focused,
        timings
      }
    }

    const reason = typeof res.reason === 'string' ? res.reason : 'unknown'
    log(`[start-plan] helper fallback (${reason}): ${String(res.message ?? '')}`)
    const fallbackMessage =
      reason === 'ambiguous'
        ? '检测到多个聊天输入框，请先点击目标输入框；已复制，按 Ctrl+V 粘贴'
        : '已复制，按 Ctrl+V 粘贴'
    return copyFallback(prompt, fallbackMessage, log, started, timings)
  } catch (error) {
    log(`[start-plan] helper error: ${describeError(error)}`)
    return copyFallback(prompt, '已复制，按 Ctrl+V 粘贴', log, started, timings)
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const helper = new UiaHelperClient(orca.log)
  let storageQueue: Promise<unknown> = Promise.resolve()

  // Both the panel and CLI use this worker. Serialize migration and mutations so a
  // move writes both buckets together, and each mutation reads the latest snapshot.
  function withStore<T>(action: (store: PlanStore) => T | Promise<T>): Promise<T> {
    const work = storageQueue.then(async () => {
      const raw = await orca.storage.get(PLAN_STORAGE_KEY)
      let store: PlanStore
      try {
        store = decodeStore(raw)
      } catch (error) {
        // Never leave the panel stuck: keep a copy of what could not be read, then
        // start clean so the next call can succeed.
        try {
          await orca.storage.set(`${PLAN_STORAGE_KEY}.corrupt`, raw)
        } catch {
          // Best effort only: the backup must not block the rebuild.
        }
        store = { version: 2, buckets: {} }
        await saveStore(store)
        return failure(
          'storage_rebuilt',
          '计划存储无法解析，已把原数据备份到同名 .corrupt 键并重建为空存储。' +
            (error instanceof Error ? `（${error.message}）` : '')
        ) as unknown as T
      }
      if (Array.isArray(raw)) await saveStore(store)
      return action(store)
    })
    storageQueue = work.catch(() => undefined)
    return work
  }

  function saveStore(store: PlanStore) {
    return orca.storage.set(PLAN_STORAGE_KEY, store)
  }

  async function readProjectCatalog(store: PlanStore) {
    const catalog = await loadProjectCatalog(orca, store)
    let changed = false
    for (const entry of catalog.entries) {
      const bucket = store.buckets[entry.key]
      if (bucket?.project && entry.project && bucket.project.name !== entry.project.name) {
        bucket.project = entry.project
        changed = true
      }
    }
    if (changed) await saveStore(store)
    return catalog
  }

  function pickBotWriteEntry(catalog: ProjectCatalog, memberKeys: readonly string[]): ProjectEntry | null {
    let best: ProjectEntry | null = null
    for (const key of memberKeys) {
      const entry = catalog.entries.find((item) => item.key === key)
      if (!entry) continue
      if (!best || entry.updatedAt > best.updatedAt) best = entry
    }
    return best
  }

  function collectAggregatedPlans(store: PlanStore, catalog: ProjectCatalog, memberKeys: readonly string[]) {
    const projectByKey = new Map<string, Project | null>()
    for (const entry of catalog.entries) {
      projectByKey.set(entry.key, entry.project)
    }
    const aggregated: (StoredPlan & { projectKey: string; projectName: string })[] = []
    for (const memberKey of memberKeys) {
      const bucket = store.buckets[memberKey]
      if (!bucket) continue
      const proj = projectByKey.get(memberKey) ?? bucket.project
      const projectName = proj?.name ?? ''
      for (const plan of bucket.plans) {
        aggregated.push({ ...plan, projectKey: memberKey, projectName })
      }
    }
    aggregated.sort((a, b) => a.createdAt - b.createdAt)
    return aggregated
  }

  async function checkSource(
    store: PlanStore,
    found: NonNullable<ReturnType<typeof findPlan>>,
    selector: Record<string, unknown>,
    catalog?: ProjectCatalog
  ) {
    let key = selector.projectKey
    if (key === undefined) {
      // No selector means the project focused right now, never "any project": an
      // id on its own must not reach a plan that lives somewhere else.
      const resolvedCatalog = catalog ?? await readProjectCatalog(store)
      const selected =
        selector.project === undefined && selector.host === undefined
          ? resolveProject(resolvedCatalog, {})
          : resolveProject(resolvedCatalog, selector)
      if (!selected.ok) return selected
      key = selected.entry.key
      if (selected.entry.isBot && selected.entry.memberKeys?.includes(found.key)) {
        return null
      }
    } else if (typeof key === 'string' && key.startsWith('bot:')) {
      const resolvedCatalog = catalog ?? await readProjectCatalog(store)
      const botEntry = resolvedCatalog.entries.find((entry) => entry.key === key)
      if (botEntry?.isBot && botEntry.memberKeys?.includes(found.key)) {
        return null
      }
    }
    if (key === found.key) return null
    // An explicit selector that no longer matches is a stale selection; a missing
    // one is an unscoped write. Callers need to tell those apart.
    if (
      selector.projectKey !== undefined ||
      selector.project !== undefined ||
      selector.host !== undefined
    ) {
      return failure('plan_project_changed', '这条计划已不在选中的项目中，请刷新列表。')
    }
    const owner = describeBucket(store, found.key)
    const scope = describeBucket(store, typeof key === 'string' ? key : '')
    return failure(
      'plan_not_in_project',
      `这条计划属于「${owner}」，不在当前作用域${scope ? `「${scope}」` : ''}中。请用 --project（和 --host）指定它所属的项目，或先切换到该项目。`
    )
  }

  function describeBucket(store: PlanStore, key: string): string {
    if (!key) return ''
    if (key === UNASSIGNED) return '未关联'
    const project = store.buckets[key]?.project
    return project?.name || key
  }

  const cleanup = () => helper.dispose()
  process.once('exit', cleanup)
  process.once('SIGTERM', cleanup)
  process.once('SIGINT', cleanup)

  orca.panels.handle('warm-plan-input', async () => {
    if (platform !== 'win32') return { ok: false, reason: 'unsupported_platform' }
    try {
      return await helper.request('warm', {}, WARM_TIMEOUT_MS)
    } catch (error) {
      orca.log(`[warm] failed: ${describeError(error)}`)
      return { ok: false, message: describeError(error) }
    }
  })

  orca.panels.handle('ping-plan-input', async () => {
    if (platform !== 'win32') return { ok: false, reason: 'unsupported_platform' }
    try {
      return await helper.request('ping', {}, PING_TIMEOUT_MS)
    } catch (error) {
      orca.log(`[ping] failed: ${describeError(error)}`)
      return { ok: false, message: describeError(error) }
    }
  })

  orca.panels.handle('start-plan', async (input) => {
    const prompt = parseStartPlanInput(input)
    if (!prompt) return { ok: false, message: '计划内容为空，未写入' }
    const clipboardOnly =
      typeof input === 'object' &&
      input !== null &&
      !Array.isArray(input) &&
      (input as Record<string, unknown>).clipboardOnly === true

    return startPlan(prompt, helper, orca.log, clipboardOnly)
  })

  let lastEditSendKey = ''
  let lastEditSendAt = 0

  orca.panels.handle('resolve-chat', async (input) => {
    try {
      const record =
        input && typeof input === 'object' && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {}
      const override =
        typeof record.sessionId === 'string' && record.sessionId.trim().length > 0
          ? record.sessionId.trim()
          : null
      const context = await readChatContext(helper)
      const target = await resolveCurrentChat(helper, override, orca, context)
      return {
        ...target,
        context
      }
    } catch (error) {
      const message = describeError(error)
      orca.log(`[resolve-chat] failed: ${message}`)
      return { ok: false, code: 'resolve_failed', message }
    }
  })

  orca.panels.handle('edit-plan', async (input) => {
    const record =
      input && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {}
    const override =
      typeof record.sessionId === 'string' && record.sessionId.trim().length > 0
        ? record.sessionId.trim()
        : null
    const dryRun = record.dryRun === true
    const sessionMode = typeof record.projectKey === 'string' && record.projectKey.startsWith('session:')
    if (sessionMode && (!override || record.projectKey !== `session:${override}`)) {
      return failure('target_changed', '聊天与计划所属会话不匹配，请重新选择。')
    }

    const selection = await withStore(async (store) => {
      const catalog = await readProjectCatalog(store)
      const selected = resolveProject(catalog, record)
      if (!selected.ok) return selected
      const { entry } = selected
      if (entry.isBot && entry.memberKeys?.length) {
        const plans = collectAggregatedPlans(store, catalog, entry.memberKeys)
        const members: EditPromptMember[] = entry.memberKeys.map((key) => {
          const item = catalog.entries.find((candidate) => candidate.key === key)
          const memberProject = item?.project ?? store.buckets[key]?.project ?? null
          return { projectKey: key, projectName: memberProject?.name ?? '', project: memberProject }
        })
        const primary = members.length === 1 ? members[0]!.project : null
        return { ok: true as const, plans, project: primary, members }
      }
      return {
        ok: true as const,
        plans: store.buckets[entry.key]?.plans ?? [],
        project: entry.project,
        members: [] as EditPromptMember[]
      }
    })
    if (!selection.ok) return selection
    const { plans, project, members } = selection
    const target = await resolveCurrentChat(helper, record.followActive ? null : override, orca)
    if (!target.ok) {
      orca.log(`[edit-plan] target failed: ${target.code} ${target.message}`)
      return target
    }

    if (override && target.chat.sessionId !== override.replace(/^orca_session_id:/, '')) {
      return failure('target_changed', '前台聊天已切换，请核对会话后再编辑。')
    }
    const prompt = buildEditPlanPrompt(plans, target.chat, project, members, sessionMode)
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        chat: target.chat,
        planCount: plans.length,
        promptLength: prompt.length,
        prompt
      }
    }

    if (!override || record.followActive) {
      const confirm = await resolveCurrentChat(helper, null, orca)
      if (confirm.ok && confirm.chat.sessionId !== target.chat.sessionId) {
        orca.log(
          `[edit-plan] target changed ${target.chat.sessionId} -> ${confirm.chat.sessionId}; aborted`
        )
        return {
          ok: false,
          code: 'target_changed',
          message: '发送前聊天标签页发生了变化，已取消发送，避免发到错误聊天。请在目标聊天中重试。'
        }
      }
      if (!confirm.ok) return confirm
    }

    const key = `${target.chat.sessionId}\n${prompt}`
    const now = Date.now()
    if (key === lastEditSendKey && now - lastEditSendAt < EDIT_SEND_DEBOUNCE_MS) {
      orca.log(`[edit-plan] duplicate send skipped for ${target.chat.sessionId}`)
      return {
        ok: true,
        sent: true,
        duplicate: true,
        chat: target.chat,
        planCount: plans.length,
        message: '相同的编辑请求刚刚已发送，已跳过重复发送。'
      }
    }

    const sent = await sendChatMessage(target.chat.sessionId, prompt)
    if (!sent.ok) {
      orca.log(`[edit-plan] send failed: ${sent.code} ${sent.message}`)
      return sent
    }
    lastEditSendKey = key
    lastEditSendAt = Date.now()
    orca.log(
      `[edit-plan] sent ${prompt.length} chars to ${target.chat.sessionId} (accepted=${sent.accepted}, requestId=${sent.requestId ?? 'none'})`
    )
    return {
      ok: true,
      sent: true,
      duplicate: false,
      accepted: sent.accepted,
      requestId: sent.requestId ?? null,
      chat: target.chat,
      planCount: plans.length,
      promptLength: prompt.length
    }
  })

  orca.panels.handle('list-plans', (input) => withStore(async (store) => {
    const record = asRecord(input)
    const catalog = await readProjectCatalog(store)
    let selected = resolveProject(catalog, record)
    // A panel refresh can recover if an empty project disappeared since selection.
    if (!selected.ok && record.includeProjects === true && selected.code === 'project_not_found') {
      selected = resolveProject(catalog, {})
    }
    if (!selected.ok) return selected
    const { entry } = selected
    if (entry.isBot && entry.memberKeys?.length) {
      const plans = collectAggregatedPlans(store, catalog, entry.memberKeys)
      return {
        ok: true,
        project: null,
        projectKey: entry.key,
        isBot: true,
        botName: entry.botName,
        memberKeys: entry.memberKeys,
        removed: false,
        plans,
        count: plans.length,
        ...(record.includeProjects === true ? { catalog } : {})
      }
    }
    const plans = store.buckets[entry.key]?.plans ?? []
    return {
      ok: true,
      project: entry.project,
      projectKey: entry.key,
      removed: entry.removed,
      plans,
      count: plans.length,
      ...(record.includeProjects === true ? { catalog } : {})
    }
  }))

  function addPlans(input: unknown, batch: boolean) {
    const record = asRecord(input)
    const items = batch ? record.items : [input]
    if (!Array.isArray(items) || items.length === 0) {
      return failure('invalid_input', '缺少计划内容。')
    }
    if (batch && items.length > MAX_IMPORT_ITEMS) {
      return failure(
        'batch_too_large',
        `一次最多导入 ${MAX_IMPORT_ITEMS} 条，本次收到 ${items.length} 条；请拆成多次导入。没有写入任何计划。`
      )
    }
    const values: AddPlanInput[] = []
    for (const item of items) {
      const parsed = parseAddPlanInput(item)
      if (!parsed.ok) return parsed
      values.push(parsed.value)
    }
    // Validate the whole batch before touching the store: a rejected import must
    // never leave half of it behind.
    const totalBytes = values.reduce(
      (sum, value) =>
        sum + Buffer.byteLength(value.title, 'utf8') + Buffer.byteLength(value.prompt, 'utf8'),
      0
    )
    if (batch && totalBytes > MAX_IMPORT_BYTES) {
      return failure(
        'batch_too_large',
        `导入内容过大（${totalBytes} 字节），一次最多 ${MAX_IMPORT_BYTES} 字节；请拆成多次导入。没有写入任何计划。`
      )
    }
    return withStore(async (store) => {
      const catalog = await readProjectCatalog(store)
      const selected = resolveProject(catalog, record)
      if (!selected.ok) return selected
      let targetEntry = selected.entry
      if (targetEntry.isBot && targetEntry.memberKeys?.length) {
        const picked = pickBotWriteEntry(catalog, targetEntry.memberKeys)
        if (!picked) return failure('project_not_found', '当前 bot 下没有可用的工作区项目。')
        targetEntry = picked
      }
      const { key, project } = targetEntry
      const current = store.buckets[key]?.plans ?? []
      const createdAt = nextPlanCreatedAt(current)
      const plans = values.map((value, index) => {
        let id = randomUUID()
        while (findPlan(store, id)) id = randomUUID()
        const status: PlanStatus = value.status ?? 'todo'
        return { ...value, id, status, done: status === 'done', createdAt: createdAt + index }
      })
      putBucketAt(store, key, project, [...current, ...plans])
      await saveStore(store)
      return { ok: true, plan: plans[0], plans, project, projectKey: key, count: current.length + plans.length }
    })
  }

  orca.panels.handle('add-plan', (input) => addPlans(input, false))
  orca.panels.handle('import-plans', (input) => addPlans(input, true))

  orca.panels.handle('update-plan', (input) => {
    const parsed = parseUpdatePlanInput(input)
    if (!parsed.ok) return parsed
    return withStore(async (store) => {
      const { id, ...changes } = parsed.value
      const found = findPlan(store, id)
      if (!found) return failure('not_found', `没有找到计划 ${id}。`)
      const error = await checkSource(store, found, asRecord(input))
      if (error) return error
      const plan = { ...found.plan, ...changes }
      plan.done = plan.status === 'done'
      const plans = [...found.bucket.plans]
      plans[found.index] = plan
      putBucketAt(store, found.key, found.bucket.project, plans)
      await saveStore(store)
      return { ok: true, plan, project: found.bucket.project, count: plans.length }
    })
  })

  orca.panels.handle('get-plan', (input) => withStore(async (store) => {
    const record = asRecord(input)
    const id = record.id
    if (typeof id !== 'string' || !id.trim()) return failure('missing_id', '缺少计划 ID。')
    const found = findPlan(store, id.trim())
    if (!found) return failure('not_found', `没有找到计划 ${id.trim()}。`)
    const error = await checkSource(store, found, record)
    if (error) return error
    return {
      ok: true,
      plan: found.plan,
      project: found.bucket.project,
      projectKey: found.key,
      count: found.bucket.plans.length
    }
  }))

  orca.panels.handle('remove-plan', (input) => withStore(async (store) => {
    const record = asRecord(input)
    const { id } = record
    if (typeof id !== 'string' || !id.trim()) return failure('missing_id', '缺少要删除的计划 ID。')
    const found = findPlan(store, id.trim())
    if (!found) return failure('not_found', `没有找到计划 ${id.trim()}。`)
    const error = await checkSource(store, found, record)
    if (error) return error
    const plans = found.bucket.plans.filter((plan) => plan.id !== found.plan.id)
    putBucketAt(store, found.key, found.bucket.project, plans)
    await saveStore(store)
    return { ok: true, removed: found.plan.id, project: found.bucket.project, count: plans.length }
  }))

  orca.panels.handle('move-plan', (input) => withStore(async (store) => {
    const record = asRecord(input)
    const { id } = record
    if (typeof id !== 'string' || !id.trim()) return failure('missing_id', '缺少要移动的计划 ID。')
    const found = findPlan(store, id.trim())
    if (!found) return failure('not_found', `没有找到计划 ${id.trim()}。`)
    const catalog = await readProjectCatalog(store)
    const error = await checkSource(store, found, {
      projectKey: record.fromProjectKey,
      project: record.fromProject,
      host: record.fromHost
    }, catalog)
    if (error) return error
    const selected = resolveProject(catalog, record)
    if (!selected.ok) return selected
    const { key, project } = selected.entry
    if (selected.entry.isBot) {
      return failure('invalid_project', '不能把计划移动到 bot 汇总视图，请选择具体项目。')
    }
    if (key === found.key) return failure('same_project', '这条计划已经在目标项目中。')
    const plans = [...(store.buckets[key]?.plans ?? []), found.plan]
    putBucketAt(store, found.key, found.bucket.project, found.bucket.plans.filter((plan) => plan.id !== found.plan.id))
    putBucketAt(store, key, project, plans)
    await saveStore(store)
    return { ok: true, plan: found.plan, project, projectKey: key, count: plans.length }
  }))
}
