/* 宿主投影缓存（sessionProjectionCache）适配层 =================================
 *
 * 两代的读/写面完全不同，但语义是同一件事：把会话的投影状态快照下来，
 * 让会话列表标题、轮号这些不用冷读全量日志就能拿到。
 *
 *   A 世代（0.2.x）
 *     · 读：cachedSnapshot(meta, keys?)            → ProjectionSnapshot（有 .values 与 .asOfSeq）
 *           cachedPredecessorTitle(meta, keys?)     → 同上，未播种会话的标题前驱
 *     · 写：coldSnapshot(meta, inherited, events)   → 同步，内部自己解析并落盘
 *
 *   B 世代（0.3.0 起）
 *     · 读：checkpointRowsForHeader(header, opts?)  → rows（{key: {ver, seq, val}}）
 *           checkpointRowsFor(data)                 → 同上，按 data 身份校验收
 *     · 写：write(session)                          → async，从 session.readonlyView().getStates() 取行
 *     没有 coldSnapshot，要重建只能先造一个 Session 再 write。
 *
 * 重建要注意的一点：B 世代的 data 是 data-backed 的，state 表挂在 data 绑的 sessionData 服务上。
 * ArraySessionData 传 null 服务时 state 表是空的，写进去等于把正常缓存盖成空壳——所以
 * 拿不到 sessionData 服务时宁可不重建（调用方按「没重建」处理，下次打开会话会自己冷重建）。
 */
import { sessionRuntime } from './host-session.js';

/** 从缓存里取投影 values（标题等）。取不到返回 undefined，调用方本来就有兜底。 */
export function cachedProjectionValues(cache, meta) {
  if (!cache || !meta) return undefined;
  try {
    if (typeof cache.cachedSnapshot === 'function') {
      const block = cache.cachedSnapshot(meta, 0) ?? cache.cachedPredecessorTitle?.(meta, 0);
      return block?.values && typeof block.values === 'object' ? block.values : undefined;
    }
    if (typeof cache.checkpointRowsForHeader === 'function') {
      const rows = cache.checkpointRowsForHeader(meta, { acceptLowerFormatVersion: true });
      if (!rows || typeof rows !== 'object') return undefined;
      const values = {};
      for (const [key, row] of Object.entries(rows)) {
        if (row && typeof row === 'object' && 'val' in row) values[key] = row.val;
      }
      return Object.keys(values).length > 0 ? values : undefined;
    }
  } catch { /* 缓存是派生数据，坏了就当没有 */ }
  return undefined;
}

/** 缓存服务是否支持「从盘上事件重建」。 */
export function canRebuildProjectionCache(cache) {
  return Boolean(cache && (typeof cache.coldSnapshot === 'function' || typeof cache.write === 'function'));
}

/**
 * 用给定的事件重建一个会话的投影缓存。
 * @returns {Promise<boolean>} 真的写成了返回 true；不支持/信息不全/结果为空都返回 false。
 */
export async function rebuildProjectionCache(cache, ctx, header, inheritedEventCount, events) {
  if (!canRebuildProjectionCache(cache)) return false;
  if (!header || !Array.isArray(events) || events.length === 0) return false;

  if (typeof cache.coldSnapshot === 'function') {
    cache.coldSnapshot(header, inheritedEventCount, events);
    return true;
  }

  // B 世代：造一个 data-backed Session 再 write。
  const service = ctx?.sessionData;
  if (!service) return false;
  let rebuilt;
  try {
    rebuilt = sessionRuntime().restoreDetached(
      header.id,
      events,
      header,
      Math.min(Math.max(0, Number(inheritedEventCount) || 0), events.length),
      { service, projections: ctx?.sessions?.messageProjections ?? [] },
    );
  } catch { return false; }

  // 空状态写下去就是把正常缓存盖成空壳，宁可不写。
  let states;
  try { states = rebuilt?.readonlyView?.().getStates?.(); } catch { return false; }
  const count = states && typeof states === 'object' && states.states && typeof states.states === 'object'
    ? Object.keys(states.states).length : 0;
  if (count === 0) return false;

  await cache.write(rebuilt);
  return true;
}
