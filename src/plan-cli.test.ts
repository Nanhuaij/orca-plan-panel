import { assert, test } from 'orca/testing'
import {
  matchPluginKey,
  normalizeStatusArg,
  parseArgs,
  parseDoneValue,
  pluginIdOf,
  readTimeoutMs,
  unknownFlags
} from '../scripts/plan-cli.mjs'

test('parseArgs reads flags, valueless flags and positionals', () => {
  const cases = [
    { argv: ['list'], want: { _: ['list'] } },
    {
      argv: ['add', '--title', '甲', '--prompt', '乙'],
      want: { _: ['add'], title: '甲', prompt: '乙' }
    },
    { argv: ['add', '--title'], want: { _: ['add'], title: true } },
    { argv: ['list', '--done', '--project', 'p'], want: { _: ['list'], done: true, project: 'p' } },
    { argv: ['-h'], want: { _: [], help: true } },
    { argv: ['update', '--id', 'x', '--status', 'doing'], want: { _: ['update'], id: 'x', status: 'doing' } }
  ]
  for (const { argv, want } of cases) {
    assert.deepEqual({ ...parseArgs(argv) }, want, JSON.stringify(argv))
  }
})

test('parseDoneValue accepts the documented spellings and nothing else', () => {
  const cases: Array<[unknown, boolean | null]> = [
    [true, true],
    [false, false],
    ['true', true],
    ['TRUE', true],
    ['1', true],
    ['yes', true],
    ['false', false],
    ['0', false],
    ['No', false],
    ['maybe', null],
    ['', null],
    [null, null],
    [1, null]
  ]
  for (const [input, want] of cases) {
    assert.equal(parseDoneValue(input), want, String(input))
  }
})

test('pluginIdOf and matchPluginKey resolve a key by its id', () => {
  assert.equal(pluginIdOf('local.plan-panel'), 'plan-panel')
  assert.equal(pluginIdOf('plan-panel'), 'plan-panel')
  assert.equal(pluginIdOf(''), '')
  assert.equal(pluginIdOf(undefined), '')

  // Installed from GitHub: only the publisher differs, the id still matches.
  const installed = [{ pluginKey: 'nanhuaij.plan-panel', isDev: false }]
  assert.equal(matchPluginKey('local.plan-panel', installed), 'nanhuaij.plan-panel')

  // Two copies of the same id: the development folder wins.
  const both = [
    { pluginKey: 'nanhuaij.plan-panel', isDev: false },
    { pluginKey: 'local.plan-panel', isDev: true }
  ]
  assert.equal(matchPluginKey('x.plan-panel', both), 'local.plan-panel')

  // No match at all keeps the requested key so the caller reports it.
  assert.equal(matchPluginKey('local.plan-panel', [{ pluginKey: 'acme.todos' }]), 'local.plan-panel')
  assert.equal(matchPluginKey('local.plan-panel', null), 'local.plan-panel')
})

test('unknownFlags refuses a mistyped flag per command', () => {
  const cases: Array<[string, Record<string, unknown>, string[]]> = [
    ['add', { _: ['add'], title: 'a', prompt: 'b' }, []],
    ['add', { _: ['add'], projct: 'x' }, ['projct']],
    ['list', { _: ['list'], status: 'doing' }, ['status']],
    ['list', { _: ['list'], project: 'p', host: 'local' }, []],
    ['update', { _: ['update'], id: 'x', status: 'doing', done: true }, []],
    ['move', { _: ['move'], id: 'x', 'from-project': 'a' }, []],
    ['nope', { _: ['nope'], foo: 'bar' }, ['foo']]
  ]
  for (const [command, args, want] of cases) {
    assert.deepEqual(unknownFlags(command, args), want, command)
  }
})

test('readTimeoutMs defaults, clamps and ignores a valueless flag', () => {
  assert.equal(readTimeoutMs(undefined), 60_000)
  // The valueless flag is a string check upstream; here it must not become 1 ms.
  assert.equal(readTimeoutMs(true), 60_000)
  assert.equal(readTimeoutMs('500'), 1_000)
  assert.equal(readTimeoutMs('5000'), 5_000)
  assert.equal(readTimeoutMs('999999'), 120_000)
  assert.equal(readTimeoutMs('abc'), 60_000)
})

test('normalizeStatusArg only accepts the three states', () => {
  for (const value of ['todo', 'doing', 'done', ' TODO ']) {
    assert.ok(normalizeStatusArg(value), value)
  }
  assert.equal(normalizeStatusArg('doing'), 'doing')
  for (const value of ['paused', '', true, null, undefined]) {
    assert.equal(normalizeStatusArg(value), '', String(value))
  }
})
