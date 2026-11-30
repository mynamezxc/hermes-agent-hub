import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const source = await readFile(new URL('../desktop/plugin.js', import.meta.url), 'utf8')

async function hub(requestProfile) {
  const context = vm.createContext({})
  const jsx = (type, props) => ({ type, props })
  const mocks = {
    '@hermes/plugin-sdk': { host: { requestProfile }, Codicon: 'icon', KEYBINDS_AREA: '', PALETTE_AREA: '', ROUTES_AREA: '', SIDEBAR_NAV_AREA: '', THEMES_AREA: '' },
    react: { useState: value => [value, () => {}], useEffect() {}, useMemo() {}, useRef() {}, useSyncExternalStore() {} },
    'react/jsx-runtime': { jsx, jsxs: jsx }
  }
  const module = new vm.SourceTextModule(`${source}\nexport { answerApproval, onApprovalRequest, syncApprovals, Approvals, applyEvents, setLive, getState };\nexport function fixture() { S = initialState({}); C = {} }`, { context })
  await module.link(name => {
    const values = mocks[name]
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [k, v] of Object.entries(values)) this.setExport(k, v)
    }, { context })
  })
  await module.evaluate()
  const api = module.namespace
  api.fixture()
  api.setLive('tester', { runtime: 'runtime-1' })
  const state = new Proxy({}, { get: (_, key) => api.getState()[key] })
  return { api, state }
}

function buttons(node) {
  if (Array.isArray(node)) return Array.from(node).flatMap(buttons)
  if (!node?.props) return []
  if (node.type === 'button') return [node.props.children.at(-1)]
  return buttons(node.props.children)
}

const restricted = { request_id: 'r1', command: 'fixture', choices: ['once', 'deny'] }

test('live and replayed one-shot approvals do not offer persistent actions', async () => {
  const { api, state } = await hub(async () => ({ approvals: [restricted] }))
  api.onApprovalRequest('tester', { ...restricted, choices: ['once', 'session', 'always', 'deny'] })
  assert.deepEqual(buttons(api.Approvals({ s: state, agent: 'tester' })), ['Allow', 'Allow for this chat session', 'Always allow', 'Deny'])
  await api.syncApprovals('tester') // authoritative replay updates the same id
  assert.deepEqual(buttons(api.Approvals({ s: state, agent: 'tester' })), ['Allow', 'Deny'])
  api.onApprovalRequest('tester', { prompt_id: 'r2', command: 'fixture', smart_denied: true })
  assert.deepEqual(buttons(api.Approvals({ s: state, agent: 'tester' })), ['Allow', 'Deny', 'Allow', 'Deny'])
})

test('session and permanent choices target the same exact request contract', async () => {
  for (const [choice, result] of [['session', { status: 'resolved' }], ['always', { resolved: 1 }]]) {
    let sent
    const { api, state } = await hub(async (...args) => { sent = args.slice(0, 3); return result })
    api.onApprovalRequest('tester', { prompt_id: 'r1', command: 'fixture', choices: ['once', choice, 'deny'] })
    await api.answerApproval('tester', state.approvals.tester[0], choice)
    assert.deepEqual(JSON.parse(JSON.stringify(sent)), ['tester', 'approval.respond', { session_id: 'runtime-1', request_id: 'r1', choice }])
    assert.equal(state.approvals.tester.length, 0)
  }
})

test('refuses an unoffered scope, stale runtime and missing id without any RPC', async () => {
  const { api, state } = await hub(async () => assert.fail('must not send an RPC'))
  api.onApprovalRequest('tester', restricted)
  await assert.rejects(api.answerApproval('tester', state.approvals.tester[0], 'always'), /no longer available/i)
  const card = state.approvals.tester[0]
  api.setLive('tester', { runtime: 'runtime-2' })
  await assert.rejects(api.answerApproval('tester', card, 'once'), /no longer available/i)
  await assert.rejects(api.answerApproval('tester', { request_id: '' }, 'once'), /no longer available/i)
})

test('canonical settlement removes only its own request; zero reply reports failure', async () => {
  const { api, state } = await hub(async () => ({ resolved: 0 }))
  api.onApprovalRequest('tester', { ...restricted, request_id: 'other' })
  api.onApprovalRequest('tester', restricted)
  api.applyEvents('tester', [{ type: 'approval.settled', seq: 1, payload: { prompt_id: 'r1' } }])
  assert.equal(state.approvals.tester.length, 1)
  assert.equal(state.approvals.tester[0].request_id, 'other')
  await assert.rejects(api.answerApproval('tester', state.approvals.tester[0], 'deny'), /no longer pending/i)
})

test('settlement invalidates a pending poll even if the card was never rendered', async () => {
  let reply
  const { api, state } = await hub(() => new Promise(resolve => { reply = resolve }))
  const pending = api.syncApprovals('tester')
  api.applyEvents('tester', [{ type: 'approval.settled', seq: 1, payload: { prompt_id: 'r1' } }])
  reply({ approvals: [restricted] })
  await pending
  assert.equal(state.approvals.tester?.length ?? 0, 0)
})
