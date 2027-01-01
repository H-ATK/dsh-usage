/**
 * Pure fold for the `usageTrack` session projection.
 *
 * The fold owns:
 *  - per-turn provider-reported token buckets and timing;
 *  - per-period (peak / off-peak) buckets so a long turn's calls are priced at
 *    the time of each call rather than the time the turn started;
 *  - compaction summary usage, which is a billed model call recorded in the
 *    Session log but reported on `compaction/summary`, not `assistant/message`.
 *
 * Keeping this module dependency-free lets both the Host bundle and tests
 * replay the fold from a Session's complete durable log.
 */

// Keep the complete durable turn history. The previous 500-turn cut made
// "all time" silently lose old turns; 100k is only a pathological safety cap.
const MAX_TURNS = 100_000
const EMPTY_BUCKETS = Object.freeze({
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  reasoning: 0,
})

// 2026–2027 State Council holiday schedules. Holiday dates are off-peak all day;
// make-up weekend workdays use the normal weekday peak hours.
const CN_HOLIDAYS_2026 = new Set([
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-06-20', '2026-06-21',
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07',
])
const CN_MAKEUP_WORKDAYS_2026 = new Set([
  '2026-01-04', '2026-02-14', '2026-02-28', '2026-05-09', '2026-09-20', '2026-10-10',
])
// 2027 State Council schedule (国办发明电〔2026〕10号):
// 元旦 1/1–1/3; 春节 2/5–2/13; 清明 4/3–4/5; 劳动节 5/1–5/5; 端午 6/9;
// 中秋 9/15; 国庆 10/1–10/7. Make-up workdays: 1/31, 2/14, 5/8, 9/26, 10/9.
const CN_HOLIDAYS_2027 = new Set([
  '2027-01-01', '2027-01-02', '2027-01-03',
  '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09', '2027-02-10', '2027-02-11', '2027-02-12', '2027-02-13',
  '2027-04-03', '2027-04-04', '2027-04-05',
  '2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05',
  '2027-06-09',
  '2027-09-15',
  '2027-10-01', '2027-10-02', '2027-10-03', '2027-10-04', '2027-10-05', '2027-10-06', '2027-10-07',
])
const CN_MAKEUP_WORKDAYS_2027 = new Set([
  '2027-01-31', '2027-02-14', '2027-05-08', '2027-09-26', '2027-10-09',
])

/**
 * DeepSeek's peak windows: Beijing time Monday-Friday, excluding Chinese
 * statutory holidays, 09:00-12:00 and 14:00-18:00. Weekend make-up workdays
 * use the normal weekday windows.
 * @param {number} ms
 * @returns {boolean}
 */
export function isPeak(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value)) return false
  const d = new Date(value + 8 * 60 * 60 * 1000)
  const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
  if (CN_HOLIDAYS_2026.has(key) || CN_HOLIDAYS_2027.has(key)) return false
  const day = d.getUTCDay()
  const weekend = day === 0 || day === 6
  if (weekend && !CN_MAKEUP_WORKDAYS_2026.has(key) && !CN_MAKEUP_WORKDAYS_2027.has(key)) return false
  const hour = d.getUTCHours() + d.getUTCMinutes() / 60
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)
}

/** @param {unknown} value @returns {number} */
function count(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

/** @returns {{input:number, cacheRead:number, cacheWrite:number, output:number, reasoning:number}} */
function emptyBuckets() {
  return { ...EMPTY_BUCKETS }
}

/** @param {unknown} usage */
function bucketsOf(usage) {
  const value = usage !== null && typeof usage === 'object' ? usage : {}
  return {
    input: count(value.inputTokens),
    cacheRead: count(value.cacheReadTokens),
    cacheWrite: count(value.cacheWriteTokens),
    output: count(value.outputTokens),
    reasoning: count(value.reasoningTokens),
  }
}

/** The last usage chunk embedded in an attempt/settled stream. */
function usageFromStream(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const chunk = stream[index]
    if (chunk !== null && typeof chunk === 'object' && chunk.type === 'usage' && chunk.usage !== undefined) {
      return chunk.usage
    }
  }
  return undefined
}

/** @param {any} left @param {any} right */
function sameBuckets(left, right) {
  return left.input === right.input
    && left.cacheRead === right.cacheRead
    && left.cacheWrite === right.cacheWrite
    && left.output === right.output
    && left.reasoning === right.reasoning
}

/** @param {any} target @param {any} source @param {number} sign */
function addBuckets(target, source, sign = 1) {
  return {
    input: target.input + sign * source.input,
    cacheRead: target.cacheRead + sign * source.cacheRead,
    cacheWrite: target.cacheWrite + sign * source.cacheWrite,
    output: target.output + sign * source.output,
    reasoning: target.reasoning + sign * source.reasoning,
  }
}

/** @param {any} turn @param {'peak'|'off'} period */
function periodOf(turn, period) {
  const value = turn[period]
  return value !== null && typeof value === 'object' ? value : emptyBuckets()
}

/** @param {number} turnNumber */
function emptyTurn(turnNumber) {
  return {
    turn: turnNumber,
    startedAt: null,
    endedAt: null,
    status: 'running',
    model: '',
    provider: '',
    ...emptyBuckets(),
    peak: emptyBuckets(),
    off: emptyBuckets(),
  }
}

/**
 * Replace one turn's record, creating it when the log window starts mid-turn.
 * @param {{turns: readonly any[], last: any}} state
 * @param {number} turnNumber
 * @param {(turn: any) => any} update
 */
function withTurn(state, turnNumber, update) {
  const turns = state.turns.map(turn => ({ ...turn }))
  let index = turns.findIndex(turn => turn.turn === turnNumber)
  if (index === -1) {
    turns.push(emptyTurn(turnNumber))
    index = turns.length - 1
  }
  turns[index] = update(turns[index])
  return {
    ...state,
    turns: turns.length > MAX_TURNS ? turns.slice(-MAX_TURNS) : turns,
  }
}

/**
 * Find the turn a compaction belongs to when the log window did not include
 * its `compaction/start` record. A compaction normally runs inside an active
 * turn; fall back to the latest preceding turn for a manual compaction.
 * @param {any} state
 * @param {number} at
 * @returns {number | undefined}
 */
function activeTurnNumber(state, at) {
  let active
  let latest
  for (const turn of state.turns) {
    if (turn === null || typeof turn !== 'object') continue
    if (!Number.isFinite(turn.startedAt) || turn.startedAt > at) continue
    if (turn.endedAt === null || turn.endedAt === undefined || turn.endedAt > at) {
      if (active === undefined || turn.startedAt >= active.startedAt) active = turn
    }
    if (latest === undefined || turn.startedAt >= latest.startedAt) latest = turn
  }
  return active !== undefined ? active.turn : latest !== undefined ? latest.turn : undefined
}

/** Per-turn fold over the complete durable log. */
export const usageTrackProjection = {
  key: 'usageTrack',
  stateVersion: 2,
  stateSchema: {
    /** The state is plugin-owned JSON; a malformed cached row starts empty. */
    parse(value) {
      if (value !== null
        && typeof value === 'object'
        && Array.isArray(value.turns)
        && (value.last === null || typeof value.last === 'object')) {
        return {
          ...value,
          step: value.step !== undefined && value.step !== null && typeof value.step === 'object' ? value.step : null,
          compaction: value.compaction !== undefined && value.compaction !== null && typeof value.compaction === 'object' ? value.compaction : null,
        }
      }
      return { turns: [], last: null, step: null, compaction: null }
    },
  },
  init: () => ({ turns: [], last: null, step: null, compaction: null }),
  /**
   * @param {{turns: readonly any[], last: any, step: any, compaction: any}} state
   * @param {any} event
   */
  apply: (state, event) => {
    switch (event.type) {
      case 'turn/start': {
        const turnNumber = Number(event.data.turn)
        if (!Number.isSafeInteger(turnNumber) || turnNumber < 0) return state
        const existing = state.turns.find(turn => turn.turn === turnNumber)
        if (existing !== undefined && existing.startedAt !== null) return state
        return withTurn(state, turnNumber, turn => ({
          ...turn,
          startedAt: turn.startedAt === null ? event.time : turn.startedAt,
          status: 'running',
        }))
      }
      case 'step/start': {
        const turnNumber = Number(event.data.turn)
        const stepNumber = Number(event.data.step)
        if (!Number.isSafeInteger(turnNumber) || turnNumber < 0
          || !Number.isSafeInteger(stepNumber) || stepNumber < 0) return state
        return { ...state, step: { turn: turnNumber, step: stepNumber, at: event.time } }
      }
      case 'llm/retry-started': {
        const turnNumber = Number(event.data.turn)
        const stepNumber = Number(event.data.step)
        let next = state
        if (state.last !== null && state.last.turn === turnNumber && state.last.step === stepNumber) {
          next = { ...next, last: null }
        }
        // A retry is a new model call; use its start time for the period.
        if (state.step !== null && state.step.turn === turnNumber && state.step.step === stepNumber) {
          next = { ...next, step: { ...state.step, at: event.time } }
        }
        return next
      }
      case 'assistant/message':
      case 'assistant/attempt': {
        const turnNumber = Number(event.data.turn)
        const stepNumber = Number(event.data.step)
        if (!Number.isSafeInteger(turnNumber) || turnNumber < 0) return state
        const sample = event.type === 'assistant/message'
          ? (event.data.usage ?? usageFromStream(event.data.stream))
          : usageFromStream(event.data.stream)
        const source = event.type === 'assistant/message' && event.data.message !== undefined
          ? event.data.message.source
          : undefined
        if (sample === undefined && source === undefined) return state
        const next = sample === undefined ? undefined : bucketsOf(sample)
        const last = state.last
        const previous = next !== undefined
          && last !== null
          && last.turn === turnNumber
          && last.step === stepNumber
          ? last
          : null
        if (next !== undefined && previous !== null && sameBuckets(previous, next)) return state
        const at = state.step !== null
          && state.step.turn === turnNumber
          && state.step.step === stepNumber
          ? state.step.at
          : event.time
        const period = isPeak(at) ? 'peak' : 'off'
        const updated = withTurn(state, turnNumber, turn => {
          const record = { ...turn }
          if (source !== undefined) {
            if (typeof source.provider === 'string' && source.provider !== '') record.provider = source.provider
            if (typeof source.model === 'string' && source.model !== '') record.model = source.model
          }
          if (next === undefined) return record
          if (previous !== null) {
            record.input -= previous.input
            record.cacheRead -= previous.cacheRead
            record.cacheWrite -= previous.cacheWrite
            record.output -= previous.output
            record.reasoning -= previous.reasoning
            const previousPeriod = previous.period === 'peak' ? 'peak' : 'off'
            record[previousPeriod] = addBuckets(periodOf(record, previousPeriod), previous, -1)
          }
          record.input += next.input
          record.cacheRead += next.cacheRead
          record.cacheWrite += next.cacheWrite
          record.output += next.output
          record.reasoning += next.reasoning
          record[period] = addBuckets(periodOf(record, period), next, 1)
          return record
        })
        return {
          ...updated,
          last: next === undefined ? state.last : {
            turn: turnNumber,
            step: stepNumber,
            at,
            period,
            ...next,
          },
        }
      }
      case 'compaction/start': {
        const id = event.data.compactionId
        const turnNumber = Number(event.data.turn)
        if (typeof id !== 'string' || id === '' || !Number.isSafeInteger(turnNumber) || turnNumber < 0) return state
        return { ...state, compaction: { id, turn: turnNumber, at: event.time } }
      }
      case 'compaction/summary': {
        const sample = event.data.usage
        if (sample === undefined) return state
        const next = bucketsOf(sample)
        const id = event.data.compactionId
        const active = state.compaction !== null && state.compaction.id === id ? state.compaction : null
        let turnNumber = active !== null
          ? active.turn
          : activeTurnNumber(state, event.time)
        if (turnNumber !== undefined && turnNumber !== null
          && !state.turns.some(turn => turn.turn === turnNumber)) {
          // The log window began mid-compaction: prefer a real turn if present.
          turnNumber = activeTurnNumber(state, event.time)
        }
        if (turnNumber === undefined) return state
        const at = active !== null ? active.at : event.time
        const period = isPeak(at) ? 'peak' : 'off'
        return withTurn(state, turnNumber, turn => {
          const record = { ...turn }
          if (record.model === '' && typeof event.data.model === 'string' && event.data.model !== '') record.model = event.data.model
          if (record.provider === '' && typeof event.data.provider === 'string' && event.data.provider !== '') record.provider = event.data.provider
          record.input += next.input
          record.cacheRead += next.cacheRead
          record.cacheWrite += next.cacheWrite
          record.output += next.output
          record.reasoning += next.reasoning
          record[period] = addBuckets(periodOf(record, period), next, 1)
          return record
        })
      }
      case 'compaction/end': {
        const id = event.data.compactionId
        return state.compaction !== null && state.compaction.id === id
          ? { ...state, compaction: null }
          : state
      }
      case 'turn/end': {
        const turnNumber = Number(event.data.turn)
        if (!Number.isSafeInteger(turnNumber) || turnNumber < 0) return state
        const reason = event.data.reason
        const kind = reason !== null && typeof reason === 'object' && typeof reason.kind === 'string'
          ? reason.kind
          : 'completed'
        const updated = withTurn(state, turnNumber, turn => ({
          ...turn,
          endedAt: event.time,
          status: kind,
        }))
        return {
          ...updated,
          last: state.last !== null && state.last.turn === turnNumber ? null : state.last,
          step: state.step !== null && state.step.turn === turnNumber ? null : state.step,
          compaction: state.compaction !== null && state.compaction.turn === turnNumber
            ? null
            : state.compaction,
        }
      }
      default:
        return state
    }
  },
  wire: {
    viewSchema: {
      parse(value) {
        return Array.isArray(value) ? value : []
      },
    },
    view: state => state.turns,
    summary: true,
  },
}
