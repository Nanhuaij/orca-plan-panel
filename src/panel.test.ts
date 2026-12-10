import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as worker from './worker'

// Orca's panel test renderer mounts component panels. Exercise the HTML panel's own
// handlers using the DOM surface those handlers need and a real worker on a test host.
class Element {
  value = ''
  textContent = ''
  hidden = true
  open = false
  children: Element[] = []
  readonly listeners = new Map<string, (...args: any[]) => unknown>()
  dataset = {}
  addEventListener(name: string, listener: (...args: any[]) => unknown) {
    this.listeners.set(name, listener)
  }
  setAttribute() {}
  focus() {}
  append(...children: Element[]) { this.children.push(...children) }
  replaceChildren(...children: Element[]) { this.children = children }
  get options(): Element[] {
    return this.children.flatMap((child) => child.children.length ? child.options : [child])
  }
  showModal() { this.open = true }
  close() { this.open = false }
}

test('HTML dropdown edits its selection and resets when a different worktree is focused', async () => {
  let focusedId = 'tree-1'
  const host = mockHost({
    results: {
      'workspace.readContext': () => ({ workspaceId: focusedId, branch: '', displayName: '', terminals: [] }),
      'project.list': {
        truncated: false,
        projects: [
          { id: 'a', name: '甲', hostId: 'local', kind: 'git', path: '/a' },
          { id: 'b', name: '乙', hostId: 'ssh:dev', kind: 'git', path: '/b' }
        ]
      },
      'workspace.list': {
        truncated: false,
        workspaces: ['tree-1', 'tree-2'].map((id) => ({
          id, name: id, path: '/a/' + id, kind: 'worktree', branch: null, projectId: 'a', hostId: 'local'
        }))
      }
    }
  })
  const mounted = await mountWorker(worker, { host })
  const nodes = new Map<string, Element>()
  const subscriptions = new Map<string, (input: unknown) => void>()
  const get = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, new Element())
    return nodes.get(id)!
  }
  const request = (name: string, input?: any) => name === 'warm-plan-input'
    ? Promise.resolve({ ok: true })
    : mounted.request(name, input)
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
  const html = readFileSync(new URL('../panel/index.html', import.meta.url), 'utf8')
  const script = /<script>([\s\S]*?)<\/script>/u.exec(html)?.[1]
  assert.ok(script)
  runInNewContext(script!, {
    document: { getElementById: get, createElement: () => new Element(), addEventListener() {} },
    window: { addEventListener() {}, setTimeout: () => 0 },
    orca: {
      plugin: { request },
      on: (event: string, listener: (input: unknown) => void) => subscriptions.set(event, listener),
      storage: { onDidChange() {} }
    },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0
  })
  await tick()
  const projectSelect = get('project-select')
  const first = projectSelect.value
  assert.ok(first.includes('"a"'))

  projectSelect.value = 'more'
  projectSelect.listeners.get('change')!()
  const allProjects = get('project-options')
  const remote = allProjects.children.find((child) => (child as Element & { label?: string }).label === 'ssh:dev')
  assert.ok(remote)
  allProjects.value = remote!.children[0]!.value
  await get('confirm-project').listeners.get('click')!()
  await tick()
  assert.equal(projectSelect.value, allProjects.value)

  get('empty-add').listeners.get('click')!()
  get('plan-title').value = '乙的计划'
  get('plan-prompt').value = '仅写入乙项目'
  get('save-plan').listeners.get('click')!()
  await tick()
  const added = await request('list-plans', { project: 'b' }) as { plans: { title: string }[] }
  assert.equal(added.plans[0]?.title, '乙的计划')

  focusedId = 'tree-2'
  subscriptions.get('workspace.changed')!({ context: { workspaceId: focusedId } })
  await tick()
  assert.equal(projectSelect.value, first)
  const local = await request('list-plans', { project: 'a' }) as { count: number }
  assert.equal(local.count, 0)
})
