import { EventEmitter } from 'node:events'
import { assert, test } from 'orca/testing'
import { UiaHelperClient } from './worker'

// A stand-in for the spawned PowerShell helper. It only needs the surface
// UiaHelperClient uses: stdout/stderr streams, stdin.write, exitCode and events.
class FakeProc extends EventEmitter {
  stdout = Object.assign(new EventEmitter(), { setEncoding() {} })
  stderr = Object.assign(new EventEmitter(), { setEncoding() {} })
  writes: string[] = []
  stdin = {
    writes: this.writes,
    write: (line: string, _encoding: string, callback?: (error?: Error) => void) => {
      this.writes.push(line)
      callback?.()
      return true
    },
    end: () => {}
  }
  exitCode: number | null = null
  killed = false
  kill() {
    this.killed = true
  }
}

function makeClient() {
  const procs: FakeProc[] = []
  const client = new UiaHelperClient(() => {}, {
    spawnImpl: (() => {
      const proc = new FakeProc()
      procs.push(proc)
      return proc
    }) as never,
    helperPath: 'helper.ps1'
  })
  return { client, procs }
}

const reply = (id: number, value: string) =>
  `${JSON.stringify({ id, ok: true, value })}\n`

test('a dying helper does not reject the request queued for its replacement', async () => {
  const { client, procs } = makeClient()

  const first = client.request('ping', {}, 5_000)
  const firstSettled = first.then(
    (value) => ({ ok: true as const, value }),
    (error: Error) => ({ ok: false as const, error })
  )
  assert.equal(procs.length, 1)
  const proc1 = procs[0]!

  // The helper is already dead, but its close event has not been delivered yet,
  // which is exactly the window where the old code rejected the new request.
  proc1.exitCode = 1
  const second = client.request('ping', {}, 5_000)
  assert.equal(procs.length, 2)
  const proc2 = procs[1]!

  proc1.emit('close', 1, null)
  const settled = await firstSettled
  assert.equal(settled.ok, false)
  if (!settled.ok) assert.match(settled.error.message, /已退出/u)

  // A late line from the dead process must not answer the new request.
  proc1.stdout.emit('data', reply(2, 'stale'))
  proc2.stdout.emit('data', reply(2, 'pong'))
  const answer = (await second) as { ok: boolean; value: string }
  assert.equal(answer.ok, true)
  assert.equal(answer.value, 'pong')

  client.dispose()
})

test('a half line from the dead helper cannot corrupt the new helper output', async () => {
  const { client, procs } = makeClient()

  const first = client.request('ping', {}, 5_000).then(
    () => 'resolved',
    () => 'rejected'
  )
  const proc1 = procs[0]!
  proc1.exitCode = 1
  // Written without a newline: a shared buffer would prepend this to the next
  // process's first line and make it unparseable.
  proc1.stdout.emit('data', '{"id":2,"ok":tru')

  const second = client.request('ping', {}, 5_000)
  const proc2 = procs[1]!
  proc1.emit('close', 1, null)

  proc2.stdout.emit('data', reply(2, 'pong'))
  const answer = (await second) as { ok: boolean; value: string }
  assert.equal(answer.value, 'pong')
  assert.equal(await first, 'rejected')

  client.dispose()
})

test('a timed-out write kills the helper so the queued op cannot run later', async () => {
  const { client, procs } = makeClient()

  const write = client.request('write', { prompt: '提示词' }, 60).then(
    () => 'resolved',
    (error: Error) => error
  )
  // Queued behind the write on the same helper: it must not outlive the timeout either.
  const queued = client.request('ping', {}, 5_000).then(
    () => 'resolved',
    (error: Error) => error
  )

  assert.equal(procs.length, 1)
  const proc1 = procs[0]!
  assert.equal(proc1.writes.length, 2)

  const writeError = await write
  const queuedError = await queued
  assert.ok(writeError instanceof Error)
  assert.match(writeError.message, /超时/u)
  assert.ok(queuedError instanceof Error)
  assert.match(queuedError.message, /超时/u)

  // The only way a queued write cannot land later is that the helper is gone.
  assert.equal(proc1.killed, true)
  assert.equal(proc1.exitCode !== null, true)

  // A late reply from the killed helper resolves nothing.
  proc1.stdout.emit('data', reply(1, 'late'))

  // The next call starts a fresh helper and works normally.
  const next = client.request('ping', {}, 5_000)
  assert.equal(procs.length, 2)
  const proc2 = procs[1]!
  proc2.stdout.emit('data', reply(3, 'pong'))
  const answer = (await next) as { ok: boolean; value: string }
  assert.equal(answer.value, 'pong')

  client.dispose()
})