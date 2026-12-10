/**
 * dsh-easyrewrite — 自包含物理撤回/编辑重发路由。
 *
 * ER 与 DT 各自带物理写入器（lib/physical-writer.js，与已部署 SK 同语义），
 * 不再调用 dsh-session-kit 的 /dsh-turns-del* 路由。宿主包（dsh-llm 等）
 * 与 DT 一样经 createRequire 从安装锚点解析，不做插件级依赖。
 *
 * 两个严格入口（ER 自己的宿主路由）：
 *   POST /bubble/physical/turn            { sessionId, turn, promptId, promptSeq? }
 *   POST /bubble/physical/edit-regenerate { sessionId, turn, promptId, promptSeq?, text, operationId }
 *
 * 语义对齐（2026-12 收敛版）：
 *  - 重建继承数 = 候选内最后一个 inherited 标记的 index；
 *  - 后缀删除带走最后被删 turn/end 之后的尾部边界（seed/title）；
 *  - prune 重追加的 tool/result 不判重复消费；
 *  - 失败带 fileWritten 标记，绝不写占位符。
 */
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

class RewriteError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'RewriteError';
    this.code = code;
    this.details = details;
  }
}

const regenerateThrottleAt = new Map();
const REGENERATE_COOLDOWN_MS = 10000;

let nativeHost;
function hostNative() {
  if (nativeHost === undefined) {
    const desktopRoot = process.versions.electron && typeof process.resourcesPath === 'string'
      ? join(process.resourcesPath, 'app.asar', 'dsh') : undefined;
    const installDir = desktopRoot && existsSync(join(desktopRoot, 'package.json'))
      ? desktopRoot : process.env.DSH_INSTALL_DIR;
    const hostRequire = installDir ? createRequire(join(installDir, 'package.json')) : createRequire(import.meta.url);
    const llm = hostRequire('@deepseek-ai/dsh-llm');
    if (typeof llm?.createUserMessage !== 'function') throw new Error('host dsh-llm unavailable');
    nativeHost = { createUserMessage: llm.createUserMessage };
  }
  return nativeHost;
}

function sessionEvents(session) {
  if (session === undefined || session === null) return [];
  if (typeof session.snapshotEvents === 'function') {
    try { const value = session.snapshotEvents(); return Array.isArray(value) ? value : []; } catch { return []; }
  }
  return Array.isArray(session.events) ? session.events : [];
}

function hasInboxPending(agent) {
  const inbox = agent?.inbox;
  if (inbox === undefined || inbox === null) return false;
  if (typeof inbox.hasPending === 'function') { try { return inbox.hasPending() === true; } catch { return false; } }
  if (inbox.hasPending === true) return true;
  return (Array.isArray(inbox.nextTurn) && inbox.nextTurn.length > 0)
    || (Array.isArray(inbox.nextStep) && inbox.nextStep.length > 0);
}

function isAppendSurfaceEvent(event) {
  return event?.surfaceOp === 'append';
}

function completedTurnsFrom(events, startTurn) {
  return events
    .filter((event) => event.type === 'turn/end' && event.data.turn >= startTurn)
    .map((event) => event.data.turn);
}

function turnEndSeq(events, turn) {
  const end = events.find((event) => event.type === 'turn/end' && event.data.turn === turn);
  if (end === undefined) throw new RewriteError('TURN_NOT_CLOSED', `turn ${String(turn)} is not closed`);
  return end.seq;
}

function replayMessageIdForOperation(events, operationId) {
  const replay = events.find((event) => event.type === 'user/message'
    && event.data?.source?.rpcId === `dsh-easyrewrite-regenerate:${operationId}`);
  return replay?.data?.id;
}

/**
 * 严格后缀删除：物理切除 turn 及其后所有闭合轮。writer.exact 内部会再次
 * 校验（写入器独立验证快照一致性），这里只负责把请求翻译成 removeSeqs。
 */
function planSuffixDelete(events, nodes, turn, promptId, promptSeq) {
  const endSeq = turnEndSeq(events, turn);
  const end = events[endSeq];
  const start = events.findLast((event) => event.seq <= endSeq && event.type === 'turn/start' && event.data.turn === turn);
  if (start === undefined) throw new RewriteError('TARGET_NOT_FOUND', `turn ${String(turn)} was not found`);
  const prompt = events.find((event) => event.type === 'user/message'
    && isAppendSurfaceEvent(event)
    && event.data?.source?.kind === 'user'
    && event.data.id === promptId
    && event.seq > start.seq
    && event.seq < end.seq
    && nodes.includes(event.seq));
  if (prompt === undefined) throw new RewriteError('TARGET_NOT_FOUND', 'the original prompt is no longer at that turn');
  if (promptSeq !== undefined && promptSeq !== prompt.seq) throw new RewriteError('TARGET_NOT_FOUND', 'the conversation changed before the rewrite');
  const deletedTurns = completedTurnsFrom(events, turn);
  if (deletedTurns.length === 0) throw new RewriteError('TURN_NOT_CLOSED', 'no closed turns to excise');
  const removeSeqs = new Set();
  for (let s = start.seq; s <= end.seq; s += 1) removeSeqs.add(s);
  // 前缀注入（机器注入的 user/message）随轮删除（2026-12-01 拍板「顺手擦除」）。
  const prevEnd = events.findLast((event) => event.type === 'turn/end' && event.seq < start.seq);
  const cut = prevEnd === undefined ? -1 : prevEnd.seq;
  for (const event of events) {
    if (event.seq <= cut || event.seq >= start.seq) continue;
    if (event.type === 'user/message' && typeof event.data?.source?.kind === 'string'
      && (event.data.source.kind === 'agent-instructions' || event.data.source.kind === 'session-reference'
        || event.data.source.kind === 'skill-invocation' || event.data.source.kind.startsWith('dsh-session-kit'))) {
      removeSeqs.add(event.seq);
    }
  }
  return { ok: true, removeSeqs: [...removeSeqs].sort((a, b) => a - b), deletedTurns, prompt };
}

/**
 * 严格后缀删除（撤回）：writer 为本地 physical-writer 的 exact。
 */
/** Writer refusals are typed: a committed-but-not-swapped file must never look retryable. */
function ensureExcised(result) {
  if (result?.ok === true) return result;
  const fileWritten = result?.fileWritten === true;
  throw new RewriteError(fileWritten ? 'PHYSICAL_COMMITTED_REFRESH_REQUIRED' : 'PHYSICAL_REFUSED',
    `physical excision not completed: ${result?.reason ?? 'unknown'}`,
    fileWritten ? { fileWritten: true, reason: result.reason } : { reason: result?.reason });
}

export async function physicalSuffixDelete(writer, sessionId, input) {
  if (!Number.isSafeInteger(input?.turn) || input.turn < 0) throw new RewriteError('INVALID_REQUEST', 'turn is required');
  if (typeof input?.promptId !== 'string' || input.promptId === '') throw new RewriteError('INVALID_REQUEST', 'promptId is required');
  const plan = await writer.exact(sessionId, (events, nodes) =>
    planSuffixDelete(events, nodes, input.turn, input.promptId, input.promptSeq));
  ensureExcised(plan);
  return { physical: plan, deletion: plan };
}

/**
 * 严格编辑重发：后缀删除 + 幂等 followup 一条新提问。
 */
export async function physicalEditRegenerate(writer, ctx, input) {
  const { sessionId, turn, promptId, promptSeq, text, operationId } = input;
  if (typeof text !== 'string' || text.trim().length === 0) throw new RewriteError('PROMPT_NOT_FOUND', 'replacement text is empty');
  if (text.length > 200000) throw new RewriteError('PROMPT_TOO_LARGE', 'text is too large');
  if (!/^[0-9a-f-]{8,64}$/i.test(String(operationId ?? ''))) throw new RewriteError('INVALID_REQUEST', 'operationId is malformed');
  const agent = ctx.agents?.get?.(sessionId);
  if (agent === undefined) throw new RewriteError('TARGET_NOT_FOUND', `session "${sessionId}" is not active`);
  if (agent.status === 'running' || hasInboxPending(agent)) throw new RewriteError('QUEUE_NOT_EMPTY', 'cannot regenerate while the session runs or has queued input');
  if (Date.now() - (regenerateThrottleAt.get(sessionId) ?? 0) < REGENERATE_COOLDOWN_MS) {
    throw new RewriteError('REGENERATE_THROTTLED', 'a rewrite was just queued for this session; wait a few seconds before retrying');
  }
  if (typeof agent?.runMaintenance !== 'function') throw new RewriteError('AGENT_BUSY', 'physical rewrite requires agent maintenance support');

  return agent.runMaintenance(async (signal) => {
    signal.throwIfAborted();
    const session = agent.session;
    const events = sessionEvents(session);
    const existing = replayMessageIdForOperation(events, operationId);
    if (existing !== undefined) {
      return { deletion: { turn, physical: { ok: true, mode: 'in-place' } }, replayMessageId: existing, alreadyRegenerated: true };
    }
    // 删除（物理切除 + 重排）；写入器内部完成全部校验与落盘。
    ensureExcised(await writer.exact(sessionId, (snapshotEvents, nodes) =>
      planSuffixDelete(snapshotEvents, nodes, turn, promptId, promptSeq)));
    signal.throwIfAborted();
    // 重插提问：物理删除落盘后按替换文本入队（同一维护代内）。
    const replay = hostNative().createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'user', rpcId: `dsh-easyrewrite-regenerate:${operationId}` },
    });
    try {
      agent.followup(replay);
      regenerateThrottleAt.set(sessionId, Date.now());
      if (await ctx.sessions.flush(session) !== true) throw new Error('replay did not flush');
    } catch (error) {
      throw new RewriteError('PHYSICAL_COMMITTED_REPLAY_UNCONFIRMED',
        'History was removed from disk, but replay was not confirmed. Reopen the session and check; do not retry.',
        { fileWritten: true, reason: String(error?.message ?? error) });
    }
    return { deletion: { turn, physical: { ok: true, mode: 'in-place' } }, replayMessageId: replay.id, alreadyRegenerated: false };
  });
}

export function rewriteErrorResponse(error) {
  if (error instanceof RewriteError) {
    return { status: 409, payload: { ok: false, error: { code: error.code, message: error.message, ...(error.details ?? {}) } } };
  }
  return { status: 500, payload: { ok: false, error: { code: 'REWRITE_FAILED', message: error instanceof Error ? error.message : String(error) } } };
}