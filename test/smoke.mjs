import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { apply, inject, name } from '../index.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const flush = () => new Promise(resolve => setImmediate(resolve))

const visibleSchemas = [
  { name: 'alpha', description: 'A'.repeat(10), parameters: { type: 'object', properties: { x: { type: 'string' } } } },
  { name: 'beta', description: '', parameters: { type: 'object', properties: {} } },
]
const requestSchemas = [
  { name: 'request-only', description: 'R'.repeat(4), parameters: { type: 'object', properties: { y: { type: 'number' } } } },
]

async function testBundleFormat() {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.version, '0.2.0')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.exports['.'], './index.js')
  assert.equal(manifest.engines.node, '>=24.0.0')
  const patch = await readFile(join(root, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /^- insert:/m)
  assert.match(patch, /id: token-optimizer/m)
  assert.match(patch, /name: '@local\/dsh-token-optimizer'/m)
  assert.deepEqual(inject, ['agents', 'tools', 'tokenMeter'])
  assert.equal(name, 'dsh-token-optimizer')
}

function makeHarness({
  tokenImpl,
  config = {},
  existingAgent = true,
  agentId = 'session-test',
  sessionId = 'session-test',
  includeRequestHeader = true,
  initialVisible = visibleSchemas,
  listThrows = false,
} = {}) {
  const listeners = new Map()
  const lines = []
  const disposers = []
  const secret = 'DO_NOT_LOG_USER_MESSAGE_TEXT'
  const agent = {
    id: agentId,
    session: {
      id: sessionId,
      secret,
      messages: [{ role: 'user', content: secret }],
      requestHeader: () => (includeRequestHeader
        ? { config: { provider: 'test', model: 'test-model' }, tools: requestSchemas }
        : undefined),
    },
    ctx: {},
  }
  let live = true
  let listCalls = 0
  let currentVisible = initialVisible
  let measureImpl = tokenImpl || (() => ({
    logRevision: 7,
    baseline: { kind: 'usage', tokens: 1000, usage: { inputTokens: 900, outputTokens: 100 } },
    surfaceDeltaTokens: 50,
    totalTokens: 1050,
    surfaceTokens: 900,
    nodes: [{ seq: 1, tokens: 10, heuristicTokens: 10 }],
  }))
  let measureCalls = 0
  const ctx = {
    logger: { info(line) { lines.push(line) } },
    on(type, handler) {
      const list = listeners.get(type) || []
      list.push(handler)
      listeners.set(type, list)
      return () => {}
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    agents: {
      list() {
        if (listThrows) throw new Error('list exploded')
        if (!live) return []
        // `existingAgent: false` means the agent is born after plugin apply;
        // the first list() call is the activation scan inside apply().
        if (!existingAgent) {
          listCalls++
          if (listCalls === 1) return []
        }
        return [agent]
      },
      get(id) { return live && id === agent.id ? agent : undefined },
    },
    tools: {
      schemas(scope) {
        assert.equal(scope, agent)
        return currentVisible
      },
    },
    tokenMeter: {
      measure(session) {
        measureCalls++
        assert.equal(session, agent.session)
        return measureImpl(session)
      },
    },
  }
  return {
    ctx, agent, listeners, lines, secret, disposers,
    get measureCalls() { return measureCalls },
    disposeAgent() { live = false },
    setSchemas(schemas) { currentVisible = schemas },
    setTokenImpl(fn) { measureImpl = fn },
  }
}

function parseRecords(lines) {
  return lines.map(line => JSON.parse(line))
}

async function testObservationAndCache() {
  const h = makeHarness()
  apply(h.ctx, {})
  await flush()
  assert.equal(h.lines.length, 1)
  // No pre-step / request listeners: the observer does not scan per model step.
  assert.equal(h.listeners.has('agent/pre-step'), false)
  assert.equal(h.listeners.has('agent/request'), false)
  assert.equal(h.listeners.has('system-prompt/assemble'), false)

  const record = parseRecords(h.lines)[0]
  assert.equal(record.schema, 'dsh-token-optimizer/observation/v2')
  assert.equal(record.mode, 'observe-only')
  assert.equal(record.trigger, 'existing-agent')
  assert.equal(record.agentId, 'session-test')
  assert.equal(record.sessionId, 'session-test')
  assert.ok(!Number.isNaN(Date.parse(record.timestamp)))
  assert.equal(record.toolCount, undefined)

  const visible = record.tools.agentVisible
  assert.equal(visible.available, true)
  assert.equal(visible.source, 'ctx.tools.schemas(agent)')
  assert.match(visible.scope, /no step admission/)
  assert.equal(visible.count, 2)
  assert.deepEqual(visible.toolNames, ['alpha', 'beta'])
  assert.equal(visible.cache.hit, false)
  assert.equal(visible.cache.entries, 1)
  assert.equal(visible.cache.maxEntries, 64)
  assert.equal(
    visible.schemaCharsTotal,
    visibleSchemas.reduce((total, schema) => total + JSON.stringify(schema).length, 0),
  )
  assert.equal(visible.schemaArrayChars, JSON.stringify(visibleSchemas).length)

  const request = record.tools.modelRequest
  assert.equal(request.available, true)
  assert.equal(request.source, 'agent.session.requestHeader().tools')
  assert.match(request.scope, /latest committed model request/)
  assert.equal(request.count, 1)
  assert.deepEqual(request.toolNames, ['request-only'])
  assert.equal(request.cache.hit, false)
  assert.equal(request.cache.entries, 2)
  assert.equal(
    request.schemaCharsTotal,
    requestSchemas.reduce((total, schema) => total + JSON.stringify(schema).length, 0),
  )
  assert.equal(request.schemaArrayChars, JSON.stringify(requestSchemas).length)
  assert.equal(record.tools.currentStep.available, false)
  assert.match(record.tools.currentStep.reason, /latest committed request/)
  assert.notEqual(visible.fingerprint, request.fingerprint)

  assert.equal(record.tokenMeasurement.ok, true)
  assert.equal(record.tokenMeasurement.baseline.kind, 'usage')
  assert.equal(record.tokenMeasurement.totalTokens, 1050)
  assert.equal(record.tokenMeasurement.surfaceTokens, 900)
  assert.equal(record.tokenMeasurement.nodeCount, 1)
  assert.equal(record.measurementFailure, null)
  assert.ok(!h.lines[0].includes(h.secret))

  h.listeners.get('agent/created')[0]({ agent: h.agent })
  await flush()
  const second = parseRecords(h.lines)[1]
  assert.equal(second.trigger, 'agent/created')
  assert.equal(second.tools.agentVisible.cache.hit, true)
  assert.equal(second.tools.modelRequest.cache.hit, true)

  h.listeners.get('session/event')[0](h.agent.session, {
    type: 'turn/end',
    data: { turn: 3, message: { content: h.secret } },
  })
  await flush()
  const turnRecord = parseRecords(h.lines)[2]
  assert.equal(turnRecord.trigger, 'turn/end')
  assert.equal(turnRecord.turn, 3)
  assert.equal(turnRecord.tools.agentVisible.cache.hit, true)
  assert.equal(turnRecord.tools.modelRequest.cache.hit, true)
  assert.ok(!h.lines[2].includes(h.secret))

  const changedSchemas = [
    { name: 'alpha', description: 'changed', parameters: { type: 'object', properties: { x: { type: 'string' } } } },
    { name: 'gamma', description: '', parameters: { type: 'object', properties: {} } },
  ]
  h.setSchemas(changedSchemas)
  h.listeners.get('agent/created')[0]({ agent: h.agent })
  await flush()
  const changed = parseRecords(h.lines)[3]
  assert.equal(changed.tools.agentVisible.cache.hit, false)
  assert.equal(changed.tools.agentVisible.count, 2)
  assert.deepEqual(changed.tools.agentVisible.toolNames, ['alpha', 'gamma'])
  assert.notEqual(changed.tools.agentVisible.fingerprint, visible.fingerprint)
  assert.equal(changed.tools.modelRequest.cache.hit, true)

  h.setTokenImpl(() => {
    const error = new Error(`sensitive ${h.secret}`)
    error.code = 'METER_FAILED'
    throw error
  })
  h.listeners.get('agent/created')[0]({ agent: h.agent })
  await flush()
  const failed = parseRecords(h.lines)[4]
  assert.equal(failed.tokenMeasurement.ok, false)
  assert.equal(failed.tokenMeasurement.reason, 'ctx.tokenMeter.measure() threw')
  assert.equal(failed.measurementFailure.reason, 'ctx.tokenMeter.measure() threw')
  assert.equal(failed.measurementFailure.name, 'Error')
  assert.equal(failed.measurementFailure.code, 'METER_FAILED')
  assert.equal(failed.measurementFailure.message, undefined)
  assert.ok(!h.lines[4].includes(h.secret))
  assert.equal(failed.tools.agentVisible.available, true)
  assert.equal(failed.tools.modelRequest.available, true)

  for (const dispose of h.disposers) dispose()
}

async function testIdMismatchAndDisposal() {
  // DSH guarantees Agent.id === Session.id, but the lookup also verifies the
  // session object identity and falls back to a live-agent scan.
  const mismatch = makeHarness({
    existingAgent: false,
    agentId: 'agent-A',
    sessionId: 'session-A',
  })
  apply(mismatch.ctx, {})
  mismatch.listeners.get('session/event')[0](mismatch.agent.session, {
    type: 'turn/end',
    data: { turn: 1 },
  })
  await flush()
  assert.equal(mismatch.lines.length, 1)
  const mismatchRecord = parseRecords(mismatch.lines)[0]
  assert.equal(mismatchRecord.agentId, 'agent-A')
  assert.equal(mismatchRecord.sessionId, 'session-A')
  assert.equal(mismatchRecord.trigger, 'turn/end')

  const disposed = makeHarness({ existingAgent: true })
  apply(disposed.ctx, {})
  disposed.disposeAgent()
  await flush()
  assert.equal(disposed.lines.length, 0)

  const disposedAfterEvent = makeHarness({ existingAgent: false })
  apply(disposedAfterEvent.ctx, {})
  disposedAfterEvent.listeners.get('session/event')[0](disposedAfterEvent.agent.session, {
    type: 'turn/end',
    data: { turn: 2 },
  })
  disposedAfterEvent.disposeAgent()
  await flush()
  assert.equal(disposedAfterEvent.lines.length, 0)
}

async function testUnavailableModelRequest() {
  const h = makeHarness({ existingAgent: false, includeRequestHeader: false })
  apply(h.ctx, {})
  h.listeners.get('agent/created')[0]({ agent: h.agent })
  await flush()
  const record = parseRecords(h.lines)[0]
  assert.equal(record.tools.agentVisible.available, true)
  assert.equal(record.tools.modelRequest.available, false)
  assert.match(record.tools.modelRequest.reason, /request\/header/)
  assert.equal(record.tools.currentStep.available, false)
  assert.equal(record.measurementFailure, null)
}

async function testLifecycleRobustness() {
  const unloaded = makeHarness({ existingAgent: true })
  apply(unloaded.ctx, {})
  for (const dispose of unloaded.disposers) dispose()
  await flush()
  assert.equal(unloaded.lines.length, 0)

  const listThrows = makeHarness({ existingAgent: false, listThrows: true })
  assert.doesNotThrow(() => apply(listThrows.ctx, {}))
  listThrows.listeners.get('agent/created')[0]({ agent: listThrows.agent })
  await flush()
  assert.equal(listThrows.lines.length, 1)
  assert.equal(parseRecords(listThrows.lines)[0].tools.agentVisible.available, true)
}

async function testFingerprintAndLru() {
  const fingerprintHarness = makeHarness({
    existingAgent: false,
    includeRequestHeader: false,
    initialVisible: [{ name: 'alpha', description: '', parameters: {} }],
  })
  apply(fingerprintHarness.ctx, {})
  fingerprintHarness.listeners.get('agent/created')[0]({ agent: fingerprintHarness.agent })
  await flush()
  const first = parseRecords(fingerprintHarness.lines)[0]
  assert.equal(
    first.tools.agentVisible.fingerprint,
    createHash('sha256').update('[{"description":"","name":"alpha","parameters":{}}]', 'utf8').digest('hex'),
  )
  // Object key order must not change the fingerprint.
  fingerprintHarness.setSchemas([{ parameters: {}, name: 'alpha', description: '' }])
  fingerprintHarness.listeners.get('agent/created')[0]({ agent: fingerprintHarness.agent })
  await flush()
  const reordered = parseRecords(fingerprintHarness.lines).at(-1)
  assert.equal(reordered.tools.agentVisible.fingerprint, first.tools.agentVisible.fingerprint)
  assert.equal(reordered.tools.agentVisible.cache.hit, true)

  // LRU: after 64 entries, touch key 0, add key 64 => key 1 (not key 0) is evicted.
  const h = makeHarness({ existingAgent: false, includeRequestHeader: false })
  apply(h.ctx, {})
  const schemaFor = i => [{ name: `tool-${i}`, description: '', parameters: { type: 'object', properties: { value: { const: i } } } }]
  const trigger = async (i) => {
    h.setSchemas(schemaFor(i))
    h.listeners.get('agent/created')[0]({ agent: h.agent })
    await flush()
    return parseRecords(h.lines).at(-1)
  }
  for (let i = 0; i < 64; i++) await trigger(i)
  let record = await trigger(0)
  assert.equal(record.tools.agentVisible.cache.hit, true)
  record = await trigger(64)
  assert.equal(record.tools.agentVisible.cache.hit, false)
  assert.equal(record.tools.agentVisible.cache.entries, 64)
  record = await trigger(0)
  assert.equal(record.tools.agentVisible.cache.hit, true)
  record = await trigger(1)
  assert.equal(record.tools.agentVisible.cache.hit, false)
  record = await trigger(64)
  assert.equal(record.tools.agentVisible.cache.hit, true)
}

async function testCacheExceptionInput() {
  const h = makeHarness({ existingAgent: false, includeRequestHeader: false })
  apply(h.ctx, {})
  h.setSchemas([{
    name: 'bad',
    description: '',
    parameters: { type: 'object', properties: { value: { const: 1n } } },
  }])
  assert.doesNotThrow(() => h.listeners.get('agent/created')[0]({ agent: h.agent }))
  await flush()
  const record = parseRecords(h.lines)[0]
  assert.equal(record.tools.agentVisible.available, false)
  assert.equal(record.tools.agentVisible.reason, 'schema statistics failed')
  assert.equal(record.tools.agentVisible.error.name, 'TypeError')
  assert.equal(record.tokenMeasurement.ok, true)
}

async function testOptionsAndValidation() {
  const disabled = makeHarness()
  apply(disabled.ctx, { enabled: false })
  await flush()
  assert.equal(disabled.lines.length, 0)
  assert.equal(disabled.listeners.size, 0)

  const noNames = makeHarness({ existingAgent: false })
  apply(noNames.ctx, { includeToolNames: false })
  await flush()
  assert.equal(noNames.lines.length, 0)
  noNames.listeners.get('agent/created')[0]({ agent: noNames.agent })
  await flush()
  const record = parseRecords(noNames.lines)[0]
  assert.equal(record.tools.agentVisible.available, true)
  assert.equal(record.tools.agentVisible.toolNames, undefined)
  assert.equal(record.tools.agentVisible.perTool, undefined)
  assert.equal(record.tools.modelRequest.available, true)

  const invalid = makeHarness()
  assert.throws(() => apply(invalid.ctx, { unexpected: true }), /unknown config key/)
  assert.throws(() => apply(invalid.ctx, { enabled: 'yes' }), /config\.enabled must be a boolean/)
}

await testBundleFormat()
await testObservationAndCache()
await testIdMismatchAndDisposal()
await testUnavailableModelRequest()
await testOptionsAndValidation()
await testLifecycleRobustness()
await testFingerprintAndLru()
await testCacheExceptionInput()
console.log('smoke tests passed: bundle format, tool scopes, cache fingerprint/hit/invalidation/LRU/exception, identity fallback, unload/disposal, unavailable request tools, token failure, log privacy, options')
