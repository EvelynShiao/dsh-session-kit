// dsh-delete-turn - host half.
//
// Two loopback-only JSON routes:
//
//   GET  /dsh-delete-turn/state?sessionId=<id>
//   GET  /dsh-delete-turn/queue?sessionId=<id>     (agent inbox: pending turns + steering)
//   POST /dsh-delete-turn/delete   { sessionId, mode, seq?, messageId?, turn? }
//                                  { sessionId, targets: [{ mode, seq?, turn? }] }
//
// A deletion appends ONE turn-less `user/message` carrier carrying the official
// surface intent `{ surfaceOp: { op: 'replace', startSeq, endSeq } }` and the
// complete shadowed-node list in `sourceEventSeqs`. The carrier's content is
// empty (or one zero-width space, see below), so the addressed content leaves
// the derived context. The carrier source names this plugin, which is how the
// browser half rebuilds its hidden-row ledger after a reload without any
// private sidecar.
//
// FORK ADDITION (真删除, upstream has nothing like it): after the carrier
// lands, `purgeDeletedEvents` physically erases the deleted payloads - in the
// live log AND on disk (zstd frame-level rewrite with line-count verification
// and an atomic tmp+rename commit). Upstream keeps every original byte on disk;
// this fork erases them. Purge failures surface in the HTTP response body and
// console.error - never silently.
//
// The fourth action (`mode: 'turn'`) deletes a WHOLE turn - prompt included - as
// one ordinary range replace: every live surface node of that turn (prompt,
// injected context, reply steps and tool results) is shadowed by a single
// turn-less carrier, and the later turns stay exactly where they are. No replay
// and no renumbering: the official surface contract needs neither, so the log
// grows by one event and nothing else.
//
// The module imports nothing from the DSH SDK: `sessions`, `sessionQuery` and
// `sessionController` are resolved through the cordis context at call time, so
// the plugin loads on any profile and degrades to a clear HTTP failure when a
// service is absent.
import { createHash, randomUUID } from 'node:crypto'
import { planDurableSelection } from './durable-selection.js'
import { coordsOf } from './coords.js'
import { physicalFailure } from './physical-failure.js'
import { createPhysicalWriter } from './physical-writer.js'

/* 规划器拒绝里，这几类都是「它看不到，但磁盘上有」：值得按坐标重试。 */
/* 拒绝取证：写进切除日志，下次用户报错能直接看到走了哪条路、卡在哪个码。 */
function logReject(sessionId, body, result, fallback) {
  try {
    const codes = (result?.blockers ?? []).map((b) => `${b?.code}@${b?.seq ?? '-'}`).join(',')
    const line = `reject ${sessionId}: mode=${body?.mode} seq=${body?.seq ?? '-'} turn=${body?.turn ?? '-'} reason=${result?.reason ?? '-'} blockers=[${codes}] fallback=${fallback}`
    const file = join(homeDir(), 'dsh-session-kit-excise.log')
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`)
  } catch { /* logging must never break a delete */ }
}

function isCoveredTarget(result) {
  /* 规划器的判定比「磁盘上这一行到底在不在」严格得多：它对被摘要遮住的行、
     机器注入行、结局码非 completed 的轮、id 重复的行、括号未闭合的日志
     都会拒绝，而这些目标其实都能按坐标精确删除。
     所以除「确实算不出坐标」之外一律改走坐标路径——
     真正的判定权在切除引擎门禁 + 宿主 restore 双校验，算不出坐标时 coords 自己会拒。 */
  const codes = new Set((result?.blockers ?? []).map((b) => b?.code))
  if (codes.size === 0) return String(result?.reason ?? '').startsWith('excise:') || String(result?.reason ?? '').startsWith('rebuild:')
  const NO_FALLBACK = new Set(['no-targets'])
  return [...codes].some((code) => !NO_FALLBACK.has(code))
}


const physicalRevision = (events, nodes) => createHash('sha256').update(JSON.stringify([events, nodes])).digest('hex')
import { readFileSync } from 'node:fs'
import { readFile, writeFile, rm, rename } from 'node:fs/promises'
import { readdirSync, existsSync, appendFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import {
  PLUGIN_ID,
  PlanError,
  contentEditPairs,
  deletableReplyTurns,
  foldSurface,
  hiddenEntriesOfFold,
  isBusy,
  isSurfaceEvent,
  openTurn,
  planBatch,
  planRange,
  turnableSeqs,
} from './logic.js'

export const name = PLUGIN_ID

const homeDir = () => process.env.DSH_HOME || join(homedir(), '.dsh')
const ROUTE_PREFIX = '/dsh-delete-turn'
// A session id is an OPAQUE string to DSH: the host's own schema is
// `z.string().min(1)`, and a named session created in the GUI (`bili-whale`,
// stored as ~/.dsh/storages/<profile>/sessions/bili-whale.json) is exactly as
// real as a UUID one. A UUID-only test rejected those with a 400 - the panel
// then answered "状态加载失败" for a session that plainly exists, and a session
// list filtered by it hid them. The character class still refuses everything
// that could leave a path or a URL: `/`, `\`, `..` (the first character must be
// alphanumeric, so a leading dot is already out), whitespace and control
// characters.
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

// Stopping a running turn before the delete: the controller acknowledges the
// cancel at once, but the loop still has to unwind - the provider stream is
// cancelled, started tool calls commit their results in order, the partial
// answer lands as `interrupted: true`, `turn/end` is appended and flushed. The
// route therefore polls the log until the turn actually closes.
const STOP_TIMEOUT_MS = 15000
const STOP_POLL_MS = 250
let stopWait = { timeoutMs: STOP_TIMEOUT_MS, pollMs: STOP_POLL_MS }

/**
 * Override the stop-and-delete wait budget. Production keeps the defaults; the
 * suite shrinks them so the timeout branch stays cheap to test.
 * @param options - `{ timeoutMs?, pollMs? }`.
 */
export function configureStopWait(options) {
  stopWait = {
    timeoutMs: options && typeof options.timeoutMs === 'number' ? options.timeoutMs : STOP_TIMEOUT_MS,
    pollMs: options && typeof options.pollMs === 'number' ? options.pollMs : STOP_POLL_MS,
  }
}
// `turn` is the fourth action: the widest ordinary range replace (every live
// surface node of one turn). It dispatches through the same route and the same
// planner as the other three; nothing here is special-cased.
const MODES = new Set(['message', 'step', 'reply', 'turn'])

// The one adapter line that makes a deletion invisible: `dsh-llm-pi-ai` drops a
// user message whose converted content is empty (the official DeepSeek adapter
// already does this natively; upstream has not added the pi-ai skip yet). When
// that line is present, the carrier can be an empty content list and never
// reaches any model.
//
// Otherwise the carrier MUST carry a zero-width space. An empty content list is
// not a cheaper alternative, and this was measured rather than assumed: the
// session append accepts `content: []` (it derives to a user message with no
// blocks, priced at 4 tokens), but the adapter then hands the provider
// `{ role: 'user', content: '' }` and the provider refuses the whole request.
// Probed 2026-10-03 against the provider this repository deploys on
// (cline-pass -> api.cline.bot -> Vercel deepseek/deepseek-v4.1-flash):
//
//   { role: 'user', content: '' }                        -> HTTP 400
//     {"message":"user message must have content", "type":"invalid_request_error"}
//   the same shape midway through a conversation         -> HTTP 400, same error
//   a normal user message through the same route         -> past validation
//     (fails only because max_tokens:1 produced no text)
//
// So the zero-width space is load-bearing, and its ~9 heuristic tokens (4 role
// framing + 4 block overhead + 1 char) are the price of a deletion every
// provider will accept. Dropping the character instead of the message is not an
// option: an empty string is what the provider rejects.
//
// A global capability probe cannot relax this either. The flag is decided once
// at load while the adapter in play depends on the session's provider, so a
// profile holding both a DeepSeek-adapter provider and an unpatched pi-ai one
// would write an empty carrier for the latter and break its deletions. The
// empty carrier is therefore used only when the one adapter this plugin can
// prove skips it is patched. The probe reads the installed adapter once at
// load; any failure falls back to the safe carrier.
const ADAPTER_PATCH_MARKER = 'dsh-delete-turn:skip-empty-user'

function adapterDropsEmptyUserContent() {
  try {
    const entry = process.argv[1]
    const require = createRequire(entry ?? import.meta.url)
    const resolved = require.resolve('@deepseek-ai/dsh-llm-pi-ai', { paths: entry ? [dirname(entry)] : [] })
    return readFileSync(resolved, 'utf8').includes(ADAPTER_PATCH_MARKER)
  } catch {
    return false
  }
}

const SILENT_CARRIER = adapterDropsEmptyUserContent()

/**
 * The provider a session's last model request used, from its own log. The
 * carrier shape depends on the ADAPTER behind that provider, so the decision has
 * to be per session rather than once at load.
 *
 * @param events - the session's committed events.
 * @returns the provider id, or null when the log does not name one.
 */
export function providerOf(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === null || typeof event !== 'object') continue
    const data = event.data
    if (data === null || typeof data !== 'object') continue
    if (event.type === 'model/selection' && typeof data.provider === 'string' && data.provider !== '') return data.provider
    const header = data.header
    const config = header !== null && typeof header === 'object' ? header.config : null
    if (event.type === 'request/header' && config !== null && typeof config === 'object' && typeof config.provider === 'string' && config.provider !== '') {
      return config.provider
    }
  }
  return null
}

/**
 * Whether the adapter serving `provider` drops an empty user message before it
 * reaches the wire. The DeepSeek adapter does it natively (its converter skips
 * `role === "user" | "assistant"` with no content) and is the one adapter whose
 * extension hooks include `prepareExtensions`; pi-ai carries the same
 * `resolveImageAccess` but no `prepareExtensions`.
 *
 * @param ctx - plugin context, for the `llm` registry.
 * @param provider - provider id from the session log.
 * @returns true only when the adapter in play is the proven one.
 */
export function adapterDropsEmptyUserContentFor(ctx, provider) {
  if (typeof provider !== 'string' || provider === '') return false
  try {
    const llm = ctx.get('llm')
    const adapters = llm === null || llm === undefined ? null : llm.adapters
    if (adapters === null || adapters === undefined || typeof adapters.get !== 'function') return false
    const entry = adapters.get(provider)
    const adapter = entry === null || entry === undefined ? null : entry.adapter
    return adapter !== null && adapter !== undefined && typeof adapter.prepareExtensions === 'function'
  } catch {
    return false
  }
}

/**
 * The carrier shape for one deletion: an empty content list when this session's
 * adapter provably drops it, one zero-width space otherwise (the safe shape for
 * an adapter that would send `{ role: 'user', content: '' }` and get a 400).
 *
 * @param ctx - plugin context.
 * @param events - the session's committed events.
 * @returns true when the empty carrier is safe for this session.
 */
export function silentCarrierFor(ctx, events) {
  if (adapterDropsEmptyUserContentFor(ctx, providerOf(events))) return true
  // The load-time proof covers a pi-ai host with the local skip patch.
  return SILENT_CARRIER
}

class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
    this.details = details
  }
}

// A session id travels in two spellings: the raw uuid and `session-<uuid>`.
// The store, the persistence directories and the workspace rows disagree about
// which one they hold, so every lookup tries both.
function idVariants(sessionId) {
  const out = new Set([sessionId])
  if (sessionId.startsWith('session-')) out.add(sessionId.slice('session-'.length))
  else out.add(`session-${sessionId}`)
  return [...out]
}

function findLiveSession(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (!sessions || typeof sessions.get !== 'function') return undefined
  for (const variant of idVariants(sessionId)) {
    const found = sessions.get(variant)
    if (found) return found
  }
  return undefined
}

// Resolve the live Session that owns the append. An already-open session is
// used directly; a cold one is resumed through the official controller, which
// is exactly what the web UI does when the user opens it.
async function resolveSession(ctx, sessionId) {
  const live = findLiveSession(ctx, sessionId)
  if (live) return live
  const controller = ctx.get('sessionController')
  if (controller && typeof controller.resolveAgent === 'function') {
    try {
      const result = await controller.resolveAgent(sessionId)
      if (result && result.agent && result.agent.session) return result.agent.session
    } catch {
      // fall through to the explicit failure below
    }
  }
  return undefined
}

function eventsFromLive(session) {
  if (session && typeof session.snapshotEvents === 'function') {
    try {
      const events = session.snapshotEvents()
      if (Array.isArray(events)) return events
    } catch {
      // fall through to the query service
    }
  }
  return undefined
}

// Live-preferred read through the public query service; the live session's own
// snapshot is the fallback when the service is absent.
async function readEvents(ctx, sessionId) {
  const query = ctx.get('sessionQuery')
  if (query && typeof query.readSession === 'function') {
    try {
      const snapshot = await query.readSession(sessionId)
      if (snapshot && Array.isArray(snapshot.events)) return snapshot.events
    } catch {
      // fall through to the live snapshot
    }
  }
  const events = eventsFromLive(findLiveSession(ctx, sessionId))
  return events ?? null
}

function surfaceOf(ctx, sessionId, events) {
  const live = findLiveSession(ctx, sessionId)
  const nodes = live && live.surface && Array.isArray(live.surface.nodes) ? live.surface.nodes : undefined
  return nodes ?? foldSurface(events).nodes
}

// The append is committed in memory the moment `session.append` returns; the
// persistence writer buffers asynchronously. Await the official durability
// checkpoint so a reload or a DSH restart still sees the deletion. A failed
// flush is not fatal — the event is already committed — but the request waits
// for the checkpoint when one exists.
async function flushSession(ctx, session) {
  const errors = []
  const sessions = ctx.get('sessions')
  if (sessions && typeof sessions.flush === 'function') {
    try {
      await Promise.race([sessions.flush(session), new Promise((resolve) => setTimeout(resolve, 5000))])
      return { flushed: true }
    } catch (error) {
      errors.push(String((error && error.message) || error))
    }
  } else {
    errors.push('sessions.flush unavailable')
  }
  const persistence = ctx.get('sessionPersistence')
  if (persistence && typeof persistence.flush === 'function') {
    try {
      await Promise.race([persistence.flush(), new Promise((resolve) => setTimeout(resolve, 5000))])
      return { flushed: true }
    } catch (error) {
      errors.push(String((error && error.message) || error))
    }
  } else {
    errors.push('sessionPersistence.flush unavailable')
  }
  return { flushed: false, flushError: errors.join(' | ') }
}

// --- 真删除：物理擦除会话日志中被删事件的内容（fork 独有子系统，上游 0.2.8 无此代码） ---
/* 要擦的文本键 —— 与 dsh-adapter-compat/purge.js 的 TEXT_KEYS 同一份清单（三插件同步规矩）。 */
const TEXT_KEYS = new Set(['text', 'texts', 'delta', 'deltas', 'reasoning', 'reasoning_content', 'reasoningContent', 'thinking'])
/* 占位正文：与 adapter-compat/purge.js、slim.js 的 [内容已清除] 统一（三插件同步规矩）。 */
const TEXT_PLACEHOLDER = '[内容已清除]'
/* 按 key 名深度擦文本：只清字符串，键/数组长度/chunk 结构原样保留。
   插件之间不互相 import，这里内联一份同语义实现。 */
function scrubDeep(node, depth = 0) {
  if (depth > 14 || node === null || typeof node !== 'object') return node
  for (const key of Object.keys(node)) {
    const value = node[key]
    if (TEXT_KEYS.has(key)) {
      if (typeof value === 'string') node[key] = ''
      else if (Array.isArray(value)) node[key] = value.map((x) => (typeof x === 'string' ? '' : x))
      else if (value && typeof value === 'object') {
        for (const inner of Object.keys(value)) if (typeof value[inner] === 'string') value[inner] = ''
      }
      continue
    }
    if (value && typeof value === 'object') scrubDeep(value, depth + 1)
  }
  return node
}

/* 非 surface 但会在 UI 上渲染成可见残余行的事件类型：物理擦除其内容 */
const RESIDUE_TYPES = new Set(['assistant/attempt', 'llm/retry', 'llm/retry-started'])

/**
 * 计算一个删除窗口的「残余行」seq（fork 补丁）。
 * replace 只遮蔽 surface 节点；窗口内的非 surface 事件（assistant/attempt、
 * llm/retry*、tool/call、turn/end 等）不会被遮蔽，UI 会把它们渲染成残余行
 * （红字错误、重试提示、思考尝试）。返回值：
 *   - extras：计入隐藏台账的全部残余 seq（立即隐藏 + 重载后 hiddenEntriesOfFold 重建）；
 *   - residues：其中 RESIDUE_TYPES 子集，purge 阶段物理擦除。
 * @param events - 删除前的事件快照（stop-first 之后重读的那份）。
 * @param plan - planRange/planBatch 产物（shadowed 为连续窗口）。
 */
function computeWindowExtras(events, plan) {
  const windowLo = Math.min(...plan.shadowed)
  const windowHi = Math.max(...plan.shadowed)
  const shadowedSet = new Set(plan.shadowed)
  const extras = new Set()
  const residues = new Set()
  const planTurn = (() => {
    const first = events.find((e) => e.seq === plan.shadowed[0])
    const t = first?.data?.turn
    return typeof t === 'number' ? t : undefined
  })()
  for (const ev of events) {
    if (ev.seq < windowLo) continue
    if (shadowedSet.has(ev.seq) || isSurfaceEvent(ev)) continue
    const inWindow = ev.seq <= windowHi
    const inTurn = (plan.mode === 'reply' || plan.mode === 'step') &&
      planTurn !== undefined && ev.data && ev.data.turn === planTurn
    if (!inWindow && !inTurn) continue
    extras.add(ev.seq)
    if (RESIDUE_TYPES.has(ev.type)) residues.add(ev.seq)
  }
  return { extras: [...extras], residues: [...residues] }
}

export function redactEventPayload(event) {
  if (!event || typeof event !== 'object' || !event.data || typeof event.data !== 'object') return event
  /* 残余事件（assistant/attempt、llm/retry*）：**只擦文本载体，结构标量一个都不动**。
     2026-10-20 实锤（session-beae66b3）：旧实现用白名单只留 turn/step/retryId/attemptId/reason，
     把宿主校验必需的 llm/retry.provider / mode / policyKey / retry / delayMs / failure
     和 llm/retry-started.retry 一起吃掉 → 加载直接抛
       "retry must be a non-negative safe integer"，整个会话打不开。
     跟 2026-10-12 那次 stream 被吃掉是**同一个 bug 换了个字段**：白名单永远会漏。
     正确手法（与 adapter-compat/purge.js 的 RESIDUE 分支一致）：**黑名单** —— 只删文本键，
     其余原样保留。真删除语义不变（正文照样一个字节读不到）。 */
  if (RESIDUE_TYPES.has(event.type)) {
    const data = structuredClone(event.data)
    for (const k of ['content', 'text', 'messages', 'prompt', 'reasoning', 'reasoning_content', 'reasoningContent', 'thinking']) {
      if (data[k] !== undefined) delete data[k]
    }
    /* stream 必须留住且结构不动（宿主种子校验要求 attempt 的 stream 是数组）：
       只把里面的文本擦空。必须 structuredClone 后再擦，绝不改宿主内存里的同一批对象。 */
    if (data.stream !== undefined) {
      try { scrubDeep({ stream: data.stream }) } catch { /* 保结构优先，擦失败不阻断 */ }
    } else if (event.type === 'assistant/attempt') {
      data.stream = [] // 本就没有 stream 的 attempt：补空数组以满足 settlement 校验
    }
    return { ...event, data }
  }
  /* developer/message 的 content 装的是 tool-addition/tool-removal 结构块，不是对话正文：
     整块清空会让 headerSeq 失去依据，宿主抛
       "format v4 developer/message must omit headerSeq without tool additions"
     （2026-10-20 实证 session-4ce9464e）。这里只擦块里的文本，块本身保留。 */
  if (event.type === 'developer/message') {
    const data = structuredClone(event.data)
    if (data.message && typeof data.message === 'object') {
      const msg = { ...data.message }
      if (Array.isArray(msg.content)) {
        msg.content = msg.content.map((b) => (b && typeof b === 'object' && typeof b.text === 'string' ? { ...b, text: '' } : b))
      }
      data.message = msg
    }
    const blocks = data.message?.content
    const hasAdd = Array.isArray(blocks) && blocks.some((b) => b && b.type === 'tool-addition')
    if (!hasAdd && Object.hasOwn(data, 'headerSeq')) delete data.headerSeq
    return { ...event, data }
  }
  const data = { ...event.data }
  if (Array.isArray(data.content)) data.content = []
  if (data.message && typeof data.message === 'object') {
    const msg = { ...data.message }
    /* tool-call 宣告块幸存（2026-10-23 源头修，与 session-kit / adapter-compat 十二批同步）：
       assistant/message 的 content 不只是正文——它同时是 tool/call 的**宣告登记处**。
       宿主校验规定每个 tool/call 事件必须在同 turn/step 的 assistant/message content 里有
       id/name/arguments 全等的 tool-call 块；整块清空会让下游 tool/call 全变
       「has no advertised tool lifecycle」孤儿，会话重启即打不开
       （2026-10-22 实锤 session-f3bc4fd2：108/244 个 tool/call 变孤儿）。
       手法：只清正文类块（text/reasoning），tool-call 结构块原样保留——
       id/name/arguments 本来就不是对话正文，留着不泄密；真删除语义不变。 */
    if (Array.isArray(msg.content)) {
      msg.content = msg.content.filter((b) => b && b.type === 'tool-call')
    }
    if (typeof msg.text === 'string') msg.text = ''
    if (typeof msg.reasoning_content === 'string') msg.reasoning_content = ''
    if (typeof msg.reasoning === 'string') msg.reasoning = ''
    data.message = msg
  }
  if (typeof data.text === 'string') data.text = ''
  if (typeof data.result === 'string') data.result = ''
  if (data.output && typeof data.output === 'object') data.output = {}
  if (typeof data.output === 'string') data.output = ''
  /* assistant/message 的推理与正文**也**存放在 data.stream 的 chunk 文本里，
     只清 message.content 会留残留（2026-10-11 实锤，adapter purge.js 同款教训）。
     只擦文本、结构不动；先 structuredClone 再擦，绝不动入参里的同一批对象。 */
  if (Array.isArray(data.stream)) {
    try { data.stream = scrubDeep({ stream: structuredClone(data.stream) }).stream } catch { /* 保结构优先，擦失败不阻断 */ }
  }
  /* 出口修（与 adapter-compat/purge.js 同款占位符）：擦完不能留「正文全空的 tool 结果」——
     provider（Anthropic 风格）把 tool_result.content=[] 当成没有结果，整轮拒收：
       `tool_use` ids were found without `tool_result` blocks immediately after
     清空语义不变（正文确实没了），但结构合法。 */
  if (event.type === 'tool/result' && data.message && typeof data.message === 'object') {
    const blocks = Array.isArray(data.message.content) ? data.message.content : []
    const hasText = blocks.some((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.length > 0)
    if (!hasText) data.message = { ...data.message, content: [{ type: 'text', text: TEXT_PLACEHOLDER }] }
  }
  return { ...event, data }
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/* 按**帧边界**切分 zstd 文件。
   原实现用 `zstdDecompressSync(raw.subarray(i))`（从 magic 解到文件末尾）——
   实测在 68 帧的会话上只读到 850/1310 行，少 460 行。它从没成功纯属侥幸：
   一旦真跑通，会把少读的那 460 行事件直接从文件里抹掉。 */
function splitFrames(buf) {
  const idx = []
  let i = -1
  while ((i = buf.indexOf(ZSTD_MAGIC, i + 1)) !== -1) idx.push(i)
  idx.push(buf.length)
  const frames = []
  for (let k = 0; k < idx.length - 1; k++) {
    const raw = buf.subarray(idx[k], idx[k + 1])
    frames.push({ raw, text: k === 0 ? null : zstdDecompressSync(raw).toString('utf8') })
  }
  return frames
}

/* 定位会话文件：persistence 优先；拿不到就自己扫 sessions 目录。
   原实现只依赖 sessionPersistence.list/locate，服务缺席即静默返回
   diskRewritten:false —— 这就是「purge 从没真正执行过」的原因。 */
async function locateSessionFile(persistence, sessionId) {
  try {
    if (persistence && typeof persistence.list === 'function' && typeof persistence.locate === 'function') {
      const entries = await persistence.list()
      const wanted = new Set(idVariants(sessionId))
      const meta = (entries || []).find((e) => wanted.has(e?.id) || wanted.has(e?.header?.id))
      const loc = meta && persistence.locate(meta)
      if (loc && loc.path && existsSync(loc.path)) return loc.path
    }
  } catch { /* 落到目录扫描 */ }
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const root = join(home, 'sessions')
  let workspaces = []
  try { workspaces = readdirSync(root) } catch { return undefined }
  const wanted = new Set(idVariants(sessionId))
  for (const ws of workspaces) {
    let ids = []
    try { ids = readdirSync(join(root, ws)) } catch { continue }
    for (const id of ids) {
      if (!wanted.has(id)) continue
      const p = join(root, ws, id, 'session.v4.jsonl.zstd')
      if (existsSync(p)) return p
    }
  }
  return undefined
}

/**
 * 物理擦除被删事件：活体 log 原地 redact + 磁盘 zstd 帧级重写 + projcache 清理。
 * removeSet 必须含 replacementSeq（载体正文也要无痕）。
 * @returns `{ redacted, diskRewritten, erased?, eventsVerified?, why? }`。
 * @throws 磁盘段任何失败都抛出——由调用方进响应体 + console.error，绝不静默
 *   （2026-10-11 事故：失败被吞成 diskRewritten:false，「真删除」悄悄退化成「只留墓碑」）。
 */
async function purgeDeletedEvents(ctx, sessionId, removeSeqs) {
  const removeSet = new Set(removeSeqs)
  const redacted = []
  try {
    const live = findLiveSession(ctx, sessionId)
    if (live && Array.isArray(live.log)) {
      for (const seq of removeSet) {
        if (seq >= 0 && seq < live.log.length && live.log[seq]) {
          live.log[seq] = redactEventPayload(live.log[seq])
          redacted.push(seq)
        }
      }
      live.eventsSnapshot = undefined
    }
  } catch {}
  /* 磁盘段：失败必须抛出。 */
  const persistence = ctx.get('sessionPersistence')
  const filePath = await locateSessionFile(persistence, sessionId)
  if (!filePath) throw new Error(`purge: cannot locate session file for ${sessionId}`)
  const raw = await readFile(filePath)
  const frames = splitFrames(raw)
  if (frames.length < 1) throw new Error('purge: session file has no zstd frame')

  const parts = []
  let before = 0
  let changed = 0
  for (let k = 0; k < frames.length; k++) {
    const f = frames[k]
    if (k === 0) { parts.push(f.raw); continue }   // header 帧原字节保留，勿重压
    const lines = f.text.split('\n').filter((l) => l.trim())
    before += lines.length
    const out = []
    for (const line of lines) {
      let event
      try { event = JSON.parse(line) } catch { out.push(line); continue }
      if (typeof event.seq === 'number' && removeSet.has(event.seq)) {
        out.push(JSON.stringify(redactEventPayload(event)))
        changed++
      } else out.push(line)
    }
    parts.push(zstdCompressSync(Buffer.from(out.join('\n') + '\n', 'utf8')))
  }
  if (changed === 0) return { redacted, diskRewritten: false, why: 'no matching rows' }

  // 临时文件 + rename：绝不让半截写入损坏会话
  const tmp = `${filePath}.purge-${Date.now()}`
  await writeFile(tmp, Buffer.concat(parts))
  // 安全阀：复读校验事件行数，任何丢行都拒绝提交（原实现会丢 460 行）
  const vFrames = splitFrames(await readFile(tmp))
  let vLines = 0
  for (let k = 1; k < vFrames.length; k++) for (const l of vFrames[k].text.split('\n')) if (l.trim()) vLines++
  if (vLines !== before) { await rm(tmp, { force: true }); throw new Error(`purge: 行数不一致 ${before}→${vLines}，拒绝写盘`) }
  await rename(tmp, filePath)
  try {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    await rm(join(home, 'storages', 'session_projcache', 'sessions', sessionId + '.json'), { force: true })
  } catch {}
  return { redacted, diskRewritten: true, erased: changed, eventsVerified: vLines }
}

// --- operations --------------------------------------------------------------

// Turns opened purely as deletion bookkeeping: each carries one empty carrier
// system message and no real content. The host still renders a process row
// ("用时 N 秒") for them, so the browser half needs their numbers to hide them.
function markerTurnsOf(events) {
  const turns = new Set()
  for (const event of events) {
    if (event.type !== 'system/message') continue
    const data = event.data || {}
    const source = (data.message && data.message.source) || {}
    if (source.kind !== 'system-prompt' || source.plugin !== PLUGIN_ID) continue
    if (typeof data.turn === 'number') turns.add(data.turn)
  }
  return [...turns].sort((a, b) => a - b)
}


/**
 * 表面事件里「消息 id → seq」的映射。
 *
 * 浏览器半部的 snapshot 按 flow-key 索引节点；某些行（刚发出、未进入请求的消息）
 * 宿主会渲染、却可能还不在 snapshot 里。这些行上的官方「复制」照常出现，我们的
 * 删除按钮却查不到节点。把 id→seq 一起下发，客户端就能按行 key 里的 id 反查，
 * 让「官方的有我们也有」成立。
 *
 * @param {object[]} events - 事件。
 * @param {number[]} surface - 当前表面 seq。
 * @returns {Record<string, number>} id → seq。
 */
function idSeqMap(events, surface) {
  const live = new Set(surface)
  const out = {}
  for (const event of events) {
    if (!live.has(event.seq)) continue
    const data = event.data ?? {}
    const id = data.id ?? data.message?.id ?? data.callId ?? data.message?.toolCallId
    if (typeof id === 'string' && id !== '') out[id] = event.seq
    // 前端的 flow-key 有时带的是发送时的 rpcId，而不是消息 id。
    const rpcId = data.source?.rpcId ?? data.message?.source?.rpcId
    if (typeof rpcId === 'string' && rpcId !== '') out[rpcId] = event.seq
  }
  return out
}

function captureLiveState(ctx, sessionId) {
  const session = findLiveSession(ctx, sessionId)
  const events = eventsFromLive(session)
  const nodes = session?.surface?.nodes
  return events && Array.isArray(nodes) ? { events, nodes: [...nodes] } : null
}

async function stateOf(ctx, sessionId) {
  // Use the same synchronous raw event/surface pair as the exact writer.
  // If a cold query yielded while the session became live, recapture both.
  let live = captureLiveState(ctx, sessionId)
  const queried = live ? null : await readEvents(ctx, sessionId)
  live ??= captureLiveState(ctx, sessionId)
  const events = live?.events ?? queried
  if (!events) {
    // A named session with nothing in it yet is an EMPTY session, not a failed
    // one: no row offers a delete, and the next refresh picks the log up once it
    // exists. Answering 404 here is what the panel printed as
    // "状态加载失败，稍后重试。".
    return {
      hidden: [],
      surface: [],
      replyTurns: [],
      turnSeqs: [],
      edits: [],
      markerTurns: [],
      live: false,
      busy: false,
      lastSeq: -1,
    }
  }
  const folded = foldSurface(events)
  const surfaceNodes = live?.nodes ?? folded.nodes
  return {
    hidden: hiddenEntriesOfFold(folded, events),
    // The current surface lets the browser half tell a row that still has
    // context content from one whose content a compaction already removed;
    // `replyTurns` narrows that to turns with an actually deletable reply.
    surface: surfaceNodes,
    physicalRevision: physicalRevision(events, surfaceNodes),
    replyTurns: deletableReplyTurns(events, surfaceNodes),
    // Rows that may offer the turn-delete action. The list is produced by the
    // SAME planner check the route uses (see turnableSeqs), so a row never
    // advertises a turn delete the host would refuse.
    // 与路由口径对齐：规划器拒时再看坐标兜底能不能删（见 logic.js turnableSeqs）。
    turnSeqs: turnableSeqs(events, surfaceNodes, (seq) => {
      try { return coordsOf(events, { mode: 'turn', seq }).ok === true } catch { return false }
    }),
    /* 轮号口径（2026-12-11）：AI 回复行只有轮号没有 prompt seq，
       「删除这一轮 / 及之后」要挂在这些行上，所以额外下发一份「可按轮删」的轮号集合。
       轮号不由 user/message 自带的 data.turn 决定（它其实没有），而是按事件顺序推：
       每个 prompt 属于它之前最近的 turn/start。 */
    /* 轮号 → 提问 messageId（2026-12-11）：SK 的物理截断路由要求 physicalOnly + 稳定 promptId，
       客户端从回复行只有轮号，所以服务端把这张表下发。 */
    turnPrompts: (() => {
      const out = {};
      let current = null;
      for (const event of events) {
        if (event.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) current = event.data.turn;
        if (current === null) continue;
        if (event.type !== 'user/message') continue;
        if (event.data?.source?.kind !== 'user') continue;
        /* user/message 的 id 在 data.id 上（不是 data.message.id）——实测 2026-12-11。 */
        const id = event.data?.id ?? event.data?.message?.id;
        if (typeof id === 'string' && id.length > 0 && out[current] === undefined) out[current] = id;
      }
      return out;
    })(),
    turnTurns: (() => {
      const out = [];
      const turnAtSeq = new Map();
      let current = null;
      for (const event of events) {
        if (event.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) current = event.data.turn;
        turnAtSeq.set(event.seq, current);
      }
      for (const seq of turnableSeqs(events, surfaceNodes)) {
        const t = turnAtSeq.get(seq);
        if (Number.isSafeInteger(t) && !out.includes(t)) out.push(t);
      }
      return out;
    })(),
    // 行 key 里的消息 id → seq：snapshot 缺节点时客户端靠它兜底。
    ids: idSeqMap(events, surfaceNodes),
    // In-place rewrites by other producers (dsh-edit-turn): the transcript row
    // stays anchored to the original seq while the context holds the
    // replacement, so the browser half needs the chain to keep the row's
    // action and to address the live node.
    edits: contentEditPairs(folded, events),
    // Bookkeeping turns a deletion opened (they must not show as empty
    // process rows in the transcript).
    markerTurns: markerTurnsOf(events),
    live: Boolean(findLiveSession(ctx, sessionId)),
    busy: isBusy(events),
    lastSeq: events.length > 0 ? events[events.length - 1].seq : -1,
  }
}

// The user pressed delete while a turn was still generating: stopping that turn
// is part of the click. The official entry is the session controller's `cancel`
// (it resolves the live Agent and calls `agent.cancel({ kind: 'user' },
// { keepInbox: true })`), so queued prompts survive and only the running turn is
// aborted. `cancel` needs the session ATTACHED, which `resolveSession` above
// already ensured. A compaction bracket has no stop semantics: it keeps the old
// busy refusal.
async function stopActiveTurn(ctx, sessionId, events) {
  if (openTurn(events) === null) {
    throw new HttpError(409, 'busy', 'the session is compacting; wait for it to finish')
  }
  const controller = ctx.get('sessionController')
  if (!controller || typeof controller.cancel !== 'function') {
    // 环境不支持停止（内核没有 sessionController.cancel）：这不是「任务还在跑」，
    // 报 busy 会把人引到错误的排查方向。
    throw new HttpError(409, 'stop-failed', 'the running turn cannot be stopped here: sessionController.cancel is unavailable')
  }
  let acknowledged = false
  let lastError = null
  // The controller keys agents by one spelling of the id; try both, exactly like
  // every other lookup in this file.
  for (const variant of idVariants(sessionId)) {
    try {
      await controller.cancel({ sessionId: variant })
      acknowledged = true
      break
    } catch (error) {
      lastError = error
    }
  }
  if (!acknowledged) {
    // 停止请求被拒可能是内核 API 变了，也可能真的在忙：一律按 stop-failed 上报，
    // 附带原始原因，不再包装成「任务正在运行」。
    throw new HttpError(409, 'stop-failed', `the stop request was refused: ${String((lastError && lastError.message) || lastError)}`)
  }
  const deadline = Date.now() + stopWait.timeoutMs
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, stopWait.pollMs))
    const current = await readEvents(ctx, sessionId)
    if (current && !isBusy(current)) return
    if (Date.now() >= deadline) {
      throw new HttpError(409, 'stop-timeout', 'the running turn did not stop in time')
    }
  }
}

async function deleteTarget(ctx, sessionId, body) {
  // Two shapes: one target (`mode` + address) or a multi-select batch
  // (`targets`). Both end in the SAME append path - a batch is just several
  // disjoint range replaces landed back to back.
  const batch = Array.isArray(body.targets)
  if (batch && body.targets.length === 0) throw new HttpError(400, 'invalid', 'targets must not be empty')
  const mode = typeof body.mode === 'string' ? body.mode : ''
  if (!batch && !MODES.has(mode)) throw new HttpError(400, 'invalid', 'mode must be message, step, reply or turn')
  const session = await resolveSession(ctx, sessionId)
  if (!session || typeof session.append !== 'function') {
    throw new HttpError(409, 'session-not-active', 'the session is not open in DSH')
  }
  let events = await readEvents(ctx, sessionId)
  if (!events) throw new HttpError(404, 'session-not-found', 'no session log for this id')
  if (isBusy(events)) {
    // A running turn is stopped first (the dialog says so), then the delete
    // proceeds against the post-stop log.
    await stopActiveTurn(ctx, sessionId, events)
    events = await readEvents(ctx, sessionId)
    if (!events) throw new HttpError(404, 'session-not-found', 'no session log for this id')
    if (isBusy(events)) throw new HttpError(409, 'busy', 'the session is still working')
  }

  const surfaceNodes = surfaceOf(ctx, sessionId, events)
  let plans
  try {
    plans = batch
      ? planBatch(events, surfaceNodes, body.targets)
      : [
          planRange(events, surfaceNodes, {
            mode,
            seq: typeof body.seq === 'number' ? body.seq : undefined,
            messageId: typeof body.messageId === 'string' ? body.messageId : undefined,
            turn: typeof body.turn === 'number' ? body.turn : undefined,
          }),
        ]
  } catch (error) {
    if (error instanceof PlanError) {
      const status = error.code === 'not-deletable' || error.code === 'invalid' ? 400 : 409
      throw new HttpError(status, error.code, error.message)
    }
    throw error
  }

  // The window may also cover nodes that belong to no part of the target (a
  // foreign injected row, say). Deleting them is not refused - it is a decision
  // the user must make explicitly: without `force` the route reports how many
  // there are, and the client turns that into a second, forced confirmation.
  const foreignCount = plans.reduce((sum, plan) => sum + plan.foreign.length, 0)
  if (foreignCount > 0 && body.force !== true) {
    throw new HttpError(409, 'range-not-clean', `the window would also remove ${foreignCount} unrelated node(s)`, { foreign: foreignCount })
  }

  // The live surface is the append authority; a node that vanished between the
  // read and this check means another writer landed first. Every window is
  // checked before the first append, so a batch can never land half of itself.
  for (const plan of plans) {
    for (const seq of plan.shadowed) {
      if (!surfaceNodes.includes(seq)) throw new HttpError(409, 'stale', 'the session changed, retry')
    }
  }

  // The carrier must be a turn-less `user/message`.
  //
  // Opening a synthetic turn+step to host a model-invisible empty
  // `system/message` corrupts the log: the agent loop advances its turn counter
  // only from the turns it opens itself, so its next real turn reuses the
  // number this plugin burned (`turn/start does not open the expected turn` on
  // the next cold read) and every turn-number-keyed client hiding then swallows
  // the reused turn's rows. That failure was reproduced in production; do not
  // reintroduce a synthetic turn here.
  //
  // What the carrier holds depends on the installed pi-ai adapter: when it
  // drops empty user content (see {@link adapterDropsEmptyUserContent}) the
  // carrier is an empty content list and never reaches any model; otherwise the
  // safest accepted content is a single ZERO-WIDTH SPACE (a readable marker
  // like "[deleted]" is quoted back by the model, and empty content is refused
  // by gateways whose adapter predates that skip).
  const replacements = []
  const hidden = []
  const landedShadowed = []
  const landedResidues = []
  const silent = silentCarrierFor(ctx, events)
  // 标注（给日志读者用的“注释”，不是替换语义）：整轮删除才会让可见轮号与日志轮号
  // 分叉，所以只有 `mode: 'turn'` 成为墓碑（tombstone）。`deleteIndex` 是这条记录的
  // 序号，配合 `deletedTurn` 足以复原“可见轮 ↔ 日志轮”的映射：
  //   可见轮(L) = L − #{ 已删日志轮 < L }
  let deleteOrdinal = 0
  for (const event of events) {
    if (event?.data?.source?.kind === `plugin:${PLUGIN_ID}` && Number.isSafeInteger(event?.data?.source?.deletedTurn)) deleteOrdinal += 1
  }
  // Ascending surface order, so each append is validated against a log the
  // previous one already changed - the windows are disjoint, so a later
  // window's anchors are untouched by an earlier append.
  for (const plan of plans) {
    // 一条载体一条注释；整轮删除才递增墓碑序号（同一批里的多轮删除必须各占一个号）。
    const carrierSource = { kind: `plugin:${PLUGIN_ID}`, op: 'delete', turn: plan.turn }
    if (plan.mode === 'turn') {
      deleteOrdinal += 1
      carrierSource.deletedTurn = plan.turn
      carrierSource.deleteIndex = deleteOrdinal
    }
    let replacement
    try {
      replacement = session.append(
        'user/message',
        {
          id: randomUUID(),
          role: 'user',
          content: silent ? [] : [{ type: 'text', text: '\u200b' }],
          // v4 format: plugin wrappers are retired; the producer kind carries the id.
          // `op` / `turn` 让任何读者一眼看出“谁、第几轮、删了什么”；整轮删除额外写
          // `deletedTurn` + `deleteIndex`，它是可见轮号与日志轮号之间的唯一桥梁。
          source: carrierSource,
        },
        {
          surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
          sourceEventSeqs: plan.shadowed,
        },
      )
    } catch (error) {
      // A window refused after an earlier one already landed: report it as a
      // partial batch instead of pretending nothing happened, so the client can
      // re-read the log and show the truth. The landed windows are still
      // deletions - purge their payloads too, best-effort (fork purge).
      if (replacements.length > 0) {
        await flushSession(ctx, session).catch(() => undefined)
        try {
          await purgeDeletedEvents(ctx, sessionId, [...landedShadowed, ...landedResidues, ...replacements])
        } catch (purgeError) {
          console.error(`[dsh-delete-turn] purge FAILED (partial, sessionId=${sessionId}): ${String((purgeError && purgeError.message) || purgeError)}`)
        }
        throw new HttpError(409, 'partial', `only ${replacements.length} of ${plans.length} window(s) landed: ${String((error && error.message) || error)}`, {
          landed: replacements.length,
          total: plans.length,
        })
      }
      throw new HttpError(409, 'stale', `the surface refused the replacement: ${String((error && error.message) || error)}`)
    }
    replacements.push(replacement.seq)
    // 残余行（fork 补丁）：窗口内非 surface 事件计入隐藏台账，RESIDUE_TYPES 进 purge 名单。
    const { extras, residues } = computeWindowExtras(events, plan)
    landedShadowed.push(...plan.shadowed)
    landedResidues.push(...residues)
    for (const seq of plan.shadowed) hidden.push({ seq, mode: plan.mode, replacement: replacement.seq })
    for (const seq of extras) hidden.push({ seq, mode: plan.mode, replacement: replacement.seq })
  }
  const flush = await flushSession(ctx, session)

  // 真删除 purge（fork 独有，上游 0.2.8 完全没有）：活体 log 原地 redact +
  // 磁盘 zstd 帧级重写 + projcache 清理。载体正文一并无痕。
  // 失败绝不静默：进响应体 + console.error（2026-10-11 事故教训）。
  let purged
  try {
    purged = await purgeDeletedEvents(ctx, sessionId, [...landedShadowed, ...landedResidues, ...replacements])
  } catch (error) {
    const msg = String((error && error.message) || error)
    purged = { redacted: [], diskRewritten: false, error: msg }
    console.error(`[dsh-delete-turn] purge FAILED (sessionId=${sessionId}, shadowed=${JSON.stringify(landedShadowed)}): ${msg}`)
  }

  return {
    replacementSeq: replacements[replacements.length - 1],
    ...(replacements.length > 1 ? { replacements } : {}),
    ...flush,
    purged,
    hidden,
  }
}


// --- queue (unsent messages) -------------------------------------------------

/**
 * 撤回一条「还没落盘」的排队/插队消息。
 *
 * 这类消息只在宿主的输入队列里（agent inbox 的 nextTurn/nextStep），日志里
 * 没有 `user/message`，所以按轮次删除的路径碰不到它们。客户端从 GET /queue
 * 拿到权威 itemId 后带上来，这里按 id 调 sessionController 的
 * `updateQueue({ sessionId, itemId, action: { kind: 'remove' } })`。
 *
 * @param {object} ctx - cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @param {string} itemId - 队列项 id（agent inbox 消息 id）。
 * @returns {Promise<{ itemId: string }>} 被撤回的队列项 id。
 */
async function recallQueueItem(ctx, sessionId, itemId) {
  if (typeof itemId !== 'string' || itemId === '') {
    throw new HttpError(400, 'invalid', 'itemId required')
  }
  const controller = ctx.get('sessionController')
  if (!controller || typeof controller.updateQueue !== 'function') {
    throw new HttpError(409, 'unsupported', 'sessionController.updateQueue is unavailable')
  }
  let lastError
  try {
    const result = await controller.updateQueue({ sessionId, itemId, action: { kind: 'remove' } })
    if (result === undefined || result.ok !== false) return { itemId }
    lastError = result.error
  } catch (error) {
    lastError = error
  }
  throw new HttpError(404, 'not-queued', `no queued message matches this row: ${String(lastError && lastError.message ? lastError.message : lastError ?? '')}`)
}

/**
 * 读一个会话的输入队列（agent inbox 的 nextTurn/nextStep）。
 *
 * 排队/插队条目只存在于 live Agent 的 inbox 里；冷会话没有（也不会有
 * pending 气泡），直接返回空表，避免 resolveAgent 把冷会话白白拉起来。
 *
 * @param {object} ctx - cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<Array<{ itemId: string, target: string, text: string }>>}
 */
async function queueItemsOf(ctx, sessionId) {
  if (!findLiveSession(ctx, sessionId)) return []
  const controller = ctx.get('sessionController')
  if (!controller || typeof controller.resolveAgent !== 'function') return []
  let agent
  try {
    const result = await controller.resolveAgent(sessionId)
    agent = result && result.agent
  } catch {
    return []
  }
  const inbox = agent && agent.inbox
  if (!inbox) return []
  const items = []
  const collect = (list, target) => {
    if (!Array.isArray(list)) return
    for (const message of list) {
      if (!message || typeof message.id !== 'string' || message.id === '') continue
      items.push({ itemId: message.id, target, text: messageTextOf(message) })
    }
  }
  collect(inbox.nextTurn, 'nextTurn')
  collect(inbox.nextStep, 'nextStep')
  return items
}

/** The plain-text projection of one queued user message (text blocks only). */
function messageTextOf(message) {
  const blocks = Array.isArray(message.content) ? message.content : []
  return blocks
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text !== '')
    .join('\n')
    .trim()
}

// --- http --------------------------------------------------------------------

function isLoopbackAddress(address) {
  if (typeof address !== 'string' || address.length === 0) return false
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || address.startsWith('127.')
}

function isLocalHostHeader(host) {
  if (typeof host !== 'string' || host.length === 0) return false
  const name = host.split(':')[0].replace(/^\[|\]$/g, '').toLowerCase()
  return name === 'localhost' || name === '127.0.0.1' || name === '::1'
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    // fork 修复（mobile gzip 事故）：写死 content-length 会在宿主 gzip 中间层
    // 二次改写响应头时抛 ERR_HTTP_HEADERS_SENT。不写 length，禁中间层转码即可。
    'cache-control': 'no-transform',
  })
  res.end(payload)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      if (data.length > 1e6) req.destroy()
    })
    req.on('end', () => resolve(data))
    req.on('error', reject)
    req.on('aborted', () => reject(new Error('aborted')))
  })
}

// Context rewriting is destructive for the model: loopback socket, loopback
// Host header, and a same-origin check when the browser sends Origin.
function guard(req, res) {
  if (!isLoopbackAddress(req.socket && req.socket.remoteAddress)) {
    sendJson(res, 403, { ok: false, code: 'forbidden', error: 'loopback only' })
    return false
  }
  const host = req.headers.host
  if (!isLocalHostHeader(host)) {
    sendJson(res, 403, { ok: false, code: 'forbidden', error: 'unexpected host' })
    return false
  }
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin.length > 0) {
    let originHost = null
    try {
      originHost = new URL(origin).host
    } catch {
      originHost = null
    }
    if (originHost !== host) {
      sendJson(res, 403, { ok: false, code: 'forbidden', error: 'cross-origin request' })
      return false
    }
  }
  return true
}

function sessionIdFromQuery(url) {
  try {
    const value = new URL(url, 'http://localhost').searchParams.get('sessionId') || ''
    return value.trim()
  } catch {
    return ''
  }
}

function requireSessionId(value) {
  if (!value) throw new HttpError(400, 'invalid', 'sessionId required')
  if (!SESSION_ID_RE.test(value)) throw new HttpError(400, 'invalid', 'invalid session id')
  return value
}

// --- plugin ------------------------------------------------------------------

export function apply(ctx, options = {}) {
  // The physical writer is owned by this plugin (src/physical-writer.js); the
  // old `ctx.get('sessionPhysicalExcision')` handle from another plugin is gone.
  // `options.physicalWriter` is a test seam only: production always builds the
  // local writer from this context.
  const physicalWriter = options.physicalWriter ?? createPhysicalWriter(ctx)
  const registerRoutes = (webServer, fiber) => {
    fiber.effect(() =>
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/state`,
        handler: async (req, res) => {
          if (!guard(req, res)) return
          if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, code: 'method', error: 'GET only' })
            return
          }
          try {
            const sessionId = requireSessionId(sessionIdFromQuery(req.url))
            sendJson(res, 200, { ok: true, ...(await stateOf(ctx, sessionId)) })
          } catch (error) {
            const status = error instanceof HttpError ? error.status : 500
            const code = error instanceof HttpError ? error.code : 'internal'
            const details = error instanceof HttpError && error.details !== undefined ? { details: error.details } : {}
            sendJson(res, status, { ok: false, code, error: String((error && error.message) || error), ...details })
          }
        },
      }),
    )

    fiber.effect(() =>
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/queue`,
        handler: async (req, res) => {
          if (!guard(req, res)) return
          if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, code: 'method', error: 'GET only' })
            return
          }
          try {
            const sessionId = requireSessionId(sessionIdFromQuery(req.url))
            sendJson(res, 200, { ok: true, queue: await queueItemsOf(ctx, sessionId) })
          } catch (error) {
            const status = error instanceof HttpError ? error.status : 500
            const code = error instanceof HttpError ? error.code : 'internal'
            sendJson(res, status, { ok: false, code, error: String((error && error.message) || error) })
          }
        },
      }),
    )

    fiber.effect(() =>
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/delete-physical`,
        handler: async (req, res) => {
          if (!guard(req, res)) return
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' })
            return
          }
          let body = {}
          try {
            const raw = await readBody(req)
            if (raw) body = JSON.parse(raw)
          } catch {
            sendJson(res, 400, { ok: false, code: 'invalid', error: 'malformed JSON body' })
            return
          }
          try {
            if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid', 'expected a JSON object', { reason: 'invalid-request' })
            const sessionId = requireSessionId(typeof body.sessionId === 'string' ? body.sessionId.trim() : '')
            // Local exact writer (src/physical-writer.js). A missing writer can
            // only mean a broken build, so keep the historical 409.
            if (physicalWriter?.version !== 1 || typeof physicalWriter.exact !== 'function') throw new HttpError(409, 'physical-unavailable', 'physical excision service unavailable', { reason: 'service-unavailable' })
            if (typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)) throw new HttpError(409, 'stale', 'missing exact history revision', { reason: 'missing-revision' })
            const physical = await physicalWriter.exact(sessionId, (events, nodes) => {
              if (body.revision !== physicalRevision(events, nodes)) throw new HttpError(409, 'stale', 'the session changed before deletion', { reason: 'session-changed' })
              return planDurableSelection(events, nodes, body)
            })
            if (physical?.ok !== true) {
              /* 规划器拒绝时按坐标重试一次：它对「被压缩摘要遮住的行」「机器注入行」
                 这类目标过于保守，而这些行磁盘上确实存在。判定权交给切除引擎与宿主校验。 */
              const willFallback = typeof physicalWriter.purge === 'function' && isCoveredTarget(physical)
              logReject(sessionId, body, physical, willFallback)
              if (willFallback) {
                const purged = await physicalWriter.purge(sessionId, body)
                if (purged?.ok === true) {
                  const removed = purged.stats?.removedRows
                  const s = Number.isSafeInteger(removed) && removed >= 0 ? { stats: { removedRows: removed } } : {}
                  sendJson(res, 200, { ok: true, physical: { ok: true, ...s }, via: 'coords' })
                  return
                }
                const fallback = physicalFailure(purged)
                logReject(sessionId, body, purged, 'coords-failed')
                sendJson(res, 409, { ok: false, code: fallback.code, error: fallback.code, details: fallback.details })
                return
              }
              const { code, details } = physicalFailure(physical)
              sendJson(res, 409, { ok: false, code, error: code, details })
              return
            }
            const removedRows = physical.stats?.removedRows
            const stats = Number.isSafeInteger(removedRows) && removedRows >= 0 ? { stats: { removedRows } } : {}
            sendJson(res, 200, { ok: true, physical: { ok: true, ...stats } })
          } catch (error) {
            if (error instanceof HttpError) {
              sendJson(res, error.status, { ok: false, code: error.code, error: error.code, details: error.details ?? { reason: 'invalid-request' } })
            } else {
              // An exception from the service need not be pre-commit.
              sendJson(res, 500, { ok: false, code: 'commit-unknown', error: 'commit-unknown', details: { reason: 'unexpected-failure' } })
            }
          }
        },
      }),
    )
    fiber.effect(() =>
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/delete-suffix`,
        handler: async (req, res) => {
          if (!guard(req, res)) return
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' })
            return
          }
          let body = {}
          try {
            const raw = await readBody(req)
            if (raw) body = JSON.parse(raw)
          } catch {
            sendJson(res, 400, { ok: false, code: 'invalid', error: 'malformed JSON body' })
            return
          }
          try {
            if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid', 'expected a JSON object', { reason: 'invalid-request' })
            const sessionId = requireSessionId(typeof body.sessionId === 'string' ? body.sessionId.trim() : '')
            // Same local writer as /delete-physical; a missing truncate can only
            // mean a broken build, so keep the historical 409.
            if (physicalWriter?.version !== 1 || typeof physicalWriter.truncate !== 'function') throw new HttpError(409, 'physical-unavailable', 'physical excision service unavailable', { reason: 'service-unavailable' })
            if (typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)) throw new HttpError(409, 'stale', 'missing exact history revision', { reason: 'missing-revision' })
            const turn = Number(body.turn)
            if (!Number.isSafeInteger(turn) || turn < 1) throw new HttpError(400, 'invalid', 'turn must be a positive integer', { reason: 'invalid-request' })
            const physical = await physicalWriter.truncate(sessionId, turn, (events, nodes) => {
              if (body.revision !== physicalRevision(events, nodes)) throw new HttpError(409, 'stale', 'the session changed before deletion', { reason: 'session-changed' })
            })
            if (physical?.ok !== true) {
              const { code, details } = physicalFailure(physical)
              sendJson(res, 409, { ok: false, code, error: code, details })
              return
            }
            const removedRows = physical.stats?.removedRows
            const stats = Number.isSafeInteger(removedRows) && removedRows >= 0 ? { stats: { removedRows } } : {}
            sendJson(res, 200, { ok: true, physical: { ok: true, ...stats } })
          } catch (error) {
            if (error instanceof HttpError) {
              sendJson(res, error.status, { ok: false, code: error.code, error: error.code, details: error.details ?? { reason: 'invalid-request' } })
            } else {
              sendJson(res, 500, { ok: false, code: 'commit-unknown', error: 'commit-unknown', details: { reason: 'unexpected-failure' } })
            }
          }
        },
      }),
    )
    fiber.effect(() =>
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/queue-remove`,
        handler: async (req, res) => {
          if (!guard(req, res)) return
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' })
            return
          }
          let body = {}
          try {
            const raw = await readBody(req)
            if (raw) body = JSON.parse(raw)
          } catch {
            sendJson(res, 400, { ok: false, code: 'invalid', error: 'malformed JSON body' })
            return
          }
          try {
            const sessionId = requireSessionId(typeof body.sessionId === 'string' ? body.sessionId.trim() : '')
            const result = await recallQueueItem(ctx, sessionId, typeof body.itemId === 'string' ? body.itemId : '')
            sendJson(res, 200, { ok: true, ...result })
          } catch (error) {
            const status = error instanceof HttpError ? error.status : 500
            const code = error instanceof HttpError ? error.code : 'internal'
            sendJson(res, status, { ok: false, code, error: String((error && error.message) || error) })
          }
        },
      }),
    )

  }

  const webServer = ctx.get('webServer')
  if (webServer) {
    registerRoutes(webServer, ctx)
  } else {
    ctx.inject(['webServer'], (sub) => registerRoutes(sub.webServer, sub))
  }
}
