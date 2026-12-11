/**
 * dsh-session-kit — safeExcise：真删除（物理切除事件 + 重编号 + 引用修复 + 三层门禁）。
 *
 * 算法原型在 3ddace3a 真实数据上验证通过：切除整轮 → seq 与轮号双重重编号 →
 * 修复 title/surfaceOp/sourceEventSeqs/shadowed 等引用 → 密度+关系状态机+seed
 * 三层门禁 0 错误才允许产出。任何一层不过直接 throw，调用方不得落盘。
 *
 * 纯函数模块：只依赖 node:zlib，可独立测试。
 */
import { zstdDecompressSync, zstdCompressSync, constants } from "node:zlib";

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const CHECKSUM = { params: { [constants.ZSTD_c_checksumFlag]: 1 } };

/* ── sourceEventSeqs 的存储形态 ───────────────────────────────────────────────
 * 宿主把连续 ≥3 的 sourceEventSeqs 压成 [start,end] 区间对写盘（seq-ranges.js
 * encodeSeqRanges），读盘时再展开（decodeSeqRanges）；内存里永远是展开形态。
 * 这里只做 JSON.parse，拿到的是压缩形态 → 与 live.log 逐条比对必然不等 →
 * 活体删除静默回退（2026-12-06 手机端 firstDiff=6900 实证：disk=[[6895,6897]]
 * vs live=[6895,6896,6897]）。解码必须展开、写盘必须按同一规则压缩。 */
function expandSeqRangesInPlace(holder) {
  const value = holder?.sourceEventSeqs;
  if (!Array.isArray(value) || !value.some((entry) => Array.isArray(entry))) return;
  const out = [];
  for (const entry of value) {
    if (typeof entry === 'number') { out.push(entry); continue; }
    if (!Array.isArray(entry) || entry.length !== 2) throw new Error('sourceEventSeqs range must be a [start, end] pair');
    const [start, end] = entry;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) throw new Error('sourceEventSeqs range is invalid');
    for (let seq = start; seq <= end; seq += 1) out.push(seq);
  }
  holder.sourceEventSeqs = out;
}

function normalizeRowSeqs(row) {
  expandSeqRangesInPlace(row);
  if (row && typeof row.data === 'object' && row.data !== null) expandSeqRangesInPlace(row.data);
  return row;
}

/** 与宿主 encodeSeqRanges 等价；返回新对象，不改入参。 */
function compressRowSeqs(row) {
  const value = row?.sourceEventSeqs;
  if (!Array.isArray(value) || value.some((entry) => Array.isArray(entry))) return row;
  const increasing = value.every((seq, index) => index === 0 || seq > value[index - 1]);
  if (!increasing) return row;
  const encoded = [];
  for (let start = 0; start < value.length;) {
    let end = start;
    while (end + 1 < value.length && value[end + 1] === value[end] + 1) end += 1;
    if (end - start >= 2) encoded.push([value[start], value[end]]);
    else for (let index = start; index <= end; index += 1) encoded.push(value[index]);
    start = end + 1;
  }
  if (encoded.length >= value.length) return row;
  return { ...row, sourceEventSeqs: encoded };
}

/** 解码多帧日志 → { headerFrame(原始字节), header(JSON), rows[] } */
export function decodeSessionBuffer(buf) {
  const cuts = [];
  let i = -1;
  while ((i = buf.indexOf(MAGIC, i + 1)) !== -1) cuts.push(i);
  if (cuts.length === 0 || cuts[0] !== 0) throw new Error("session log has no complete zstd frame");
  /* 帧尾靠魔数扫描定位，但**压缩后的载荷里也可能恰好出现 28 B5 2F FD**
     （3MB 的会话撞一次约 0.07%，全库穷举 2.8 万例必然撞到几例 —— 2026-12-10 实测
      session-2a64d00c / 4c9ad3cf 的 turn#492）。硬切会把一帧劈成两段，解压报
     "unexpected end of file" 或 "Dictionary mismatch"，于是「写成功了却读不回来」。
     这里改成：从起点往后逐个候选切点试，第一个能解开的才算这一帧的帧尾。
     游标只前进不回退，正常文件仍是每帧一次解压。 */
  let cursor = 1;
  const decodeSpan = (from) => {
    let err;
    while (cursor < cuts.length && cuts[cursor] <= from) cursor += 1;
    for (let k = cursor; k < cuts.length; k += 1) {
      try {
        const text = zstdDecompressSync(buf.subarray(from, cuts[k])).toString("utf8");
        cursor = k + 1;
        return { end: cuts[k], text };
      } catch (error) { err = error; }
    }
    try {
      const text = zstdDecompressSync(buf.subarray(from)).toString("utf8");
      cursor = cuts.length;
      return { end: buf.length, text };
    } catch (error) { throw err ?? error; }
  };
  const head = decodeSpan(0);
  const headerFrame = buf.subarray(0, head.end);
  const header = JSON.parse(head.text);
  const rows = [];
  let at = head.end;
  while (at < buf.length) {
    const span = decodeSpan(at);
    for (const line of span.text.split("\n")) if (line) rows.push(normalizeRowSeqs(JSON.parse(line)));
    at = span.end;
  }
  return { headerFrame, header, rows };
}

/**
 * 头帧(原字节) + 单体事件帧 → 新日志字节。
 * rows 为空时只出头帧：空事件帧的明文是单个 "\n"，宿主读它会判
 * "complete frame contains a torn JSONL record"（122 只读、非空行才算记录）。
 */
export function encodeSessionBuffer(headerFrame, rows) {
  if (rows.length === 0) return Buffer.from(headerFrame);
  const body = rows.map((e) => JSON.stringify(compressRowSeqs(e))).join("\n") + "\n";
  return Buffer.concat([headerFrame, zstdCompressSync(Buffer.from(body, "utf8"), CHECKSUM)]);
}

/**
 * 三层门禁（与 dsh-session 读取路径同规则）：
 * ① seq 密度/信封/seed 结算与消息形状 ② 关系状态机（轮/步/工具） ③ surface 折叠（系统头/替换范围）+ title 引用。
 * 返回错误数组；空 = 通过。
 */
export function exciseGate(rows, seeds = {}) {
  const errs = [];
  /* 孤儿 update 检查（2026-12-06 交接文档）：带 data.turn 的 update 类事件必须有更早的
     同号 turn/start。宿主 deliverables context 按 data.turn 归组、要求先 start 后 update，
     孤儿会让重放抛错、把前端事件流订阅器打死（UI 崩）。门禁拦下=拒绝写盘，
     好过写出一份会炸的文件。 */
  {
    const starts = new Map()
    for (const e of rows) if (e?.type === "turn/start" && Number.isSafeInteger(e.data?.turn)) starts.set(e.data.turn, e.seq)
    const UPD = new Set(["tool/call", "workspace/changes", "deliverables/presented"])
    for (const e of rows) {
      const t = e?.data?.turn
      if (!Number.isSafeInteger(t)) continue
      const isAppendToolResult = e.type === "tool/result" && (e.surfaceOp == null || e.surfaceOp === "append")
      if (!UPD.has(e.type) && !isAppendToolResult) continue
      const start = starts.get(t)
      if (start === undefined) errs.push(`turn-update-orphan@${e.seq}(${e.type} turn=${t} 无 turn/start)`)
      else if (e.seq < start) errs.push(`turn-update-orphan@${e.seq}(${e.type} turn=${t} 早于 turn/start@${start})`)
    }
  }
  /* 警告（不阻断）：有提问无回答的轮等「能加载但可能被严格 provider 拒收」的情况。
     2026-12-04 用户点名「有的校验严的会拒收」——门禁要能看见它，但不该拦住删除。 */
  const warnings = [];
  let turnHasUser = false;
  let turnHasAssistant = false;
  const SURFACE = new Set(["system/message", "developer/message", "user/message", "assistant/message", "tool/result"]);
  const STEP_TYPES = new Set(["system/message", "developer/message", "assistant/attempt"]);
  const MSG_ROLE = { "system/message": "system", "developer/message": "developer", "user/message": "user", "assistant/message": "assistant", "tool/result": "tool" };
  const isInt = (v) => typeof v === "number" && Number.isSafeInteger(v) && !Object.is(v, -0) && v >= 0;
  let turn = null, nextTurn = 1, step = null, nextStep = 1;
  /* 当前打开的 request/header 的 provider —— 宿主要求 llm/retry.provider 与它一致
     （2026-12-04 session-b13a35ab 事故：切轮带走 header 后 retry 悬空，整份日志拒载）。 */
  let openProvider = null;
  const surface = [];
  let protectedHead;
  const tools = new Map();
  // tool/result ids whose ORIGINAL row a compaction/prune shadowed: the
  // re-appended copy consumes the same call (see the result branch below).
  const prunedResultIds = new Set();
  /* 本次切除丢弃了 prune 时，它当初记账的 id 仍算「已被压缩遮住」（见 1.75 块）。 */
  if (Array.isArray(seeds?.prunedResultIds)) for (const id of seeds.prunedResultIds) prunedResultIds.add(id);
  rows.forEach((e, k) => {
    if (e.seq !== k) errs.push(`density@${k}`);
    for (const key of Object.keys(e)) if (!["type", "seq", "time", "data", "surfaceOp", "sourceEventSeqs", "ignorable"].includes(key)) errs.push(`envelope:${key}@${k}`);
    if (e.ignorable !== undefined && e.ignorable !== true) errs.push(`envelope:ignorable@${k}`);
    /* 宿主 delivery 规则（dsh-session-format-v3-to-v4）：v4 水位线必须严格早于 marker，
       否则整份日志拒载。此前门禁缺这条 → “门禁 0 错但宿主拒载”（2026-10-08 3ddace3a 事故）。 */
    if (e.type === "session-log-deepseek/delivery-accepted" && e.data?.sessionFormatVersion === 4 && typeof e.data.throughSeq === "number" && e.data.throughSeq >= e.seq) errs.push(`delivery-watermark@${e.seq}`);
    if (STEP_TYPES.has(e.type) && (turn === null || step === null || e.data.turn !== turn || e.data.step !== step)) errs.push(`requireStep@${e.type}#${e.seq}`);
    if ((e.type === "assistant/attempt" || e.type === "assistant/message") && (!isInt(e.data?.turn) || !isInt(e.data?.step) || !Array.isArray(e.data?.stream))) errs.push(`settlement@${e.seq}`);
    /* 宿主规则（dsh-session-format-v3-to-v4）：developer/message.headerSeq 必须指向
       **更早**的 request/header，否则整份日志拒载（"headerSeq must name an earlier event"）。
       2026-10-11 缺陷：excise 重编号后该字段没跟着改 → 4 条会话被判 corrupt。
       门禁补上这条，与宿主同宽，杜绝"门禁 0 错但宿主拒载"。 */
    if (typeof e.data?.headerSeq === "number") {
      if (!(e.data.headerSeq < e.seq)) errs.push(`headerSeq-order@${e.seq}`);
      else if (rows[e.data.headerSeq]?.type !== "request/header") errs.push(`headerSeq-target@${e.seq}`);
    }
    if (MSG_ROLE[e.type]) {
      const rec = e.type === "user/message" ? e.data : e.data?.message;
      if (typeof rec?.id !== "string" || !rec.id) errs.push(`msg-id@${e.seq}`);
      if (rec?.role !== MSG_ROLE[e.type]) errs.push(`msg-role@${e.seq}`);
      if (typeof rec?.source?.kind !== "string" || !rec.source.kind) errs.push(`msg-source@${e.seq}`);
      if (!Array.isArray(rec?.content)) errs.push(`msg-content@${e.seq}`);
    }
    if (e.type === "request/header") {
      const cfg = e.data?.header?.config;
      if (!cfg || typeof cfg.provider !== "string" || typeof cfg.model !== "string") errs.push(`hdr@${e.seq}`);
      const r = e.data?.reason;
      if (r !== undefined && !["initial", "resume", "change", "series"].includes(r)) errs.push(`hdr-reason@${e.seq}`);
      openProvider = typeof cfg?.provider === "string" ? cfg.provider : null;
    }
    /* 宿主规则：llm/retry 的 provider 必须与当前打开的 request/header 一致。
       此前门禁缺这条 → 切轮带走 header 后 retry 悬空，门禁 PASS 但宿主拒载
       （2026-12-04 session-b13a35ab 实锤）。 */
    if (e.type === "llm/retry" && e.data?.provider !== openProvider) errs.push(`retry-provider@${e.seq}`);
    /* 宿主规则（dsh-session-format-v3-to-v4）：compaction/summary 的 shadowedSeqs 必须
       恰好构成**当前** surface 上的连续 span，否则整份日志拒载
       （"compaction/summary shadowedSeqs do not name an exact current surface span"）。
       2026-10-11 缺陷：excise 重编号后该列表 stale → c9b9a3d7 被判 corrupt。门禁与宿主同宽。 */
    if ((e.type === "compaction/summary" || e.type === "compaction/prune") && Array.isArray(e.data?.shadowedSeqs) && e.data.shadowedSeqs.length > 0) {
      const sh = e.data.shadowedSeqs;
      const lo = sh[0], hi = sh[sh.length - 1];
      const fi = surface.indexOf(lo), la = surface.indexOf(hi);
      if (fi < 0 || la < fi) errs.push(`compaction-span@${e.seq}(端点不在surface)`);
      else if (la - fi + 1 !== sh.length || surface.slice(fi, la + 1).some((x, i) => x !== sh[i])) {
        errs.push(`compaction-span@${e.seq}(与surface不精确对应)`);
      }
    }
    if (SURFACE.has(e.type)) {
      if (e.type === "system/message" && surface.length > 0 && protectedHead === undefined) errs.push(`syshead@${e.seq}`);
      if (e.surfaceOp === "append") {
        if (e.type === "system/message" && surface.length === 0) protectedHead = e.seq;
        surface.push(e.seq);
      } else if (!e.surfaceOp || typeof e.surfaceOp !== "object") {
        errs.push(`noSurfaceOp@${e.seq}`);
      } else {
        const first = surface.indexOf(e.surfaceOp.startSeq);
        const last = surface.indexOf(e.surfaceOp.endSeq);
        if (first < 0 || last < first) errs.push(`replaceRange@${e.seq}`);
        else {
          const shadowed = surface.slice(first, last + 1);
          /* 宿主 surface 规则：替换必须列出它遮蔽的全部在场节点
             （"replacement sourceEventSeqs omit a shadowed surface node"）。
             sourceEventSeqs 允许嵌套区间 [start,end]（renumberEvent 按此维护），
             比对前必须展开，否则区间内节点被误判缺失 → 假阳性（2026-10-11）。 */
          const srcFlat = [];
          if (Array.isArray(e.sourceEventSeqs)) {
            for (const item of e.sourceEventSeqs) {
              if (Array.isArray(item)) { for (let x = Number(item[0]); x <= Number(item[1]); x += 1) srcFlat.push(x); }
              else srcFlat.push(item);
            }
          }
          if (!Array.isArray(e.sourceEventSeqs) || shadowed.some((s) => !srcFlat.includes(s))) errs.push(`replace-sources@${e.seq}`);
          if (protectedHead !== undefined && shadowed.includes(protectedHead)) {
            if (e.type !== "system/message" || shadowed.length !== 1) errs.push(`shadowHead@${e.seq}`);
            else protectedHead = e.seq;
          }
          surface.splice(first, shadowed.length, e.seq);
        }
      }
    }
    if (e.type === "user/message" && e.data?.source?.kind === "user") turnHasUser = true;
    switch (e.type) {
      case "turn/start":
        if (turn !== null || e.data.turn !== nextTurn) errs.push(`turn/start@${e.seq}(${e.data.turn}≠${nextTurn})`);
        turn = e.data.turn;
        nextStep = 1;
        turnHasUser = false;
        turnHasAssistant = false;
        break;
      case "turn/end":
        if (turn === null || e.data.turn !== turn || step !== null) errs.push(`turn/end@${e.seq}`);
        if (tools.size) errs.push(`turn/end:openTools@${e.seq}`);
        /* 有提问无回答的轮（2026-12-04）：严格 provider 会拒收（user/assistant 必须交替）。
           删除/瘦身插件都可能留下这种轮。这里**只记警告不阻断**——阻断会让删除功能
           整体瘫痪；真正的兜底在 adapter 的发送层序列规范化（合并连续 user + 丢空 assistant）。 */
        if (turnHasUser && !turnHasAssistant) warnings.push(`turn-no-response@${e.seq}(turn ${turn})`);
        tools.clear();
        turn = null;
        nextTurn += 1;
        break;
      case "step/start":
        if (turn === null || e.data.turn !== turn || step !== null || e.data.step !== nextStep) errs.push(`step/start@${e.seq}`);
        step = e.data.step;
        break;
      case "step/end":
        if (turn === null || step === null || e.data.turn !== turn || e.data.step !== step) errs.push(`step/end@${e.seq}`);
        if (tools.size) errs.push(`step/end:openTools@${e.seq}`);
        tools.clear();
        step = null;
        nextStep += 1;
        break;
      case "compaction/prune":
      case "compaction/summary": {
        // A prune shadows earlier rows (often the ORIGINAL tool/result) and
        // the compacted window re-appends the same result. Record the ids so
        // the re-append consumes its call without a duplicate-consume error.
        for (const s of e.data?.shadowedSeqs ?? []) {
          const t = rows[s];
          if (t?.type === "tool/result") { const id = t.data?.message?.toolCallId; if (id) prunedResultIds.add(id); }
        }
        break;
      }
      case "session/title":
        if (Array.isArray(e.data?.messageSeqs)) {
          const isUser = e.data.source?.kind === "user";
          if ((e.data.messageSeqs.length === 0) !== !!isUser) errs.push(`title-bi@${e.seq}`);
          for (const r of e.data.messageSeqs) {
            const src = rows[r];
            if (r >= e.seq || !src || src.type !== "user/message" || src.data?.source?.kind !== "user") errs.push(`title-ref@${e.seq}→${r}`);
          }
        }
        break;
      case "assistant/message":
        turnHasAssistant = true;
        for (const b of e.data?.message?.content ?? []) {
          if (b.type === "tool-call") {
            if (tools.has(b.id)) errs.push(`tool-dup@${e.seq}`);
            tools.set(b.id, { name: b.name, arguments: b.arguments, started: false });
          }
        }
        break;
      case "tool/call": {
        const p = tools.get(e.data.callId);
        if (!p) errs.push(`call-noadv@${e.seq}`);
        else {
          if (p.started || p.name !== e.data.name || p.arguments !== e.data.arguments) errs.push(`call-mismatch@${e.seq}`);
          p.started = true;
        }
        break;
      }
      case "tool/result": {
        const id = e.data.message?.toolCallId ?? e.data.callId;
        /* 宿主口径：surfaceOp !== "append" 的 tool/result 是**载体**（替换/重取同一结果），
           Relationships.tool() 只 requireTurn 就返回，不做 call/result 生命周期匹配。
           门禁若按 append 一样要求它消费一次调用，就会把合法的重取批次判成
           result-noadv（2026-12-09 session-59d68306 实测：宿主 PASS、门禁 22 错）。 */
        if (e.surfaceOp !== undefined && e.surfaceOp !== null && e.surfaceOp !== "append") break;
        // compaction/prune shadows the ORIGINAL result and the same result is
        // re-appended inside the compacted window; that re-append is the same
        // consumption, not a duplicate. When a prune already transferred this
        // id's pending state, the re-append owns it silently.
        if (!tools.has(id) && !prunedResultIds.has(id)) errs.push(`result-noadv@${e.seq}`);
        else { tools.delete(id); prunedResultIds.delete(id); }
        break;
      }
    }
  });
  if (turn !== null) errs.push(`turn-not-closed:${turn}`);
  if (protectedHead === undefined) errs.push("no-system-head");
  /* 警告挂到 errs 的旁支属性上：errs 仍是数组（既有调用点 length/逻辑全兼容），
     需要诊断的可读 gate.warnings；绝不因为 warnings 改变门禁结论。 */
  try { if (warnings.length > 0) Object.defineProperty(errs, 'warnings', { value: warnings, enumerable: false }) } catch { /* ignore */ }
  return errs;
}

/**
 * 切除指定轮次的全部事件 → 重编号（seq + 轮号）→ 修引用 → 门禁。
 * @returns { buf, stats:{removedRows, removedTurns, rowsBefore, rowsAfter} }
 * @throws 门禁不过 / compaction 阴影集相交 / 输入已破损（先修再切）
 */
/* 「此轮到后续全删除」的尾部清扫（2026-12-11）：切点之后、不属于任何轮的事件
   （宿主回写失败的 user/message、多余的 session/end-seed、注入行…）也要一起带走，
   否则它们会以「悬空的回复」形式留在界面上且永远删不掉。返回这些事件的 seq。 */
export function suffixTailSeqs(rows, cutTurn) {
  const starts = new Map();
  for (const row of rows) {
    if (row.type === 'turn/start' && Number.isSafeInteger(row.data?.turn)) starts.set(row.data.turn, row.seq);
  }
  const cut = starts.get(cutTurn);
  if (cut === undefined) return [];
  const out = [];
  for (const row of rows) {
    if (row.seq < cut) continue;
    if (row.type === 'turn/start' || row.type === 'turn/end') { out.push(row.seq); continue; }
    if (Number.isSafeInteger(row.data?.turn)) { out.push(row.seq); continue; }
    out.push(row.seq);
  }
  return out;
}

export function exciseSessionBuffer(buf, turnsToRemove, options = {}) {
  const { headerFrame, rows } = decodeSessionBuffer(buf);
  // 基线破损不单独拒绝：若切除范围恰好覆盖断口，切除+重编号本身可能修复它（原型已验证）；
  // 修复不了也没关系——最终门禁必然挂掉，安全契约由 output 门禁统一承担。
  const baseline = exciseGate(rows);
  const exact = options.exactSeqs !== undefined;
  if ((!turnsToRemove || !turnsToRemove.length) && !exact) throw new Error("turnsToRemove 为空");
  const removeTurns = new Set((turnsToRemove ?? []).map(Number));
  const requested = exact ? new Set(options.exactSeqs) : null;
  if (exact && (!requested.size || [...requested].some((seq) => !Number.isSafeInteger(seq) || rows[seq]?.seq !== seq))) throw new Error('invalid exact excision positions');
  // 1) 定位轮窗口（turn/start .. turn/end 含）
  const removeSeqs = new Set();
  let open = null;
  for (const e of rows) {
    if (e.type === "turn/start") open = { turn: e.data.turn, start: e.seq };
    if (e.type === "turn/end" && open) {
      if (removeTurns.has(open.turn)) for (let s = open.start; s <= e.seq; s++) removeSeqs.add(s);
      open = null;
    }
  }
  // 未闭合轮只有在被切到范围里才算问题：尾部还在生成的轮次不影响删别的行。
  if (open !== null) {
    const openSeqs = []
    for (let s = open.start; s < rows.length; s++) openSeqs.push(s)
    if (openSeqs.some((s) => removeSeqs.has(s)) || (removeTurns.has(open.turn) && !exact)) throw new Error("会话存在未闭合轮，拒绝切除");
  }
  const foundTurns = new Set();
  for (const e of rows) if (e.type === "turn/start" && removeTurns.has(e.data.turn)) foundTurns.add(e.data.turn);
  const missing = [...removeTurns].filter((t) => !foundTurns.has(t));
  if (missing.length) throw new Error(`目标轮不存在: ${missing.join(",")}`);

  /* 1.05) 括号外兜底（2026-12-06 用户交接文档实锤）：宿主把 workspace/changes 写在
     turn/end **之后**，它带 data.turn 却不在 turn/start..turn/end 括号内。只删括号
     → 留下「没有 start 的 update 孤儿」；宿主 deliverables context 按 data.turn 归组、
     要求先 start 后 update，重开同号 turn 或 compaction 重放时抛
     「conversation Context N:deliverables received an update before its start Match」
     → 前端事件流订阅器挂掉 → UI 崩（session-0ed8c0f0 实锤）。
     对所有模式生效（含 exact——delete-turn / easyrewrite 走 exactSeqs）；exact 下把
     兜底 seq 同步补进 requested，避免被「exact selection misses turn events」误拦。
     replace 型 tool/result 是 surface 替换载体，交给载体级联处理，不在此盲删。 */
  {
    const TURN_UPDATE_TYPES = new Set(["tool/call", "workspace/changes", "deliverables/presented"])
    for (const e of rows) {
      const t = e?.data?.turn
      if (t == null || !removeTurns.has(Number(t))) continue
      const isAppendToolResult = e.type === "tool/result" && (e.surfaceOp == null || e.surfaceOp === "append")
      if (!TURN_UPDATE_TYPES.has(e.type) && !isAppendToolResult) continue
      removeSeqs.add(e.seq)
      if (requested) requested.add(e.seq)
    }
  }

  if (exact) {
    // For a whole-turn target the exact planner must have selected its entire
    // bracket. Never infer or widen a partial reply/step/message selection here.
    if ([...removeSeqs].some((seq) => !requested.has(seq))) throw new Error('exact selection misses turn events');
    for (const seq of requested) removeSeqs.add(seq);
  }

  /* 1.45) 上下文注入行（新版本「上下文注入」）：user/message 的 source.kind 是
     agent-instructions / session-reference / skill-invocation，**没有 turn 字段**，
     可能落在被删轮的 turn/start 之前。删这一轮就必须把这些注入正文一起删掉，
     否则 AGENTS.md、被引用会话的正文会原样留在盘上（用户 2026-11-28 点名）。
     2026-12-01 用户令「上下文注入顺手擦除」：补齐 dsh-session-kit 自产注入
     （memory-context 记忆快照 / memory-eject / turns-del 与 memory-request 通知）
     ——此前只认宿主三类，整轮删除后记忆快照残留（2026-12-01 排查记录实锤）。
     规则收敛为：凡 dsh-session-kit 前缀的机器注入一律算。 */
  const CONTEXT_INJECT_KINDS = (k) => typeof k === 'string'
    && (k === 'agent-instructions' || k === 'session-reference' || k === 'skill-invocation'
      || k.startsWith('dsh-session-kit'));
  const removedStarts = [];
  for (const e of rows) if (e.type === 'turn/start' && removeTurns.has(e.data.turn)) removedStarts.push(e.seq);
  if (removedStarts.length > 0) {
    const firstStart = Math.min(...removedStarts);
    let prevEnd = -1;
    for (const e of rows) { if (e.type === 'turn/end' && e.seq < firstStart) prevEnd = Math.max(prevEnd, e.seq); }
    for (const e of rows) {
      if (e.seq <= prevEnd || e.seq >= firstStart) continue;
      if (e.type !== 'user/message') continue;
      if (!CONTEXT_INJECT_KINDS(e.data?.source?.kind)) continue;
      removeSeqs.add(e.seq);
    }
  }

  /* 1.5) 喂给被删轮的 inbox INSERT 落在轮窗口**外**（insert 先于 turn/start、consume 在窗口内）。
     只切窗口会留下「有插入无消费」的孤儿队列 —— 幽灵提示词会重新灌进模型上下文，
     等于真删除没删干净。按 FIFO 配对 insert→consume，凡消费点落在切除集内的插入一并切除。 */
  const inboxQueue = [];
  const orphanInsertSeqs = new Set();
  for (const e of rows) {
    if (e.type !== "agent/inbox/spliced") continue;
    const data = e.data;
    if (Array.isArray(data.inserted)) for (let k = 0; k < data.inserted.length; k += 1) inboxQueue.push(e.seq);
    const consumed = Number.isSafeInteger(data.removedCount) ? data.removedCount : 0;
    for (let k = 0; k < consumed && inboxQueue.length > 0; k += 1) {
      const insertSeq = inboxQueue.shift();
      if (removeSeqs.has(e.seq) && !removeSeqs.has(insertSeq)) orphanInsertSeqs.add(insertSeq);
    }
  }
  for (const s of orphanInsertSeqs) removeSeqs.add(s);

  /* 1.55) provider 悬空的 llm/retry（2026-12-04 实锤 session-b13a35ab）：
     切轮会带走轮内的 request/header，而 llm/retry 记录仍指向它 → 宿主严格校验
     「llm/retry provider does not match the open request/header」整份日志拒载。
     exciseGate 不查这条，所以门禁当时是 PASS 的（事故漏网原因）。
     清理：删 provider 不匹配的 llm/retry + 同 retryId 的 retry-started
     + 引用该 retry 的 assistant/attempt（都是重试记录，正文不受影响）。 */
  {
    const badRetryIds = new Set();
    const badRetrySeqs = new Set();
    let openProvider = null;
    for (const e of rows) {
      if (removeSeqs.has(e.seq)) continue;
      if (e.type === 'request/header') { openProvider = e.data?.header?.config?.provider ?? null; continue; }
      if (e.type === 'llm/retry' && e.data?.provider !== openProvider) {
        badRetrySeqs.add(e.seq);
        if (e.data?.retryId) badRetryIds.add(e.data.retryId);
      }
    }
    if (badRetrySeqs.size > 0 || badRetryIds.size > 0) {
      for (const e of rows) {
        if (removeSeqs.has(e.seq)) continue;
        if (badRetrySeqs.has(e.seq)) { removeSeqs.add(e.seq); continue; }
        if (e.type === 'llm/retry-started' && badRetryIds.has(e.data?.retryId)) { removeSeqs.add(e.seq); continue; }
        if (e.type === 'assistant/attempt' && badRetryIds.has(e.data?.retryId)) removeSeqs.add(e.seq);
      }
    }
  }

  if (exact) {
    /* 自动补齐只允许「同轮内的助手产物」：重试/尝试记录是所选回复的一部分，
       多删它们不会碰到别的轮次。跨轮、上下文、队列类一律拒绝。 */
    const extra = [...removeSeqs].filter((seq) => !requested.has(seq));
    const allowed = new Set(['assistant/attempt', 'llm/retry', 'llm/retry-started', 'assistant/message', 'tool/call']);
    for (const seq of extra) {
      const e = rows[seq];
      if (!e || !allowed.has(e.type)) throw new Error('exact selection would remove additional context or inbox events');
    }
  }
  /* 载体级联（exact 模式）：替换载体的窗口里若整段被删，载体本身也一起删；
     只删了一部分就把窗口收缩到仍然存活的节点上，绝不能吸附到受保护的系统头
     （门禁 shadowHead 会直接拒）。 */
  if (exact) {
    const surv = (s) => !removeSeqs.has(s)
    let grew = true
    while (grew) {
      grew = false
      for (const e of rows) {
        const op = e.surfaceOp
        if (!op || typeof op !== 'object' || op.op !== 'replace') continue
        if (removeSeqs.has(e.seq)) continue
        const lo = Number.isSafeInteger(op.startSeq) ? op.startSeq : -1
        const hi = Number.isSafeInteger(op.endSeq) ? op.endSeq : -1
        if (lo < 0 || hi < lo) continue
        let touched = false
        let allGone = true
        for (let s = lo; s <= hi; s += 1) {
          if (removeSeqs.has(s)) touched = true
          else allGone = false
        }
        if (!touched) continue
        if (allGone) { removeSeqs.add(e.seq); grew = true }
      }
    }
    let headSeq = -1
    for (const e of rows) { if (e.type === 'system/message' && e.surfaceOp === 'append') { headSeq = e.seq; break } }
    for (const e of rows) {
      const op = e.surfaceOp
      if (!op || typeof op !== 'object' || op.op !== 'replace' || removeSeqs.has(e.seq)) continue
      if (surv(op.startSeq) && surv(op.endSeq)) continue
      let lo = -1
      let hi = -1
      for (let s = op.startSeq; s <= op.endSeq; s += 1) { if (surv(s) && s !== headSeq) { if (lo < 0) lo = s; hi = s } }
      if (lo >= 0 && hi >= lo) e.surfaceOp = { ...op, startSeq: lo, endSeq: hi }
      else removeSeqs.add(e.seq)
    }
  }

  /* 括号外的孤儿：写在 turn/end 之后却仍带 data.turn 的事件（workspace/changes、
     deliverables 等）必须随该轮一起删。宿主按 data.turn 归组，先 update 后 start
     会直接炸 UI（deliverablesDefinition 顺序违规）——这是删 turn 的历史漏删点。 */
  {
    const wholeTurns = new Set()
    for (const s of removeSeqs) {
      const e = rows[s]
      if (e?.type === 'turn/start' && Number.isSafeInteger(e.data?.turn)) wholeTurns.add(e.data.turn)
    }
    if (wholeTurns.size > 0) {
      for (const e of rows) {
        if (removeSeqs.has(e.seq)) continue
        if (Number.isSafeInteger(e.data?.turn) && wholeTurns.has(e.data.turn)) removeSeqs.add(e.seq)
      }
    }
  }

  const kept = rows.filter((e) => !removeSeqs.has(e.seq));

  /* 1.6) 队列守恒：输出里任何一次消费都不得超出此前的插入（否则引用空队列），
     且终态不得残留被切轮次遗留的孤儿插入。违约直接 throw，交由调用方不落盘。 */
  {
    const q = [];
    for (const e of kept) {
      if (e.type !== "agent/inbox/spliced") continue;
      const data = e.data;
      if (Array.isArray(data.inserted)) for (let k = 0; k < data.inserted.length; k += 1) q.push(e.seq);
      const consumed = Number.isSafeInteger(data.removedCount) ? data.removedCount : 0;
      if (consumed > q.length) throw new Error(`inbox 队列被掏空：seq${e.seq} 消费 ${consumed} 但仅存 ${q.length}`);
      for (let k = 0; k < consumed; k += 1) q.shift();
    }
    if (q.length > 0) throw new Error(`inbox 输出残留 ${q.length} 条孤儿插入 (seq ${q.join(",")})，拒绝产出`);
  }
  /* 1.7) 载体丢弃必须先于 seqMap 构建，否则编号与实际输出错位。
     surfaceOp 两端都消失的载体行（无可复活内容）会在下方 `continue` 被丢弃；
     若先按 kept 建 seqMap，输出比 seqMap 假定的少 N 行 → 之后所有引用右偏 N 位
     （2026-10-11 实测 c9b9a3d7 偏 2 位：巨型墓碑 endSeq 1844 而实际 1842）。
     还要处理级联：载体 A 的端点若是另一个被丢载体 B 的 seq，A 也须跟着丢。 */
  const isCarrier = (e) => e.surfaceOp !== null && typeof e.surfaceOp === "object" && Number.isSafeInteger(e.surfaceOp.startSeq) && Number.isSafeInteger(e.surfaceOp.endSeq);
  const valid = new Set(kept.map((e) => e.seq));
  const dropCarrier = new Set();
  let cascade = true;
  while (cascade) {
    cascade = false;
    for (const e of kept) {
      if (dropCarrier.has(e.seq) || !isCarrier(e)) continue;
      if (!valid.has(e.surfaceOp.startSeq) || !valid.has(e.surfaceOp.endSeq) || e.surfaceOp.startSeq > e.surfaceOp.endSeq) {
        dropCarrier.add(e.seq);
        valid.delete(e.seq);
        cascade = true;
      }
    }
  }
  if (exact && dropCarrier.size) {
    /* 端点被切掉的替换载体（含 compaction 载体）先吸附到仍然存活的邻居：
       它的起点/终点被删了不代表这条载体没用了，收缩到剩余范围即可。
       实在吸不上（整段都没了）才拒绝——那时它引用的内容一个不剩，保留它只会指向幽灵。 */
    const keptSeq = kept.map((e) => e.seq);
    const snapTo = (target) => {
      if (valid.has(target)) return target;
      let lo = 0, hi = keptSeq.length - 1, best;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (keptSeq[mid] <= target) { best = keptSeq[mid]; lo = mid + 1; } else hi = mid - 1;
      }
      if (best !== undefined) return best;
      return keptSeq.length ? keptSeq[0] : undefined;
    };
    let unresolved = 0;
    for (const seq of [...dropCarrier]) {
      const e = rows[seq];
      const a = snapTo(e.surfaceOp.startSeq);
      const b = snapTo(e.surfaceOp.endSeq);
      if (a === undefined || b === undefined) { unresolved += 1; continue }
      e.surfaceOp = { ...e.surfaceOp, startSeq: Math.min(a, b), endSeq: Math.max(a, b) };
      dropCarrier.delete(seq);
      valid.add(seq);
    }
    if (unresolved > 0) throw new Error('exact selection would remove an existing replacement carrier');
  }
  /* Suffix delete（本轮到后续全删）：把最后一个被删 turn/end 之后的尾部边界
     （session/end-seed、手动 title）一并带走 —— inherited 标记留在文件里而
     被删轮已不存在，宿主校验器会报「seeded header disagrees with marker」。
     后缀删除本来就意味着「这个会话尾部重开」，只保留系统头之前的部分。 */
  if (removeTurns.size > 0 && !exact) {
    const lastRemovedEnd = Math.max(...rows.filter((e) => e.type === 'turn/end' && removeTurns.has(e.data?.turn)).map((e) => e.seq), -1);
    if (lastRemovedEnd >= 0) {
      for (const e of rows) {
        if (e.seq > lastRemovedEnd && !removeSeqs.has(e.seq)) removeSeqs.add(e.seq);
      }
    }
    // Mid-log inherited markers belong to this suffix too once the turns they
    // preceded are gone: the surviving cut is the LAST inherited seed only.
    const cutSeq = Math.min(...rows.filter((e) => e.type === 'session/end-seed' && e.data?.inherited && removeSeqs.has(e.seq)).map((e) => e.seq), Infinity);
    if (Number.isFinite(cutSeq)) {
      for (const e of rows) {
        if (e.seq < cutSeq && e.type === 'session/end-seed') removeSeqs.add(e.seq);
      }
    }
  }
  /* 1.75) 失去对象的 compaction/prune 整条丢弃（2026-12-09）。
     宿主 Relationships.span()：shadowedRange 两端必须都在**当前** surface 上，且
     shadowedSeqs 必须恰好等于这段连续切片；**空数组一律不收**（端点 indexOf 命中不了
     就 start<0 直接抛）。被删轮里那一行正是 prune 的声明对象时，留着它只能产出
     「range 指幽灵 + seqs 空」的非法声明 —— 宿主报
     "compaction/prune shadowedSeqs do not name an exact current surface span"。
     prune 不参与 surface 折叠（宿主 foldSurface 只认 surfaceOp），它只是「这些节点被这次
     压缩遮住了」的记账；被遮的节点全没了就没有记账对象，整条删掉即可。
     这一步必须早于 seqMap 构建，否则编号与实际输出错位（同 1.7 的道理）。
     丢弃时把它记账的 tool/result id 交给门禁（见下方 carriedPrunedResultIds）：宿主不消费
     prune 判定 result 归属，但门禁要，否则同一次调用的后续副本会被误报 result-noadv
     （2026-12-09 session-59d68306 实测：宿主 PASS、门禁 22 错）。 */
  const carriedPrunedResultIds = new Set();
  let finalKept = dropCarrier.size ? kept.filter((e) => !dropCarrier.has(e.seq)) : kept;
  {
    const PRUNE_SURFACE_TYPES = new Set(["system/message", "developer/message", "user/message", "assistant/message", "tool/result"]);
    const alive = new Set();
    {
      const folded = [];
      for (const e of finalKept) {
        const op = e.surfaceOp;
        if (op === undefined || op === null || op === "append") { if (PRUNE_SURFACE_TYPES.has(e.type)) folded.push(e.seq); continue }
        if (typeof op === "object") {
          const fi = folded.indexOf(op.startSeq);
          const la = folded.indexOf(op.endSeq);
          if (fi >= 0 && la >= fi) folded.splice(fi, la - fi + 1, e.seq);
          else if (PRUNE_SURFACE_TYPES.has(e.type)) folded.push(e.seq);
        }
      }
      for (const seq of folded) alive.add(seq);
    }
    /* 被丢弃的 prune 当初记账的 tool/result id 收集到函数作用域的集合里。 */
    const idOfRow = (seq) => {
      const row = rows[seq];
      if (!row || row.type !== "tool/result") return undefined;
      const id = row.data?.message?.toolCallId ?? row.data?.callId;
      return typeof id === "string" && id.length > 0 ? id : undefined;
    };
    const dropPrune = new Set();
    for (const e of finalKept) {
      if (e.type !== "compaction/prune") continue;
      const declared = Array.isArray(e.data?.shadowedSeqs) ? e.data.shadowedSeqs.filter((x) => Number.isSafeInteger(x)) : [];
      if (declared.length === 0 || !declared.some((x) => alive.has(x))) {
        dropPrune.add(e.seq);
        for (const s of declared) { const id = idOfRow(s); if (id !== undefined) carriedPrunedResultIds.add(id); }
      }
    }
    if (dropPrune.size) finalKept = finalKept.filter((e) => !dropPrune.has(e.seq));
  }

  const seqMap = new Map();
  finalKept.forEach((e, n) => seqMap.set(e.seq, n));
  const typeBySeq = new Map(rows.map((e) => [e.seq, e.type]));
  /* 单值 seq 引用的落点：命中直接映射；目标被切则吸附到最近的存活 seq（**绝不能保留旧号** ——
     旧号在新空间指向幽灵位置）。向低吸附优先（语义上"更早"更安全）。 */
  const snapSeq = (v) => {
    if (!Number.isSafeInteger(v)) return v;
    if (seqMap.has(v)) return seqMap.get(v);
    let lo;
    for (const s of seqMap.keys()) if (s < v && (lo === undefined || s > lo)) lo = s;
    return lo === undefined ? v : seqMap.get(lo);
  };
  const renumberTurns = new Set(removeTurns);
  if (options.renumberRemovedTurns === true && exact) {
    for (const e of rows) {
      if (e.type === 'turn/start' && removeSeqs.has(e.seq) && Number.isSafeInteger(e.data?.turn)) renumberTurns.add(e.data.turn);
    }
  }
  const removedBefore = (t) => [...renumberTurns].filter((x) => x < t).length;
  const renumTurn = (t) => t - removedBefore(t);

  // 2) 逐事件修引用
  const out = [];
  for (const e of finalKept) {
    const ev = JSON.parse(JSON.stringify(e));
    if (typeof ev.data?.turn === "number") ev.data.turn = renumTurn(ev.data.turn);
    /* 墓碑的轮号存在 source.summary 这个 JSON 字符串里（turn/endTurn），不在 data.turn，
       上一行改不到它 —— 这正是 2026-10-11「墓碑漂移吞消息」的根因：真删除切走前面几轮后
       轮号全体下移，墓碑仍停在旧号，隐藏层按旧号匹配就把新消息当删除目标吞掉。
       这里同步重排，让墓碑永远指向它当初遮蔽的那批事件。 */
    if (ev.type === "user/message" && ev.surfaceOp && typeof ev.surfaceOp === "object"
      && Array.isArray(ev.data?.content) && ev.data.content.length === 0
      && typeof ev.data?.source?.summary === "string" && ev.data.source.summary.length > 0) {
      try {
        const meta = JSON.parse(ev.data.source.summary);
        if (meta && typeof meta === "object" && Number.isSafeInteger(meta.turn)) {
          meta.turn = renumTurn(meta.turn);
          if (Number.isSafeInteger(meta.endTurn)) meta.endTurn = renumTurn(meta.endTurn);
          ev.data.source = { ...ev.data.source, summary: JSON.stringify(meta) };
        }
      } catch { /* summary 非 JSON：保持原样，门禁与 tombstone 解析会各按其规则处理 */ }
    }
    if ((ev.type === "session/title" || ev.type === "session/title-llm-request") && Array.isArray(ev.data?.messageSeqs)) {
      const mapped = [];
      for (const s of ev.data.messageSeqs) if (seqMap.has(s)) mapped.push(seqMap.get(s));
      ev.data.messageSeqs = mapped;
      if (mapped.length === 0 && ev.data.source?.kind !== "user") ev.data.source = { kind: "user" };
    }
    if (ev.surfaceOp && typeof ev.surfaceOp === "object") {
      const st = seqMap.get(ev.surfaceOp.startSeq);
      const en = seqMap.get(ev.surfaceOp.endSeq);
      if (st === undefined && en === undefined) continue; // 阴影集全被切 → 载体丢弃（无可复活内容）
      let s = st, t2 = en;
      if (s === undefined) {
        for (let x = ev.surfaceOp.startSeq + 1; x <= ev.surfaceOp.endSeq; x++) if (seqMap.has(x)) { s = seqMap.get(x); break }
      }
      if (t2 === undefined) {
        for (let x = ev.surfaceOp.endSeq - 1; x >= ev.surfaceOp.startSeq; x--) if (seqMap.has(x)) { t2 = seqMap.get(x); break }
      }
      if (s === undefined || t2 === undefined || s > t2) continue;
      ev.surfaceOp = { op: "replace", startSeq: s, endSeq: t2 };
    }
    /* sourceEventSeqs 允许嵌套区间 [start,end]（renumberEvent 也按此维护）。
       区间元素是数组，`seqMap.has([a,b])` 恒为 false → 整段被吃掉，
       输出缺节点 → replace-sources 假错（2026-10-11 缺陷C）。 */
    const mapSrcItem = (item) => {
      /* 展开旧表示（标量或 [start,end] 区间）→ 逐点过 seqMap → 丢弃被切点。
         注意不能把区间映射成两个端点：那会丢掉区间内部未被切的节点。 */
      const expanded = [];
      if (Array.isArray(item)) {
        const lo = Number(item[0]), hi = Number(item[1]);
        if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || hi < lo) return [];
        for (let x = lo; x <= hi; x += 1) expanded.push(x);
      } else expanded.push(item);
      const mapped = [];
      for (const s of expanded) if (seqMap.has(s)) mapped.push(seqMap.get(s));
      return mapped;
    };
    if (Array.isArray(ev.data?.sourceEventSeqs)) {
      ev.data.sourceEventSeqs = ev.data.sourceEventSeqs.flatMap(mapSrcItem);
    }
    if (Array.isArray(ev.sourceEventSeqs)) {
      ev.sourceEventSeqs = ev.sourceEventSeqs.flatMap(mapSrcItem);
    }
    /* shadowedSeqs **必须无条件** remap。旧实现只在"有元素被删"时才映射 —— 但只要切除段在
       这批 seq 之前，整个 seq 空间就左移了，即使一个元素都没被删也已 stale
       （2026-10-11 缺陷 D：c9b9a3d7 切 [17,26] 后 shadowedSeqs 仍指旧号 42..1859，
        宿主报 "compaction/summary shadowedSeqs do not name an exact current surface span"）。
       映射不到的一律**丢弃**（该 seq 连同其载体已从 surface 消失），不能保留旧号 ——
       保留会让 shadowedSeqs 比实际 span 多出幽灵项 → 仍是 stale span（2026-10-11 实测 921/1197）。 */
    if (Array.isArray(ev.data?.shadowedSeqs)) {
      ev.data.shadowedSeqs = ev.data.shadowedSeqs.filter((s) => seqMap.has(s)).map((s) => seqMap.get(s));
    }
    /* 以下三个 seq 引用字段此前被 excise 漏掉（SEQ_REF_RULES 里 adapter-compat 早有）：
       漏 remap → 重编号后指向错位 → 宿主拒载（2026-10-11 缺陷 D，4 条会话被判 corrupt）。 */
    // data.headerSeq：developer/message 指向其 request/header。目标被切则退到最近的存活更早 header；
    // 实在没有就删字段（无 tool-addition 时宿主本就要求省略），门禁会兜底。
    if (typeof ev.data?.headerSeq === "number") {
      const oldH = ev.data.headerSeq;
      if (seqMap.has(oldH)) ev.data.headerSeq = seqMap.get(oldH);
      else {
        let best;
        for (const s of seqMap.keys()) if (s < oldH && (best === undefined || s > best) && typeBySeq.get(s) === "request/header") best = s;
        if (best !== undefined) ev.data.headerSeq = seqMap.get(best);
        else delete ev.data.headerSeq;
      }
    }
    // compaction 阴影区间：端点被切时吸附到最近的存活 seq（保留旧号会指向幽灵位置）
    if (ev.data?.shadowedRange && typeof ev.data.shadowedRange === "object") {
      const sr = { ...ev.data.shadowedRange };
      if (Number.isSafeInteger(sr.start)) sr.start = snapSeq(sr.start);
      if (Number.isSafeInteger(sr.end)) sr.end = snapSeq(sr.end);
      if (sr.start > sr.end) { const t = sr.start; sr.start = sr.end; sr.end = t; }
      ev.data.shadowedRange = sr;
    }
    // 单值溯源（command/done 等）
    if (Number.isSafeInteger(ev.data?.sourceEventSeq)) {
      ev.data.sourceEventSeq = snapSeq(ev.data.sourceEventSeq);
    }
    /* delivery 水位线随重编号映射：目标幸存 → 新 seq；目标被切 → 退到最近的幸存前驱。
       保序双射 ⇒ 映射值必然早于 marker 自身（重编号后仍成立，见下方终态兜底）。 */
    if (typeof ev.data?.throughSeq === "number" && ev.data?.sessionFormatVersion === 4) {
      const oldW = ev.data.throughSeq;
      let mapped = seqMap.get(oldW);
      if (mapped === undefined) {
        let best;
        for (const s of seqMap.keys()) if (s < oldW && (best === undefined || s > best)) best = s;
        mapped = best === undefined ? 0 : seqMap.get(best);
      }
      ev.data.throughSeq = mapped;
    }
    /* 守卫必须比**原始**事件 e（remap 前的旧 seq 空间），因为 removeSeqs 也是旧空间。
       若比 remap 后的 ev，映射值会与旧号空间混淆 → 假相交（2026-10-11 自己踩的坑）。 */
    if (e.type === "compaction/prune" || e.type === "compaction/summary") {
      const shadow = Array.isArray(e.data?.shadowedSeqs) ? e.data.shadowedSeqs : [];
      /* 摘要与载体本身不删，只把被切掉的引用在重编号后重写。 */
    }
    out.push(ev);
  }
// 3) seq 重编号
  out.forEach((e, n) => { e.seq = n });

  // 终态兜底：delivery 水位线必须严格早于 marker 自身（宿主 delivery 规则）
  for (const e of out) if (typeof e.data?.throughSeq === "number" && e.data.throughSeq >= e.seq) e.data.throughSeq = Math.max(0, e.seq - 1);

  /* 宿主拒收空引用（invalid seed event: sourceEventSeqs must not be empty）：
     引用全部被删光时字段本身没有意义，统一拿掉。 */
  for (const e of out) {
    if (Array.isArray(e.sourceEventSeqs) && e.sourceEventSeqs.length === 0) delete e.sourceEventSeqs;
    if (Array.isArray(e.data?.sourceEventSeqs) && e.data.sourceEventSeqs.length === 0) delete e.data.sourceEventSeqs;
  }
  /* 标题引用：messageSeqs 指向已删除的行时剔掉；title-llm-request 剔空就整条移除
     （宿主硬要求它的 messageSeqs 精确代表现存消息）。 */
  {
    const liveSeq = new Set(out.map((e) => e.seq))
    const drop = new Set()
    for (const e of out) {
      if (!Array.isArray(e.data?.messageSeqs)) continue
      // 重映射可能已把它清空：宿主硬要求 title-llm-request 的 messageSeqs 非空。
      if (e.type === 'session/title-llm-request' && e.data.messageSeqs.length === 0) { drop.add(e.seq); continue }
      const keptSeqs = e.data.messageSeqs.filter((s) => liveSeq.has(s))
      if (keptSeqs.length === e.data.messageSeqs.length) continue
      if (e.type === 'session/title-llm-request' && keptSeqs.length === 0) { drop.add(e.seq); continue }
      e.data.messageSeqs = keptSeqs
      if (e.type === 'session/title' && keptSeqs.length === 0 && e.data.source?.kind !== 'user') drop.add(e.seq)
    }
    // 只做标记：真正的删除与重编号放到门禁前的统一收尾，避免这里删行后引用错位。
    for (const e of out) if (drop.has(e.seq)) e.__drop = true
  }

  /* 删掉中间某一步之后，该轮剩下的步骤要按出现顺序重新编号 1..n：
     宿主与门禁都要求轮内 step 连续（step/start(3≠2) 这类错误）。 */
  {
    const byTurn = new Map()
    for (const e of out) {
      if (e.type !== 'step/start' || !Number.isSafeInteger(e.data?.turn)) continue
      const t = e.data.turn
      if (!byTurn.has(t)) byTurn.set(t, new Map())
      const map = byTurn.get(t)
      if (!map.has(e.data.step)) map.set(e.data.step, map.size + 1)
    }
    for (const e of out) {
      const d = e.data
      if (!d || !Number.isSafeInteger(d.turn) || !Number.isSafeInteger(d.step)) continue
      const map = byTurn.get(d.turn)
      if (map === undefined) continue
      const next = map.get(d.step)
      if (next !== undefined && next !== d.step) d.step = next
    }
  }

  /* retry 行的 provider 必须与最近一次 request/header 一致（宿主逐条校验）。
     历史上删过 header 的会话会留下落单 retry：标记掉，交给统一收尾一起处理。 */
  {
    let openProvider = null
    for (const e of out) {
      if (e.__drop === true) continue
      if (e.type === 'request/header') { openProvider = e.data?.header?.config?.provider ?? null; continue }
      if ((e.type === 'llm/retry' || e.type === 'llm/retry-started') && openProvider !== null && e.data?.provider !== openProvider) e.__drop = true
    }
  }

  /* 统一收尾：先落实所有标记删除的事件，再重编号，并把**所有** seq 引用重新映射一遍。
     此前各块各自删行又各自重编号，引用会错位（tool/result 指向自己、span 端点漂移）。
     这里用「删行前的旧 seq → 删行后的新 seq」建一次完整映射，统一重写。 */
  {
    const dropped = new Set()
    for (const e of out) if (e.__drop === true) dropped.add(e.seq)
    if (dropped.size > 0) {
      const oldLength = out.length
      for (let i = out.length - 1; i >= 0; i -= 1) if (out[i].__drop === true) out.splice(i, 1)
      out.forEach((e, n) => { e.seq = n })
      const map = new Map()
      let next = 0
      for (let s = 0; s < oldLength; s += 1) { if (dropped.has(s)) continue; map.set(s, next); next += 1 }
      const mapSeq = (s) => (Number.isSafeInteger(s) && map.has(s) ? map.get(s) : undefined)
      const remapList = (list) => {
        const flat = []
        for (const item of list) {
          if (Array.isArray(item)) { for (const x of item) { const m = mapSeq(x); if (m !== undefined) flat.push(m) } }
          else { const m = mapSeq(item); if (m !== undefined) flat.push(m) }
        }
        return flat
      }
      for (const e of out) {
        for (const key of ['sourceEventSeqs']) {
          if (Array.isArray(e[key])) { const m = remapList(e[key]); if (m.length) e[key] = [...new Set(m)].sort((a, b) => a - b); else delete e[key] }
        }
        if (Array.isArray(e.data?.sourceEventSeqs)) { const m = remapList(e.data.sourceEventSeqs); if (m.length) e.data.sourceEventSeqs = [...new Set(m)].sort((a, b) => a - b); else delete e.data.sourceEventSeqs }
        if (Array.isArray(e.data?.shadowedSeqs)) { const m = remapList(e.data.shadowedSeqs); if (m.length) e.data.shadowedSeqs = [...new Set(m)].sort((a, b) => a - b); else delete e.data.shadowedSeqs }
        if (Array.isArray(e.data?.messageSeqs)) { const m = remapList(e.data.messageSeqs); if (m.length) e.data.messageSeqs = [...new Set(m)].sort((a, b) => a - b); else e.data.messageSeqs = [] }
        if (e.data?.shadowedRange && typeof e.data.shadowedRange === 'object') {
          const a = mapSeq(e.data.shadowedRange.start); const b = mapSeq(e.data.shadowedRange.end)
          if (a !== undefined && b !== undefined) e.data.shadowedRange = { start: Math.min(a, b), end: Math.max(a, b) }
          else delete e.data.shadowedRange
        }
        if (e.surfaceOp && typeof e.surfaceOp === 'object') {
          const a = mapSeq(e.surfaceOp.startSeq); const b = mapSeq(e.surfaceOp.endSeq)
          if (a !== undefined && b !== undefined) e.surfaceOp = { ...e.surfaceOp, startSeq: Math.min(a, b), endSeq: Math.max(a, b) }
          else e.surfaceOp = 'append'
        }
        if (Number.isSafeInteger(e.data?.sourceEventSeq)) {
          const m = mapSeq(e.data.sourceEventSeq); if (m !== undefined) e.data.sourceEventSeq = m; else delete e.data.sourceEventSeq
        }
        if (Number.isSafeInteger(e.data?.headerSeq)) {
          const m = mapSeq(e.data.headerSeq); if (m !== undefined) e.data.headerSeq = m; else delete e.data.headerSeq
        }
        if (Number.isSafeInteger(e.data?.throughSeq)) {
          const m = mapSeq(e.data.throughSeq); e.data.throughSeq = m !== undefined ? Math.max(0, Math.min(m, e.seq - 1)) : Math.max(0, e.seq - 1)
        }
      }
      // 引用只能指向更早的事件
      for (const e of out) {
        if (Array.isArray(e.sourceEventSeqs)) { const f = e.sourceEventSeqs.filter((s) => s < e.seq); if (f.length) e.sourceEventSeqs = f; else delete e.sourceEventSeqs }
        if (Array.isArray(e.data?.sourceEventSeqs)) { const f = e.data.sourceEventSeqs.filter((s) => s < e.seq); if (f.length) e.data.sourceEventSeqs = f; else delete e.data.sourceEventSeqs }
      }
    }
  }

  /* 重算 compaction 与替换载体的引用。
     删掉中间的行之后，旧的 shadowedSeqs / surfaceOp 端点都不再对应新的 surface 连续切片
     （宿主与门禁都要求精确对应）。这里按新日志重新走一遍 surface，把引用重写成
     「当前 surface 上仍然成立的那一段」——端点被删就吸附到最近的存活邻居。
     摘要与载体的正文一律保留：删的是磁盘上的原始记录，摘要留着不删无所谓。 */
  {
    const headSeq = (() => { for (const e of out) { if (e.type === 'system/message' && e.surfaceOp === 'append') return e.seq } return -1 })();
    const surface = [];
    const STEP = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result']);
    for (const e of out) {
      const op = e.surfaceOp;
      if (e.type === 'compaction/summary' || e.type === 'compaction/prune') {
        const lo = e.data?.shadowedRange?.start;
        const hi = e.data?.shadowedRange?.end;
        // 端点被删了就吸附到 surface 上最近的存活邻居，保证切片始终连续。
        let fi = Number.isSafeInteger(lo) ? surface.indexOf(lo) : -1;
        if (fi < 0 && Number.isSafeInteger(lo)) fi = surface.findIndex((s) => s >= lo);
        let la = Number.isSafeInteger(hi) ? surface.indexOf(hi) : -1;
        if (la < 0 && Number.isSafeInteger(hi)) { for (let i = surface.length - 1; i >= 0; i -= 1) { if (surface[i] <= hi) { la = i; break } } }
        let slice = fi >= 0 && la >= fi ? surface.slice(fi, la + 1) : [];
        /* 宿主绝对不允许摘要把受保护的系统头罩进去（compaction cannot shadow the
           protected system head）：碰到就整段声明作废，摘要正文保留。 */
        if (headSeq >= 0 && slice.includes(headSeq)) slice = [];
        /* 宿主硬要求两个字段都在，且 shadowedSeqs 必须是数组（可以为空）：
           之前把空列表整个删掉，宿主播到 undefined 会报 requires an array。 */
        e.data.shadowedSeqs = slice;
        if (slice.length > 0) {
          e.data.shadowedRange = { start: slice[0], end: slice[slice.length - 1] };
        } else if (!e.data.shadowedRange || typeof e.data.shadowedRange !== 'object') {
          e.data.shadowedRange = { start: 0, end: 0 };
        }
      }
      if (op === 'append') { if (STEP.has(e.type)) surface.push(e.seq); continue }
      if (op && typeof op === 'object' && op.op === 'replace') {
        const fi = surface.indexOf(op.startSeq);
        const la = surface.indexOf(op.endSeq);
        if (fi >= 0 && la >= fi) {
          const slice = surface.slice(fi, la + 1);
          const flat = new Set((Array.isArray(e.sourceEventSeqs) ? e.sourceEventSeqs : []).filter((s) => Number.isSafeInteger(s)));
          for (const s of slice) flat.add(s);
          // 引用只能指向更早的事件：前面块删过行之后旧序号可能越界，这里过滤掉。
          const merged = [...new Set([...flat].filter((s) => Number.isSafeInteger(s) && s < e.seq))].sort((a, b) => a - b);
          if (merged.length === 0) delete e.sourceEventSeqs; else e.sourceEventSeqs = merged;
          e.surfaceOp = { op: 'replace', startSeq: slice[0], endSeq: slice[slice.length - 1] };
          surface.splice(fi, la - fi + 1, e.seq);
        } else {
          e.surfaceOp = 'append';
          if (STEP.has(e.type)) surface.push(e.seq);
        }
      }
    }
  }

  // 4) 门禁（安全契约：0 错才产出）
  // options.diagnostic：诊断用 —— 门禁不过时不抛，返回错误清单供调用方比对基线，
  // 判断"新增错"还是"基线遗留错"。默认（不传）行为完全不变：0 错才产出。
  /* 输入本身就未闭合的轮（会话被抓取时还在生成）不该挡住别的行删除：
     只要输出里这一条与基线里的同一条完全一样，就说明不是本次切除造成的。 */
  const errs = exciseGate(out, { prunedResultIds: [...carriedPrunedResultIds] }).filter((msg) => {
    if (!String(msg).startsWith('turn-not-closed:')) return true
    // 删行会让轮号移位，未闭合轮的编号跟着变：只要基线本来就有未闭合轮，就整体容忍这一类。
    return !baseline.some((b) => String(b).startsWith('turn-not-closed:'))
  });
  if (errs.length && options?.diagnostic === true) {
    return {
      ok: false,
      errors: errs,
      baseline,
      rows: out,
      stats: { removedRows: rows.length - out.length, removedTurns: [...removeTurns].sort((a, b) => a - b), rowsBefore: rows.length, rowsAfter: out.length },
    };
  }
  if (errs.length) throw new Error(`门禁不过（输出 ${errs.length} 错${baseline.length ? `，输入基线 ${baseline.length} 错` : ""}），未产出: ${errs.slice(0, 6).join(" | ")}`);

  return {
    buf: encodeSessionBuffer(headerFrame, out),
    stats: { removedRows: rows.length - out.length, removedTurns: [...removeTurns].sort((a, b) => a - b), rowsBefore: rows.length, rowsAfter: out.length },
  };
}
