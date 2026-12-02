import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const sessionIdPattern = /^session-[A-Za-z0-9][A-Za-z0-9_-]{0,127}(?![\s\S])/;
const types = new Set(['user/message', 'assistant/message']);
const keyOf = ({ type, time, id }) => JSON.stringify([type, time, id]);
const validIdentity = (v) => v && types.has(v.type) && Number.isSafeInteger(v.time) && v.time >= 0 && typeof v.id === 'string' && v.id.length > 0;

export function removedMessageIdentities(before, after) {
  const identity = (e) => {
    if (e.surfaceOp !== 'append') return undefined;
    const value = { type: e.type, time: e.time, id: e.type === 'user/message' ? e.data?.id : e.data?.message?.id };
    return validIdentity(value) ? value : undefined;
  };
  const kept = new Set(after.map(identity).filter(Boolean).map(keyOf));
  const removed = new Map();
  for (const e of before) {
    const i = identity(e);
    if (i && !kept.has(keyOf(i))) removed.set(keyOf(i), i);
  }
  return [...removed.values()];
}

// Call and perform the synchronous log write without an await between them.
// Return an undo closure for failure before the log rewrite committed.
export function stageExcisionGuard(home, sessionId, removed) {
  if (!removed.length) return () => {};
  if (!sessionIdPattern.test(sessionId) || !removed.every(validIdentity)) throw new Error('invalid session excision guard');
  const dir = join(home, 'session-excision-guards');
  const file = join(dir, `${sessionId}.json`);
  mkdirSync(dir, { recursive: true });
  let old;
  try { old = readFileSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const previous = old === undefined ? { version: 1, removed: [] } : JSON.parse(old);
  if (previous.version !== 1 || !Array.isArray(previous.removed) || !previous.removed.every(validIdentity)) throw new Error('invalid previous session excision guard');
  const merged = new Map([...previous.removed, ...removed].map((i) => [keyOf(i), i]));
  function replace(content) {
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, content, { flag: 'wx' });
      renameSync(tmp, file);
    } finally { rmSync(tmp, { force: true }); }
  }
  const next = Buffer.from(JSON.stringify({ version: 1, removed: [...merged.values()] }) + '\n');
  replace(next);
  return () => {
    if (!readFileSync(file).equals(next)) return;
    if (old === undefined) rmSync(file, { force: true });
    else replace(old);
  };
}
