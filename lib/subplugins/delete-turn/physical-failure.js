// Public diagnostics for the exact-excision route. Never forward a service
// error string, event type, message id, path, or a full planner blocker object.
const reasonCodes = new Map([
  ['session-busy', 'physical-busy'], ['agent-running', 'physical-busy'],
  ['session-not-quiescent', 'physical-busy'],
  ['session-not-active', 'session-not-active'], ['not-live', 'session-not-active'],
  ['session-changed', 'stale'], ['session-changed-during-excision', 'stale'],
  ['exact-turns-changed', 'stale'],
  ['disabled', 'physical-disabled'], ['no-handle', 'physical-no-handle'],
  ['no-file', 'physical-no-file'], ['history-not-durable', 'physical-not-durable'],
  ['legacy-excision-pending', 'physical-legacy-pending'],
  ['durable-snapshot-mismatch-or-inherited-prefix', 'physical-snapshot-mismatch'],
  ['no-targets', 'physical-refused'], ['unsafe-selection', 'physical-refused'],
  ['excise-failed', 'physical-excise-failed'], ['rebuild-failed', 'physical-rebuild-failed'],
  ['write-unconfirmed', 'physical-write-unconfirmed'],
])

const blockerCodes = new Set([
  'invalid-snapshot', 'invalid-surface', 'unsettled-or-invalid-brackets', 'unsupported-inbox-history',
  'invalid-target', 'ambiguous-message-id', 'not-deletable', 'already-deleted', 'nothing-to-delete',
  'conflicting-target-address', 'carrier-lineage-rewrite-required', 'range-not-clean',
  'replacement-lineage-rewrite-required', 'message-source-lineage-rewrite-required',
  'missing-message-id', 'message-inbox-rewrite-required', 'unproven-turn-boundary',
  'unproven-turn-event', 'unproven-turn-control-event', 'shadowed-event-lineage-rewrite-required',
  'unproven-prefix-context', 'turn-inbox-rewrite-required', 'unsupported-turn-outcome',
  'unproven-step-boundary', 'unproven-settlement-event', 'settlement-source-lineage-rewrite-required',
  'retained-settlement-lineage', 'retained-reference-rewrite-required',
  'compaction-shadow-rewrite-required',
])

const MAX_BLOCKERS = 8
function projectBlockers(input) {
  if (!Array.isArray(input)) return {}
  const blockers = input.slice(0, MAX_BLOCKERS).map((blocker) => {
    const code = blockerCodes.has(blocker?.code) ? blocker.code : 'unknown-blocker'
    const seq = blocker?.seq
    const targetIndex = blocker?.targetIndex
    return {
      code,
      ...(Number.isSafeInteger(seq) && seq >= 0 ? { seq } : {}),
      ...(Number.isSafeInteger(targetIndex) && targetIndex >= 0 ? { targetIndex } : {}),
    }
  })
  return { blockers, ...(input.length > MAX_BLOCKERS ? { moreBlockers: true } : {}) }
}

export function physicalFailure(result) {
  const raw = result?.reason
  let reason = reasonCodes.has(raw) ? raw : 'unknown'
  if (typeof raw === 'string') {
    if (raw.startsWith('excise: ')) reason = 'excise-failed'
    if (raw.startsWith('rebuild: ')) reason = 'rebuild-failed'
    // The suffix route names the missing turn in its reason; to the browser
    // half it is the same fact as a vanished selection.
    if (raw.startsWith('no-such-turn:')) reason = 'exact-turns-changed'
    // Legacy Session Kit combines proven non-writes and failed rollbacks here.
    if (raw.startsWith('write: ')) reason = 'write-unconfirmed'
  }
  if (result?.fileWritten === true) {
    reason = raw === 'cursor-unavailable' ? raw
      : raw === 'verify-failed' || (typeof raw === 'string' && raw.startsWith('verify: ')) ? 'verify-failed'
        : raw === 'swap-failed' || (typeof raw === 'string' && raw.startsWith('swap: ')) ? 'swap-failed'
          : 'reload-incomplete'
    return { code: 'history-written-reopen', details: { reason } }
  }
  return {
    code: reasonCodes.get(reason) ?? 'commit-unknown',
    details: { reason, ...(reason === 'unsafe-selection' ? projectBlockers(result.blockers) : {}) },
  }
}
