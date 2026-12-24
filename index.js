/**
 * DSH Token Optimizer — phase 1, observation-only Host plugin (round 3).
 *
 * Read-only inputs:
 *   - ctx.tokenMeter.measure(agent.session)
 *   - ctx.tools.schemas(agent) for the current registry-visible tool set
 *   - agent.session.requestHeader().tools for the latest committed model request
 *   - ctx.agents.get()/list() and the agent/created, turn/end events
 *
 * The plugin never registers or restricts tools, never changes tool results,
 * prompt sections, system messages, session history, or Mneme/QQ Link state.
 */

import { createHash } from 'node:crypto'

const OBSERVATION_SCHEMA = 'dsh-token-optimizer/observation/v2'
const SCHEMA_CACHE_MAX = 64
const TOOL_SCHEMA_METRIC = 'UTF-16 code units from JSON.stringify of the model-facing ToolSchema; not a token count'

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  logOnCreated: true,
  logOnTurnEnd: true,
  includeToolNames: true,
})

export const name = 'dsh-token-optimizer'
export const inject = ['agents', 'tools', 'tokenMeter']

/** Validate the small option set accepted from cordis.patch.yml. */
function normalizeConfig(config) {
  const input = config === undefined || config === null ? {} : config
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError(`${name}: config must be an object`)
  }
  const known = new Set(Object.keys(DEFAULT_CONFIG))
  const unknown = Object.keys(input).filter(key => !known.has(key))
  if (unknown.length > 0) {
    throw new Error(`${name}: unknown config key(s): ${unknown.join(', ')}`)
  }
  const result = { ...DEFAULT_CONFIG }
  for (const key of known) {
    if (!Object.hasOwn(input, key)) continue
    if (typeof input[key] !== 'boolean') {
      throw new TypeError(`${name}: config.${key} must be a boolean`)
    }
    result[key] = input[key]
  }
  return result
}

/** UTF-16 code-unit count of JSON, matching JS string length. Not a token count. */
function jsonCharCount(value) {
  if (typeof value === 'string') return value.length
  if (value === undefined) return 0
  const json = JSON.stringify(value)
  return typeof json === 'string' ? json.length : 0
}

/**
 * Canonical JSON for content-addressed fingerprints. Object keys are sorted so
 * equivalent schemas keep the same fingerprint regardless of key order.
 */
function stableJson(value) {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string') return JSON.stringify(value)
  if (type === 'number') return Number.isFinite(value) ? String(value) : 'null'
  if (type === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : stableJson(item))).join(',')}]`
  }
  if (type === 'object') {
    const parts = []
    for (const key of Object.keys(value).sort()) {
      const item = value[key]
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      parts.push(`${JSON.stringify(key)}:${stableJson(item)}`)
    }
    return `{${parts.join(',')}}`
  }
  return 'null'
}

/** SHA-256 over the canonical schema content. */
function schemaFingerprint(schemas) {
  return createHash('sha256').update(stableJson(schemas), 'utf8').digest('hex')
}

/** Keep only identifier-like error name/code; never log raw error messages. */
function safeErrorToken(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && /^[A-Za-z0-9_.$-]{1,64}$/.test(value)) return value
  return fallback
}

function errorInfo(error) {
  const record = error && typeof error === 'object' ? error : null
  const info = { name: safeErrorToken(record && record.name, 'Error') }
  const code = safeErrorToken(record && record.code, undefined)
  if (code !== undefined) info.code = code
  return info
}

/** Compute all schema-size metrics for one array of model-facing ToolSchema values. */
function computeSchemaStats(schemas) {
  const perTool = schemas.map((schema) => {
    const toolName = schema && typeof schema.name === 'string' ? schema.name : '(unnamed)'
    return {
      name: toolName,
      schemaChars: jsonCharCount(schema),
      descriptionChars: schema && typeof schema.description === 'string' ? schema.description.length : 0,
      parametersChars: jsonCharCount(schema && schema.parameters),
    }
  })
  return {
    count: schemas.length,
    toolNames: perTool.map(tool => tool.name),
    perTool,
    schemaCharsTotal: perTool.reduce((total, tool) => total + tool.schemaChars, 0),
    schemaArrayChars: jsonCharCount(schemas),
    descriptionCharsTotal: perTool.reduce((total, tool) => total + tool.descriptionChars, 0),
    parametersCharsTotal: perTool.reduce((total, tool) => total + tool.parametersChars, 0),
  }
}

/** Bounded LRU cache keyed by schema content fingerprint. */
class SchemaStatsCache {
  constructor(maxEntries) {
    this.maxEntries = maxEntries
    this.entries = new Map()
  }

  getOrCompute(schemas) {
    const fingerprint = schemaFingerprint(schemas)
    const existing = this.entries.get(fingerprint)
    if (existing !== undefined) {
      this.entries.delete(fingerprint)
      this.entries.set(fingerprint, existing)
      return {
        stats: existing,
        fingerprint,
        cache: { hit: true, entries: this.entries.size, maxEntries: this.maxEntries },
      }
    }
    const stats = computeSchemaStats(schemas)
    this.entries.set(fingerprint, stats)
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    return {
      stats,
      fingerprint,
      cache: { hit: false, entries: this.entries.size, maxEntries: this.maxEntries },
    }
  }
}

/** Build one schema audit block from a live schema array. */
function formatSchemaAudit(cache, schemas, includeToolNames, source, scope) {
  const { stats, fingerprint, cache: cacheInfo } = cache.getOrCompute(schemas)
  const audit = {
    available: true,
    source,
    scope,
    count: stats.count,
    schemaCharsTotal: stats.schemaCharsTotal,
    schemaArrayChars: stats.schemaArrayChars,
    descriptionCharsTotal: stats.descriptionCharsTotal,
    parametersCharsTotal: stats.parametersCharsTotal,
    metric: TOOL_SCHEMA_METRIC,
    fingerprint,
    cache: cacheInfo,
  }
  if (includeToolNames) {
    audit.toolNames = stats.toolNames
    audit.perTool = stats.perTool
  }
  return audit
}

/**
 * Agent-visible tools: current registry view for this agent scope.
 * Without a step toolSet, `when` admission conditions are not evaluated.
 */
function readAgentVisibleTools(ctx, agent, cache, includeToolNames) {
  const source = 'ctx.tools.schemas(agent)'
  const scope = 'agent registry-visible tools; no step admission (when conditions not evaluated)'
  let schemas
  try {
    schemas = ctx.tools.schemas(agent)
  } catch (error) {
    return { available: false, source, scope, reason: 'ctx.tools.schemas(agent) threw', error: errorInfo(error) }
  }
  if (!Array.isArray(schemas)) {
    return { available: false, source, scope, reason: 'ctx.tools.schemas(agent) did not return an array' }
  }
  try {
    return formatSchemaAudit(cache, schemas, includeToolNames, source, scope)
  } catch (error) {
    return { available: false, source, scope, reason: 'schema statistics failed', error: errorInfo(error) }
  }
}

/**
 * Actual tools of the latest committed model request, taken from the durable
 * request/header snapshot. This is not the next/current step's admitted set.
 */
function readModelRequestTools(agent, cache, includeToolNames) {
  const source = 'agent.session.requestHeader().tools'
  const scope = 'actual ToolSchema array of the latest committed model request (request/header); this is the last request, not the current/next step admission'
  let header
  try {
    header = agent.session.requestHeader()
  } catch (error) {
    return { available: false, source, scope, reason: 'agent.session.requestHeader() threw', error: errorInfo(error) }
  }
  if (header === undefined) {
    return {
      available: false,
      source,
      scope,
      reason: 'no request/header has been logged for this session yet',
    }
  }
  const tools = header.tools === undefined ? [] : header.tools
  if (!Array.isArray(tools)) {
    return {
      available: false,
      source,
      scope,
      reason: 'agent.session.requestHeader().tools is not an array',
    }
  }
  try {
    return formatSchemaAudit(cache, tools, includeToolNames, source, scope)
  } catch (error) {
    return { available: false, source, scope, reason: 'schema statistics failed', error: errorInfo(error) }
  }
}

/**
 * Read the current token-meter snapshot for one agent's session.
 *
 * Timing: `turn/end` is the accurate low-frequency point because by then the
 * request header and all surface messages of the turn are committed. The
 * agent/pre-step and agent/request hooks run before the new step's system
 * message, accepted user messages, and request header are committed, and their
 * payloads carry neither the step-local ResolvedToolSet nor the final header.
 */
function readTokenMeasurement(ctx, agent) {
  const source = 'ctx.tokenMeter.measure(agent.session)'
  let measurement
  try {
    measurement = ctx.tokenMeter.measure(agent.session)
  } catch (error) {
    return {
      ok: false,
      source,
      reason: 'ctx.tokenMeter.measure() threw',
      error: errorInfo(error),
    }
  }
  if (!measurement || typeof measurement !== 'object') {
    return {
      ok: false,
      source,
      reason: 'ctx.tokenMeter.measure() returned no measurement',
    }
  }
  try {
    const baseline = measurement.baseline && typeof measurement.baseline === 'object'
      ? measurement.baseline
      : { kind: 'unknown', tokens: null }
    const result = {
      ok: true,
      source,
      logRevision: measurement.logRevision,
      baseline: {
        kind: baseline.kind,
        tokens: baseline.tokens,
      },
      surfaceDeltaTokens: measurement.surfaceDeltaTokens,
      totalTokens: measurement.totalTokens,
      surfaceTokens: measurement.surfaceTokens,
      nodeCount: Array.isArray(measurement.nodes) ? measurement.nodes.length : null,
    }
    if (baseline.usage !== undefined) result.baseline.usage = baseline.usage
    return result
  } catch (error) {
    return {
      ok: false,
      source,
      reason: 'reading the token measurement failed',
      error: errorInfo(error),
    }
  }
}

/** Build one self-contained structured observation record. */
function buildRecord(ctx, agent, trigger, turn, settings, cache) {
  const tools = {
    agentVisible: readAgentVisibleTools(ctx, agent, cache, settings.includeToolNames),
    modelRequest: readModelRequestTools(agent, cache, settings.includeToolNames),
    currentStep: {
      available: false,
      source: 'step-local ResolvedToolSet / pending request header',
      reason: 'agent/created and turn/end listeners do not receive the step-local ResolvedToolSet or the pending request header; modelRequest is the latest committed request, not the current/next step set',
    },
  }
  const tokenMeasurement = readTokenMeasurement(ctx, agent)
  const measurementFailure = tokenMeasurement.ok
    ? null
    : {
        reason: tokenMeasurement.reason,
        ...(tokenMeasurement.error || {}),
      }
  const record = {
    schema: OBSERVATION_SCHEMA,
    plugin: name,
    mode: 'observe-only',
    timestamp: new Date().toISOString(),
    agentId: String(agent.id),
    sessionId: agent.session && agent.session.id !== undefined ? String(agent.session.id) : null,
    trigger,
    tools,
    tokenMeasurement,
    measurementFailure,
  }
  if (turn !== undefined && turn !== null) record.turn = turn
  return record
}

/** Log one JSON object; never let logging failure affect the host. */
function emit(ctx, record) {
  let line
  try {
    line = JSON.stringify(record)
  } catch {
    return
  }
  try {
    const logger = ctx.logger
    if (logger && typeof logger.info === 'function') {
      logger.info(line)
      return
    }
  } catch {
    // fall through to console
  }
  try {
    console.log(line)
  } catch {
    // Observation must never throw into the host.
  }
}

/** Resolve the live Agent for a Session, preferring object identity over id. */
function findAgentForSession(ctx, session) {
  if (!session) return undefined
  try {
    // Fast path from DSH's shared identity; verify the object, not just the id.
    if (session.id !== undefined) {
      const byId = ctx.agents.get(String(session.id))
      if (byId && byId.session === session) return byId
    }
    // Fallback if Agent.id and Session.id ever diverge or the registry changes.
    for (const candidate of ctx.agents.list()) {
      if (candidate && candidate.session === session) return candidate
    }
  } catch {
    // fall through
  }
  return undefined
}

/** Resolve a live Agent by its registered id (used by agent/created snapshots). */
function findAgentById(ctx, agentId) {
  try {
    const byId = ctx.agents.get(agentId)
    if (byId) return byId
    for (const candidate of ctx.agents.list()) {
      if (candidate && String(candidate.id) === agentId) return candidate
    }
  } catch {
    // fall through
  }
  return undefined
}

/**
 * Mount the observation-only plugin.
 * @param ctx Cordis context supplied by DSH.
 * @param config Optional settings from cordis.patch.yml.
 */
export function apply(ctx, config = {}) {
  const settings = normalizeConfig(config)
  if (!settings.enabled) return

  let disposed = false
  const cache = new SchemaStatsCache(SCHEMA_CACHE_MAX)
  ctx.effect(() => () => {
    disposed = true
  }, 'token-optimizer.disposal')

  // Defer audits out of synchronous event dispatch; re-read the live Agent in
  // the microtask so a disposed agent is skipped instead of holding a dead ref.
  const schedule = (trigger, agentId, session, turn) => {
    queueMicrotask(() => {
      if (disposed) return
      try {
        const agent = session
          ? findAgentForSession(ctx, session)
          : findAgentById(ctx, agentId)
        if (!agent) return
        emit(ctx, buildRecord(ctx, agent, trigger, turn, settings, cache))
      } catch {
        // Observation must never affect agent creation, turns, or the host.
      }
    })
  }

  ctx.on('agent/created', (payload) => {
    try {
      if (!settings.logOnCreated) return
      const agentId = payload && payload.agent && payload.agent.id
      if (agentId !== undefined) schedule('agent/created', String(agentId))
    } catch {
      // ignore observation failures
    }
  })

  ctx.on('session/event', (session, event) => {
    try {
      if (!settings.logOnTurnEnd) return
      if (!event || event.type !== 'turn/end') return
      if (!session || session.id === undefined) return
      const turn = event.data && typeof event.data.turn === 'number' ? event.data.turn : undefined
      schedule('turn/end', undefined, session, turn)
    } catch {
      // ignore observation failures
    }
  })

  // Also report agents that were already live when this plugin activated.
  if (settings.logOnCreated) {
    try {
      for (const agent of ctx.agents.list()) {
        if (agent && agent.id !== undefined) schedule('existing-agent', String(agent.id))
      }
    } catch {
      // ignore observation failures
    }
  }
}
