// 按坐标删除：不经过规划器，直接把范围交给切除引擎，由引擎门禁 + 宿主 restore 决定成败。
// 用于规划器拒绝但磁盘上确实存在的行（被压缩摘要遮住的轮次、机器注入行等）。
//
// 设计要点：
//   * 范围里连带该轮的附属事件（范围外的 job 结算、队列插入/消费），否则 excise 的
//     exact 守卫会因为「多删了没请求的 seq」而拒绝；
//   * 一切判定交给引擎：产出候选 → 门禁 → 宿主 restore/fromRestore → 才写盘。

import { decodeSessionBuffer, encodeSessionBuffer, exciseSessionBuffer } from './vendor/excise.js'
import { removedMessageIdentities, stageExcisionGuard } from './vendor/excision-guard.js'

/**
 * Turn the request into the exact seq set to excise.
 *
 * @param rows - the decoded log rows.
 * @param request - `{ mode, seq?, turn? }`.
 * @returns `{ ok: true, seqs }` or `{ ok: false, reason }`.
 */
export function coordsOf(rows, request) {
  const turnStarts = rows.filter((e) => e.type === 'turn/start' && Number.isSafeInteger(e.data?.turn))
  const turnEnds = rows.filter((e) => e.type === 'turn/end' && Number.isSafeInteger(e.data?.turn))
  const spanOf = (turn) => {
    const start = turnStarts.find((e) => e.data.turn === turn)
    if (start === undefined) return null
    const end = turnEnds.find((e) => e.data.turn === turn)
    // 未闭合轮（还在生成/被中断）：范围一直到日志末尾，删掉的正是残留的那半轮。
    return { start: start.seq, end: end === undefined ? rows.length - 1 : end.seq }
  }
  const turnOfSeq = (seq) => {
    let turn
    for (const e of rows) {
      if (e.seq > seq) break
      if (e.type === 'turn/start' && Number.isSafeInteger(e.data?.turn)) turn = e.data.turn
    }
    return turn
  }
  const isHumanPrompt = (e) => e.type === 'user/message' && e.data?.source?.kind === 'user'

  const mode = typeof request?.mode === 'string' ? request.mode : 'message'
  const seqs = new Set()

  if (mode === 'message') {
    const seq = Number(request?.seq)
    if (!Number.isSafeInteger(seq) || seq < 0 || seq >= rows.length) return { ok: false, reason: 'no-targets' }
    if (rows[seq] === undefined) return { ok: false, reason: 'no-targets' }
    seqs.add(seq)
  } else if (mode === 'turn' || mode === 'reply') {
    // reply 的目标是行 seq（客户端按行传），turn 才是轮号：能从 seq 推就推。
    let turn = Number(request?.turn)
    if (!Number.isSafeInteger(turn) && Number.isSafeInteger(Number(request?.seq))) turn = turnOfSeq(Number(request.seq))
    if (!Number.isSafeInteger(turn)) return { ok: false, reason: 'no-targets' }
    const span = spanOf(turn)
    if (span === null) return { ok: false, reason: 'exact-turns-changed' }
    for (let s = span.start; s <= span.end; s += 1) {
      const e = rows[s]
      if (e === undefined) continue
      // 删回复留提问：人类提问不进范围；整轮删除则连提问一起走。
      if (mode === 'reply' && isHumanPrompt(e)) continue
      seqs.add(s)
    }
    /* 受保护头（surface 首事件）不能删，而且它所在的 step 括号也得留着：
       删了括号留下 system/message，宿主会报 requireStep。 */
    const head = rows.find((e) => e.type === 'system/message' && e.surfaceOp === 'append')
    if (head !== undefined && seqs.has(head.seq)) {
      seqs.delete(head.seq)
      const turn = head.data?.turn
      const step = head.data?.step
      if (Number.isSafeInteger(turn) && Number.isSafeInteger(step)) {
        for (const e of rows) {
          if (e.type === 'step/start' && e.data?.turn === turn && e.data?.step === step) seqs.delete(e.seq)
          if (e.type === 'step/end' && e.data?.turn === turn && e.data?.step === step) seqs.delete(e.seq)
          if ((e.type === 'system/message' || e.type === 'developer/message') && e.data?.turn === turn && e.data?.step === step) seqs.delete(e.seq)
        }
        for (const e of rows) {
          if (e.type === 'turn/start' && e.data?.turn === turn) seqs.delete(e.seq)
          if (e.type === 'turn/end' && e.data?.turn === turn) seqs.delete(e.seq)
        }
      }
    }
  } else if (mode === 'step') {
    const seq = Number(request?.seq)
    if (!Number.isSafeInteger(seq) || seq < 0 || seq >= rows.length) return { ok: false, reason: 'no-targets' }
    const row = rows[seq]
    let turn = Number.isSafeInteger(request?.turn) ? Number(request.turn) : turnOfSeq(seq)
    let step = Number.isSafeInteger(row?.data?.step) ? row.data.step : Number(request?.step)
    /* 目标行不一定自带 step 字段：客户端给的可能是该步的「最终节点」seq——一个空步
       的最终节点就是 turn/end 或 step/end，这时按括号反查它落在哪一步里。 */
    if (!Number.isSafeInteger(step)) {
      let openStep = -1
      for (const e of rows) {
        if (e.seq > seq) break
        if (!Number.isSafeInteger(e.data?.turn) || e.data.turn !== turn) continue
        if (e.type === 'step/start') openStep = e.data.step
        if (e.type === 'step/end' && e.data.step === openStep) openStep = -1
      }
      // 注意：哨兵用的是 -1，而 -1 本身是 safe integer，必须显式判断 > 0。
      if (openStep > 0) step = openStep
      else {
        // 落在两括号之间（turn/end、turn/start）：取该轮最后一次出现的步。
        let last = -1
        for (const e of rows) {
          if (!Number.isSafeInteger(e.data?.turn) || e.data.turn !== turn) continue
          if (Number.isSafeInteger(e.data?.step) && e.data.step > 0) last = e.data.step
        }
        if (last > 0) step = last
      }
    }
    if (!Number.isSafeInteger(turn) || !(step > 0)) return { ok: false, reason: 'no-targets' }
    // 该 step 的括号 + 括号之间的全部行。step 已经按坐标解析出来了，
    // 这里按 (turn, step) 精确定位括号，不再用 seq 大小反推（空步的最终节点可能落在括号之外）。
    let start = -1
    let end = -1
    for (const e of rows) {
      if (e.data?.turn !== turn || e.data?.step !== step) continue
      if (e.type === 'step/start' && start < 0) start = e.seq
      if (e.type === 'step/end' && end < 0) end = e.seq
    }
    // 没有 step/end（被抓取时还没结束）：范围到该轮结束或文件末尾。
    if (start >= 0 && end < 0) {
      const turnEnd = rows.find((e) => e.type === 'turn/end' && e.data?.turn === turn)
      end = turnEnd !== undefined && turnEnd.seq >= start ? turnEnd.seq - 1 : rows.length - 1
    }
    if (start < 0 || end < start) return { ok: false, reason: 'unproven-step-boundary' }
    for (let s = start; s <= end; s += 1) {
      const e = rows[s]
      // 请求头/上下文留在该步外面：retry 行要靠它对应 provider（宿主逐条校验）。
      if (e !== undefined && (e.type === 'request/header' || e.type === 'request/context')) continue
      seqs.add(s)
    }
  } else {
    return { ok: false, reason: 'no-targets' }
  }

  /* 删掉 request/header 时，紧随其后的 llm/retry 行必须一起走：
     宿主要求 retry 的 provider 与当前打开的 header 一致，落单的 retry 会让整份日志拒载。 */
  {
    const headers = []
    for (const e of rows) if (e.type === 'request/header') headers.push(e.seq)
    for (let i = 0; i < headers.length; i += 1) {
      const h = headers[i]
      if (!seqs.has(h)) continue
      const next = i + 1 < headers.length ? headers[i + 1] : rows.length
      for (let s = h + 1; s < next; s += 1) {
        const e = rows[s]
        if (e !== undefined && (e.type === 'llm/retry' || e.type === 'llm/retry-started')) seqs.add(s)
      }
    }
  }

  /* 受保护系统头（surface 首事件）无论如何都不能删，而且它所在的 step 与 turn
     骨架也要跟着留下——否则宿主会报 no-system-head / requireStep。 */
  {
    const head = rows.find((e) => e.type === 'system/message' && e.surfaceOp === 'append')
    if (head !== undefined && seqs.has(head.seq)) {
      seqs.delete(head.seq)
      const turn = head.data?.turn
      const step = head.data?.step
      if (Number.isSafeInteger(turn)) {
        if (Number.isSafeInteger(step)) {
          for (const e of rows) {
            if (e.data?.turn !== turn || e.data?.step !== step) continue
            if (e.type === 'step/start' || e.type === 'step/end' || e.type === 'system/message' || e.type === 'developer/message') seqs.delete(e.seq)
          }
        }
        for (const e of rows) {
          if (e.data?.turn !== turn) continue
          if (e.type === 'turn/start' || e.type === 'turn/end') seqs.delete(e.seq)
        }
      }
    }
  }

  if (seqs.size === 0) return { ok: false, reason: 'no-targets' }

  /* 附属事件：范围外的 job 结算与队列插入/消费必须成对带走，否则 excise 会因为
     「额外 seq」或队列守恒拒绝。 */
  const callIds = new Set()
  for (const s of seqs) {
    const e = rows[s]
    const id = e?.data?.callId ?? e?.data?.message?.toolCallId
    if (typeof id === 'string' && id !== '') callIds.add(id)
    for (const item of Array.isArray(e?.data?.message?.content) ? e.data.message.content : []) {
      if (item?.type === 'tool-call' && typeof item.id === 'string') callIds.add(item.id)
    }
  }
  for (const e of rows) {
    if (seqs.has(e.seq)) continue
    if (e.type === 'job/registered' || e.type === 'job/settled') {
      const id = e.data?.toolCall?.callId
      if (typeof id === 'string' && callIds.has(id)) seqs.add(e.seq)
    }
  }
  // 队列：turn 范围内若有消费，则其前置插入也要带走
  const hasInbox = [...seqs].some((s) => rows[s]?.type === 'agent/inbox/spliced')
  if (hasInbox) {
    for (const e of rows) {
      if (seqs.has(e.seq) || e.type !== 'agent/inbox/spliced') continue
      const inserted = Array.isArray(e.data?.inserted) ? e.data.inserted.length : 0
      const removed = Number.isSafeInteger(e.data?.removedCount) ? e.data.removedCount : 0
      if (inserted > 0 || removed > 0) seqs.add(e.seq)
    }
  }

  return { ok: true, seqs: [...seqs].sort((a, b) => a - b) }
}