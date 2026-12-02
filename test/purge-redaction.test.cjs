// Legacy purge retains rows. Strict physical deletion does not call it.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { zstdCompressSync, constants } = require('node:zlib')

const cli = process.env.DSH_INSTALL_DIR
const installedOnly = { skip: !cli || (/app\.asar[\\/]/i.test(cli) && !process.versions.electron) ? 'Requires installed DSH runtime (Desktop: Electron in Node mode)' : false }
const header = { version: 4, id: 'session-purge-fixture', createdAt: 1764000000000, cwd: 'C:\\fixture', isSeeded: false, delegationDepth: 0 }
const checksum = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
const text = text => [{ type: 'text', text }]
const message = (role, id, marker, source) => ({ role, id, content: text(marker), source })

function fixture(t, { invalidAfterPurge = false } = {}) {
  const rows = []
  const add = (type, data, surfaceOp) => rows.push({ type, data, seq: rows.length, time: header.createdAt + rows.length, ...(surfaceOp && { surfaceOp }) })
  let promptSeq
  add('model/selection', { provider: 'fixture', model: 'offline' })
  for (const turn of [1, 2]) {
    const marker = turn === 1 ? 'KEEP-ONE' : 'REMOVE-TWO'
    const prompt = message('user', `prompt-${turn}`, `${marker}-PROMPT`, { kind: 'user' })
    add('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0, inserted: [prompt] })
    add('turn/start', { turn })
    add('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    add('step/start', { turn, step: 1 })
    if (turn === 1 && invalidAfterPurge) {
      add('system/message', { turn, step: 1, message: message('system', 'system-first', `${marker}-SECTION`, {
        kind: 'system-prompt', sections: [{ name: 'fixture-section', state: 'active', order: 0, contentIndex: 0 }],
      }) }, 'append')
    }
    if (turn === 2) promptSeq = rows.length
    add('user/message', { turn, step: 1, ...prompt }, 'append')
    if (turn === 2) {
      add('session/title', { title: 'Preserve explicit session name', messageSeqs: [promptSeq], source: { kind: 'fallback' } })
      add('assistant/attempt', { turn, step: 1, stream: [{ type: 'text-delta', index: 0, text: `${marker}-ATTEMPT` }] })
    }
    add('assistant/message', { turn, step: 1, message: message('assistant', `answer-${turn}`, `${marker}-ANSWER`, { kind: 'model', provider: 'fixture', model: 'offline' }), stream: [] }, 'append')
    add('step/end', { turn, step: 1 })
    add('turn/end', { turn })
  }
  const encode = records => zstdCompressSync(Buffer.from(records.map(record => JSON.stringify(record)).join('\n') + '\n'), checksum)
  const bytes = Buffer.concat([encode([{ type: 'session', version: 4, ...header }]), encode(rows)])
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-purge-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, bytes)
  const host = createRequire(path.join(cli, 'package.json'))
  const { restoreReleasedV4Artifact } = host('@deepseek-ai/dsh-session-format-v3-to-v4')
  const { KNOWN_SESSION_EVENT_TYPES, Session } = host('@deepseek-ai/dsh-session')
  function nativeRestore(events) {
    restoreReleasedV4Artifact({ header: { version: 4, ...header }, events, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES)
    return Session.fromRestore(header.id, events, header, 0, 'detached', [])
  }
  const removeSeqs = new Set(rows.slice(promptSeq).map(row => row.seq))
  if (invalidAfterPurge) removeSeqs.add(rows.find(row => row.type === 'system/message').seq)
  return { rows, bytes, file, dir, nativeRestore, removeSeqs }
}

test('legacy purge clears selected payloads and inbox copies in a natively restorable log', installedOnly, async t => {
  const { purgeDeletedOnDisk } = await import('../lib/index.js')
  const { decodeSessionBuffer } = await import('../lib/excise.js')
  const { rows, file, nativeRestore, removeSeqs } = fixture(t)
  assert.equal(nativeRestore(rows).id, header.id)
  assert.ok(purgeDeletedOnDisk(file, removeSeqs).erased > 0)
  const { rows: after } = decodeSessionBuffer(fs.readFileSync(file))
  assert.equal(nativeRestore(after).id, header.id)
  assert.deepEqual(after.map(({ seq, type }) => [seq, type]), rows.map(({ seq, type }) => [seq, type]))
  assert.doesNotMatch(JSON.stringify(after), /REMOVE-TWO/)
  assert.match(JSON.stringify(after), /KEEP-ONE-PROMPT/)
  assert.match(JSON.stringify(after), /KEEP-ONE-ANSWER/)
  assert.deepEqual(after.find(row => row.type === 'session/title').data, {
    title: 'Preserve explicit session name', messageSeqs: [], source: { kind: 'user' },
  })
  assert.equal(purgeDeletedOnDisk(file, removeSeqs).erased, 0)
})

test('legacy purge refuses a native-invalid candidate without replacing the valid source', installedOnly, async t => {
  const { purgeDeletedOnDisk } = await import('../lib/index.js')
  const { rows, file, bytes, dir, nativeRestore, removeSeqs } = fixture(t, { invalidAfterPurge: true })
  assert.equal(nativeRestore(rows).id, header.id)
  assert.throws(() => purgeDeletedOnDisk(file, removeSeqs), /invalid system section attribution/)
  assert.deepEqual(fs.readFileSync(file), bytes)
  assert.deepEqual(fs.readdirSync(dir), [path.basename(file)])
})
