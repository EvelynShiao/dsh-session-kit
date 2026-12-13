/* 宿主 Session 运行时适配层 ================================================
 *
 * 宿主的 Session 面在两个世代之间搬过家：
 *
 *   A 世代（0.2.x，含 0.2.2-rc.1 / 0.2.3-alpha.2）
 *     · 全部符号都在 @deepseek-ai/dsh-session 一个包里；
 *     · Session 是自持 log 的类，静态入口只有 fromRestore(id, events, header, inherited, mode, projections)；
 *     · @deepseek-ai/dsh-session/surface 子路径可用。
 *
 *   B 世代（0.3.0 起）
 *     · Session 类搬到 @deepseek-ai/dsh-session-store，且改成 data-backed：
 *       log 只是「表层已接受的事件引用」，读和 append 都过 this.data；
 *     · Session.fromRestore 删除，替代链路是
 *         checkSessionLog(id, header, seed, inherited, 'restore')
 *         → new ArraySessionData(log, service)
 *         → Session.fromData(data, { mode: 'restore', projections })
 *       （@deepseek-ai/dsh-session-data 提供 ArraySessionData）；
 *     · foldSurface / isAppendSurfaceEvent 等符号仍在，但 foldSurface 跟着 Session 走；
 *     · @deepseek-ai/dsh-session/surface 子路径不再导出（ERR_PACKAGE_PATH_NOT_EXPORTED）。
 *
 * 本文件把两代收成一个入口：调用方只认 restoreDetached()，不再直接碰 fromRestore。
 * 判据用「有没有 fromData」而不是版本号字符串——预发布版本的 semver 比较容易踩坑，
 * 而能力检测跟实现走，永远不会骗人。
 *
 * 解析宿主包用 createRequire 锚在宿主安装根：插件跑在 profile 里，自己的 require 面
 * 看不到宿主的包，而 dsh-session-store/-data 这两个新包根本没写进 peerDependencies，
 * 靠 peer 注入拿不到（12-05 那次 Cannot find package 就是这么来的）。
 */
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** 宿主安装根：Electron 走 resources/app.asar/dsh，其余走 DSH_INSTALL_DIR。 */
function hostAnchor() {
  const desktopRoot = process.versions.electron && typeof process.resourcesPath === 'string'
    ? join(process.resourcesPath, 'app.asar', 'dsh') : undefined;
  if (desktopRoot && existsSync(join(desktopRoot, 'package.json'))) return desktopRoot;
  if (process.env.DSH_INSTALL_DIR) return process.env.DSH_INSTALL_DIR;
  return undefined;
}

let cachedRequire;
/** 宿主 require；拿不到安装根时退回本模块自己的解析面（profile 里通常够用）。 */
function hostRequire() {
  if (cachedRequire === undefined) {
    const anchor = hostAnchor();
    cachedRequire = anchor ? createRequire(join(anchor, 'package.json')) : createRequire(import.meta.url);
  }
  return cachedRequire;
}

function tryReq(spec) {
  try {
    return hostRequire()(spec) ?? null;
  } catch {
    return null;
  }
}

let cached;

/**
 * 解析宿主 Session 运行时。
 * @returns {{
 *   generation: 'legacy' | 'data',
 *   Session: any, SessionId: any, KNOWN_SESSION_EVENT_TYPES: any,
 *   foldSurface: any, isAppendSurfaceEvent: any, isReplacementSurfaceEvent: any,
 *   restoreDetached: (id: string, events: any[], header: any, inheritedEventCount: number,
 *                     options?: { service?: any, projections?: any[] }) => any,
 * }}
 * @throws 宿主既没有 fromRestore 也没有 fromData 时——那是没见过的世代，宁可直接失败。
 */
export function sessionRuntime() {
  if (cached !== undefined) return cached;

  const base = tryReq('@deepseek-ai/dsh-session');
  if (!base) throw new Error('host session runtime unavailable: @deepseek-ai/dsh-session not resolvable');

  const SessionId = base.SessionId;
  const KNOWN_SESSION_EVENT_TYPES = base.KNOWN_SESSION_EVENT_TYPES;
  const isAppendSurfaceEvent = base.isAppendSurfaceEvent;
  const isReplacementSurfaceEvent = base.isReplacementSurfaceEvent;

  const legacySession = base.Session ?? null;
  if (legacySession && typeof legacySession.fromRestore === 'function') {
    cached = {
      generation: 'legacy',
      Session: legacySession,
      SessionId,
      KNOWN_SESSION_EVENT_TYPES,
      foldSurface: base.foldSurface,
      isAppendSurfaceEvent,
      isReplacementSurfaceEvent,
      restoreDetached: (id, events, header, inheritedEventCount) =>
        legacySession.fromRestore(id, events, header, inheritedEventCount, 'detached', []),
    };
    return cached;
  }

  // B 世代：Session 与 foldSurface 在 store 包；data 在 data 包。
  const store = tryReq('@deepseek-ai/dsh-session-store');
  const dataMod = tryReq('@deepseek-ai/dsh-session-data');
  const Session = store?.Session ?? null;
  const ArraySessionData = dataMod?.ArraySessionData ?? null;
  if (!Session || typeof Session.fromData !== 'function') {
    throw new Error('host session runtime unsupported: neither Session.fromRestore nor Session.fromData is available');
  }
  if (!ArraySessionData) {
    throw new Error('host session runtime unsupported: @deepseek-ai/dsh-session-data (ArraySessionData) is missing');
  }
  const checkSessionLog = base.checkSessionLog;
  if (typeof checkSessionLog !== 'function') {
    throw new Error('host session runtime unsupported: @deepseek-ai/dsh-session#checkSessionLog is missing');
  }

  cached = {
    generation: 'data',
    Session,
    SessionId,
    KNOWN_SESSION_EVENT_TYPES,
    foldSurface: store.foldSurface ?? base.foldSurface,
    isAppendSurfaceEvent,
    isReplacementSurfaceEvent,
    restoreDetached: (id, events, header, inheritedEventCount, options) => {
      // 宿主校验器要求 header 是 plain JSON 记录；从盘上解出来的本来就是，这里不再规整。
      const log = checkSessionLog(SessionId(id), header, events, inheritedEventCount, 'restore');
      // service 传 null 时只做「形状/门禁校验」用；要拿投影状态（projcache 重建）必须给真的
      // sessionData 服务，否则 data 上的 state 表是空的，写出来的缓存会把正常记录盖掉。
      const data = new ArraySessionData(log, options?.service ?? null);
      return Session.fromData(data, { mode: 'restore', projections: options?.projections ?? [] });
    },
  };
  return cached;
}

/** 兼容旧调用：只要 Session 类本身。 */
export function hostSessionClass() {
  return sessionRuntime().Session;
}
