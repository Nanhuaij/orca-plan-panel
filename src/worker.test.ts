import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as worker from './worker'

function testHost(storage = {}, results = {}) {
  return mockHost({
    storage,
    results: {
      'workspace.readContext': null,
      'project.list': { projects: [], truncated: false },
      'workspace.list': { workspaces: [], truncated: false },
      ...results
    }
  })
}

function storedUnassigned(host: ReturnType<typeof mockHost>) {
  const value = host.data().storage[worker.PLAN_STORAGE_KEY] as {
    version: number
    buckets: { unassigned: { plans: typeof existingPlan[] } }
  }
  assert.equal(value.version, 2)
  return value.buckets.unassigned.plans
}

const existingPlan = {
  id: 'keep-existing',
  title: '已有计划',
  prompt: '第一行\n第二行',
  done: true,
  createdAt: 100
}

// What a legacy record looks like after the worker normalizes it.
const migratedPlan = { ...existingPlan, status: 'done' as const }

test('parseAddPlanInput rejects an empty title or prompt', () => {
  const withoutTitle = worker.parseAddPlanInput({ prompt: '做点什么' })
  assert.equal(withoutTitle.ok, false)
  if (!withoutTitle.ok) assert.equal(withoutTitle.code, 'missing_title')

  const withoutPrompt = worker.parseAddPlanInput({ title: '只有标题' })
  assert.equal(withoutPrompt.ok, false)
  if (!withoutPrompt.ok) assert.equal(withoutPrompt.code, 'missing_prompt')

})

test('parseAddPlanInput keeps multi-line Chinese prompts', () => {
  const parsed = worker.parseAddPlanInput({
    title: '  修复登录回归  ',
    prompt: '复现登录失败：\n1. 打开登录页\n2. 提交空表单\n修复后补充测试。',
    scope: 'chat'
  })
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.value.title, '修复登录回归')
  assert.equal(
    parsed.value.prompt,
    '复现登录失败：\n1. 打开登录页\n2. 提交空表单\n修复后补充测试。'
  )
  assert.deepEqual(Object.keys(parsed.value).sort(), ['prompt', 'status', 'title'])
  assert.equal(parsed.value.status, 'todo')
})

test('add-plan appends without changing existing plans or their done state', async () => {
  const host = testHost({ [worker.PLAN_STORAGE_KEY]: [existingPlan] })
  const mounted = await mountWorker(worker, { host })

  const added = (await mounted.request('add-plan', {
    title: '新计划',
    prompt: '中文第一行\n中文第二行',
    scope: 'workspace'
  })) as {
    ok: boolean
    count: number
    plan: { id: string; title: string; prompt: string; done: boolean; scope?: string }
  }

  assert.equal(added.ok, true)
  assert.equal(added.count, 2)
  assert.equal(added.plan.title, '新计划')
  assert.equal(added.plan.prompt, '中文第一行\n中文第二行')
  assert.equal(added.plan.done, false)
  assert.equal(added.plan.scope, undefined)

  const stored = storedUnassigned(host)
  assert.equal(stored.length, 2)
  assert.deepEqual(stored[0], migratedPlan)
  assert.equal(stored[1].id, added.plan.id)
  assert.equal(stored[1].prompt, '中文第一行\n中文第二行')

  const listed = (await mounted.request('list-plans')) as {
    ok: boolean
    count: number
    plans: Array<Record<string, unknown>>
  }
  assert.equal(listed.ok, true)
  assert.equal(listed.count, 2)
  assert.equal(listed.plans[0].done, true)
})

test('remove-plan deletes only the named plan', async () => {
  const host = mockHost({
    storage: {
      [worker.PLAN_STORAGE_KEY]: [
        existingPlan,
        {
          id: 'remove-me',
          title: '临时计划',
          prompt: '临时提示词',
          done: false,
          createdAt: 101
        }
      ]
    }
  })
  const mounted = await mountWorker(worker, { host })

  const removed = (await mounted.request('remove-plan', { id: 'remove-me' })) as {
    ok: boolean
    count: number
  }
  assert.equal(removed.ok, true)
  assert.equal(removed.count, 1)
  assert.deepEqual(storedUnassigned(host), [migratedPlan])

  const missing = (await mounted.request('remove-plan', { id: 'not-there' })) as {
    ok: boolean
    code: string
  }
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'not_found')
})

test('parseUpdatePlanInput requires an id and at least one change', () => {
  const withoutId = worker.parseUpdatePlanInput({ title: '新标题' })
  assert.equal(withoutId.ok, false)
  if (!withoutId.ok) assert.equal(withoutId.code, 'missing_id')

  const withoutChange = worker.parseUpdatePlanInput({ id: 'keep-existing' })
  assert.equal(withoutChange.ok, false)
  if (!withoutChange.ok) assert.equal(withoutChange.code, 'missing_change')

  const parsed = worker.parseUpdatePlanInput({
    id: 'keep-existing',
    title: '  新标题  ',
    done: true
  })
  assert.equal(parsed.ok, true)
  if (parsed.ok) {
    assert.equal(parsed.value.id, 'keep-existing')
    assert.equal(parsed.value.title, '新标题')
    assert.equal(parsed.value.done, true)
  }
})

test('update-plan changes only the named fields and preserves done state', async () => {
  const otherPlan = {
    id: 'other',
    title: '另一条',
    prompt: '另一条提示词',
    done: false,
    createdAt: 101
  }
  const host = mockHost({
    storage: {
      [worker.PLAN_STORAGE_KEY]: [existingPlan, otherPlan]
    }
  })
  const mounted = await mountWorker(worker, { host })

  const updated = (await mounted.request('update-plan', {
    id: 'keep-existing',
    title: '改过的标题'
  })) as {
    ok: boolean
    count: number
    plan: { id: string; title: string; prompt: string; done: boolean; createdAt: number }
  }

  assert.equal(updated.ok, true)
  assert.equal(updated.count, 2)
  assert.equal(updated.plan.title, '改过的标题')
  assert.equal(updated.plan.prompt, existingPlan.prompt)
  assert.equal(updated.plan.done, true)
  assert.equal(updated.plan.createdAt, 100)

  const stored = storedUnassigned(host)
  assert.equal(stored.length, 2)
  assert.equal(stored[0].done, true)
  assert.equal(stored[1].id, 'other')
})

test('update-plan can toggle done and reports a missing plan', async () => {
  const host = testHost({ [worker.PLAN_STORAGE_KEY]: [existingPlan] })
  const mounted = await mountWorker(worker, { host })

  const toggled = (await mounted.request('update-plan', {
    id: 'keep-existing',
    done: false
  })) as { ok: boolean; plan: { done: boolean; prompt: string } }
  assert.equal(toggled.ok, true)
  assert.equal(toggled.plan.done, false)
  assert.equal(toggled.plan.prompt, existingPlan.prompt)

  const missing = (await mounted.request('update-plan', {
    id: 'not-there',
    title: '不会写入'
  })) as { ok: boolean; code: string }
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'not_found')
})

test('chooseBotChatTarget maps 主聊天 to the home chat and subchats by title', () => {
  const chats = [
    { id: 'home-id', title: 'Home', home: true, closed: false },
    { id: 'sub-id', title: '按钮验证', home: false, closed: false },
    { id: 'closed-id', title: '已关闭', home: false, closed: true }
  ]

  const home = worker.chooseBotChatTarget({ activeRowTitle: '主聊天' }, chats)
  assert.equal(home.ok, true)
  if (home.ok) assert.equal(home.chat.sessionId, 'home-id')

  const sub = worker.chooseBotChatTarget(
    { activeTabTitle: '按钮验证', activeRowTitle: '按钮验证' },
    chats
  )
  assert.equal(sub.ok, true)
  if (sub.ok) assert.equal(sub.chat.sessionId, 'sub-id')

  const ambiguous = worker.chooseBotChatTarget({ activeRowTitle: '不存在' }, chats)
  assert.equal(ambiguous.ok, false)
  if (!ambiguous.ok) assert.equal(ambiguous.code, 'ambiguous_chat')
})

test('chooseWorkspaceChatTarget resolves a chat inside a decorated tab label', () => {
  const chats = [
    { orcaSessionId: 'session-1', title: '确认8685是否使用ESP-IDF 5.4.4编译', workspace: 'env-detector' },
    { orcaSessionId: 'session-2', title: '线控器主控ESP-IDF版本查询', workspace: '线控器主控' }
  ]
  const chosen = worker.chooseWorkspaceChatTarget(
    {
      activeTabTitle:
        '完成 确认8685是否使用ESP-IDF 5.4.4编译 关闭选项卡 确认8685是否使用ESP-IDF 5.4.4编译'
    },
    chats
  )
  assert.ok(chosen)
  assert.equal(chosen.sessionId, 'session-1')
  assert.equal(chosen.workspace, 'env-detector')
})

test('chooseWorkspaceChatTarget prefers the exact title, then the longest unique match', () => {
  const chats = [
    { orcaSessionId: 'short', title: '编译' },
    { orcaSessionId: 'long', title: '确认8685是否使用ESP-IDF 5.4.4编译' },
    { orcaSessionId: 'exact', title: '整段标签' }
  ]

  const exact = worker.chooseWorkspaceChatTarget({ activeTabTitle: '整段标签' }, chats)
  assert.ok(exact)
  assert.equal(exact.sessionId, 'exact')

  const longest = worker.chooseWorkspaceChatTarget(
    { activeTabTitle: '完成 确认8685是否使用ESP-IDF 5.4.4编译 关闭选项卡 编译' },
    chats
  )
  assert.ok(longest)
  assert.equal(longest.sessionId, 'long')
})

test('chooseWorkspaceChatTarget refuses duplicate or missing titles', () => {
  const duplicates = [
    { orcaSessionId: 'a', title: '修复计划栏' },
    { orcaSessionId: 'b', title: '修复计划栏' }
  ]
  const tied = worker.chooseWorkspaceChatTarget(
    { activeTabTitle: '完成 修复计划栏 关闭选项卡 修复计划栏' },
    duplicates
  )
  assert.equal(tied, null)

  const missing = worker.chooseWorkspaceChatTarget(
    { activeTabTitle: '完成 修复计划栏 关闭选项卡' },
    [{ orcaSessionId: 'c', title: '另一个聊天' }]
  )
  assert.equal(missing, null)
})

test('buildEditPlanPrompt includes ids, forbids making the prompt itself a plan, and guides auto incremental sync', () => {
  const prompt = worker.buildEditPlanPrompt([existingPlan], {
    sessionId: 'session-1',
    title: '主聊天',
    home: true
  })
  assert.ok(prompt.includes('id=keep-existing'))
  assert.ok(prompt.includes('不要把这段提示词'))
  assert.ok(prompt.includes('update --id'))

  // 放开触发条件：允许主动从最近完整对话总结同步，不再要求必须等用户明确提出修改要求
  assert.equal(prompt.includes('只在用户已经明确提出'), false)
  assert.equal(prompt.includes('没有明确要求时'), false)
  assert.ok(prompt.includes('最近的完整对话'))
  assert.ok(prompt.includes('仅当本聊天为空或完全没有可提炼的任务/计划信息时'))

  // 增量同步与去重规则
  assert.ok(prompt.includes('--done true'))
  assert.ok(prompt.includes('用 update 更新'))
  assert.ok(prompt.includes('用 add 新增'))
  assert.ok(prompt.includes('不重复添加同义条目'))
  assert.ok(prompt.includes('不随意删除与本轮对话无关的旧计划'))

  // 标题与提示词格式要求
  assert.ok(prompt.includes('动宾短语'))
  assert.ok(prompt.includes('关键上下文'))
  assert.ok(prompt.includes('目标文件/模块'))
  assert.ok(prompt.includes('验收标准'))
  assert.ok(prompt.includes('可直接执行的指令'))
})

const projectA = { id: 'a', name: '甲项目', hostId: 'local', kind: 'git', path: '/a' }
const projectB = { id: 'b', name: '乙项目', hostId: 'ssh:dev', kind: 'git', path: '/b' }
const worktree = (id: string, projectId: string | null) => ({
  id, projectId, hostId: 'local', project: projectId ? projectA.name : null,
  kind: 'worktree', name: id, path: '/trees/' + id, branch: 'main'
})
const context = (workspaceId: string) => ({ workspaceId, branch: 'main', displayName: workspaceId, terminals: [] })
const title = '隔离验证'
const input = { title, prompt: '验证内容' }

test('two chats in one project have independent plans and share the project view', async () => {
  const host = testHost({}, {
    'workspace.readContext': context('tree-1'),
    'workspace.list': { workspaces: [worktree('tree-1', 'a')], truncated: false },
    'project.list': { projects: [projectA], truncated: false }
  })
  const mounted = await mountWorker(worker, { host })
  const call = (name: string, data: object) => mounted.request(name, data) as Promise<any>
  const a = { projectKey: 'session:chat-a' }
  const b = { projectKey: 'session:chat-b' }
  const shared = await call('add-plan', input)
  const first = await call('add-plan', { ...a, ...input })
  assert.equal(first.ok, true)
  const second = await call('import-plans', { ...b, items: [input] })
  assert.equal(second.ok, true)
  const id = first.plan.id
  assert.equal((await call('update-plan', { ...b, id, done: true })).ok, false)
  assert.equal((await call('remove-plan', { id })).ok, false)
  assert.equal((await call('update-plan', { ...a, id, status: 'doing' })).ok, true)
  assert.equal((await call('get-plan', { ...a, id })).plan.status, 'doing')
  assert.deepEqual((await call('list-plans', b)).plans, [second.plan])
  assert.equal((await call('remove-plan', { ...a, id })).ok, true)
  assert.equal((await call('list-plans', a)).count, 0)
  assert.deepEqual((await call('list-plans', { project: 'a' })).plans, [shared.plan])
  assert.equal((await call('list-plans', { projectKey: 'session:', includeProjects: true })).ok, false)
  assert.equal((await call('edit-plan', { ...b, sessionId: 'chat-a', dryRun: true })).ok, false)
  const moved = await call('move-plan', { id: second.plan.id, fromProjectKey: b.projectKey, project: 'a' })
  assert.equal(moved.ok, true)
  assert.equal((await call('list-plans', b)).count, 0)
  assert.equal((await call('list-plans', { project: 'a' })).count, 2)
})

test('the edit prompt binds every operation to the selected session ID', () => {
  const chat = { sessionId: 'chat-a', title: '同名聊天', home: false }
  const prompt = worker.buildEditPlanPrompt([], chat, null, [], true)
  const commands = prompt.split('\n').filter(line => line.includes('plan-cli.mjs'))
  assert.equal(commands.length, 5)
  for (const command of commands) {
    assert.ok(command.includes(command.includes(' move ') ? '--from-session "chat-a"' : '--session "chat-a"'))
  }
  assert.equal(prompt.includes('--project unassigned'), false)
})

test('reading a legacy array migrates it once to unassigned and discards scope', async () => {
  const host = testHost({ [worker.PLAN_STORAGE_KEY]: [{ ...existingPlan, scope: 'chat' }] })
  const mounted = await mountWorker(worker, { host })
  const result = await mounted.request('list-plans') as any
  assert.equal(result.project, null)
  assert.deepEqual(result.plans, [migratedPlan])
  const migrated = host.data().storage[worker.PLAN_STORAGE_KEY]
  assert.deepEqual(storedUnassigned(host), [migratedPlan])
  await mounted.request('list-plans')
  assert.deepEqual(host.data().storage[worker.PLAN_STORAGE_KEY], migrated)
})

test('status keeps todo, doing and done in sync with the legacy done flag', async () => {
  const host = testHost({
    [worker.PLAN_STORAGE_KEY]: [existingPlan, { ...existingPlan, id: 'legacy-todo', done: false }]
  })
  const mounted = await mountWorker(worker, { host })

  const listed = await mounted.request('list-plans') as any
  assert.deepEqual(listed.plans.map((plan: any) => plan.status), ['done', 'todo'])

  const doing = await mounted.request('update-plan', { id: 'legacy-todo', status: 'doing' }) as any
  assert.equal(doing.ok, true)
  assert.equal(doing.plan.status, 'doing')
  assert.equal(doing.plan.done, false)

  const backToTodo = await mounted.request('update-plan', { id: 'legacy-todo', status: 'todo' }) as any
  assert.equal(backToTodo.plan.status, 'todo')

  const finished = await mounted.request('update-plan', { id: 'legacy-todo', done: true }) as any
  assert.equal(finished.plan.status, 'done')
  assert.equal(finished.plan.done, true)

  const rejected = await mounted.request('update-plan', { id: 'legacy-todo', status: 'paused' }) as any
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'invalid_status')
})

test('default follows project ID and both worktrees share its bucket while projects stay isolated', async () => {
  let focused = 'tree-1'
  const host = testHost({}, {
    'workspace.readContext': () => context(focused),
    'workspace.list': { workspaces: [worktree('tree-1', 'a'), worktree('tree-2', 'a')], truncated: false },
    'project.list': { projects: [projectA, projectB], truncated: false }
  })
  const mounted = await mountWorker(worker, { host })
  const [added, other] = await Promise.all([
    mounted.request('add-plan', input),
    mounted.request('add-plan', { ...input, project: 'b' })
  ]) as any[]
  assert.equal(added.project.projectId, 'a')
  assert.equal(other.project.projectId, 'b')
  assert.ok(added.plan.id !== other.plan.id)
  focused = 'tree-2'
  const a = await mounted.request('list-plans') as any
  const b = await mounted.request('list-plans', { project: '乙项目' }) as any
  assert.deepEqual(a.plans, [added.plan])
  assert.deepEqual(b.plans, [other.plan])
})

test('an id alone cannot reach a plan that lives in another project', async () => {
  let focused = 'tree-1'
  const host = testHost({}, {
    'workspace.readContext': () => context(focused),
    'workspace.list': { workspaces: [worktree('tree-1', 'a')], truncated: false },
    'project.list': { projects: [projectA, projectB], truncated: false }
  })
  const mounted = await mountWorker(worker, { host })
  const inB = await mounted.request('add-plan', { ...input, project: '乙项目' }) as any
  assert.equal(inB.project.projectId, 'b')

  // The focused workspace is project A: an id that lives in B must be refused.
  for (const name of ['update-plan', 'remove-plan', 'get-plan']) {
    const answer = await mounted.request(name, { id: inB.plan.id, title: '越权改名', done: true }) as any
    assert.equal(answer.ok, false, name)
    assert.equal(answer.code, 'plan_not_in_project', name)
  }

  const untouched = await mounted.request('list-plans', { project: '乙项目' }) as any
  assert.deepEqual(untouched.plans.map((plan: any) => plan.title), [input.title])
  assert.equal(untouched.plans[0].done, false)

  // Naming the owning project still works.
  const allowed = await mounted.request('update-plan', {
    id: inB.plan.id,
    project: '乙项目',
    done: true
  }) as any
  assert.equal(allowed.ok, true)
  assert.equal(allowed.plan.done, true)
})
test('a focused workspace without a project uses the same unassigned bucket as Home', async () => {
  let focused = true
  const host = testHost({}, {
    'workspace.readContext': () => focused ? context('folder') : null,
    'workspace.list': { workspaces: [worktree('folder', null)], truncated: false }
  })
  const mounted = await mountWorker(worker, { host })
  const added = await mounted.request('add-plan', input) as any
  assert.equal(added.project, null)
  focused = false
  const listed = await mounted.request('list-plans') as any
  assert.deepEqual(listed.plans, [added.plan])
})

test('panel selection writes to the selected project while focus stays in another project', async () => {
  const host = testHost({}, {
    'workspace.readContext': context('tree-1'),
    'workspace.list': { workspaces: [worktree('tree-1', 'a')], truncated: false },
    'project.list': { projects: [projectA, projectB], truncated: false }
  })
  const mounted = await mountWorker(worker, { host })
  const initial = await mounted.request('list-plans', { includeProjects: true }) as any
  assert.equal(initial.project.projectId, 'a')
  const projectKey = initial.catalog.entries.find((entry: any) => entry.project?.projectId === 'b').key
  const added = await mounted.request('add-plan', { ...input, projectKey }) as any
  const id = added.plan.id
  const edited = await mounted.request('update-plan', { projectKey, id, title: '乙项目的新标题', prompt: '乙项目提示词', done: true }) as any
  assert.equal(edited.ok, true)
  assert.equal(edited.plan.done, true)
  assert.equal(edited.plan.prompt, '乙项目提示词')
  assert.equal(edited.project.projectId, 'b')
  const wrong = await mounted.request('remove-plan', { projectKey: initial.projectKey, id }) as any
  assert.equal(wrong.code, 'plan_project_changed')
  const a = await mounted.request('list-plans') as any
  assert.deepEqual(a.plans, [])
  const b = await mounted.request('list-plans', { projectKey }) as any
  assert.deepEqual(b.plans, [edited.plan])
})

test('a renamed project keeps its plans and a removed project is still catalogued and editable', async () => {
  let projects = [projectA, projectB]
  const host = testHost({}, {
    'workspace.readContext': context('tree-1'),
    'workspace.list': { workspaces: [worktree('tree-1', 'a')], truncated: false },
    'project.list': () => ({ projects, truncated: false })
  })
  const mounted = await mountWorker(worker, { host })
  const added = await mounted.request('add-plan', input) as any
  projects = [{ ...projectA, name: '改名后的甲项目' }, projectB]
  const renamed = await mounted.request('list-plans') as any
  assert.equal(renamed.project.name, '改名后的甲项目')
  assert.deepEqual(renamed.plans, [added.plan])
  projects = [projectB]
  const removed = await mounted.request('list-plans', { includeProjects: true }) as any
  assert.equal(removed.removed, true)
  assert.equal(removed.project.projectId, 'a')
  assert.ok(removed.catalog.entries.some((entry: any) => entry.key === removed.projectKey && entry.removed))
  const edited = await mounted.request('update-plan', { id: added.plan.id, projectKey: removed.projectKey, done: true }) as any
  assert.equal(edited.plan.done, true)
  const moved = await mounted.request('move-plan', {
    id: added.plan.id, fromProjectKey: removed.projectKey, project: 'unassigned'
  }) as any
  assert.equal(moved.project, null)
  assert.deepEqual(moved.plan, edited.plan)
  const source = await mounted.request('list-plans', { project: 'a' }) as any
  const dest = await mounted.request('list-plans', { project: 'unassigned' }) as any
  assert.deepEqual(source.plans, [])
  assert.deepEqual(dest.plans, [edited.plan])
})

test('a project name or ID repeated across hosts requires disambiguation', async () => {
  const copy = { ...projectA, hostId: 'ssh:dev' }
  const host = testHost({}, {
    'project.list': { projects: [projectA, copy], truncated: false }
  })
  const mounted = await mountWorker(worker, { host })
  for (const project of [projectA.name, projectA.id]) {
    const answer = await mounted.request('list-plans', { project }) as any
    assert.equal(answer.code, 'ambiguous_project')
  }
  const picked = await mounted.request('add-plan', { ...input, project: projectA.name, host: copy.hostId }) as any
  assert.equal(picked.project.hostId, copy.hostId)
  const local = await mounted.request('list-plans', { project: projectA.id, host: 'local' }) as any
  assert.deepEqual(local.plans, [])
})

test('edit prompt names the selected project and scopes every listed command', () => {
  const prompt = worker.buildEditPlanPrompt([], { sessionId: 'chat', title: '聊天' }, {
    projectId: 'b', hostId: 'ssh:dev', name: '乙项目'
  })
  assert.ok(prompt.includes('乙项目（projectId=b，hostId=ssh:dev）'))
  assert.ok(prompt.includes(' list --project "b" --host "ssh:dev"'))
  assert.ok(prompt.includes(' add --project "b" --host "ssh:dev"'))
  assert.ok(prompt.includes('--from-project "b" --from-host "ssh:dev" --project'))
  assert.equal(prompt.includes('--scope'), false)
})

test('a bot view prompt scopes every plan to the project that holds it', () => {
  const members = [
    { projectKey: '["local","a"]', projectName: '甲项目', project: { projectId: 'a', hostId: 'local', name: '甲项目' } },
    { projectKey: '["local","b"]', projectName: '乙项目', project: { projectId: 'b', hostId: 'local', name: '乙项目' } }
  ]
  const plans = [
    { ...existingPlan, id: 'plan-a', done: false, status: 'todo' as const, projectKey: '["local","a"]', projectName: '甲项目' },
    { ...existingPlan, id: 'plan-b', done: false, status: 'todo' as const, projectKey: '["local","b"]', projectName: '乙项目' }
  ]
  const prompt = worker.buildEditPlanPrompt(
    plans,
    { sessionId: 'chat', title: '主聊天', home: true },
    null,
    members
  )

  // The whole point: a bot view must never tell the bot to use unassigned.
  assert.equal(prompt.includes('--project unassigned'), false)
  assert.ok(prompt.includes('list <项目参数>'))
  assert.ok(prompt.includes('--project "a" --host "local"'))
  assert.ok(prompt.includes('--project "b" --host "local"'))
  assert.ok(prompt.includes('项目：甲项目'))
  assert.ok(prompt.includes('项目：乙项目'))
  assert.ok(prompt.includes('禁止使用 unassigned'))
})
test('chooseWorkspaceChatTarget scopes by workspaceId and matches 45-char truncated titles', () => {
  const chats = [
    {
      orcaSessionId: 'dup-other',
      title: '插件优化',
      workspace: '插件优化',
      worktreeId: 'folder:other-bot'
    },
    {
      orcaSessionId: 'dup-current',
      title: '插件优化',
      workspace: '插件优化',
      worktreeId: 'wt-1'
    },
    {
      orcaSessionId: 'truncated-current',
      title: '请基于刚才的排查结论，修复 plan-panel 0.2.0 的以下两个问题（注意先...',
      workspace: 'fix-start-popup',
      worktreeId: 'wt-1'
    }
  ]

  const dupResolved = worker.chooseWorkspaceChatTarget(
    { activeTabTitle: '完成 插件优化 关闭选项卡 插件优化', workspaceId: 'wt-1' },
    chats
  )
  assert.ok(dupResolved)
  assert.equal(dupResolved.sessionId, 'dup-current')

  const truncatedResolved = worker.chooseWorkspaceChatTarget(
    {
      activeTabTitle: '请基于刚才的排查结论，修复 plan-panel 0.2.0 的以下两个问题（注意先确认实际生效/应修改的源码目录）',
      workspaceId: 'wt-1'
    },
    chats
  )
  assert.ok(truncatedResolved)
  assert.equal(truncatedResolved.sessionId, 'truncated-current')
})

test('collectBotProjects scans child workspaces under a bot via lineage and parentWorktreeId', () => {
  const worktrees = [
    {
      workspaceKind: 'folder-workspace',
      worktreeId: 'folder:bot-1',
      repoId: 'folder-workspace:bots',
      repo: 'Bots',
      displayName: '插件优化',
      path: 'C:\\Users\\demo\\.orca\\bots\\bot',
      hostId: 'local'
    },
    {
      workspaceKind: 'git',
      worktreeId: 'repo-a::/trees/a',
      repoId: 'repo-a',
      repo: 'orca-plan-panel',
      displayName: 'fix-start-popup',
      hostId: 'local',
      workspaceLineage: {
        parentWorkspaceKey: 'folder:bot-1',
        parentInstanceId: 'bot-1'
      }
    },
    {
      workspaceKind: 'git',
      worktreeId: 'repo-b::/trees/b',
      repoId: 'repo-b',
      repo: 'other-repo',
      displayName: 'child',
      hostId: 'ssh:dev',
      parentWorktreeId: 'repo-a::/trees/a'
    },
    {
      workspaceKind: 'git',
      worktreeId: 'repo-unrelated::/trees/u',
      repoId: 'repo-unrelated',
      repo: 'unrelated',
      displayName: 'main',
      hostId: 'local'
    }
  ]

  const collected = worker.collectBotProjects('folder:bot-1', worktrees)
  assert.ok(collected)
  assert.equal(collected.botName, '插件优化')
  assert.deepEqual(collected.projects, [
    { projectId: 'repo-a', hostId: 'local', name: 'orca-plan-panel' },
    { projectId: 'repo-b', hostId: 'ssh:dev', name: 'other-repo' }
  ])
})

test('import-plans refuses an oversized batch and writes nothing', async () => {
  const host = testHost({})
  const mounted = await mountWorker(worker, { host })
  const items = Array.from({ length: worker.MAX_IMPORT_ITEMS + 1 }, (_, index) => ({
    title: '批量 ' + index,
    prompt: '内容 ' + index
  }))

  const rejected = await mounted.request('import-plans', { items }) as any
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'batch_too_large')
  assert.match(rejected.message, /500/u)

  const empty = await mounted.request('list-plans') as any
  assert.equal(empty.count, 0, 'a rejected import must not write any plan')

  // Exactly at the limit still goes through.
  const accepted = await mounted.request('import-plans', {
    items: items.slice(0, worker.MAX_IMPORT_ITEMS)
  }) as any
  assert.equal(accepted.ok, true)
  assert.equal(accepted.count, worker.MAX_IMPORT_ITEMS)
})

test('import-plans refuses a batch that is too large in bytes', async () => {
  const host = testHost({})
  const mounted = await mountWorker(worker, { host })
  const big = 'x'.repeat(19_000)
  const items = Array.from({ length: 120 }, (_, index) => ({
    title: '大 ' + index,
    prompt: big
  }))

  const rejected = await mounted.request('import-plans', { items }) as any
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'batch_too_large')
  assert.match(rejected.message, /字节/u)

  const empty = await mounted.request('list-plans') as any
  assert.equal(empty.count, 0)
})
