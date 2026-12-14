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
import { zstdCompressSync, constants } from 'node:zlib'
import { decodeSessionBuffer, encodeSessionBuffer, exciseSessionBuffer } from './vendor/excise.js'
import { removedMessageIdentities, stageExcisionGuard } from './vendor/excision-guard.js'
import { coordsOf } from './coords.js'
import { sessionRuntime } from '../../host-session.js'

const homeDir = () => process.env.DSH_HOME || join(homedir(), '.dsh')

// Same frame options the vendored codec uses: a checksum per frame, so a
// half-written frame is refused at read time instead of parsing as garbage.
const CHECKSUM = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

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
  /* 硬前提只有 live：内存里有一份实例就必须把它一起换掉，否则下次 append 会撞旧 log。
     写句柄只是「宿主记账写到第几条」的游标 —— 没有句柄说明此刻没人在写这份日志，
     那就没有游标要修，写盘本身完全安全（有句柄反而必须同步，见 commitInPlace ⑤）。 */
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
  let inheritedEventCount = 0
  try {
    const decoded = decodeSessionBuffer(excised.buf)
    if (repairReplacementSources(decoded.rows) > 0) {
      excised = { buf: encodeSessionBuffer(decoded.headerFrame, decoded.rows), stats }
    }
    /* Do not reuse the old ledger value: a suffix delete can cut the inherited
       marker together with the tail boundary. The self-contained cut is the
       INDEX of the candidate's last inherited marker, else 0. */
    const cutMarker = decoded.rows.findLastIndex((e) => e.type === 'session/end-seed' && e.data?.inherited)
    inheritedEventCount = cutMarker >= 0 ? cutMarker : 0
    rebuilt = validateExcisedArtifact(decoded, inheritedEventCount)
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

  return commitInPlace(ctx, {
    sessionId,
    file,
    out: excised.buf,
    stats,
    expectedInput,
    live,
    handle,
    agent,
    rebuilt,
    initialLength,
    initialLast,
    signal,
    strict,
    idle,
    inheritedEventCount,
    logLabel: `inplace ${sessionId}: turns [${targets.join(',')}]`,
  })
}

/* 按坐标删除：读盘 → 算范围 → 切除 → 重建校验 → 就地提交。不依赖规划器。 */
async function physicallyPurgeCoords(ctx, sessionId, request, { signal } = {}) {
  const agents = ctx.get('agents')
  const sessions = ctx.get('sessions')
  const persistence = ctx.get('sessionPersistence')
  const agent = agents?.get?.(sessionId)
  const live = sessions?.get?.(sessionId)
  const handle = persistence?.tracker?.writers?.get?.(sessionId)
  if (agent === undefined || live === undefined) return { ok: false, reason: 'not-live' }
  const file = locateSessionFileFor(ctx, sessionId)
  if (!file || !existsSync(file)) return { ok: false, reason: 'no-file' }
  const initialLength = live.log?.length
  const initialLast = live.log?.at(-1)

  let candidate
  let stats
  let expectedInput
  try {
    const buf = expectedInput = readFileSync(file)
    const decoded = decodeSessionBuffer(buf)
    const rows = decoded.rows
    if (rows.length !== initialLength || rows.some((event, i) => JSON.stringify(event) !== JSON.stringify(live.log[i]))) {
      return { ok: false, reason: 'durable-snapshot-mismatch-or-inherited-prefix' }
    }
    const coords = coordsOf(rows, request)
    if (coords.ok !== true) return { ok: false, reason: coords.reason }
    const out = exciseSessionBuffer(buf, [], { exactSeqs: coords.seqs, renumberRemovedTurns: true })
    stats = out.stats
    candidate = { buf: out.buf }
  } catch (error) {
    return { ok: false, reason: 'excise: ' + String(error?.message ?? error) }
  }

  let rebuilt
  let inheritedEventCount = 0
  try {
    const decoded = decodeSessionBuffer(candidate.buf)
    if (repairReplacementSources(decoded.rows) > 0) {
      candidate = { buf: encodeSessionBuffer(decoded.headerFrame, decoded.rows) }
    }
    const cutMarker = decoded.rows.findLastIndex((event) => event.type === 'session/end-seed' && event.data?.inherited)
    inheritedEventCount = cutMarker >= 0 ? cutMarker : 0
    rebuilt = validateExcisedArtifact(decoded, inheritedEventCount)
    const tail = rebuilt.log.at(-1)
    if (rebuilt.log.length === decoded.rows.length + 1 && tail?.seq === decoded.rows.length &&
        tail.type === 'session/end-seed' && tail.surfaceOp === undefined &&
        tail.data && Object.keys(tail.data).length === 0) {
      rebuilt.log.pop()
    }
    if (rebuilt.log.length !== decoded.rows.length ||
        rebuilt.log.some((event, i) => JSON.stringify(event) !== JSON.stringify(decoded.rows[i]))) {
      throw new Error('native restore changed the purge candidate')
    }
  } catch (error) {
    exciseLog('purge-rebuild failed ' + sessionId + ': ' + String(error?.message ?? error))
    return { ok: false, reason: 'rebuild: ' + String(error?.message ?? error) }
  }

  return commitInPlace(ctx, {
    sessionId, file, out: candidate.buf, stats, expectedInput, live, handle, agent, rebuilt,
    initialLength, initialLast, signal, strict: true, idle: false, inheritedEventCount,
    logLabel: 'purge ' + sessionId + ': ' + JSON.stringify(request),
  })
}

/**
 * Commit a validated candidate log in place and move every in-memory witness
 * onto it: file first (verified, auto-restored on failure), then the live
 * Session's log array, then projections, the turn counter and the writer
 * cursor, then a self-check that memory and disk agree.
 *
 * Both the per-selection excision and the suffix truncation end here; nothing
 * below knows which planner produced the rows.
 *
 * @returns {{ok: boolean, reason?: string, fileWritten?: boolean, stats?: object, mode?: string, cursor?: object, projectionsReset?: number}}
 */
async function commitInPlace(ctx, params) {
  const {
    sessionId, file, out, stats, expectedInput, live, handle, agent, rebuilt,
    initialLength, initialLast, signal, strict, idle, inheritedEventCount, logLabel,
  } = params
  const sessions = ctx.get('sessions')
  const agents = ctx.get('agents')
  const persistence = ctx.get('sessionPersistence')

  // Restore/import awaited above. A send can enqueue during host maintenance;
  // never commit a snapshot whose tail or writer changed in the meantime.
  signal?.throwIfAborted()
  if (sessions?.get?.(sessionId) !== live || agents?.get?.(sessionId) !== agent || persistence.tracker?.writers?.get?.(sessionId) !== handle || live.log?.length !== initialLength || live.log?.at(-1) !== initialLast || (strict && !idle && (agent.phase?.kind !== 'maintenance' || hasInboxPending(agent)))) {
    return { ok: false, reason: 'session-changed-during-excision' }
  }
  /* ③ commit (verified re-read; auto-restored on failure) */
  try {
    writeExcisedFile(file, out, stats.rowsAfter, sessionId, expectedInput)
  } catch (error) {
    return { ok: false, reason: `write: ${error?.message ?? error}` }
  }

  /* ④ swap the in-memory instance: replace the log in place (keep the array
     reference others hold) and adopt the new surface */
  const previous = { logLen: live.log?.length ?? -1, cursor: handle?.state?.cursor, inherited: live.inheritedEventCount }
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
    /* A suffix truncation can consume the inherited marker entirely: the log
       becomes self-contained, so the instance's own-event cut must move to 0 or
       the next append is refused as "not own seq". The field is a plain
       writable property on the shipped build; a read-back decides. */
    try { live.inheritedEventCount = inheritedEventCount } catch { /* verified below */ }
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
    for (const event of live.log) {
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
     next write with a non-contiguous seq. The ledger's inherited cut follows
     the file: it is what the next excision pass reads back. */
  let cursorApplied = handle === undefined
  try {
    if (handle?.state && typeof handle.state === 'object') {
      handle.state.cursor = stats.rowsAfter
      handle.observedLength = stats.rowsAfter
      if ('inheritedEventCount' in handle.state) handle.state.inheritedEventCount = inheritedEventCount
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
    if (Number(live.inheritedEventCount ?? 0) !== inheritedEventCount) {
      throw new Error(`inheritedEventCount ${live.inheritedEventCount} != ${inheritedEventCount}（该实例无法就地改继承切点，需要重载会话）`)
    }
  } catch (error) {
    return { ok: false, reason: `verify: ${error?.message ?? error}`, fileWritten: true, stats }
  }

  dropProjectionCache(sessionId)
  const inheritedNote = previous.inherited === inheritedEventCount ? '' : `, inherited ${previous.inherited}→${inheritedEventCount}`
  exciseLog(`${logLabel} -${stats.removedRows} rows → ${stats.rowsAfter}, cursor ${previous.cursor} → ${stats.rowsAfter}, projectionsReset=${projectionsReset}${turnCursor ? ', lastTurn→' + turnCursor.to : ''}${inheritedNote}`)
  return { ok: true, stats, mode: 'in-place', cursor: { from: previous.cursor, to: stats.rowsAfter }, projectionsReset }
}

/* ===== 本轮到后续全删除（suffix truncation） ===== */

/* Metadata events belong to no turn but carry the session's CURRENT state
   (model selection, title, agent preset, permission preset, sandbox mode,
   approval policy). A truncation drops the tail, so the newest of them can sit
   inside the removed range; dropping them would quietly rewind the session to a
   much older model or title — or, worse, silently loosen the sandbox back to an
   older mode and re-arm an approval prompt the user had turned off.
   2026-12-11 实测 session-474d7eb5：切点后只剩 session/title 被带过去，
   permission/preset、sandbox/mode、approval/policy 留在被删尾巴里，
   删完权限/沙箱/审批三件全部回退。The newest of each kind is carried over to
   the new tail instead. */
const CARRIED_META_TYPES = [
  'model/selection',
  'session/title',
  'agent-preset/selected',
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
]

/**
 * Compute the candidate log for "delete this turn and every later one".
 *
 * The boundary is the target turn's own `turn/start` minus one, so the kept
 * prefix always ends where a turn begins: no bracket is left open, no event
 * after the cut survives, and nothing needs renumbering. That also makes the
 * case the range-excision cannot express - an unsettled tail - a non-issue: the
 * open turn is inside the removed range.
 *
 * @param decoded - result of decodeSessionBuffer(file bytes).
 * @param fromTurn - turn number whose start is the cut point (inclusive removal).
 */
export function buildPrefixCandidate(decoded, fromTurn) {
  const rows = decoded.rows
  const target = rows.find((event) => event.type === 'turn/start' && event.data?.turn === fromTurn)
  if (target === undefined) return { ok: false, reason: `no-such-turn:${fromTurn}` }
  const boundary = target.seq - 1
  const keep = rows.slice(0, boundary + 1)
  const drop = rows.slice(boundary + 1)
  /* Deleting from the first turn leaves no transcript at all, and the system
     head lives inside turn 1: emit the same seed-only log the whole-log excision
     produces instead of a log the host would refuse. */
  if (!keep.some((event) => event.type === 'turn/start')) {
    const seed = keep
      .filter((event) => (event.type === 'model/selection' || event.type === 'agent-preset/selected') && event.surfaceOp === undefined)
      .map((event, seq) => ({ ...event, seq }))
    return { ok: true, rows: seed, empty: true, boundary, carried: 0, cut: -1, dropped: rows.length - seed.length }
  }
  const next = keep.slice()
  let carried = 0
  for (const type of CARRIED_META_TYPES) {
    const newest = drop.filter((event) => event.type === type).at(-1)
    if (newest === undefined) continue
    const current = next.filter((event) => event.type === type).at(-1)
    if (current !== undefined && JSON.stringify(current.data) === JSON.stringify(newest.data)) continue
    const clone = JSON.parse(JSON.stringify(newest))
    delete clone.surfaceOp
    delete clone.sourceEventSeqs
    clone.seq = next.length
    next.push(clone)
    carried += 1
  }
  const cut = next.findLastIndex((event) => event.type === 'session/end-seed' && event.data?.inherited)
  /* A turn carries its own queue consumption (`agent/inbox/spliced` with
     removedCount): the row says "this prompt already left the queue". Removing
     the turn deletes that row too, so the host stops knowing the entry was
     consumed and replays it as a brand new turn - the deleted prompt comes back
     from the dead.
     Only the consumption of entries that SURVIVE (the ones inserted by the kept
     prefix) may be re-recorded: a turn that queued and consumed its own entry
     must leave nothing behind, and claiming more removals than the kept queue
     holds is what the host rejects as "invalid persisted inbox splice". So walk
     the whole log as the FIFO the host sees and count the kept entries eaten. */
  const inboxCarried = carryInboxConsumption(keep, drop, next)
  return { ok: true, rows: next, empty: false, boundary, carried, inboxCarried, cut, dropped: rows.length - next.length }
}

const inboxTargetOf = (event) => (typeof event.data?.target === 'string' && event.data.target !== '' ? event.data.target : 'next-turn')
const inboxInsertedOf = (event) => (event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) ? event.data.inserted.length : 0)
function inboxRemovedOf(event) {
  if (event.type !== 'agent/inbox/spliced') return 0
  const count = Number(event.data?.removedCount)
  return Number.isSafeInteger(count) && count > 0 ? count : 0
}

/**
 * Append one `agent/inbox/spliced` consumption row per target for the queued
 * entries that the removed range consumed but that still exist in the kept
 * prefix, and one *insertion* row per target for kept entries whose consumption
 * lived in the removed range.
 *
 * The second half matters as much as the first (2026-12-11, session-15465f1b):
 * a regenerate/queued prompt is spliced in BEFORE its turn starts and consumed
 * INSIDE it. Truncating that turn keeps the insertion (`seq15`) and drops the
 * consumption (`seq17`), leaving the host a queue entry nothing will ever eat -
 * the killed prompt is still sitting there and fires on the next turn. The
 * first half only re-records the opposite direction (surviving entry eaten by a
 * removed consume), so both must be walked in the same FIFO pass.
 *
 * @returns the number of re-recorded rows.
 */
function carryInboxConsumption(keep, drop, next) {
  const pending = new Map()
  const owed = new Map()
  const reinsert = new Set()
  /* Every kept insertion is a candidate for re-recording: it is dropped from
     the set only when its consumption is ALSO kept (the pair survives together,
     nothing to do) — decided below, after the whole FIFO walk, because a
     consumption can appear anywhere later in the log. */
  for (const list of [keep, drop]) {
    const fromKept = list === keep
    for (const event of list) {
      if (event.type !== 'agent/inbox/spliced') continue
      const target = inboxTargetOf(event)
      const items = pending.get(target) ?? []
      for (let i = 0; i < inboxInsertedOf(event); i += 1) {
        items.push({ kept: fromKept, event })
        if (fromKept) reinsert.add(event)
      }
      let take = inboxRemovedOf(event)
      while (take > 0 && items.length > 0) {
        const item = items.shift()
        if (fromKept) {
          /* Consumption survives too: the insertion needs no re-recording. */
          reinsert.delete(item.event)
        } else if (item.kept === true) {
          /* Removed consume eating a surviving entry: re-record the consume.
             (The insertion itself still stands and needs no duplicate row.) */
          owed.set(target, (owed.get(target) ?? 0) + 1)
          reinsert.delete(item.event)
        }
        take -= 1
      }
      pending.set(target, items)
    }
  }
  let carried = 0
  let stamp = Number(next.at(-1)?.time)
  if (!Number.isSafeInteger(stamp)) stamp = Date.now()
  /* Re-record kept insertions that lost their consumption, one row each, then
     the consumptions that are still owed. Order matters: an insertion must not
     come after the consumption that eats it. */
  for (const event of reinsert) {
    stamp += 1
    const data = JSON.parse(JSON.stringify(event.data))
    delete data.removedCount
    next.push({ type: 'agent/inbox/spliced', seq: next.length, time: stamp, data })
    carried += 1
  }
  for (const [target, removedCount] of owed) {
    stamp += 1
    next.push({ type: 'agent/inbox/spliced', seq: next.length, time: stamp, data: { target, start: 0, removedCount, inserted: [] } })
    carried += 1
  }
  return carried
}

/* In-place truncation: keep the prefix that ends before `fromTurn` and erase
   every later event from the file and from the live instance.

   2026-12-11 导出：SK 的 suffix 路（`/dsh-turns-del/physical/turn` →
   exciseRewriteSuffix）直接用它，不再叠 exact 切除。这是唯一「切点之后一律不留」
   的原语——按 `turn/start` 定界，不看事件类型，所以悬空 user/message、
   多余 session/end-seed 都会跟着切点走掉，不存在需要点名删除的目标。 */
export async function truncateFromTurnLive(ctx, sessionId, fromTurn, { signal } = {}) {
  const wanted = Number(fromTurn)
  if (!Number.isSafeInteger(wanted) || wanted < 1) return { ok: false, reason: 'no-targets' }

  const agents = ctx.get('agents')
  const sessions = ctx.get('sessions')
  const agent = agents?.get?.(sessionId)
  if (agent === undefined) return { ok: false, reason: 'not-live' }
  if (agent.status === 'running') return { ok: false, reason: 'agent-running' }

  const persistence = ctx.get('sessionPersistence')
  const handle = persistence?.tracker?.writers?.get?.(sessionId)
  const live = sessions?.get?.(sessionId)
  if (live === undefined) return { ok: false, reason: 'not-live' }
  const file = locateSessionFileFor(ctx, sessionId)
  if (!file || !existsSync(file)) return { ok: false, reason: 'no-file' }

  const initialLength = live.log?.length
  const initialLast = live.log?.at(-1)
  if (!signal || agent.phase?.kind !== 'maintenance' || !Array.isArray(live.log) || (handle !== undefined && !handle.state) || hasInboxPending(agent)) {
    return { ok: false, reason: 'session-not-quiescent' }
  }

  /* ① compute the new file first (no write; a failure changes nothing) */
  let candidate
  let expectedInput
  try {
    const buf = expectedInput = readFileSync(file)
    const decoded = decodeSessionBuffer(buf)
    const rows = decoded.rows
    if (rows.length !== initialLength || rows.some((event, i) => JSON.stringify(event) !== JSON.stringify(live.log[i]))) {
      return { ok: false, reason: 'durable-snapshot-mismatch-or-inherited-prefix' }
    }
    const built = buildPrefixCandidate(decoded, wanted)
    if (built.ok !== true) return built
    const wasSeeded = decoded.header?.isSeeded === true
    if (built.dropped === 0 && wasSeeded === (built.cut >= 0)) {
      return { ok: true, stats: { removedRows: 0, rowsBefore: rows.length, rowsAfter: rows.length }, cursor: handle?.state?.cursor ?? null }
    }
    /* The inherited cut is a property of the log, not of the session: keeping a
       marker keeps the seed, consuming it makes the log self-contained. The
       header has to say the same thing or the host refuses to load it. */
    const header = { ...decoded.header, isSeeded: built.cut >= 0 }
    const headerFrame = header.isSeeded === wasSeeded
      ? decoded.headerFrame
      : zstdCompressSync(Buffer.from(JSON.stringify(header), 'utf8'), CHECKSUM)
    candidate = {
      buf: encodeSessionBuffer(headerFrame, built.rows),
      stats: { removedRows: built.dropped, removedTurns: [], fromTurn: wanted, rowsBefore: rows.length, rowsAfter: built.rows.length },
      carried: built.carried,
      inboxCarried: built.inboxCarried ?? 0,
    }
  } catch (error) {
    return { ok: false, reason: `truncate: ${error?.message ?? error}` }
  }
  const stats = candidate.stats

  /* ② rebuild a Session from the new log (the host's fromRestore validates
     gates and shapes completely) */
  let rebuilt
  let inheritedEventCount = 0
  try {
    const decoded = decodeSessionBuffer(candidate.buf)
    if (repairReplacementSources(decoded.rows) > 0) {
      candidate = { ...candidate, buf: encodeSessionBuffer(decoded.headerFrame, decoded.rows) }
    }
    const cutMarker = decoded.rows.findLastIndex((event) => event.type === 'session/end-seed' && event.data?.inherited)
    inheritedEventCount = cutMarker >= 0 ? cutMarker : 0
    rebuilt = validateExcisedArtifact(decoded, inheritedEventCount)
    const tail = rebuilt.log.at(-1)
    if (rebuilt.log.length === decoded.rows.length + 1 && tail?.seq === decoded.rows.length &&
        tail.type === 'session/end-seed' && tail.surfaceOp === undefined &&
        tail.data && Object.keys(tail.data).length === 0) {
      rebuilt.log.pop()
    }
    if (rebuilt.log.length !== decoded.rows.length ||
        rebuilt.log.some((event, i) => JSON.stringify(event) !== JSON.stringify(decoded.rows[i]))) {
      throw new Error('native restore changed the truncation candidate')
    }
  } catch (error) {
    exciseLog(`truncate-rebuild failed ${sessionId}: ${error?.message ?? error}`)
    return { ok: false, reason: `rebuild: ${error?.message ?? error}` }
  }

  return commitInPlace(ctx, {
    sessionId,
    file,
    out: candidate.buf,
    stats,
    expectedInput,
    live,
    handle,
    agent,
    rebuilt,
    initialLength,
    initialLast,
    signal,
    strict: true,
    idle: false,
    inheritedEventCount,
    logLabel: `truncate ${sessionId}: from turn ${wanted}${candidate.carried ? ` (carried ${candidate.carried} meta)` : ''}${candidate.inboxCarried ? ` (requeued ${candidate.inboxCarried} consume)` : ''}`,
  })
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
    /**
     * 按坐标删除：不经过规划器，范围由 coordsOf 算出，成败交给切除引擎与宿主校验。
     *
     * @param sessionId - live session id.
     * @param request - `{ mode, seq?, turn?, step? }`.
     */
    async purge(sessionId, request) {
      const sessions = ctx.get('sessions')
      const agents = ctx.get('agents')
      const session = sessions?.get?.(sessionId)
      const agent = agents?.get?.(sessionId)
      if (!session || agent?.session !== session || typeof agent.runMaintenance !== 'function') return { ok: false, reason: 'session-not-active' }
      if (agent.status !== 'idle' || agent.phase?.kind !== 'idle' || hasInboxPending(agent)) return { ok: false, reason: 'session-busy' }
      return agent.runMaintenance(async (signal) => {
        const events = sessionEvents(session)
        if (await sessions.flush(session) !== true) return { ok: false, reason: 'history-not-durable' }
        const current = sessionEvents(session)
        if (current.length !== events.length || current.at(-1) !== events.at(-1) || hasInboxPending(agent)) return { ok: false, reason: 'session-changed' }
        return physicallyPurgeCoords(ctx, sessionId, request, { signal })
      })
    },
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
    },
    /**
     * Delete `fromTurn` and every later turn: keep the prefix that ends right
     * before that turn's start and erase the rest.
     *
     * Same live/writer/commit discipline as `exact`; the difference is upstream
     * of it - the candidate is a truncated prefix, not a set of removed rows, so
     * no renumbering or reference remapping is involved.
     *
     * @param sessionId - live session id.
     * @param fromTurn - first turn number to erase (inclusive).
     * @param checkout - optional `(events, nodes) => void`, run inside the
     *   maintenance window against the same snapshot the candidate is built
     *   from; it throws to abort (the routes use it for the revision check).
     */
    async truncate(sessionId, fromTurn, checkout) {
      const sessions = ctx.get('sessions')
      const agents = ctx.get('agents')
      const session = sessions?.get?.(sessionId)
      const agent = agents?.get?.(sessionId)
      if (!session || agent?.session !== session || typeof agent.runMaintenance !== 'function') return { ok: false, reason: 'session-not-active' }
      if (agent.status !== 'idle' || agent.phase?.kind !== 'idle' || hasInboxPending(agent)) return { ok: false, reason: 'session-busy' }
      return agent.runMaintenance(async (signal) => {
        const events = sessionEvents(session)
        if (typeof checkout === 'function') checkout(events, [...session.surface.nodes])
        const present = new Set(events.filter((e) => e.type === 'turn/start').map((e) => e.data?.turn))
        if (!present.has(Number(fromTurn))) return { ok: false, reason: 'exact-turns-changed' }
        if (await sessions.flush(session) !== true) return { ok: false, reason: 'history-not-durable' }
        const current = sessionEvents(session)
        if (current.length !== events.length || current.at(-1) !== events.at(-1) || hasInboxPending(agent)) return { ok: false, reason: 'session-changed' }
        return truncateFromTurnLive(ctx, sessionId, fromTurn, { signal })
      })
    }
  }
}
