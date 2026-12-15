// Pure preflight for exact event excision. No writes, tombstones, or payload
// redaction. An ok plan only establishes selection against one snapshot; a
// host writer must still lock/recheck it, renumber, remap references, restore
// through the installed format and account for live/remote copies before commit.
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { foldSurface, isOwnPlaceholder, isSilentPluginCarrier, messageIdOf, PlanError, planRange } from './logic.js'

const MODES = new Set(['message', 'step', 'reply', 'turn'])
const SURFACE = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])
const RESIDUE = new Set(['assistant/attempt', 'llm/retry', 'llm/retry-started', 'tool/call'])
const TURN_LOCAL = new Set(['turn/start', 'turn/end', 'step/start', 'step/end', 'user/message', 'assistant/message', 'tool/result', ...RESIDUE])
const PREFIX_CONTEXT = new Set(['agent-instructions', 'session-reference', 'skill-invocation'])
const INBOX = 'agent/inbox/spliced'
// These remain unchanged during partial-turn excision. Other event kinds in a
// selected scope may contain request snapshots, projected replies or tool data.
const RETAIN_IN_SETTLEMENT = new Set(['turn/start', 'turn/end', 'step/start', 'step/end', 'request/header', 'system/message', 'developer/message'])
const RETRIES = new Set(['llm/retry', 'llm/retry-started'])
const isJobEvent = (e) => e.type.startsWith('job/')
// A job can end because the user stopped it. The lifecycle is still closed and
// fully enclosed by its call/result, so it leaves with the same settlement.
const TERMINAL_JOB_STATUS = new Set(['completed', 'failed', 'killed', 'canceled', 'cancelled'])
const TERMINAL_JOB_CAUSE = new Set(['producer', 'kill', 'cancel', 'user'])

// A foreground job can be erased with its direct call only when the complete
// lifecycle is enclosed by that one selected call and its selected result.
function selectSettlementJobs(events, scope, inside, toolIds, block) {
  const groups = new Map()
  const callRows = new Map()
  const resultRows = new Map()
  const collect = (map, id, row) => {
    if (typeof id !== 'string' || !id) return
    if (!map.has(id)) map.set(id, [])
    map.get(id).push(row)
  }
  for (const e of events) {
    if (e.type === 'tool/call') collect(callRows, e.data?.callId, e)
    if (e.type === 'tool/result') collect(resultRows, e.data?.message?.toolCallId, e)
    if (!isJobEvent(e)) continue
    const id = e.data?.jobId
    if (typeof id !== 'string' || !id) {
      if (inside(e.seq) || [e.data?.toolCall?.callId, e.data?.toolCall?.rootCallId].some(id => toolIds.has(id))) {
        block('unproven-settlement-event', { seq: e.seq, type: e.type })
      }
      continue
    }
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(e)
  }
  const removedIds = new Set()
  for (const [id, rows] of groups) {
    if (!rows.some(e => inside(e.seq) || [e.data?.toolCall?.callId, e.data?.toolCall?.rootCallId].some(id => toolIds.has(id)))) continue
    const [opened, ended] = rows
    const d = opened.data
    const t = ended?.data
    const callId = d.toolCall?.callId
    const calls = callRows.get(callId) ?? []
    const results = resultRows.get(callId) ?? []
    // A job whose tool call/result is not in this log at all (voided by an older
    // excision) is metadata; keep it instead of blocking the whole selection.
    if (calls.length === 0 && results.length === 0) continue
    const [call] = calls
    const [result] = results
    if (!/^[\w-]+$/.test(id) || rows.length !== 2 || opened.type !== 'job/registered' || ended.type !== 'job/settled' ||
        typeof callId !== 'string' || !callId || d.toolCall.rootCallId !== callId ||
        !isDeepStrictEqual(d.toolCall, t.toolCall) || Object.keys(d.toolCall).length !== 2 ||
        typeof d.owner !== 'string' || !d.owner || d.owner !== t.owner || d.kind !== t.kind || d.label !== t.label ||
        !isSeq(d.startedAt) || d.startedAt !== t.startedAt || !isSeq(t.finishedAt) || t.finishedAt < d.startedAt ||
        !TERMINAL_JOB_STATUS.has(t.status) || !TERMINAL_JOB_CAUSE.has(t.cause) || t.producerReported !== true ||
        calls.length !== 1 || results.length !== 1 || !scope.has(call.seq) || !scope.has(result.seq) ||
        call.data.turn !== result.data?.turn || call.data.step !== result.data?.step ||
        !(call.seq < opened.seq && opened.seq < ended.seq && call.seq < result.seq) || rows.some(e => !inside(e.seq) ||
          e.surfaceOp !== undefined || e.sourceEventSeqs !== undefined || e.data.sourceEventSeqs !== undefined || e.data.sourceEventSeq !== undefined)) {
      for (const e of rows) block('unproven-settlement-event', { seq: e.seq, type: e.type })
      continue
    }
    for (const e of rows) scope.add(e.seq)
    removedIds.add(id)
  }
  if (removedIds.size) for (const e of events) {
    if (scope.has(e.seq)) continue
    const data = JSON.stringify(e.data)
    if (data && [...removedIds].some(id => data.includes(id))) block('retained-settlement-lineage', { seq: e.seq, type: e.type })
  }
}

const isSeq = (n) => Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0)
const sorted = (set) => [...set].sort((a, b) => a - b)
const inSpan = (seq, span) => seq >= span.start && seq <= span.end
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i])

// Session metadata that can sit inside a turn without belonging to any
// settlement. It is retained, never selected; a title naming a deleted message
// is still refused later by referencesSelection.
// Turn-scoped injected context rows (memory recall snapshots). They render as
// the "上下文注入" bar of the turn and carry no cross-turn references, so a
// reply/step/turn excision takes them with the selected scope instead of
// leaving an orphaned bar. Human prompts are never in this set.
const INJECT_SOURCE_KINDS = new Set(['dsh-session-kit-memory-context', 'dsh-session-kit-memory-eject', 'plugin:dsh-session-kit-memory-context', 'plugin:dsh-session-kit-memory-eject', 'knowledge-memory-context', 'knowledge-memory-eject', 'plugin:knowledge-memory-context', 'plugin:knowledge-memory-eject', 'tool-jobs', 'plugin:tool-jobs'])
const isInjectRow = (e) => e.type === 'user/message' && INJECT_SOURCE_KINDS.has(e.data?.source?.kind)
// The host's bookkeeping that a turn presented its deliverables. It coordinates
// with the turn's own tool result and references nothing kept, so it leaves
// with the settlement; the presented files themselves are never touched.
const isDeliverablesRow = (e) => e.type === 'deliverables/presented' && isSeq(e.data?.turn)
  && typeof e.data?.callId === 'string' && Array.isArray(e.data?.files)

const METADATA_KEYS = {
  'request/context': new Set(['provider', 'model', 'contextWindow', 'systemPromptUpdate']),
  'session/title': new Set(['title', 'messageSeqs', 'source']),
  'session/title-llm-request': new Set(['titleProvider', 'messageSeqs', 'route', 'system', 'messages', 'maxTokens', 'reasoningEffort']),
  'workspace/changes': new Set(['turn']),
}
function isRetainedSessionMetadata(e) {
  const allowed = METADATA_KEYS[e.type]
  if (allowed === undefined || !e.data || typeof e.data !== 'object' || Array.isArray(e.data)) return false
  if (!Object.keys(e.data).every((key) => allowed.has(key))) return false
  if (e.surfaceOp !== undefined || e.sourceEventSeqs !== undefined) return false
  if (e.type === 'request/context') return true
  if (e.type === 'workspace/changes') return isSeq(e.data.turn)
  return typeof e.data.system === 'string' || typeof e.data.title === 'string'
    ? Array.isArray(e.data.messageSeqs) && e.data.messageSeqs.every(isSeq)
    : false
}

/** Structurally index closed turn and step brackets; never infer a partial span. */
function indexBrackets(events) {
  const turns = new Map()
  const steps = new Map()
  let turn = null
  let step = null
  let compacting = false
  let precedingEnd = -1
  for (const e of events) {
    const d = e.data ?? {}
    switch (e.type) {
      case 'turn/start':
        if (!isSeq(d.turn) || turn !== null || turns.has(d.turn)) return null
        turn = { turn: d.turn, start: e.seq, precedingEnd }
        turns.set(d.turn, turn)
        break
      case 'turn/end':
        if (turn === null || d.turn !== turn.turn || step !== null) return null
        turn.end = precedingEnd = e.seq
        turn = null
        break
      case 'step/start': {
        const key = `${d.turn}:${d.step}`
        if (turn === null || d.turn !== turn.turn || !isSeq(d.step) || step !== null || steps.has(key)) return null
        step = { step: d.step, start: e.seq }
        steps.set(key, step)
        break
      }
      case 'step/end':
        if (turn === null || step === null || d.turn !== turn.turn || d.step !== step.step) return null
        step.end = e.seq
        step = null
        break
      case 'compaction/start':
        if (compacting) return null
        compacting = true
        break
      case 'compaction/end':
        if (!compacting) return null
        compacting = false
        break
    }
  }
  return turn === null && step === null && !compacting ? { turns, steps } : null
}

/** Pair inbox items by target and splice position, not by a global FIFO. */
function indexInbox(events) {
  const queues = new Map()
  const splices = []
  const byId = new Set()
  for (const e of events) {
    if (e.type !== INBOX) continue
    const { target, start, removedCount = 0, inserted = [] } = e.data ?? {}
    if (typeof target !== 'string' || !target || !isSeq(start) || !isSeq(removedCount) || !Array.isArray(inserted)) return null
    let queue = queues.get(target)
    if (!queue) queues.set(target, queue = [])
    if (start > queue.length || removedCount > queue.length - start) return null
    const splice = {
      seq: e.seq, target, start, outcome: e.data?.outcome, inserted: [],
      insertedMessages: inserted, removed: queue.slice(start, start + removedCount),
      pendingBefore: [...queues.values()].reduce((sum, pending) => sum + pending.length, 0),
    }
    for (const value of inserted) {
      const id = value?.id
      if (typeof id !== 'string' || !id) return null
      byId.add(id)
      splice.inserted.push(id)
    }
    queues.set(target, [...queue.slice(0, start), ...splice.inserted, ...queue.slice(start + removedCount)])
    splices.push(splice)
  }
  return { splices, byId }
}

// Whole-turn excision removes durable queue payloads, not just admitted copies.
// Limit the initial support to one isolated, detached native next-turn batch.
function isolatedTurnInbox(events, inbox, span, promptRows, turnUserIds, firstStepSeq) {
  const touched = inbox.splices.filter((s) => inSpan(s.seq, span) ||
    s.inserted.some((id) => turnUserIds.has(id)) || s.removed.some((id) => turnUserIds.has(id)))
  if (touched.length === 0) return { seqs: [] }
  const [insert, consume] = touched
  const reject = () => ({ blockers: touched.map(({ seq }) => seq) })
  if (touched.length !== 2 || promptRows.length !== 1 ||
    insert.target !== 'next-turn' || consume.target !== 'next-turn' ||
    insert.start !== 0 || consume.start !== 0 || insert.pendingBefore !== 0 ||
    consume.pendingBefore !== insert.inserted.length ||
    insert.outcome !== undefined || consume.outcome !== undefined ||
    insert.seq <= span.precedingEnd || insert.seq >= span.start ||
    consume.seq <= span.start || consume.seq >= firstStepSeq ||
    insert.removed.length || consume.inserted.length ||
    !same(insert.inserted, consume.removed) ||
    !same(insert.inserted, promptRows.map(messageIdOf))) return reject()
  // Reject mutations on *either* inbox queue while this batch was pending.
  // This invariant also satisfies the current exact writer's FIFO precheck.
  if (inbox.splices.some(({ seq }) => seq > insert.seq && seq < consume.seq)) return reject()
  // One ID is not by itself proof of identical payload. Native admission
  // appends the message object; permit only bracket coordinates as extras.
  for (const [i, row] of promptRows.entries()) {
    if (row.seq <= consume.seq) return reject()
    const { turn, step, ...message } = row.data
    if (!isDeepStrictEqual(insert.insertedMessages[i], message)) return reject()
  }
  if ([events[insert.seq], events[consume.seq]].some((e) =>
    Object.keys(e.data).some((key) => !['target', 'start', 'removedCount', 'inserted'].includes(key)))) return reject()
  return { seqs: [insert.seq, consume.seq] }
}

function intersects(seqOrRange, selection) {
  if (isSeq(seqOrRange)) return selection.has(seqOrRange)
  if (Array.isArray(seqOrRange) && seqOrRange.length === 2 && seqOrRange.every(isSeq)) {
    return [...selection].some((seq) => seq >= seqOrRange[0] && seq <= seqOrRange[1])
  }
  return false
}

// A compaction rewrites the surface window it summarizes: the rows behind that
// window stay in the log but leave the model context, and the summary body
// restates their content. Removing a turn that lives inside such a window would
// have to re-map one carrier window around a hole AND rewrite a summary that
// already quotes the removed content - the content would still be in context.
// Both the planner and the excision engine refuse it; naming the real cause is
// what lets the caller offer the right action (delete from here to the end).
const COMPACTION_CARRIER_KINDS = new Set(['compact-checkpoint', 'compaction-checkpoint'])

function compactionCarrierFor(events, span) {
  if (!span) return null
  for (const e of events) {
    const op = e.surfaceOp
    if (!op || typeof op !== 'object') continue
    if (e.type !== 'user/message' || !COMPACTION_CARRIER_KINDS.has(e.data?.source?.kind)) continue
    if (!isSeq(op.startSeq) || !isSeq(op.endSeq) || op.endSeq < span.start || op.startSeq > span.end) continue
    return e
  }
  return null
}

function referencesSelection(e, selection) {
  const d = e.data ?? {}
  // Memory eject rows only restate which recalled snapshot they replace; that
  // link dies with the snapshot itself and names no kept content.
  if (isInjectRow(e)) return false
  for (const list of [e.sourceEventSeqs, d.sourceEventSeqs, d.messageSeqs, d.shadowedSeqs]) {
    if (Array.isArray(list) && list.some((item) => intersects(item, selection))) return true
  }
  if ([e.surfaceOp?.startSeq, e.surfaceOp?.endSeq, d.sourceEventSeq, d.headerSeq].some((seq) => selection.has(seq))) return true
  return intersects([d.shadowedRange?.start, d.shadowedRange?.end], selection)
}

/**
 * Accept a single { mode, seq?, messageId?, turn? } or { targets: [...] }.
 * `candidateSeqs` are diagnostic even on refusal. `removeSeqs` is the exact
 * union only on success; a failed batch always returns an empty `removeSeqs`.
 * `plans` preserves each target's original surface plan and diagnostic scope.
 * Progress-only `lastSeq` is not a concurrency guard; use `snapshotHash` and
 * the authoritative durable revision under the writer lock, never stale seqs.
 */
export function planDurableSelection(events, surfaceNodes, request) {
  const blockers = []
  const plans = []
  const selected = new Set()
  const block = (code, details = {}) => blockers.push({ code, ...details })
  let lastSeq = -1
  let snapshotHash = null
  const finish = () => {
    const candidateSeqs = sorted(selected)
    return { ok: blockers.length === 0, lastSeq, snapshotHash, plans, candidateSeqs, removeSeqs: blockers.length ? [] : candidateSeqs, blockers }
  }

  if (!Array.isArray(events) || !Array.isArray(surfaceNodes)) {
    block('invalid-snapshot')
    return finish()
  }
  for (let seq = 0; seq < events.length; seq++) {
    const e = events[seq]
    if (!e || !isSeq(e.seq) || e.seq !== seq || typeof e.type !== 'string' ||
      (SURFACE.has(e.type) && (!e.data || typeof e.data !== 'object' || Array.isArray(e.data)))) {
      block('invalid-snapshot', { seq })
      return finish()
    }
  }
  lastSeq = events.length - 1
  const folded = foldSurface(events)
  const landed = new Set(folded.replacements.map((r) => r.seq))
  const invalidSurfaceOp = events.find((e) => e.surfaceOp !== undefined && (
    !SURFACE.has(e.type) || (e.surfaceOp !== 'append' && !landed.has(e.seq))
  ))
  if (invalidSurfaceOp || !same(folded.nodes, surfaceNodes) ||
    (surfaceNodes.length > 0 && events[surfaceNodes[0]]?.type !== 'system/message')) {
    block('invalid-surface', { seq: invalidSurfaceOp?.seq })
    return finish()
  }
  try {
    snapshotHash = createHash('sha256').update(JSON.stringify([events, surfaceNodes])).digest('hex')
  } catch {
    block('invalid-snapshot')
    return finish()
  }

  const index = indexBrackets(events)
  if (!index) {
    block('unsettled-or-invalid-brackets')
    return finish()
  }
  const inbox = indexInbox(events)
  if (!inbox) {
    block('unsupported-inbox-history')
    return finish()
  }

  const targets = request && Object.hasOwn(request, 'targets') ? request.targets : [request]
  if (!Array.isArray(targets) || targets.length === 0) {
    block('invalid-target')
    return finish()
  }
  const live = new Set(surfaceNodes)
  const occurrences = new Map()
  for (const e of events) {
    const id = messageIdOf(e)
    if (id) occurrences.set(id, (occurrences.get(id) ?? 0) + 1)
  }
  for (const [targetIndex, target] of targets.entries()) {
    const at = (code, details) => block(code, { targetIndex, ...details })
    if (!target || typeof target !== 'object' || !MODES.has(target.mode) ||
      (target.seq !== undefined && !isSeq(target.seq)) ||
      (target.turn !== undefined && !isSeq(target.turn)) ||
      (target.messageId !== undefined && (typeof target.messageId !== 'string' || target.messageId === ''))) {
      at('invalid-target')
      continue
    }
    if (target.messageId !== undefined && occurrences.get(target.messageId) > 1) {
      at('ambiguous-message-id')
      continue
    }
    // A memory bar can be addressed through the row it currently shows (the
    // ejection carrier) even after the original injection row was shadowed.
    let request = target
    if (target.mode === 'message' && isSeq(target.seq) && !live.has(target.seq)) {
      const carrier = events.find((e) => live.has(e.seq) && isInjectRow(e) && e.surfaceOp && typeof e.surfaceOp === 'object' &&
        e.surfaceOp.startSeq <= target.seq && target.seq <= e.surfaceOp.endSeq)
      if (carrier) request = { ...target, seq: carrier.seq, messageId: undefined }
    }
    let plan
    try {
      plan = planRange(events, surfaceNodes, request)
    } catch (error) {
      if (!(error instanceof PlanError)) throw error
      at(error.code)
      continue
    }
    const address = events[plan.targetSeq]
    if ((target.messageId !== undefined && messageIdOf(address) !== target.messageId) ||
      (target.turn !== undefined && (target.mode === 'message'
        ? !index.turns.has(target.turn) || !inSpan(address.seq, index.turns.get(target.turn))
        : plan.turn !== target.turn))) {
      at('conflicting-target-address')
      continue
    }
    const span = index.turns.get(plan.turn)
    /* Deleting a turn a compaction has already summarized cannot erase it:
       the summary body restates that content and its carrier window owns the
       rows. Say so instead of reporting the settlement symptoms the shadow
       produces (unproven-settlement-event / carrier-lineage / excise throw). */
    const compactionCarrier = plan.mode === 'turn' || plan.mode === 'reply' || plan.mode === 'step'
      ? compactionCarrierFor(events, span) : null
    /* 被 compaction 摘要覆盖过的轮次照样能删（用户明确要求：删的是磁盘记录，
       摘要留着不删无所谓）。这类轮次的行已经不在 surface 上——摘要载体替代了
       它们——所以下面凡是「必须在 surface 上」的检查都放宽；切除引擎会在重编号
       后按新的 surface 重算摘要与载体的引用，正文保留不动。 */
    const compacted = compactionCarrier !== null
    if (false) {
      at('compaction-shadow-rewrite-required', { seq: compactionCarrier.seq })
      continue
    }
    const scope = new Set()
    const residues = new Set()
    const surface = new Set()
    const selectedNodes = new Set(plan.shadowed)
    const foreign = new Set(plan.foreign)
    for (const seq of plan.shadowed) {
      const e = events[seq]
      if (isOwnPlaceholder(e) || isSilentPluginCarrier(e)) {
        at('carrier-lineage-rewrite-required', { seq })
      } else if (foreign.has(seq) || e.type === 'system/message' || e.type === 'developer/message') {
        at('range-not-clean', { seq })
      } else {
        surface.add(seq)
        scope.add(seq)
        if (e.surfaceOp !== 'append' && !isInjectRow(e)) at('replacement-lineage-rewrite-required', { seq })
      }
    }

    if (plan.mode === 'message' && isInjectRow(address)) {
      // Injections are addressed by seq; their ids repeat and carry no target identity.
    } else if (plan.mode === 'message') {
      const id = messageIdOf(address)
      if (address.sourceEventSeqs?.length || address.data?.sourceEventSeqs?.length || isSeq(address.data?.sourceEventSeq)) {
        at('message-source-lineage-rewrite-required', { seq: address.seq })
      }
      if (!id) at('missing-message-id', { seq: address.seq })
      else if (occurrences.get(id) !== 1) at('ambiguous-message-id', { seq: address.seq })
      else if (inbox.byId.has(id)) {
        const owner = [...index.turns.values()].find((candidate) => inSpan(address.seq, candidate));
        const firstStep = owner && events.slice(owner.start + 1, owner.end).find((e) => e.type === 'step/start');
        const pair = firstStep && address.type === 'user/message' && address.data.source?.kind === 'user'
          ? isolatedTurnInbox(events, inbox, owner, [address], new Set([id]), firstStep.seq)
          : undefined;
        if (pair?.seqs?.length === 2) for (const seq of pair.seqs) scope.add(seq);
        else at('message-inbox-rewrite-required', { seq: address.seq });
      }
    } else if (!span || !inSpan(address.seq, span)) {
      at('unproven-turn-boundary', { seq: address.seq })
    } else if (plan.mode === 'turn') {
      const ids = new Set()
      const promptRows = []
      const turnRows = events.slice(span.start, span.end + 1)
      const firstStepSeq = turnRows.find((e) => e.type === 'step/start')?.seq ?? -1
      const priorRows = events.slice(0, span.start)
      const previousHeader = priorRows.findLast((e) => e.type === 'request/header')?.data?.header
      const previousContext = priorRows.findLast((e) => e.type === 'request/context')?.data
      for (const e of turnRows) {
        if (e.type === INBOX) continue
        if (e.type === 'system/message' || e.type === 'developer/message') {
          at('unproven-turn-event', { seq: e.seq, type: e.type })
          continue
        }
        if (e.type === 'request/context') {
          if (previousContext && isDeepStrictEqual(previousContext, e.data) &&
            Object.keys(e.data).every((key) => ['provider', 'model', 'contextWindow', 'systemPromptUpdate'].includes(key))) scope.add(e.seq)
          else at('unproven-turn-control-event', { seq: e.seq, type: e.type })
          continue
        }
        if (e.type === 'request/header') {
          // Drop redundant series/resume copies only. A changed header is
          // persistent baseline state even when no later row refers by seq.
          const d = e.data ?? {}
          if (previousHeader && (d.reason === 'series' || d.reason === 'resume') &&
            (d.turn === undefined || d.turn === plan.turn) && isDeepStrictEqual(previousHeader, d.header) &&
            Object.keys(d).every((key) => ['header', 'reason', 'startsSeries', 'turn', 'step'].includes(key))) scope.add(e.seq)
          else at('unproven-turn-control-event', { seq: e.seq, type: e.type })
          continue
        }
        const declared = e.data?.turn
        if (!TURN_LOCAL.has(e.type) || (declared !== undefined && declared !== plan.turn)) {
          at('unproven-turn-event', { seq: e.seq, type: e.type })
          continue
        }
        if (SURFACE.has(e.type) && !selectedNodes.has(e.seq) && !compacted) {
          at(live.has(e.seq) ? 'range-not-clean' : 'shadowed-event-lineage-rewrite-required', { seq: e.seq })
          continue
        }
        // 压缩轮的行不在 surface 上（摘要替代了它们），但它们本来就在磁盘上，照样删。
        if (SURFACE.has(e.type) && compacted && !surface.has(e.seq)) { scope.add(e.seq); continue }
        if (SURFACE.has(e.type) && !surface.has(e.seq)) continue
        if (RESIDUE.has(e.type)) residues.add(e.seq)
        scope.add(e.seq)
        if (e.type === 'user/message') {
          const id = messageIdOf(e)
          if (isInjectRow(e)) { scope.add(e.seq); continue }
          if (!id || occurrences.get(id) !== 1) at('ambiguous-message-id', { seq: e.seq })
          else ids.add(id)
          if (e.data?.source?.kind === 'user') promptRows.push(e)
        }
      }
      for (const seq of surface) if (!inSpan(seq, span)) at('unproven-turn-event', { seq, type: events[seq].type })
      for (const e of events.slice(span.precedingEnd + 1, span.start)) {
        // Memory recall injections prefixing this turn leave with the whole
        // turn (user request); other injected context still refuses.
        if (isInjectRow(e)) { scope.add(e.seq); continue }
        if (e.type === 'user/message' && PREFIX_CONTEXT.has(e.data?.source?.kind)) {
          at('unproven-prefix-context', { seq: e.seq })
        }
      }
      const chain = isolatedTurnInbox(events, inbox, span, promptRows, ids, firstStepSeq)
      if (chain.blockers) for (const seq of chain.blockers) at('turn-inbox-rewrite-required', { seq })
      else for (const seq of chain.seqs) scope.add(seq)
    } else {
      // The installed v4 reader accepts empty steps when their original
      // brackets are kept. Scope by exact coordinates, not by window width.
      const step = plan.mode === 'step' ? index.steps.get(`${plan.turn}:${plan.step}`) : null
      const turnRows = events.slice(span.start, span.end + 1)
      const closeReason = events[span.end].data?.reason
      /* 宿主自己会写出的结局码都接受：删一步/删一轮跟「这一轮怎么结束的」无关。
         未知码仍 fail-closed。 */
      const TERMINAL = new Set(['completed', 'error', 'aborted', 'interrupted', 'canceled', 'cancelled', 'max-tokens', 'forked'])
      if (!TERMINAL.has(closeReason?.kind)) {
        at('unsupported-turn-outcome', { seq: span.end })
      }
      if (plan.mode === 'step' && (!step || !inSpan(address.seq, step))) {
        at('unproven-step-boundary', { seq: address.seq })
      } else {
        const lastHuman = !step ? turnRows.findLast((e) => e.type === 'user/message' && e.data?.source?.kind === 'user') : undefined
        const start = step?.start ?? ((lastHuman?.seq ?? span.start) + 1)
        // A reply deletion also takes the memory recall injections prefixed to
        // this turn's prompt (user request): the bar must not outlive the reply.
        if (!step) for (const e of events.slice(span.precedingEnd + 1, start)) {
          if (isInjectRow(e)) scope.add(e.seq)
        }
        // The turn's own opening bracket leaves with the reply; otherwise the
        // remaining turn keeps its "finished" row on disk.
        if (!step && events[span.start]?.type === 'turn/start') scope.add(span.start)
        // Everything the turn owned leaves with its bracket; only the human
        // prompt stays. Headers and snapshots sometimes carry no turn field, so
        // the bracket range, not data.turn, is the ownership source.
        if (!step) for (let s = span.start; s <= span.end; s += 1) {
          const owned = events[s]
          if (!owned) continue
          if (owned.type === 'user/message' && owned.data?.source?.kind === 'user') continue
          if (owned.type === 'system/message' || owned.type === 'developer/message') continue
          scope.add(s)
        }
        /* A system/developer message lives inside a step bracket and the host
           refuses a log where it has none (`requireStep@system/message`). When
           the reply deletion takes the step brackets (the prompt stays, every
           step goes), these injections have to leave with their bracket - they
           are re-issued on the next request anyway. The exception is the
           session's protected head: removing the very first surface event is
           refused by the same gate. */
        if (!step) {
          for (let s = span.start; s <= span.end; s += 1) {
            const owned = events[s]
            if (!owned || (owned.type !== 'system/message' && owned.type !== 'developer/message')) continue
            if (!isSeq(owned.data?.step)) continue
            const bracket = index.steps.get(`${owned.data?.turn}:${owned.data.step}`)
            if (!bracket || !scope.has(bracket.start)) continue
            if (s === folded.nodes[0]) continue
            scope.add(s)
          }
        }
        if (!step) {
          // Inbox inserts live before the turn; a consumed insert whose consume
          // left with the turn must leave too, or the queue gate aborts.
          const pendingInserts = []
          for (const e of events) {
            if (e.type !== INBOX) continue
            const d = e.data ?? {}
            const inserts = Array.isArray(d.inserted) ? d.inserted.length : 0
            for (let k = 0; k < inserts; k += 1) pendingInserts.push(e.seq)
            const consumed = Number.isSafeInteger(d.removedCount) ? d.removedCount : 0
            for (let k = 0; k < consumed && pendingInserts.length > 0; k += 1) {
              const insertSeq = pendingInserts.shift()
              if (scope.has(e.seq) && !scope.has(insertSeq)) scope.add(insertSeq)
            }
          }
        }
        const end = step?.end ?? span.end
        const matchesCoordinates = (e) => e.data?.turn === plan.turn && (!step || e.data?.step === plan.step)
        const settlementMessages = new Set(['assistant/message', 'tool/result'])
        for (const seq of [...surface]) {
          const e = events[seq]
          if (seq < start || seq > end || (!settlementMessages.has(e.type) && (step || e.type !== 'user/message')) ||
            (settlementMessages.has(e.type) && !matchesCoordinates(e)) ||
            (e.type === 'user/message' && e.data?.source?.kind === 'user')) {
            if (isInjectRow(e) || isDeliverablesRow(e)) { scope.add(seq); surface.add(seq); continue }
            scope.delete(seq)
            surface.delete(seq)
            at('unproven-settlement-event', { seq, type: e.type })
          }
        }
        for (const e of turnRows) {
          const { seq, type } = e
          const inside = seq >= start && seq <= end
          // Retry-scheduled can follow step/end; retry-started can occur during
          // a later phase. Exact coordinates identify these records, not seq.
          const retry = RETRIES.has(type) && matchesCoordinates(e) && (step || inside)
          if ((!inside && !retry) || isJobEvent(e)) continue
          if (settlementMessages.has(type)) {
            if (!surface.has(seq) && !compacted) at('unproven-settlement-event', { seq, type })
            if (!surface.has(seq) && compacted) scope.add(seq)
          } else if (RESIDUE.has(type)) {
            if (!matchesCoordinates(e)) {
              // A retry-started for a different step may be recorded here;
              // keep it only with provably different same-turn coordinates.
              if (!(step && RETRIES.has(type) && e.data?.turn === plan.turn && isSeq(e.data?.step) && e.data.step !== plan.step)) {
                at('unproven-settlement-event', { seq, type })
              }
              continue
            }
            residues.add(seq)
            scope.add(seq)
          } else if (!step && isDeliverablesRow(e) && e.data?.turn === plan.turn) {
            scope.add(seq)
          } else if (type === 'user/message') {
            if (isInjectRow(e)) { scope.add(seq); continue }
            if (!step && !surface.has(seq)) at('unproven-settlement-event', { seq, type })
          } else if (type === INBOX) {
            // A consumed human prompt can be retained, but injected duplicates
            // selected for deletion need an explicit inbox-aware rewrite.
          } else if (!step && (type === 'turn/start' || type === 'turn/end' || type === 'step/start' || type === 'step/end')) {
            // A reply deletion leaves only the prompt: the turn bracket and its
            // steps leave too, so no "finished in ..." row survives on disk.
            scope.add(seq)
          } else if (!RETAIN_IN_SETTLEMENT.has(type) && !isRetainedSessionMetadata(e)) {
            at('unproven-settlement-event', { seq, type })
          }
        }
        /* The session's protected head can never leave: the host refuses a log
           whose first surface event is not a system message, and the same gate
           refuses a system message with no step bracket. A single-turn session
           hits both at once (its head sits in the turn's only step), so the
           bracket of the head's step stays even though the reply body goes. */
        if (!step) {
          const headSeq = folded.nodes[0]
          const head = headSeq === undefined ? undefined : events[headSeq]
          if (head !== undefined && (head.type === 'system/message' || head.type === 'developer/message') && isSeq(head.data?.step)) {
            const bracket = index.steps.get(`${head.data?.turn}:${head.data.step}`)
            if (bracket !== undefined) {
              scope.delete(bracket.start)
              scope.delete(bracket.end)
              for (let s = bracket.start; s <= bracket.end; s += 1) {
                const inside = events[s]
                if (inside !== undefined && (inside.type === 'system/message' || inside.type === 'developer/message')) scope.delete(s)
              }
              /* A kept step needs its turn: a step/start with no open turn is
                 just as invalid as a step-less system message. */
              if (head.data?.turn === plan.turn) {
                scope.delete(span.start)
                scope.delete(span.end)
              }
            }
          }
        }
        const touchedSteps = new Set()
        const toolIds = new Set()
        const retryIds = new Set()
        for (const seq of scope) {
          const e = events[seq]
          if (settlementMessages.has(e.type) || RESIDUE.has(e.type)) {
            const stepNumber = e.data?.step
            const bracket = index.steps.get(`${plan.turn}:${stepNumber}`)
            if (!isSeq(stepNumber) || !bracket || (!RETRIES.has(e.type) && !inSpan(seq, bracket))) {
              at('unproven-step-boundary', { seq })
            } else {
              touchedSteps.add(stepNumber)
            }
            if (RETRIES.has(e.type) && typeof e.data?.retryId === 'string') retryIds.add(e.data.retryId)
            if (typeof e.data?.callId === 'string') toolIds.add(e.data.callId)
            if (typeof e.data?.message?.toolCallId === 'string') toolIds.add(e.data.message.toolCallId)
            const content = e.data?.message?.content
            if (e.type === 'assistant/message' && !Array.isArray(content)) at('unproven-settlement-event', { seq, type: e.type })
            for (const item of Array.isArray(content) ? content : []) {
              if (item?.type === 'tool-call' && typeof item.id === 'string') toolIds.add(item.id)
            }
          }
          if (SURFACE.has(e.type)) {
            const id = messageIdOf(e)
            if (isInjectRow(e)) { scope.add(seq); continue }
            if (!id || occurrences.get(id) !== 1) at('ambiguous-message-id', { seq })
            if (e.type === 'user/message' && inbox.byId.has(id)) at('message-inbox-rewrite-required', { seq })
          }
          for (const list of [e.sourceEventSeqs, e.data?.sourceEventSeqs]) {
            if (Array.isArray(list) && list.some((item) => !isSeq(item) || !scope.has(item))) {
              at('settlement-source-lineage-rewrite-required', { seq })
            }
          }
          if (isSeq(e.data?.sourceEventSeq) && !scope.has(e.data.sourceEventSeq)) {
            at('settlement-source-lineage-rewrite-required', { seq })
          }
        }
        selectSettlementJobs(events, scope, seq => seq >= start && seq <= end, toolIds, at)
        for (const e of events) {
          const d = e.data ?? {}
          if (scope.has(e.seq)) continue
          if ((RETRIES.has(e.type) && retryIds.has(d.retryId)) ||
            ((e.type.startsWith('tool/') || e.type.startsWith('subagent/')) &&
              [d.callId, d.rootCallId, d.parentCallId, d.toolCallId, d.message?.toolCallId].some((id) => toolIds.has(id)))) {
            at('retained-settlement-lineage', { seq: e.seq, type: e.type })
          }
          // Never silently omit coordinate-owned records from a future or
          // unknown lifecycle; a step crossing the last prompt is ambiguous.
          const exactStep = step && d.step === plan.step
          const exactReply = !step && isSeq(d.step) &&
            (touchedSteps.has(d.step) || e.seq >= start || !inSpan(e.seq, span))
          if (d.turn !== plan.turn || !(exactStep || exactReply)) continue
          if ((RESIDUE.has(e.type) || settlementMessages.has(e.type)) ||
            (!RETAIN_IN_SETTLEMENT.has(e.type) && !isRetainedSessionMetadata(e) && e.type !== INBOX && e.type !== 'user/message')) {
            at('unproven-settlement-event', { seq: e.seq, type: e.type })
          }
        }
      }
    }
    for (const seq of scope) selected.add(seq)
    plans.push({ ...plan, surfaceSeqs: sorted(surface), residueSeqs: sorted(residues), candidateSeqs: sorted(scope) })
  }
  // Replacement carriers recorded anywhere may shadow a row that is being
  // removed. A carrier whose whole window leaves with the selection goes too;
  // a partially covered window would strand the replacement and refuses.
  {
    let grew = true
    const stranded = new Set()
    while (grew) {
      grew = false
      for (const e of events) {
        const op = e.surfaceOp
        if (!op || typeof op !== 'object' || selected.has(e.seq)) continue
        let touches = false
        let covered = true
        for (let s = op.startSeq; s <= op.endSeq; s++) {
          if (selected.has(s)) touches = true
          else covered = false
        }
        if (!touches || stranded.has(e.seq)) continue
        if (covered) { selected.add(e.seq); grew = true }
        else { stranded.add(e.seq); block('carrier-lineage-rewrite-required', { seq: e.seq }) }
      }
    }
  }
  // Removing an injection carrier must not resurrect the older injection row it
  // shadowed: take that row too. A non-injection shadowed node still refuses.
  {
    let grew = true
    while (grew) {
      grew = false
      for (const e of events) {
        if (!selected.has(e.seq) || !isInjectRow(e)) continue
        const op = e.surfaceOp
        if (!op || typeof op !== 'object') continue
        for (let s = op.startSeq; s <= op.endSeq; s++) {
          const row = events[s]
          if (!row || selected.has(s)) continue
          if (!isInjectRow(row)) { block('carrier-lineage-rewrite-required', { seq: s }); continue }
          selected.add(s)
          grew = true
        }
      }
    }
  }
  for (const e of events) {
    if (!selected.has(e.seq) && referencesSelection(e, selected)) {
      // compaction 摘要/载体引用了被删内容：引擎会在重编号后重算这批引用，不算阻塞。
      if (e.type === 'compaction/summary' || e.type === 'compaction/prune' || (e.surfaceOp && typeof e.surfaceOp === 'object')) continue
      block('retained-reference-rewrite-required', { seq: e.seq, type: e.type })
    }
  }
  return finish()
}
