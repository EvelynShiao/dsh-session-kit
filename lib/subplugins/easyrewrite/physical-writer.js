// dsh-delete-turn - local physical writer (真删除 的即时物理删行).
//
// Ported from the DEPLOYED dsh-session-kit build
// (node_modules/dsh-session-kit/lib/index.js: installPhysicalExcisionService ->
// physicallyExciseLive and its helpers). This plugin used to require that
// service through `ctx.get('sessionPhysicalExcision')`; the port makes the
// exact route self-contained so dsh-delete-turn no longer depends on another
// plugin being installed, enabled and exposed.
//
// The port keeps the original semantics byte-for-byte where it matters:
//   • require a live session whose agent is idle/idle with an empty inbox;
//   • run the planner inside agent.runMaintenance, on a durable snapshot;
//   • flush, re-check the snapshot did not change, then commit in place;
//   • rebuild + validate through the shipped host formatter and
//     Session.fromRestore before the file is touched;
//   • verify the written rows, the in-memory log and the writer cursor.
// Only imports and cordis lookups changed: the excision engine and the
// excision guard are vendored copies under ./vendor (they only use node
// built-ins), and services are resolved with ctx.get() like the rest of this
// plugin instead of relying on opencordis injection.
//
// Failure reasons are part of this plugin's public contract: the HTTP route
// maps them through physical-failure.js, so the strings below must not drift
// from the deployed kit's.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { decodeSessionBuffer, encodeSessionBuffer, exciseSessionBuffer } from './vendor/excise.js'
import { removedMessageIdentities, stageExcisionGuard } from './vendor/excision-guard.js'
import { sessionRuntime } from '../../host-session.js'

const homeDir = () => process.env.DSH_HOME || join(homedir(), '.dsh')

function sessionEvents(session) {
  if (session === undefined || session === null) return []
  if (typeof session.snapshotEvents === 'function') {
    try {
      const value = session.snapshotEvents()
      return Array.isArray(value) ? value : []
    } catch {
      return []
    }
  }
  const legacy = session.events
  return Array.isArray(legacy) ? legacy : []
}

function hasInboxPending(agent) {
  const inbox = agent?.inbox
  if (inbox === undefined || inbox === null) return false
  if (typeof inbox.hasPending === 'function') {
    try {
      return inbox.hasPending() === true
    } catch {
      return false
    }
  }
  if (inbox.hasPending === true) return true
  return (Array.isArray(inbox.nextTurn) && inbox.nextTurn.length > 0)
    || (Array.isArray(inbox.nextStep) && inbox.nextStep.length > 0)
}

/* Resolve a session file path from a persistence list entry / header.
   Host 0.2.x returns snapshot objects `{ header, location, ... }`; locate()
   only accepts a header. Prefer the entry's own location, then locate(). */
function sessionFilePathOf(persistence, entry) {
  if (!entry) return undefined
  const direct = entry.location?.path ?? entry.header?.location?.path
  if (typeof direct === 'string' && direct.length > 0) return direct
  const header = entry.header ?? entry
  try {
    const loc = typeof persistence?.locate === 'function' ? persistence.locate(header) : undefined
    if (typeof loc?.path === 'string' && loc.path.length > 0) return loc.path
  } catch { /* fall through to the directory scan */ }
  return undefined
}

/* Locate the session file: persistence first, sessions directory scan second. */
function locateSessionFileFor(ctx, sessionId) {
  try {
    const persistence = ctx.get('sessionPersistence')
    const sessions = ctx.get('sessions')
    const livePath = sessionFilePathOf(persistence, sessions?.get?.(sessionId)?.header)
    if (livePath && existsSync(livePath)) return livePath
    if (persistence && typeof persistence.list === 'function' && persistence.list.constructor?.name !== 'AsyncFunction') {
      const entries = persistence.list()
      if (!Array.isArray(entries)) entries?.catch?.(() => {})
      const list = Array.isArray(entries) ? entries : []
      const meta = list.find((e) => e?.id === sessionId || e?.header?.id === sessionId)
      const p = sessionFilePathOf(persistence, meta)
      if (p && existsSync(p)) return p
    }
  } catch { /* fall through to the directory scan */ }
  const root = join(homeDir(), 'sessions')
  let workspaces = []
  try { workspaces = readdirSync(root) } catch { return undefined }
  const bare = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId
  const wanted = new Set([sessionId, `session-${bare}`])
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

/* The shipped persistence validator, not a profile-local duplicate or a test
   resolver. Electron points at resources/app.asar/dsh; elsewhere the host's
   DSH_INSTALL_DIR is authoritative (that is the layout the desktop app uses). */
let nativeHost
function hostNative() {
  if (nativeHost === undefined) {
    const desktopRoot = process.versions.electron && typeof process.resourcesPath === 'string'
      ? join(process.resourcesPath, 'app.asar', 'dsh') : undefined
    const installDir = desktopRoot && existsSync(join(desktopRoot, 'package.json'))
      ? desktopRoot : process.env.DSH_INSTALL_DIR
    const hostRequire = installDir ? createRequire(join(installDir, 'package.json')) : createRequire(import.meta.url)
    /* 0.3.0-rc.1 移除了 @deepseek-ai/dsh-session-format-v3-to-v4；拿不到就交给
       restoreDetached 里的 checkSessionLog 做等价校验（header + 逐条事件 + 继承切点）。 */
    let restore = null
    try {
      const mod = hostRequire('@deepseek-ai/dsh-session-format-v3-to-v4')
      restore = typeof mod?.restoreReleasedV4Artifact === 'function' ? mod.restoreReleasedV4Artifact : null
    } catch { restore = null }
    const session = hostRequire('@deepseek-ai/dsh-session')
    /* 0.3.0 起 Session 类搬去 @deepseek-ai/dsh-session-store 且 fromRestore 被删，
       两代的差异收在 host-session.js 里，这里只取能力。 */
    const runtime = sessionRuntime()
    nativeHost = { restore, KNOWN_SESSION_EVENT_TYPES: session.KNOWN_SESSION_EVENT_TYPES, runtime }
  }
  return nativeHost
}

function validateExcisedArtifact(decoded, inheritedEventCount = 0) {
  const { type: _frameType, ...header } = decoded.header
  const native = hostNative()
  if (native.restore) native.restore({ header, events: decoded.rows, inheritedEventCount }, native.KNOWN_SESSION_EVENT_TYPES)
  return native.runtime.restoreDetached(header.id, decoded.rows, header, inheritedEventCount)
}

/* Commit the excised log: verify, temporary backup, sync lock, guard, write,
   re-read row count, then destroy the backup (a backup would keep the erased
   payload on disk). */
function writeExcisedFile(file, out, expectedRows, sessionId, expectedInput) {
  const bak = `${file}.bak-excise-${Date.now()}`
  let backupMade = false
  let undoGuard
  let writeStarted = false
  const home = homeDir()
  const syncDir = join(home, 'dsh-sync')
  const syncLock = join(syncDir, '.lock')
  let holdsSyncLock = false
  try {
    // Cooperate with the sync plugin's existing cross-process lock, including older builds.
    mkdirSync(syncDir, { recursive: true })
    writeFileSync(syncLock, String(process.pid), { flag: 'wx' })
    holdsSyncLock = true
    const current = readFileSync(file)
    if (!expectedInput || !current.equals(expectedInput)) throw new Error('session file changed before excision commit')
    const decodedOut = decodeSessionBuffer(out)
    const cutOut = decodedOut.rows.findLastIndex((e) => e.type === 'session/end-seed' && e.data?.inherited)
    validateExcisedArtifact(decodedOut, cutOut >= 0 ? cutOut : 0)
    const removed = removedMessageIdentities(decodeSessionBuffer(current).rows, decodedOut.rows)
    copyFileSync(file, bak)
    backupMade = true
    undoGuard = stageExcisionGuard(home, sessionId, removed)
    writeStarted = true
    writeFileSync(file, out)
    const check = decodeSessionBuffer(readFileSync(file))
    if (check.rows.length !== expectedRows) throw new Error(`excise 落盘行数 ${check.rows.length} != ${expectedRows}`)
    rmSync(bak, { force: true })
  } catch (error) {
    let restored = !writeStarted
    if (writeStarted) {
      try { copyFileSync(bak, file); restored = true } catch { /* Keep backup and guard if restoration fails. */ }
    }
    if (restored) {
      try { undoGuard?.() } catch (guardError) { exciseLog(`guard rollback ${sessionId}: ${guardError?.message ?? guardError}`) }
      if (backupMade) try { rmSync(bak, { force: true }) } catch { /* ignore */ }
    }
    throw error
  } finally {
    if (holdsSyncLock) {
      try { rmSync(syncLock, { force: true }) } catch (error) { exciseLog(`sync lock release ${sessionId}: ${error?.message ?? error}`) }
    }
  }
}

const SURFACE_EVENT_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])
const OWN_CARRIER_KINDS = new Set(['dsh-session-kit-turns-del', 'dsh-delete-turn'])
/* Older carriers may omit shadowed nodes their surface window still covers.
   Range decides visibility, so completing our own carriers' source list does
   not change what is shown; foreign carriers stay fail-closed. */
function repairReplacementSources(rows) {
  const surface = []
  let repaired = 0
  for (const event of rows) {
    if (!SURFACE_EVENT_TYPES.has(event.type)) continue
    if (event.surfaceOp === 'append') { surface.push(event.seq); continue }
    const op = event.surfaceOp
    if (!op || typeof op !== 'object') { surface.push(event.seq); continue }
    const first = surface.indexOf(op.startSeq)
    const last = surface.indexOf(op.endSeq)
    if (first < 0 || last < first) { surface.push(event.seq); continue }
    const shadowed = surface.slice(first, last + 1)
    const flat = []
    for (const item of Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []) {
      if (Array.isArray(item)) flat.push(...item); else flat.push(item)
    }
    const missing = shadowed.filter((seq) => !flat.includes(seq))
    const kind = String(event.data?.source?.kind ?? '').replace(/^plugin:/, '')
    if (missing.length > 0 && OWN_CARRIER_KINDS.has(kind)) {
      event.sourceEventSeqs = [...new Set([...flat, ...shadowed])].sort((a, b) => a - b)
      repaired += 1
    }
    surface.splice(first, last - first + 1, event.seq)
  }
  return repaired
}

function pendingExciseFile() {
  return join(homeDir(), 'storages', 'dsh_session_kit_pending_excise.json')
}

/* Background excise log: only skip/failure/completion facts. */
function exciseLog(line) {
  try {
    const file = join(homeDir(), 'dsh-session-kit-excise.log')
    try { if (statSync(file).size > 512 * 1024) writeFileSync(file, '') } catch { /* first write */ }
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`)
  } catch { /* logging must never break a delete */ }
}

/* Delete the host's on-disk projection cache for this session: it caches
   turnOutline / titleInput / userQuestions, i.e. body summaries. */
function dropProjectionCache(sessionId) {
  const home = homeDir()
  const bare = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId
  const dir = join(home, 'storages', 'session_projcache', 'sessions')
  let dropped = 0
  for (const name of new Set([`${sessionId}.json`, `${bare}.json`])) {
    try { if (existsSync(join(dir, name))) { rmSync(join(dir, name), { force: true }); dropped += 1 } } catch { /* one cache file must not block */ }
  }
  return dropped
}

/* Remove a session from the pending-excise ledger (the in-place path does not
   need the background consumer for it). */
function removePendingExcise(sessionId) {
  try {
    const file = pendingExciseFile()
    if (!existsSync(file)) return
    const list = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(list)) return
    const next = list.filter((item) => item?.id !== sessionId)
    if (next.length !== list.length) writeFileSync(file, JSON.stringify(next))
  } catch { /* the consumer drops turns that no longer exist anyway */ }
}

function hasPendingExcision(sessionId) {
  try {
    const list = JSON.parse(readFileSync(pendingExciseFile(), 'utf8'))
    return !Array.isArray(list) || list.some((item) => item?.id === sessionId && item.turns?.length)
  } catch (error) { return error?.code !== 'ENOENT' }
}

/* Legacy post-tombstone switch (default off); strict callers never use it. */
function physicalExciseEnabled() {
  try {
    const file = join(homeDir(), 'storages', 'dsh_session_kit_physical_excise.json')
    if (!existsSync(file)) return false
    const value = JSON.parse(readFileSync(file, 'utf8'))
    return value?.enabled === true
  } catch { return false }
}

/* In-place physical excision (真删行): compute the new file, rebuild + validate
   it, commit, then move the live Session and the writer cursor onto it. Any
   unavailable step returns ok:false instead of writing a half-updated session. */
async function physicallyExciseLive(ctx, sessionId, turns, { signal, strict = false, idle = false, exactSeqs } = {}) {
  const wanted = [...new Set((Array.isArray(turns) ? turns : []).map(Number).filter(Number.isSafeInteger))]
  if (!wanted.length && !exactSeqs?.length) return { ok: false, reason: 'no-targets' }
  // This flag controls the legacy post-tombstone path only. Strict callers
  // explicitly request physical excision and never fall back to that path.
  if (!strict && !idle && !physicalExciseEnabled()) return { ok: false, reason: 'disabled' }

  const agents = ctx.get('agents')
  const sessions = ctx.get('sessions')
  const agent = agents?.get?.(sessionId)
  if (agent === undefined) return { ok: false, reason: 'not-live' }
  /* Never edit the file while a turn is running: the model is still appending
     to the same Session and swapping its log would tear it. */
  if (agent.status === 'running') return { ok: false, reason: 'agent-running' }

  const persistence = ctx.get('sessionPersistence')
  const handle = persistence?.tracker?.writers?.get?.(sessionId)
  const live = sessions?.get?.(sessionId)
  /* 硬前提只有 live（内存实例必须跟着换）；写句柄只是宿主记账游标，没有就没得修。 */
  if (live === undefined) return { ok: false, reason: 'not-live' }
  const file = locateSessionFileFor(ctx, sessionId)
  if (!file || !existsSync(file)) return { ok: false, reason: 'no-file' }

  const initialLength = live.log?.length
  const initialLast = live.log?.at(-1)
  // Old background entries address reused turn numbers. Do not renumber under one.
  if (strict && hasPendingExcision(sessionId)) return { ok: false, reason: 'legacy-excision-pending' }
  if (idle && (!signal || !Array.isArray(live.log) || (handle !== undefined && !handle.state) || hasInboxPending(agent))) {
    return { ok: false, reason: 'session-not-quiescent' }
  }
  if (strict && !idle && (!signal || agent.phase?.kind !== 'maintenance' || !Array.isArray(live.log) || (handle !== undefined && !handle.state) || hasInboxPending(agent))) {
    return { ok: false, reason: 'session-not-quiescent' }
  }
  /* ① compute the new file first (no write; a failure changes nothing) */
  let excised
  let targets
  let expectedInput
  try {
    const buf = expectedInput = readFileSync(file)
    const decoded = decodeSessionBuffer(buf)
    const rows = decoded.rows
    /* An inherited prefix is not refused outright: deleting to the end removes
       the inherited marker with the tail boundary, leaving a self-contained
       log. Only log it here; rebuild and the host gate decide. */
    if ((strict || idle) && Number(handle?.state?.inheritedEventCount ?? 0) !== 0) {
      exciseLog(`suffix ${sessionId}: inherited prefix ${handle?.state?.inheritedEventCount}; candidate must consume its marker`)
    }
    if (strict && (rows.length !== initialLength || rows.some((e, i) => JSON.stringify(e) !== JSON.stringify(live.log[i])))) {
      return { ok: false, reason: 'durable-snapshot-mismatch-or-inherited-prefix' }
    }
    /* The idle channel avoids per-row stringify on large sessions: row count +
       tail event fingerprint; the commit re-check still guards the rest. */
    if (idle && (rows.length !== initialLength || rows.at(-1) !== initialLast)) {
      return { ok: false, reason: 'durable-snapshot-mismatch-or-inherited-prefix' }
    }
    const headerFrame = decoded.headerFrame
    const present = new Set(rows.filter((e) => e.type === 'turn/start').map((e) => e.data?.turn))
    targets = wanted.filter((t) => present.has(t))
    if (exactSeqs && targets.length !== wanted.length) return { ok: false, reason: 'exact-turns-changed' }
    if (!targets.length && !exactSeqs) return { ok: true, stats: { removedRows: 0, removedTurns: [], rowsBefore: rows.length, rowsAfter: rows.length }, cursor: handle?.state?.cursor ?? null }
    /* Deleting everything (single turn, or turn 1): a full excision takes the
       system head with it and the gate refuses to load. That is not a broken
       file but an empty session — emit a header-only log the host can load. */
    const remainingTurns = [...present].filter((t) => !targets.includes(t))
    if (remainingTurns.length === 0 && !exactSeqs) {
      // A blank transcript is not a blank configuration. Keep only standalone
      // selection events; all old request headers, prompts and answers are removed.
      const seed = strict ? rows.filter((e) => (e.type === 'model/selection' || e.type === 'agent-preset/selected') && e.surfaceOp === undefined)
        .map((e, seq) => ({ ...e, seq })) : []
      excised = {
        buf: encodeSessionBuffer(headerFrame, seed),
        stats: { removedRows: rows.length - seed.length, removedTurns: targets, rowsBefore: rows.length, rowsAfter: seed.length }
      }
    } else {
      excised = exciseSessionBuffer(buf, exactSeqs ? [] : targets, exactSeqs ? { exactSeqs, renumberRemovedTurns: true } : {})
    }
  } catch (error) {
    return { ok: false, reason: `excise: ${error?.message ?? error}` }
  }
  const stats = excised.stats

  /* ② rebuild a Session from the new log (the host's fromRestore validates
     gates and shapes completely) */
  let rebuilt
  try {
    const decoded = decodeSessionBuffer(excised.buf)
    if (repairReplacementSources(decoded.rows) > 0) {
      excised = { buf: encodeSessionBuffer(decoded.headerFrame, decoded.rows), stats }
    }
    /* Do not reuse the old ledger value: a suffix delete can cut the inherited
       marker together with the tail boundary. The self-contained cut is the
       INDEX of the candidate's last inherited marker, else 0. */
    const cutMarker = decoded.rows.findLastIndex((e) => e.type === 'session/end-seed' && e.data?.inherited)
    rebuilt = validateExcisedArtifact(decoded, cutMarker >= 0 ? cutMarker : 0)
    // fromRestore ends its detached seed with a native boundary. In-place
    // editing does not start a new lifecycle, so discard only this new tail;
    // preserve any seed boundaries already present in the candidate.
    const tail = rebuilt.log.at(-1)
    if (rebuilt.log.length === decoded.rows.length + 1 && tail?.seq === decoded.rows.length &&
        tail.type === 'session/end-seed' && tail.surfaceOp === undefined &&
        tail.data && Object.keys(tail.data).length === 0) {
      rebuilt.log.pop()
    }
    if (rebuilt.log.length !== decoded.rows.length ||
        rebuilt.log.some((event, i) => JSON.stringify(event) !== JSON.stringify(decoded.rows[i]))) {
      throw new Error('native restore changed the excision candidate')
    }
  } catch (error) {
    exciseLog(`inplace-rebuild failed ${sessionId}: ${error?.message ?? error}`)
    return { ok: false, reason: `rebuild: ${error?.message ?? error}` }
  }

  // Restore/import awaited above. A send can enqueue during host maintenance;
  // never commit a snapshot whose tail or writer changed in the meantime.
  signal?.throwIfAborted()
  if (sessions?.get?.(sessionId) !== live || agents?.get?.(sessionId) !== agent || persistence.tracker?.writers?.get?.(sessionId) !== handle || live.log?.length !== initialLength || live.log?.at(-1) !== initialLast || (strict && !idle && (agent.phase?.kind !== 'maintenance' || hasInboxPending(agent)))) {
    return { ok: false, reason: 'session-changed-during-excision' }
  }
  /* ③ commit (verified re-read; auto-restored on failure) */
  try {
    writeExcisedFile(file, excised.buf, stats.rowsAfter, sessionId, expectedInput)
  } catch (error) {
    return { ok: false, reason: `write: ${error?.message ?? error}` }
  }

  /* ④ swap the in-memory instance: replace the log in place (keep the array
     reference others hold) and adopt the new surface */
  const previous = { logLen: live.log?.length ?? -1, cursor: handle?.state?.cursor }
  try {
    if (!Array.isArray(live.log)) throw new Error('session.log is not an array')
    live.log.length = 0
    for (const event of rebuilt.log) live.log.push(event)
    live.eventsSnapshot = undefined
    live.surfaceManager = rebuilt.surfaceManager
    /* The new SurfaceManager references rebuilt's own log array while appends
       go through live.log; they must be the same array or the next append
       fails with "session event seq N is not contiguous". */
    try { live.surfaceManager.log = live.log } catch { /* the self-check below covers it */ }
    live.firstLiveSeq = rebuilt.firstLiveSeq
    /* 0.3.0 起 Session 是 data-backed：snapshotEvents()/append() 都过 this.data，
       live.log 只是表层镜像。只换 log 不换 data，宿主读到的仍是术前事件，而
       surface.nodes 已是新的 → physicalRevision 对不上 → 后续删除/编辑恒 409 stale
       （2026-12-14 实测：同链上 projectionsReset 由 33 掉到 0，因为 0.3.0 的
       sessionProjections 不再暴露 registrations/cells）。换 data 后投影 cell 跟着
       新 data 走，等于自动重置；0.2.x 的 Session 没有 data 字段，这段自然跳过。 */
    if (live.data !== undefined && live.data !== null && rebuilt.data !== undefined && rebuilt.data !== null) {
      try {
        live.data.events = live.log
        live.data.eventsSnapshot = undefined
        live.data.view = undefined
        if (rebuilt.header) live.data.header = rebuilt.header
        live.data.inheritedEventCount = rebuilt.inheritedEventCount
      } catch { /* the self-check below covers it */ }
    }
    /* requestHeader()/requestContext() fold incrementally by log position. Replacing
       the log with a shorter one leaves headerFoldSeq beyond the new length, so the
       session keeps comparing against the pre-excision header: a matching provider
       silently skips the new request/header (dangling retries -> host refuses the
       log), a differing one logs a redundant change header on every request.
       2026-12-07 reproduced on the shipped Session class; clear both folds here. */
    live.headerFold = undefined
    live.headerFoldSeq = 0
    live.contextFold = undefined
    live.contextFoldSeq = 0
  } catch (error) {
    /* Instance swap failed but the file is already new — only a reload can fix
       this, so hand it back to the caller. */
    return { ok: false, reason: `swap: ${error?.message ?? error}`, fileWritten: true, stats }
  }

  /* ④.5 invalidate the host's incremental projections. They live in per-session
     WeakMap cells keyed by Session object and only learn from events; without
     this they keep the deleted turns (lastTurn stays at the old value and the
     next message opens a rejected prompt). Drop this session's cell from each
     registration so the next read replays the current log. */
  let projectionsReset = 0
  try {
    /* This plugin does not inject sessionProjections; a property read would
       throw "cannot get property without inject", ctx.get() is the safe read. */
    let registry
    try { registry = ctx.get?.('sessionProjections') } catch { registry = undefined }
    const registrations = registry?.registrations?.values?.()
    if (registrations) {
      for (const registration of registrations) {
        try {
          if (registration?.cells?.delete?.(live)) projectionsReset += 1
        } catch { /* one registration must not block the others */ }
      }
    }
  } catch { /* next real reload heals it */ }

  /* ④.6 move the agent's turn counter (phase.lastTurn): it decides the next
     turn number; leaving it alone makes turn numbers skip. Only in idle. */
  let turnCursor
  try {
    const currentAgent = agents?.get?.(sessionId)
    let maxTurn = 0
    for (const event of rebuilt.log) {
      if (event.type === 'turn/start' && Number.isSafeInteger(event.data?.turn) && event.data.turn > maxTurn) maxTurn = event.data.turn
    }
    if (currentAgent?.phase?.kind === 'idle' || currentAgent?.phase?.kind === 'maintenance') {
      // The Host closes over the actual maintenance object in its finally block.
      turnCursor = { from: currentAgent.phase.lastTurn, to: maxTurn }
      currentAgent.phase.lastTurn = maxTurn
    }
    /* Align the surface generation too: it decides whether a request's surface
       is considered stale. */
    try { if (typeof live.surface?.contentGeneration === 'number') currentAgent.requestSurfaceGeneration = live.surface.contentGeneration } catch { /* ignore */ }
  } catch { /* next reload heals it */ }

  /* ⑤ move the writer cursor ("written through N"); not doing this breaks the
     next write with a non-contiguous seq. */
  let cursorApplied = handle === undefined
  try {
    if (handle.state && typeof handle.state === 'object') {
      handle.state.cursor = stats.rowsAfter
      handle.observedLength = stats.rowsAfter
      cursorApplied = true
    }
  } catch { /* treated as failure below */ }
  if (!cursorApplied) {
    return { ok: false, reason: 'cursor-unavailable', fileWritten: true, stats }
  }

  /* ⑥ self-check: memory and disk agree, seq is contiguous, gate is clean */
  try {
    const check = decodeSessionBuffer(readFileSync(file))
    if (check.rows.length !== stats.rowsAfter) throw new Error(`行数不一致 ${check.rows.length} != ${stats.rowsAfter}`)
    if (!check.rows.every((event, index) => event.seq === index)) throw new Error('seq 不连续')
    if (live.log.length !== stats.rowsAfter) throw new Error(`内存 log ${live.log.length} != 文件 ${stats.rowsAfter}`)
    if (live.surfaceManager?.log !== live.log) throw new Error('surfaceManager 未绑定到 live.log（会导致下次 append 断号）')
  } catch (error) {
    return { ok: false, reason: `verify: ${error?.message ?? error}`, fileWritten: true, stats }
  }

  dropProjectionCache(sessionId)
  exciseLog(`inplace ${sessionId}: turns [${targets.join(',')}] -${stats.removedRows} rows → ${stats.rowsAfter}, cursor ${previous.cursor} → ${stats.rowsAfter}, projectionsReset=${projectionsReset}${turnCursor ? ', lastTurn→' + turnCursor.to : ''}`)
  return { ok: true, stats, mode: 'in-place', cursor: { from: previous.cursor, to: stats.rowsAfter }, projectionsReset }
}

/**
 * Build the exact-excision writer for this plugin.
 *
 * Same contract as the deployed kit's `sessionPhysicalExcision` service
 * ({ version: 1, exact(sessionId, planner) }) but owned locally: no ctx
 * service lookup and no dependency on another plugin being installed.
 *
 * @param {object} ctx - cordis context (services read through ctx.get()).
 * @returns {{ version: 1, exact(sessionId: string, planner: Function): Promise<object> }}
 */
export function createPhysicalWriter(ctx) {
  return {
    version: 1,
    async exact(sessionId, planner) {
      const sessions = ctx.get('sessions')
      const agents = ctx.get('agents')
      const session = sessions?.get?.(sessionId)
      const agent = agents?.get?.(sessionId)
      if (!session || agent?.session !== session || typeof agent.runMaintenance !== 'function') return { ok: false, reason: 'session-not-active' }
      if (agent.status !== 'idle' || agent.phase?.kind !== 'idle' || hasInboxPending(agent)) return { ok: false, reason: 'session-busy' }
      return agent.runMaintenance(async (signal) => {
        const events = sessionEvents(session)
        const plan = planner(events, [...session.surface.nodes])
        if (!plan?.ok || !plan.removeSeqs?.length) return { ok: false, reason: 'unsafe-selection', blockers: plan?.blockers ?? [] }
        const turns = events.filter((e) => e.type === 'turn/start' && plan.removeSeqs.includes(e.seq)).map((e) => e.data.turn)
        if (await sessions.flush(session) !== true) return { ok: false, reason: 'history-not-durable' }
        const current = sessionEvents(session)
        if (current.length !== events.length || current.at(-1) !== events.at(-1) || hasInboxPending(agent)) return { ok: false, reason: 'session-changed' }
        return physicallyExciseLive(ctx, sessionId, turns, { signal, strict: true, exactSeqs: plan.removeSeqs })
      })
    }
  }
}
