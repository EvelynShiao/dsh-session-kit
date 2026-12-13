import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm';
import { stepGate } from './step-gate.js';

/* dream.js 懒加载（2026-12-09 瘦身）：SK 已不再提供记忆层（migrated 到 knowledge），
   只在 attachMemoryFeatures 被真正调用时才需要 dream 能力。
   静态 import 会让宿主加载 memory.js 时连带 1100 行 dream.js——改为动态 import。 */
async function loadDreamModule() {
  if (dreamModulePromise === null) dreamModulePromise = import('./dream.js');
  return dreamModulePromise;
}
import { defineTool } from '@deepseek-ai/dsh-tools';
/* 0.3.0 起 @deepseek-ai/dsh-session 不再导出 /surface 子路径（ERR_PACKAGE_PATH_NOT_EXPORTED），
   这两个判定函数在主入口上两代都有，直接走主入口。 */
import { isAppendSurfaceEvent, isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export const MEMORY_ROUTE = '/dsh-session-kit/memory';
export const MEMORY_DISTILL_ROUTE = '/dsh-session-kit/memory/distill';
export { buildIndexTokens, buildQueryTerms, effectiveTokenizerVersion, ftsQuery };

const PLUGIN_NAME = 'dsh-session-kit';
const MAX_MEMORY_TEXT_LENGTH = 20000;
const MAX_DIRECTORY_NAME_LENGTH = 80;
const MAX_DIRECTORY_REMARK_LENGTH = 500;
const MAX_DISTILL_TOOL_ARG_CHARS = 1600;
const RECALL_DEDUP_MAX_MESSAGE_CHARS = 50000;
/* diff 式剔除：正常输入轮召回结果即 top-k 相关性判定——上下文中已注入但本轮
   未进 top-k 的记忆直接剔除，弱输入轮（"继续""10px"）不参与判定、不动上下文。 */
const ACTIVE_RECALL_TOOL_NAMES = new Set(['memory_search', 'conversation_search']);
const DEFAULT_MEMORY_DIRECTORY_NAME = 'default';
/* default 已解除只读保护（2026-11-22 用户拍板）：允许改名、空项目允许删除。
   保留此常量只因它同时承担「自动匹配豁免/非 default 目录判定」等历史语义，避免连带改行为。 */
const PROTECTED_MEMORY_DIRECTORY_NAMES = new Set([DEFAULT_MEMORY_DIRECTORY_NAME]);
const MEMORY_SETTING_AUTO_DISTILL = 'autoDistillEnabled';
const MEMORY_SETTING_ALL_SESSIONS_ENABLED = 'allSessionsEnabled';
const MEMORY_SETTING_FIRST_TURN_AUTO_MATCH = 'firstTurnAutoMatchEnabled';
/* 项目级工作区归属：项目选了工作区就只在这些工作区生效；未选工作区的项目不受限制。
   绑定表存在即自动生效，无总开关。 */
const MEMORY_SETTING_WORKSPACE_BINDING = 'workspaceBindingEnabled';
const MEMORY_SETTING_WORKSPACE_DIRECTORIES = 'workspaceDirectories';
const MEMORY_SETTING_FTS_TOKENIZER_VERSION = 'ftsTokenizerVersion';
const MEMORY_SETTING_RECALL_SETTINGS = 'recallSettings';
const DEFAULT_RECALL_SETTINGS = Object.freeze({ mode: 'default', maxItems: 20, segments: Object.freeze({ segment1: 5, segment2: 5, segment3: 5, segment4: 5 }) });
const EXCLUDE_TEMPORARY_RECALL_SETTINGS = Object.freeze({ mode: 'exclude-temporary', maxItems: 15, segments: Object.freeze({ segment1: 5, segment2: 0, segment3: 5, segment4: 5 }) });
const ACTIVITY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/* 进行中活动的兜底超时：任何 beginActivity 后未走到 finishActivity 的条目（异常逃逸、
   插件热重载导致 Map 残留等）超过此值即视为失败，落库并从"进行"列表移除，避免永久卡住。
   取蒸馏超时 + 60s 余量：蒸馏是最长的进行中活动，正常路径会先自行超时失败并收尾。 */
const FTS_REBUILD_BATCH_SIZE = 200;
export const MEMORY_PRESET_TAGS = Object.freeze([
  '日常生活',
  '用户画像',
  '用户偏好',
  '工作项目',
  '项目画像',
  '项目场景',
  '项目架构',
  '项目约束',
  '模块路径',
  '模块约束',
  '项目摘要',
  '模块摘要',
  '接口摘要',
  '接口约束',
  '排查记录',
  '决策记录'
]);
class MemoryError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'MemoryError';
    this.code = code;
    this.status = status;
  }
}

function now() {
  return Date.now();
}

function id(prefix) {
  return `${prefix}-${randomUUID()}`;
}

function normalizePlainText(value, maxLength = MAX_MEMORY_TEXT_LENGTH) {
  return typeof value === 'string' ? value.replace(/\u0000/g, '').trim().slice(0, maxLength) : '';
}

/* 活动日志摘要：完整写入（不做长度截断），长度交给展示侧处理（列表两行省略 + 悬浮显示全文 + 删除记忆可复制）。
   仅去控制字符并去除首尾空白。 */
function normalizeDirectoryName(value) {
  const name = normalizePlainText(value, MAX_DIRECTORY_NAME_LENGTH).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ');
  if (name.length === 0) throw new MemoryError('invalid-directory-name', 'directory name must not be empty');
  return name;
}

/* 显式记忆请求的落点：用户没有指定记忆项目时固定写进 default，不跟随内容猜测目录，
   否则「帮我记住我叫喵喵」这类个人信息会被目录名打分算法甩进某个项目目录。
   与 PROTECTED_MEMORY_DIRECTORY_NAMES 同字面量、含义不同，故意分开命名。 */
function normalizeDirectoryRemark(value) {
  return normalizePlainText(value, MAX_DIRECTORY_REMARK_LENGTH);
}

function uniqueStrings(values, max = 200) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(values) ? values : []) {
    const value = normalizePlainText(raw, 200);
    if (value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (out.length >= max) break;
  }
  return out;
}

/* ── 用户显式「记住」请求的识别与提示 ──
   只取用户消息的 text 分片：textBlocks 会把 tool-call 参数一并拼进来，
   重新读取历史消息时那些参数会污染提示正文与召回查询词。 */
function normalizeStatus(value, fallback = 'inactive') {
  if (value === 'active') return 'active';
  if (value === 'inactive' || value === 'paused') return 'inactive';
  return fallback === 'active' ? 'active' : 'inactive';
}

function normalizeHashText(text) {
  return normalizePlainText(text).replace(/\s+/g, ' ').toLocaleLowerCase();
}

function memoryHash(text) {
  return createHash('sha256').update(normalizeHashText(text), 'utf8').digest('hex');
}

function normalizeRecallSettings(value, { stored = false } = {}) {
  const mode = value?.mode;
  if (mode === 'default') return DEFAULT_RECALL_SETTINGS;
  if (mode === 'exclude-temporary') return EXCLUDE_TEMPORARY_RECALL_SETTINGS;
  if (mode !== 'custom' && stored) return DEFAULT_RECALL_SETTINGS;
  if (mode !== 'custom') throw new MemoryError('invalid-recall-settings', 'recall settings mode is invalid', 400);
  const maxItems = Number(value?.maxItems);
  const segment1 = Number(value?.segments?.segment1);
  const requestedSegment2 = Number(value?.segments?.segment2);
  const requestedSegment3 = Number(value?.segments?.segment3);
  const segment2 = maxItems <= 15 ? 0 : requestedSegment2;
  const segment3 = maxItems <= 10 ? 0 : requestedSegment3;
  if (![maxItems, segment1, requestedSegment2, requestedSegment3].every(Number.isInteger)
    || maxItems < 8 || maxItems > 20
    || segment1 < 3 || segment1 > 5
    || segment2 < 0 || segment2 > 5
    || segment3 < 0 || segment3 > 5) {
    throw new MemoryError('invalid-recall-settings', 'custom recall settings are out of range', 400);
  }
  const segment4 = maxItems - segment1 - segment2 - segment3;
  if (segment4 < 3) throw new MemoryError('invalid-recall-settings', 'recall fallback segment must be at least 3', 400);
  return Object.freeze({ mode: 'custom', maxItems, segments: Object.freeze({ segment1, segment2, segment3, segment4 }) });
}

function profileDirFromModule() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
}

function pluginDataDir() {
  const dir = join(profileDirFromModule(), '.dsh-session-kit');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/* 数据目录解析：index.js 传入设置解析结果（default 或自定义绝对路径）；
   未传入时回落 profile 下的默认目录，保持旧行为不变。 */
function resolveDataDir(options) {
  const dir = typeof options?.dataDir === 'string' && options.dataDir.trim().length > 0
    ? options.dataDir.trim()
    : pluginDataDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function textBlocks(content) {
  return textBlocksWith(content, true);
}

/* 蒸馏专用：排除 reasoning 块。
   蒸馏的语义是"提炼长期结论"，而 assistant 的思维草稿（分析、自问自答、计划）
   不是知识；更严重的是，思维文本进入 transcript 后会被蒸馏模型误当作"助手说的话"
   原样回抄进 content，再被符号抽取抓出 "Let/The/What" 一类英文句首词污染"对象"字段。
   其余调用点（会话检索 searchableSessionRows、召回去重 existingMessageDedupText）
   必须保留 reasoning：它们要忠实检索/比对会话原文，排除会净损失内容。
   故此处不修改 textBlocks 本身，另立函数并只在 turnTranscript 的助手行使用。 */
function textBlocksWithoutReasoning(content) {
  return textBlocksWith(content, false);
}

function textBlocksWith(content, includeReasoning) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  const visit = (block) => {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (includeReasoning && block?.type === 'reasoning' && typeof block.text === 'string') parts.push(block.text);
    else if (block?.type === 'tool-call') {
      const args = typeof block.arguments === 'string' && block.arguments.trim().length > 0 ? ` ${truncateMiddle(block.arguments, MAX_DISTILL_TOOL_ARG_CHARS)}` : '';
      parts.push(`[工具调用:${block.name || 'unknown'}]${args}`);
    }
    else if (block?.type === 'tool-result' && Array.isArray(block.content)) block.content.forEach(visit);
  };
  content.forEach(visit);
  return parts.join('\n').trim();
}

function sessionEvents(session) {
  if (session === undefined || session === null) return [];
  if (typeof session.snapshotEvents === 'function') {
    try {
      const value = session.snapshotEvents();
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  }
  const legacy = session.events;
  return Array.isArray(legacy) ? legacy : [];
}

function isHumanSource(source) {
  return source?.kind === 'user' || source?.kind === 'user-rpc';
}

function turnTranscript(session, turn) {
  const events = sessionEvents(session);
  const start = events.find((event) => event.type === 'turn/start' && event.data?.turn === turn);
  const end = events.findLast((event) => event.type === 'turn/end' && event.data?.turn === turn);
  if (start === undefined || end === undefined || end.seq <= start.seq) return [];
  const rows = [];
  for (const event of events) {
    if (event.seq <= start.seq || event.seq >= end.seq) continue;
    if (event.type === 'user/message' && isAppendSurfaceEvent(event) && isHumanSource(event.data?.source)) {
      const text = textBlocks(event.data?.content);
      if (text) rows.push({ role: '用户', text });
      continue;
    }
    if (event.type === 'assistant/message' && isAppendSurfaceEvent(event)) {
      /* 助手行排除 reasoning：只把结论性正文交给蒸馏模型（见 textBlocksWithoutReasoning 注释）。 */
      const text = textBlocksWithoutReasoning(event.data?.message?.content);
      if (text) rows.push({ role: '助手', text });
      continue;
    }
    if (event.type === 'tool/call' && event.data?.turn === turn) {
      const name = normalizePlainText(event.data?.name, 120) || 'unknown';
      const rawArguments = normalizePlainText(event.data?.arguments, MAX_DISTILL_TOOL_ARG_CHARS);
      const args = rawArguments;
      /* tool 字段供「位置/对象」结构化提取使用；text 仍用于转录渲染，二者独立。 */
      rows.push({ role: '工具调用', text: args ? `${name}\n${args}` : name, tool: { name, arguments: event.data?.arguments } });
      continue;
    }
    /* tool/result 不进 transcript：实测工具结果占「请求+结果」体积的 83%
       （极端轮次 96%，单轮可达 23 万字符），且返回的是「被读对象的原文」而非本轮工作成果。
       工具请求（name + arguments）已完整说明做了什么：file_path、pattern、old/new_string 等。
       丢弃结果使中位 transcript 从约 1.3 万字符降到约 2~3 千，直接缩短 LLM 等待时间。 */
  }
  return rows;
}

/* ── 工具来源的「位置/对象」提取 ──
   设计（与用户确认）：
   - 位置 = read/edit/write 的 file_path ∪ grep 的 path。glob/pwsh/web_* 不参与
     （glob 的 path 是目录根、信息量低，read 已覆盖；pwsh command 噪声大）。
   - 对象 = grep 的 pattern 拆解出的标识符候选 → 交给 LLM 筛选出类名/函数名/方法名。
     不用工具「结果」文本：实测从命中内容正则收割会产出 Found/DSH/Desktop/Error/String
     等格式词与语言关键字（平均 23.9 个/次），且命中内容是被搜文件的正文，
     并非本轮工作的对象。
   - grep pattern 是 agent 主动写下的搜索词，等于它认定的关键符号，语义最贴近「对象」。 */

/* 读写类工具：参数里的文件路径进「位置」。仅这三类——grep/glob 的 path 是搜索根。 */
function truncateMiddle(text, maxChars) {
  const value = String(text ?? '');
  if (value.length <= maxChars) return value;
  const head = Math.max(0, Math.floor(maxChars * 0.62));
  const tail = Math.max(0, maxChars - head - 32);
  return `${value.slice(0, head)}\n…（中间已截断）…\n${value.slice(value.length - tail)}`;
}

function normalizeDistillList(value, max) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\n,，;；]+/) : []) {
    const item = normalizePlainText(raw, Number.MAX_SAFE_INTEGER);
    if (item.length === 0 || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (max !== undefined && out.length >= max) break;
  }
  return out;
}

const STRUCTURED_MEMORY_FIELD_ALIASES = Object.freeze({
  paths: ['位置', 'paths'],
  symbols: ['对象', 'symbols'],
  content: ['内容', 'content'],
  pitfall: ['踩坑', 'pitfall'],
  tags: ['标签', 'tags']
});
const STRUCTURED_MEMORY_KNOWN_KEYS = new Set(Object.values(STRUCTURED_MEMORY_FIELD_ALIASES).flat());
/* tags 是"载荷字段"而非"正文结构字段"：它只作为标签来源被消费，
   不写进落库正文（注入体积不该携带标签，标签已由 memory_tag_links 承载）。 */
const STRUCTURED_MEMORY_META_FIELD_VALUES = new Set(['位置', '对象', '内容', '踩坑']);

function cleanStructuredMemoryFieldValues(value) {
  return normalizeDistillList(value).filter((item) => !STRUCTURED_MEMORY_META_FIELD_VALUES.has(item));
}

function structuredMemoryField(value, field) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  for (const key of STRUCTURED_MEMORY_FIELD_ALIASES[field] ?? []) {
    if (Object.prototype.hasOwnProperty.call(value, key)) return value[key];
  }
  return undefined;
}

function structuredMemoryHasKnownField(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.keys(value).some((key) => STRUCTURED_MEMORY_KNOWN_KEYS.has(key));
}

function structuredMemoryExtras(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([key]) => !STRUCTURED_MEMORY_KNOWN_KEYS.has(key) && !['__proto__', 'constructor', 'prototype'].includes(key)));
}

function structuredMemoryFields(value) {
  if (!structuredMemoryHasKnownField(value)) return undefined;
  const pathsValue = structuredMemoryField(value, 'paths');
  const symbolsValue = structuredMemoryField(value, 'symbols');
  const contentValue = structuredMemoryField(value, 'content');
  const pitfallValue = structuredMemoryField(value, 'pitfall');
  if (!Array.isArray(pathsValue) || !pathsValue.every((item) => typeof item === 'string')) return undefined;
  if (!Array.isArray(symbolsValue) || !symbolsValue.every((item) => typeof item === 'string')) return undefined;
  if (typeof contentValue !== 'string') return undefined;
  if (pitfallValue !== undefined && typeof pitfallValue !== 'string') return undefined;
  return {
    paths: cleanStructuredMemoryFieldValues(pathsValue),
    symbols: cleanStructuredMemoryFieldValues(symbolsValue),
    content: normalizePlainText(contentValue, Number.MAX_SAFE_INTEGER),
    pitfall: normalizePlainText(pitfallValue ?? '', Number.MAX_SAFE_INTEGER),
    extra: structuredMemoryExtras(value)
  };
}

/* 结构化判定：决定这条记忆以 JSON 保存（active）还是裸文本保存。
   只看记忆自身内容，不扫 transcript —— 后者是整轮对话过程，只要本轮聊过"函数"二字
   就会把生活类记忆也判成结构化，属于越权判定。
   三档依据：① 显式代码特征词 ② 召回画像判为 code ③ 含代码标识符形态。
   ③ 是必需的：像「task_view 增加了 writtenFiles 字段」这种句子没有任何特征词，
   但全是标识符，若漏判会被当成生活类记忆存成裸文本，丢掉结构化检索能力。 */
function collapsePathBackslashes(value) {
  const text = normalizePlainText(value, Number.MAX_SAFE_INTEGER);
  if (text.length === 0 || text.startsWith('\\\\')) return text;
  return text.replace(/\\{2,}/gu, '\\');
}

function structuredContentBody(paths, symbols, content, pitfall, extra = {}) {
  const body = {
    '位置': cleanStructuredMemoryFieldValues(paths).map(collapsePathBackslashes),
    '对象': cleanStructuredMemoryFieldValues(symbols),
    '内容': normalizePlainText(content ?? '', Number.MAX_SAFE_INTEGER),
    '踩坑': normalizePlainText(pitfall ?? '', Number.MAX_SAFE_INTEGER)
  };
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (STRUCTURED_MEMORY_KNOWN_KEYS.has(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    body[key] = value;
  }
  return JSON.stringify(body, null, 2);
}

/* 只解析严格 JSON 结构体；旧行前缀正文不再兼容，也不参与字段重排。 */
function parseStructuredMemoryBodyOnce(text) {
  const raw = normalizePlainText(text, Number.MAX_SAFE_INTEGER);
  if (raw.length === 0) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return structuredMemoryFields(parsed);
}

function ftsPhrase(term) {
  return `"${String(term).replace(/"/g, '""')}"`;
}

/* 中文分词管线：jieba 词元 ∪ CJK 相邻二元组 ∪ 英文数字 run，写入与查询两侧共用。
   node:sqlite 不支持自定义 FTS5 分词器，因此 tokens 作为派生列写入 FTS（unicode61 按空格切分），
   jieba 加载失败自动回退纯二元组；生效管线编码进版本戳，变化即触发 FTS 全量重建。 */
let jiebaInstance = null;
let jiebaLoadAttempted = false;
const JIEBA_VERSION = '2.0.2';
function loadJieba() {
  /* 2026-12-11：SK 不再需要中文分词——记忆检索已整体迁到 dsh-knowledge-sqlite
     （那边用 DeepSeek 官方词表，197KB，见 knowledge 的 cjk-dict.txt）。
     这里保留 FTS 结构但绝不尝试加载 jieba，消掉每次启动那条
     「@node-rs/jieba unavailable」噪音日志。恒返回 null → 分词器版本戳落 bigram-v1。 */
  const SK_JIEBA_DISABLED = true;
  if (SK_JIEBA_DISABLED) return null;
  if (jiebaLoadAttempted) return jiebaInstance;
  jiebaLoadAttempted = true;
  try {
    const { Jieba } = require('@node-rs/jieba');
    const { dict } = require('@node-rs/jieba/dict');
    jiebaInstance = Jieba.withDict(new Uint8Array(dict));
  } catch (error) {
    jiebaInstance = null;
    globalThis.console?.warn?.(`[${PLUGIN_NAME}] @node-rs/jieba unavailable, falling back to CJK bigram tokenizer:`, error instanceof Error ? error.message : error);
  }
  return jiebaInstance;
}

function cjkBigrams(segment) {
  const grams = [];
  for (let i = 0; i < segment.length - 1; i++) grams.push(segment.slice(i, i + 2));
  return grams;
}

function pipelineTerms(text, maxTerms) {
  const raw = normalizePlainText(text, 2000).toLocaleLowerCase();
  const terms = [];
  const seen = new Set();
  const addTerm = (term) => {
    if (typeof term !== 'string') return;
    const value = term.trim();
    if (value.length < 2 || value.length > 48) return;
    if (seen.has(value)) return;
    seen.add(value);
    terms.push(value);
  };
  for (const match of raw.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    const segment = match[0];
    const jieba = loadJieba();
    if (jieba) {
      try {
        for (const word of jieba.cut(segment, true)) addTerm(word);
      } catch { /* 运行期异常：本次仅产出二元组 */ }
    }
    for (const gram of cjkBigrams(segment)) addTerm(gram);
  }
  for (const match of raw.matchAll(/[a-z0-9_./\\#-]{2,}/g)) addTerm(match[0]);
  return terms.slice(0, maxTerms);
}

function buildIndexTokens(text) {
  return pipelineTerms(text, 4096).join(' ');
}

function buildQueryTerms(text) {
  return pipelineTerms(text, 24);
}

function effectiveTokenizerVersion() {
  const jieba = loadJieba();
  return jieba ? `jieba-${JIEBA_VERSION}` : 'bigram-v1';
}

function ftsTokensFor(body, tagNames, directoryName) {
  const parts = [buildIndexTokens(body)];
  if (tagNames) parts.push(tagNames);
  if (directoryName) parts.push(directoryName);
  const extra = cjkBigrams(`${tagNames ?? ''} ${directoryName ?? ''}`.trim());
  if (extra.length > 0) parts.push(extra.join(' '));
  return parts.filter(Boolean).join(' ');
}

function ftsQuery(text) {
  const terms = buildQueryTerms(text).filter((term) => !/^(the|and|for|with|from|this|that|http|https)$/.test(term));
  if (terms.length === 0) return '';
  /* 列过滤：只匹配派生词元列与标签/目录列，原文 body 列不参与（避免长 run 稀释 BM25） */
  return `{tokens tags directory} : (${terms.map(ftsPhrase).join(' OR ')})`;
}

const MEMORY_CREATION_METHODS = new Set(['', 'manual', 'auto-distill', 'manual-distill', 'memory_add', 'import']);

function normalizeCreationMethod(value) {
  const text = normalizePlainText(value, 32);
  return MEMORY_CREATION_METHODS.has(text) ? text : '';
}

function memoryDedupText(value) {
  return normalizePlainText(value, RECALL_DEDUP_MAX_MESSAGE_CHARS)
    .toLocaleLowerCase()
    .replace(/[\s\u200b\u200c\u200d\ufeff]+/gu, '')
    .replace(/[`'"“”‘’【】\[\]（）(){}<>《》]/gu, '')
    .replace(/[，,。.!！?？:：;；、|\\/\-—_~]+/gu, '');
}

function existingMessageDedupText(messages) {
  const parts = [];
  let used = 0;
  const maxChars = RECALL_DEDUP_MAX_MESSAGE_CHARS;
  for (const message of Array.isArray(messages) ? messages : []) {
    const text = textBlocks(message?.content);
    if (!text) continue;
    const remaining = maxChars - used;
    if (remaining <= 0) break;
    const chunk = text.length > remaining ? text.slice(text.length - remaining) : text;
    parts.push(chunk);
    used += chunk.length;
  }
  return memoryDedupText(parts.join('\n\n'));
}

function sessionEventTurn(event, activeTurn) {
  if (Number.isSafeInteger(event?.data?.turn)) return event.data.turn;
  return activeTurn;
}

/**
 * 纯会话日志计算：重放会话事件流，返回 turn -> hits 有序映射（记忆小面板取数）。
 *
 * 面板语义 = 该轮 turn/end 时模型上下文中真实携带的记忆：对 surface 逐事件重放
 * （append 加入存活集；replace 移除 [start..end] 并加入自身），在每个 turn/end
 * 快照当时存活的记忆注入行，并以注入消息 source.sections 内的 snapshot 段
 * （注入时命中记忆的结构化内容，与注入正文 1:1）展开为条目。由此：
 * - 弱输入轮不剔除 → 背景注入行存活 → 面板自然继承背景（无需继承判断）；
 * - 部分存活重写 → 重写行快照已同步为存活子集 → 面板与注入正文一致；
 * - 整条剔除/删除轮次 → 注入行随 tombstone 离开表面 → 面板不再显示；
 * - 临时记忆 → 快照随注入行持久化，重启后面板仍显示（注入行仍在上下文中）；
 * - 记忆编辑/删除 → 历史轮显示召回时快照（上下文注入行未变），新轮召回产生新快照。
 * 遗留注入（无快照的旧数据）产出 text 为空的条目，由 handler 以记忆库兜底解析。
 * 扫描结束时若仍有未闭合的 turn（流式中），同样为其建立快照。持久化在会话日志
 * 中，重启后可完整重算，不依赖数据库与内存。
 * @param events - 会话事件（sessionEvents(session) 结果）。
 * @returns Map<turn, Array<{id, text, directoryName, tags}>>（按注入顺序）。
 */
function sessionFallbackTime(session) {
  const value = Number(session?.header?.createdAt ?? session?.createdAt ?? 0);
  return Number.isFinite(value) ? value : 0;
}

function eventTimestamp(session, event) {
  const value = Number(event?.time);
  return Number.isFinite(value) ? value : sessionFallbackTime(session);
}

function searchableSessionRows(session) {
  const rows = [];
  let activeTurn;
  for (const event of sessionEvents(session)) {
    if (event.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) activeTurn = event.data.turn;
    const turn = sessionEventTurn(event, activeTurn);
    const time = eventTimestamp(session, event);
    if (event.type === 'user/message') {
      const text = textBlocks(event.data?.content);
      if (text) rows.push({ session, turn, role: 'user', text, seq: Number(event.seq) || 0, time });
    } else if (event.type === 'assistant/message') {
      const text = textBlocks(event.data?.message?.content);
      if (text) rows.push({ session, turn, role: 'assistant', text, seq: Number(event.seq) || 0, time });
    } else if (event.type === 'tool/call') {
      const name = normalizePlainText(event.data?.name, 120) || 'unknown';
      /* 记忆类工具调用本身不构成检索内容（否则每次记忆检索都会检索到"检索过记忆"）。 */
      if (ACTIVE_RECALL_TOOL_NAMES.has(name)) continue;
      const callId = normalizePlainText(event.data?.callId, 128);
      const args = normalizePlainText(event.data?.arguments, 1200);
      rows.push({ session, turn, role: 'tool-call', text: args ? `${name}\n${args}` : name, seq: Number(event.seq) || 0, time, callId });
    }
    /* tool/result 不收集：结果行在 scoreConversationRow 恒得 0 分、必被 searchConversations
       过滤（score <= 0 continue），收集它们只会白白付 textBlocks 解析成本
       （工具结果实测占会话体积 83%）。工具「请求」已保留，能定位"读过/改过什么"。 */
    if (event.type === 'turn/end' && activeTurn === event.data?.turn) activeTurn = undefined;
  }
  return rows;
}

function scoreConversationRow(row, terms, queryText, timeRange) {
  const haystack = row.text.toLocaleLowerCase();
  const exact = queryText && haystack.includes(queryText.toLocaleLowerCase()) ? 12 : 0;
  const lexical = exact + terms.reduce((score, term) => score + (haystack.includes(term) ? Math.max(1, Math.min(6, term.length)) : 0), 0);
  if (lexical > 0) return lexical;
  return timeRange !== undefined && terms.length === 0 ? 1 : 0;
}

function normalizeWorkspaceKey(value) {
  return String(value ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/* 绑定表归一化：{ 工作区键 → 项目名[] }。非法条目静默丢弃（宽松存储：项目改名/删除后
   绑定按名字解析自然落空，不做级联清理）。每个工作区最多绑 24 个项目。 */
function normalizeWorkspaceDirectoryMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const map = {};
  for (const [rawKey, rawNames] of Object.entries(value)) {
    const key = normalizeWorkspaceKey(rawKey);
    if (!key || key.length > 1024 || !Array.isArray(rawNames)) continue;
    const names = uniqueStrings(rawNames.map((name) => normalizeDirectoryName(name)).filter(Boolean), 24);
    if (names.length === 0) continue;
    map[key] = names;
  }
  return map;
}

export class MemoryStore {
  constructor(ctx, options = {}) {
    this.ctx = ctx;
    this.ephemeral = new Map();
    this.distillQueues = new Map();
    /* 蒸馏链条 getter（index.js 注入，惰性求值）：返回 [{type:'fixed',provider,model,reasoningEffort?}|{type:'session'}]。 */
    this.distillChainProvider = typeof options.distillChain === 'function' ? options.distillChain : null;
    /* 失败冷却：getter 返回分钟数；失败记录仅存内存（重启清零=给所有模型一次重新机会）。 */
    this.distillFailureCooldownProvider = typeof options.distillFailureCooldownMinutes === 'function' ? options.distillFailureCooldownMinutes : null;
    /* 蒸馏超时秒数 provider（2026-11-23 可设置）：设置项 distillTimeoutSec，缺省 300。 */
    this.distillTimeoutSecProvider = typeof options.distillTimeoutSec === 'function' ? options.distillTimeoutSec : null;
    this.distillFailures = new Map();
    this.activeRecallByTurn = new Map();
    this.ephemeralBoundaryCache = new Map();
    this.dataDir = resolveDataDir(options);
    /* ── 拆库（2026-12-11）：任务档案独立成 tasks.sqlite ────────────────────
       动因：记忆功能已整体迁到 dsh-knowledge-sqlite（服务端 MEMORY_SUBSYSTEM_ENABLED=false），
       本插件只剩「任务档案」这一个真实职责，但仍和记忆共用 memory.sqlite——
       职责边界不清，且删除/迁移任务数据时会牵连记忆库。
       拆后：
         · tasks.sqlite  —— tasks / task_items / task_pitfalls / task_pins /
                            task_sessions / task_operations / task_context_marks（本插件独占）
         · memory.sqlite —— 留给 dsh-knowledge-sqlite。
       **memory_settings 不能跟着走**：里面的 injectionSources / distillSettings 是
       dsh-knowledge-sqlite 的记忆层要读的（见 memory-layer 的注入源开关）。
       所以这里保留第二个连接 settingsDb 只碰 memory_settings 一张表，其余全部落在 tasks.sqlite。 */
    this.dbPath = join(this.dataDir, 'tasks.sqlite');
    this.settingsDbPath = join(this.dataDir, 'memory.sqlite');
    this.ftsAvailable = false;
    this.ftsMode = 'LIKE fallback';
    this.ftsRebuilding = false;
    this.ftsRebuildTimer = null;
    this.ftsRebuildRestart = false;
    this.ftsRebuildClosed = false;
    this.ftsRebuildCursor = '';
    this.ftsRebuildExpectedVersion = null;
    this.ftsPendingOps = new Map();
    this.activeActivities = new Map();
    this.toolWriteTimers = new Set();
    const sqlite = require('node:sqlite');
    this.db = new sqlite.DatabaseSync(this.dbPath);
    /* 设置库（与 dsh-knowledge-sqlite 共用 memory_settings）：单独连接、单独设 busy_timeout——
       记忆层可能同时在写同一张表，默认 0 会立刻 SQLITE_BUSY。 */
    try {
      this.settingsDb = new sqlite.DatabaseSync(this.settingsDbPath);
      this.settingsDb.exec('PRAGMA busy_timeout = 5000');
      /* 新环境（还没装 knowledge 记忆层）时 memory_settings 可能不存在，这里兜底建表；
         已存在则无副作用。 */
      this.settingsDb.exec(`
        CREATE TABLE IF NOT EXISTS memory_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    } catch (error) {
      this.settingsDb = this.db;
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] settings 库打不开，回退到任务库（记忆设置将不可见）:`, error);
    }
    this.init();
    /* 注意：此处不能调 migrateTaskTablesFromLegacy —— task_* 的 DDL 在 task.js 的
       ensureTaskSchema 里，本构造函数跑的时候表还没建。迁移由 index.js 在
       installTaskFeature 之后调用（见那边的注释）。 */
    this.hydrateEphemeral();
  }

  /* 一次性迁移（2026-12-11 拆库）：老版本把 task_* 全存在 memory.sqlite 里，
     拆库后 tasks.sqlite 是空的 —— 不迁就等于用户所有任务档案一夜清空。
     判据：tasks.sqlite 的 tasks 表 0 行，且 memory.sqlite 里有数据。
     用 ATTACH + INSERT...SELECT（库内搬运，比逐行 JS 快两个数量级）；
     列顺序必须完全一致，因为两边是同一份 init() DDL 建的。
     失败只 warn 不阻断 —— 最坏情况是任务列表为空，原库毫发无损、可人工重试。 */
  migrateTaskTablesFromLegacy() {
    const TABLES = ['tasks', 'task_items', 'task_pitfalls', 'task_pins', 'task_sessions', 'task_operations', 'task_context_marks'];
    try {
      const already = Number(this.db.prepare('SELECT COUNT(*) AS n FROM tasks').get()?.n) || 0;
      if (already > 0) return;
      if (this.settingsDb === this.db) return;
      /* 2026-12-11：memory.sqlite 里的 task_* 表可能已被清理（拆库后用户手工 DROP），
         此时直接返回，不报错。*/
      const __legacyHasTasks = this.settingsDb.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='tasks'").get()?.n ?? 0;
      if (Number(__legacyHasTasks) === 0) return;
      const legacyCount = Number(this.settingsDb.prepare('SELECT COUNT(*) AS n FROM tasks').get()?.n) || 0;
      if (legacyCount === 0) return;
      const attachPath = this.settingsDbPath.replaceAll("'", "''");
      this.db.exec(`ATTACH DATABASE '${attachPath}' AS legacy`);
      /* 迁移期间必须临时关外键检查（2026-12-11 实测）：
         历史库里存在孤儿行（task_items.task_id 指向已不存在的任务），带外键检查搬会
         直接 FOREIGN KEY constraint failed；而 task_items 失败后，依赖它的
         task_pitfalls / task_operations 会连锁失败——表现为「静默 0 行」。
         数据本身是从同一个库整体搬运，完整性由源库保证，搬完立刻恢复开关。 */
      let fkWasOn = false;
      try {
        fkWasOn = Number(this.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys) === 1;
      } catch { /* 读不到就当关闭 */ }
      try {
        if (fkWasOn) this.db.exec('PRAGMA foreign_keys = OFF');
        let moved = 0;
        for (const table of TABLES) {
          try {
            /* 显式列名交集，不用 SELECT *：legacy 的 schema 是历史演进来的（task.js 里就有
               ALTER TABLE tasks ADD COLUMN 这类补丁），列顺序可能与当前 DDL 不同，
               按位置映射会错位。同时去掉 OR IGNORE：目标表刚建是空的，任何冲突都该暴露。 */
            const targetCols = this.db.prepare(`PRAGMA main.table_info(${table})`).all().map((c) => c.name);
            const legacyCols = new Set(this.db.prepare(`PRAGMA legacy.table_info(${table})`).all().map((c) => c.name));
            const cols = targetCols.filter((name) => legacyCols.has(name));
            if (cols.length === 0) {
              this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] task 表迁移跳过 ${table}：两边没有同名列`);
              continue;
            }
            const list = cols.map((name) => `"${name}"`).join(', ');
            this.db.exec(`INSERT INTO main.${table} (${list}) SELECT ${list} FROM legacy.${table}`);
            moved += Number(this.db.prepare(`SELECT COUNT(*) AS n FROM main.${table}`).get()?.n) || 0;
            if (cols.length < targetCols.length) {
              this.ctx.logger?.info?.(`[${PLUGIN_NAME}] task 表 ${table} 迁移时跳过 ${targetCols.length - cols.length} 个新列（legacy 没有）`);
            }
          } catch (error) {
            /* 单表失败不影响其他表，但要留痕 */
            this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] task 表迁移失败 ${table}:`, error);
          }
        }
        this.ctx.logger?.info?.(`[${PLUGIN_NAME}] tasks.sqlite 拆库完成：从 memory.sqlite 迁入 ${moved} 行`);
      } finally {
        try { this.db.exec('DETACH DATABASE legacy'); } catch { /* 已断开 */ }
        if (fkWasOn) { try { this.db.exec('PRAGMA foreign_keys = ON'); } catch { /* 恢复失败不阻断 */ } }
      }
    } catch (error) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] task 表迁移失败（任务列表可能为空，memory.sqlite 原样保留）:`, error);
    }
  }

  init() {
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = memory;
      CREATE TABLE IF NOT EXISTS memory_directories (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        remark TEXT NOT NULL DEFAULT '',
        auto_session_ids TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_tags (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        preset INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'inactive')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        directory_id TEXT NOT NULL REFERENCES memory_directories(id) ON DELETE CASCADE,
        body TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active', 'inactive')),
        content_hash TEXT NOT NULL UNIQUE,
        creation_method TEXT NOT NULL DEFAULT '' CHECK(creation_method IN ('', 'manual', 'auto-distill', 'manual-distill', 'memory_add', 'import')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_recalled_at INTEGER,
        recall_count INTEGER NOT NULL DEFAULT 0,
        superseded_by TEXT,
        pinned INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS memory_tag_links (
        memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        tag_id TEXT NOT NULL REFERENCES memory_tags(id) ON DELETE CASCADE,
        PRIMARY KEY(memory_id, tag_id)
      );
      CREATE TABLE IF NOT EXISTS memory_session_directories (
        session_id TEXT NOT NULL,
        directory_id TEXT NOT NULL REFERENCES memory_directories(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY(session_id, directory_id)
      );
      CREATE TABLE IF NOT EXISTS memory_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_activity_logs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        outcome TEXT NOT NULL,
        session_id TEXT,
        turn INTEGER,
        call_id TEXT,
        memory_id TEXT,
        summary TEXT,
        error_code TEXT,
        error_message TEXT,
        session_title TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_activity_logs_created ON memory_activity_logs(created_at);
      CREATE INDEX IF NOT EXISTS idx_memory_activity_logs_kind_created ON memory_activity_logs(kind, created_at);
      CREATE INDEX IF NOT EXISTS idx_memories_directory_status ON memories(directory_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memories_hash ON memories(content_hash);
      CREATE INDEX IF NOT EXISTS idx_memory_tags_name ON memory_tags(name);
      CREATE INDEX IF NOT EXISTS idx_memory_session_directories_session ON memory_session_directories(session_id, enabled);
      CREATE TABLE IF NOT EXISTS memory_token_usage (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        directory_id TEXT,
        session_id TEXT,
        memory_scope TEXT NOT NULL,
        memory_id TEXT,
        model TEXT,
        reasoning TEXT,
        tokens INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_token_usage_created ON memory_token_usage(created_at);
      CREATE INDEX IF NOT EXISTS idx_memory_token_usage_memory ON memory_token_usage(memory_id);
    `);
    /* last_recalled_at 迁移：早期库无该列则补列（NULL = 从未被召回）；同时处理
       2026-09-13 曾短暂存在的旧列名 last_hit_at（同义更名，数据随迁）。
       注意必须先于 ensureMemoryStatusSchema() 执行：其表重建路径的 INSERT
       ... SELECT 引用本列，旧 paused 库若先重建会因源表缺列而报错 */
    const memoryColumns = this.db.prepare("PRAGMA table_info(memories)").all().map((row) => row.name);
    if (memoryColumns.length > 0 && !memoryColumns.includes('last_recalled_at')) {
      if (memoryColumns.includes('last_hit_at')) {
        this.db.exec('ALTER TABLE memories RENAME COLUMN last_hit_at TO last_recalled_at');
      } else {
        this.db.exec('ALTER TABLE memories ADD COLUMN last_recalled_at INTEGER');
      }
    }
    if (memoryColumns.length > 0 && !memoryColumns.includes('creation_method')) {
      this.db.exec("ALTER TABLE memories ADD COLUMN creation_method TEXT NOT NULL DEFAULT '' CHECK(creation_method IN ('', 'manual', 'auto-distill', 'manual-distill', 'memory_add', 'import'))");
    }
    /* 召回次数迁移：用于「常用记忆自我强化」。旧数据从 0 开始，不伪造历史次数。 */
    if (memoryColumns.length > 0 && !memoryColumns.includes('recall_count')) {
      this.db.exec('ALTER TABLE memories ADD COLUMN recall_count INTEGER NOT NULL DEFAULT 0');
    }
    /* 取代链迁移：新记忆明确取代旧记忆时写入新 id，旧记忆退出召回但正文保留。 */
    if (memoryColumns.length > 0 && !memoryColumns.includes('superseded_by')) {
      this.db.exec('ALTER TABLE memories ADD COLUMN superseded_by TEXT');
    }
    /* 固定召回列迁移：旧库补默认 0（不固定），已有记忆行为不变。 */
    if (memoryColumns.length > 0 && !memoryColumns.includes('pinned')) {
      this.db.exec('ALTER TABLE memories ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
    }
    /* 旧库默认空；非法历史值收敛为空而非猜测来源。 */
    this.db.prepare("UPDATE memories SET creation_method = '' WHERE creation_method NOT IN ('', 'manual', 'auto-distill', 'manual-distill', 'memory_add', 'import')").run();
    /* 旧库默认空；若历史测试/手工写入过非法值，收敛为空而非猜测来源。 */
    this.db.prepare("UPDATE memories SET creation_method = '' WHERE creation_method NOT IN ('', 'manual', 'auto-distill', 'manual-distill', 'memory_add', 'import')").run();
    this.ensureMemoryStatusSchema();
    this.ensureTagStatusSchema();
    const activityColumns = this.db.prepare("PRAGMA table_info(memory_activity_logs)").all().map((row) => row.name);
    if (!activityColumns.includes('session_title')) this.db.exec('ALTER TABLE memory_activity_logs ADD COLUMN session_title TEXT');
    if (!activityColumns.includes('trigger_kind')) this.db.exec("ALTER TABLE memory_activity_logs ADD COLUMN trigger_kind TEXT NOT NULL DEFAULT 'manual'");
    const tokenUsageColumns = this.db.prepare("PRAGMA table_info(memory_token_usage)").all().map((row) => row.name);
    if (tokenUsageColumns.length > 0) {
      if (!tokenUsageColumns.includes('model')) this.db.exec('ALTER TABLE memory_token_usage ADD COLUMN model TEXT');
      if (!tokenUsageColumns.includes('reasoning')) this.db.exec('ALTER TABLE memory_token_usage ADD COLUMN reasoning TEXT');
    }
    /* 目录备注列迁移：旧库缺列时补默认空串，已有数据行不受影响（升级平滑过渡）。 */
    const directoryColumns = this.db.prepare("PRAGMA table_info(memory_directories)").all().map((row) => row.name);
    if (directoryColumns.length > 0 && !directoryColumns.includes('remark')) {
      this.db.exec("ALTER TABLE memory_directories ADD COLUMN remark TEXT NOT NULL DEFAULT ''");
    }
    this.ensureDefaultDirectory();
    this.ensurePresetTags();
    this.cleanupActivityLogs();
    this.repairMemoryPathEscapes();
    this.initFts();
  }

  ensureMemoryStatusSchema() {
    const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memories'").get();
    const sql = typeof row?.sql === 'string' ? row.sql : '';
    const updateInvalidStatuses = this.db.prepare("UPDATE memories SET status = 'inactive' WHERE status NOT IN ('active', 'inactive')");
    updateInvalidStatuses.run();
    if (!sql.includes("'paused'") && sql.includes("'active'") && sql.includes("'inactive'")) return;
    /* 表重建包在显式事务内：exec 的多语句默认逐条自动提交，若 DROP 后、
       RENAME 前中断会留下"memories 不存在"的残局（下次启动被 CREATE TABLE
       IF NOT EXISTS 建成空表 = 记忆全丢）；BEGIN IMMEDIATE ... COMMIT 保证
       整串原子。PRAGMA foreign_keys 是连接级开关、不能在事务内切换，故置于
       事务外（关闭期间本段正处于重建，重建后立即恢复）。 */
    this.db.exec('PRAGMA foreign_keys = OFF');
    try {
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE memories_migrated (
          id TEXT PRIMARY KEY,
          directory_id TEXT NOT NULL REFERENCES memory_directories(id) ON DELETE CASCADE,
          body TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('active', 'inactive')),
          content_hash TEXT NOT NULL UNIQUE,
          creation_method TEXT NOT NULL DEFAULT '' CHECK(creation_method IN ('', 'manual', 'auto-distill', 'manual-distill', 'memory_add', 'import')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_recalled_at INTEGER,
          recall_count INTEGER NOT NULL DEFAULT 0,
          superseded_by TEXT,
          pinned INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO memories_migrated (id, directory_id, body, status, content_hash, creation_method, created_at, updated_at, last_recalled_at, recall_count, superseded_by, pinned)
          SELECT id, directory_id, body, CASE WHEN status = 'active' THEN 'active' ELSE 'inactive' END, content_hash, creation_method, created_at, updated_at, last_recalled_at, COALESCE(recall_count, 0), superseded_by, COALESCE(pinned, 0) FROM memories;
        DROP TABLE memories;
        ALTER TABLE memories_migrated RENAME TO memories;
        CREATE INDEX IF NOT EXISTS idx_memories_directory_status ON memories(directory_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_memories_hash ON memories(content_hash);
        COMMIT;
      `);
    } catch (error) {
      /* 事务中断则整体回滚（DROP 未生效，旧表原样保留），并把开关复位后抛出 */
      try { this.db.exec('ROLLBACK'); } catch {}
      this.db.exec('PRAGMA foreign_keys = ON');
      throw error;
    }
    this.db.exec('PRAGMA foreign_keys = ON');
  }

  ensureTagStatusSchema() {
    const columns = this.db.prepare("PRAGMA table_info(memory_tags)").all();
    if (!columns.some((column) => column.name === 'status')) {
      this.db.exec("ALTER TABLE memory_tags ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
    }
    this.db.prepare("UPDATE memory_tags SET status = 'active' WHERE preset = 1 OR status NOT IN ('active', 'inactive')").run();
  }

  initFts() {
    try {
      const expectedVersion = effectiveTokenizerVersion();
      const storedVersion = this.getSetting(MEMORY_SETTING_FTS_TOKENIZER_VERSION);
      const tableSql = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_fts'").get()?.sql || '';
      let rebuildNeeded = storedVersion !== expectedVersion || !tableSql.includes('tokens');
      if (!rebuildNeeded) {
        this.db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(id UNINDEXED, body, tokens, tags, directory, tokenize = 'unicode61')");
        const ftsCount = Number(this.db.prepare('SELECT COUNT(*) AS count FROM memory_fts').get()?.count) || 0;
        const memoryCount = Number(this.db.prepare('SELECT COUNT(*) AS count FROM memories').get()?.count) || 0;
        rebuildNeeded = ftsCount !== memoryCount;
      }
      if (rebuildNeeded) {
        /* 后台分批重建：不阻塞启动，期间召回走子串兜底；版本戳在重建完成后写入 */
        this.startFtsRebuild();
        return;
      }
      this.ftsAvailable = true;
      this.ftsMode = 'FTS5 + jieba/二元组分词 + BM25';
    } catch (error) {
      try {
        this.db.exec('DROP TABLE IF EXISTS memory_fts');
      } catch { /* 忽略清理失败 */ }
      this.ftsAvailable = false;
      this.ftsMode = 'LIKE fallback';
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory FTS init failed, recall will use substring fallback:`, error);
    }
  }

  ensureDefaultDirectory() {
    /* 旧版 global 默认项目已废弃：打开旧库时连同类下记忆、会话开关与旧设置键一并清除 */
    this.db.prepare('DELETE FROM memory_directories WHERE name = ?').run('global');
    this.db.prepare("DELETE FROM memory_settings WHERE key = 'globalDirectoryEnabled'").run();
    this.ensureDirectory(DEFAULT_MEMORY_DIRECTORY_NAME);
  }

  ensurePresetTags() {
    const stamp = now();
    const insert = this.db.prepare("INSERT OR IGNORE INTO memory_tags (id, name, preset, status, created_at, updated_at) VALUES (?, ?, 1, 'active', ?, ?)");
    const update = this.db.prepare("UPDATE memory_tags SET preset = 1, status = 'active', updated_at = max(updated_at, ?) WHERE name = ?");
    for (const tag of MEMORY_PRESET_TAGS) {
      insert.run(id('tag'), tag, stamp, stamp);
      update.run(stamp, tag);
    }
  }

  getBooleanSetting(key, fallback = false) {
    const row = this.db.prepare('SELECT value FROM memory_settings WHERE key = ?').get(key);
    if (row === undefined) return fallback;
    return row.value === 'true';
  }

  getSetting(key) {
    /* 拆库后 settings 在 memory.sqlite（与 knowledge 共用），不在任务库 */
    const row = this.settingsDb.prepare('SELECT value FROM memory_settings WHERE key = ?').get(key);
    return row === undefined ? null : row.value;
  }

  setSetting(key, value) {
    const stamp = now();
    this.settingsDb.prepare(`
      INSERT INTO memory_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, value, stamp);
  }

  setBooleanSetting(key, value) {
    const stamp = now();
    this.db.prepare(`
      INSERT INTO memory_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, value ? 'true' : 'false', stamp);
  }

  recallSettings() {
    const raw = this.getSetting(MEMORY_SETTING_RECALL_SETTINGS);
    if (!raw) return DEFAULT_RECALL_SETTINGS;
    try {
      return normalizeRecallSettings(JSON.parse(raw), { stored: true });
    } catch (error) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] invalid stored recall settings ignored:`, error);
      return DEFAULT_RECALL_SETTINGS;
    }
  }

  autoDistillEnabled() {
    return this.getBooleanSetting(MEMORY_SETTING_AUTO_DISTILL, true);
  }

  allSessionsEnabled() {
    return this.getBooleanSetting(MEMORY_SETTING_ALL_SESSIONS_ENABLED, true);
  }

  autoMatchEnabled() {
    return this.getBooleanSetting(MEMORY_SETTING_FIRST_TURN_AUTO_MATCH, true);
  }

  /* ── 工作区仅允许模式 ─────────────────────────────────────────────
     开关关（默认）：一切行为与旧版一致（兼容性铁律）。
     开关开：①「全部会话启用default」特权停用，default 与其他项目同权；
             ②启用集 = 会话内已启用记录（手动开/历史自动匹配写入）∪ 绑定集；
             ③自动匹配只在绑定集内打分，当前工作区没绑定 = 本轮不自动启用任何项目。
     想让某项目跟人走：把它绑定到所有工作区即可（绑定表支持多选）。 */
  workspaceBindingEnabled() {
    return this.getBooleanSetting(MEMORY_SETTING_WORKSPACE_BINDING, false);
  }

  setWorkspaceBindingEnabled(enabled) {
    this.setBooleanSetting(MEMORY_SETTING_WORKSPACE_BINDING, enabled === true);
  }

  workspaceDirectoryMap() {
    const raw = this.getSetting(MEMORY_SETTING_WORKSPACE_DIRECTORIES);
    if (!raw) return {};
    try {
      return normalizeWorkspaceDirectoryMap(JSON.parse(raw));
    } catch {
      return {};
    }
  }

  setWorkspaceDirectoryMap(value) {
    this.setSetting(MEMORY_SETTING_WORKSPACE_DIRECTORIES, JSON.stringify(normalizeWorkspaceDirectoryMap(value)));
  }

  /* 当前会话所属工作区的绑定项目名列表（同步实现）。
     工作区判定复用宿主口径：workspaceRegistry.list() 实体的 sessionIds getter
     按 host.sessionPath(id)===path 计算，与「会话属于哪个工作区」的宿主判定一致，
     不依赖 session.header.cwd（子代理/无 cwd 会话也能正确归类或落空）。
     registry 不可用 / 会话不在任何工作区 → 空列表（有归属的项目不在此处生效，未归属项目不受影响）。 */
  healthSnapshot() {
    const safeCount = (table) => {
      try {
        return this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
      } catch {
        return null; // 表不存在或损坏
      }
    };
    const tables = {};
    for (const table of [
      'memories', 'memory_directories', 'memory_tags', 'memory_tag_links', 'memory_session_directories',
      'memory_settings', 'memory_token_usage', 'memory_activity_logs',
      'tasks', 'task_items', 'task_pitfalls', 'task_pins', 'task_sessions', 'task_operations'
    ]) tables[table] = safeCount(table);
    /* FTS 一致性：memory_fts 行数 vs memories 行数（与启动自检同一口径）。 */
    const fts = { available: this.ftsAvailable === true, mode: this.ftsMode ?? null, ftsRows: null, memoryRows: tables.memories, inSync: null };
    if (fts.available) {
      try {
        fts.ftsRows = this.db.prepare('SELECT COUNT(*) AS n FROM memory_fts').get().n;
        fts.inSync = fts.ftsRows === tables.memories;
      } catch {
        fts.inSync = false;
      }
    }
    /* 孤儿引用：tag_links 悬空（tag 或 memory 不存在）、session_directories 悬空（项目已删）。 */
    const orphans = { tagLinks: null, sessionDirectories: null };
    try {
      orphans.tagLinks = this.db.prepare(`
        SELECT COUNT(*) AS n FROM memory_tag_links l
        WHERE NOT EXISTS (SELECT 1 FROM memory_tags t WHERE t.id = l.tag_id)
           OR NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = l.memory_id)
      `).get().n;
    } catch { /* 表缺 */ }
    try {
      orphans.sessionDirectories = this.db.prepare(`
        SELECT COUNT(*) AS n FROM memory_session_directories s
        WHERE NOT EXISTS (SELECT 1 FROM memory_directories d WHERE d.id = s.directory_id)
      `).get().n;
    } catch { /* 表缺 */ }
    let directories = [];
    try {
      directories = this.db.prepare(`
        SELECT d.id, d.name,
          (SELECT COUNT(*) FROM memories m WHERE m.directory_id = d.id AND m.status = 'active') AS activeMemories
        FROM memory_directories d ORDER BY lower(d.name)
      `).all();
    } catch { /* 表缺 */ }
    let dbSizeBytes = null;
    try {
      dbSizeBytes = statSync(this.dbPath).size;
    } catch { /* 文件不可达 */ }
    return {
      dbPath: this.dbPath,
      dbSizeBytes,
      tables,
      fts,
      orphans,
      directories,
      ephemeralCount: this.ephemeral.size,
      settings: {
        autoDistill: this.autoDistillEnabled(),
        allSessionsDefault: this.allSessionsEnabled(),
        autoMatch: this.autoMatchEnabled(),
        workspaceBinding: this.workspaceBindingEnabled(),
        recallSettings: this.recallSettings()
      }
    };
  }

  /* 存量修复：折叠「位置」路径里累积的转义反斜杠（记忆 JSON 注入被模型回抄后再蒸馏，
     每轮翻倍）。body 有变化才写回；规范化后与其他记忆完全重复的行直接删除
     （content_hash 唯一约束）。在 initFts 之前执行，FTS 直接按修复后的 body 建索引。 */
  repairMemoryPathEscapes() {
    let repaired = 0;
    let removed = 0;
    try {
      const rows = this.db.prepare('SELECT id, body FROM memories').all();
      for (const row of rows) {
        const parsed = parseStructuredMemoryBodyOnce(row.body);
        if (parsed === undefined) continue;
        const paths = parsed.paths.map(collapsePathBackslashes);
        if (paths.length === 0 || paths.every((value, index) => value === parsed.paths[index])) continue;
        const body = structuredContentBody(paths, parsed.symbols, parsed.content, parsed.pitfall, parsed.extra);
        if (body === row.body) continue;
        const hash = memoryHash(body);
        const duplicateId = this.persistentByHash(hash);
        if (duplicateId !== undefined && duplicateId !== row.id) {
          this.db.prepare('DELETE FROM memory_tag_links WHERE memory_id = ?').run(row.id);
          this.db.prepare('DELETE FROM memory_fts WHERE id = ?').run(row.id);
          this.db.prepare('DELETE FROM memories WHERE id = ?').run(row.id);
          removed += 1;
          continue;
        }
        try {
          this.db.prepare('UPDATE memories SET body = ?, content_hash = ? WHERE id = ?').run(body, hash, row.id);
          repaired += 1;
        } catch {
          /* 唯一约束冲突：规范化后与其他行完全重复，按重复删除（等价去重）。 */
          this.db.prepare('DELETE FROM memory_tag_links WHERE memory_id = ?').run(row.id);
          this.db.prepare('DELETE FROM memory_fts WHERE id = ?').run(row.id);
          this.db.prepare('DELETE FROM memories WHERE id = ?').run(row.id);
          removed += 1;
        }
      }
    } catch (error) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory path escape repair failed: ${String(error?.message ?? error)}`);
      return;
    }
    if (repaired > 0 || removed > 0) this.ctx.logger?.info?.(`[${PLUGIN_NAME}] memory path escape repair: ${repaired} repaired, ${removed} duplicates removed`);
  }

  cleanupActivityLogs() {
    try {
      const cutoff = now() - ACTIVITY_RETENTION_MS;
      this.db.prepare('DELETE FROM memory_activity_logs WHERE created_at < ?').run(cutoff);
    } catch (error) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] activity log cleanup failed:`, error);
    }
  }

  /* 清空活动日志：只删已落库的历史记录（memory_activity_logs），不动内存中的 activeActivities，
     进行中的活动结束后仍会正常落库，避免"清空前启动、清空后完成"的操作凭空消失。 */
  close() {
    for (const timer of this.toolWriteTimers) clearTimeout(timer);
    this.toolWriteTimers.clear();
    this.ftsRebuildClosed = true;
    clearTimeout(this.ftsRebuildTimer);
    this.db?.close();
    /* settingsDb 可能是 this.db 的回退引用，避免重复 close 抛错 */
    if (this.settingsDb !== undefined && this.settingsDb !== this.db) {
      try { this.settingsDb.close(); } catch { /* 已关闭 */ }
    }
  }

  /* 后台分批重建入口：重建期间 ftsAvailable=false，召回自动走子串兜底；
     进行中再次触发（目录改名/标签变更等结构性事件）会置重启标记，让循环重走一轮以读取最新目录/标签名 */
  startFtsRebuild() {
    if (this.ftsRebuildClosed) return;
    if (this.ftsRebuilding) {
      this.ftsRebuildRestart = true;
      return;
    }
    this.beginFtsRebuild();
  }

  beginFtsRebuild() {
    this.db.exec('DROP TABLE IF EXISTS memory_fts');
    this.db.exec("CREATE VIRTUAL TABLE memory_fts USING fts5(id UNINDEXED, body, tokens, tags, directory, tokenize = 'unicode61')");
    this.ftsRebuilding = true;
    this.ftsRebuildRestart = false;
    this.ftsPendingOps.clear();
    this.ftsRebuildCursor = '';
    this.ftsRebuildExpectedVersion = effectiveTokenizerVersion();
    this.ftsAvailable = false;
    this.ftsMode = '索引重建中（召回暂用子串兜底）';
    this.ftsRebuildTimer = setTimeout(() => this.runFtsRebuildBatch(), 0);
  }

  runFtsRebuildBatch() {
    if (this.ftsRebuildClosed) return;
    if (this.ftsRebuildRestart) {
      this.beginFtsRebuild();
      return;
    }
    try {
      const rows = this.db.prepare(`
        SELECT m.id, m.body, d.name AS directory_name,
          COALESCE((SELECT GROUP_CONCAT(t.name, ' ') FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_names
        FROM memories m JOIN memory_directories d ON d.id = m.directory_id
        WHERE m.id > ? ORDER BY m.id LIMIT ${FTS_REBUILD_BATCH_SIZE}
      `).all(this.ftsRebuildCursor);
      const insert = this.db.prepare('INSERT INTO memory_fts (id, body, tokens, tags, directory) VALUES (?, ?, ?, ?, ?)');
      for (const row of rows) {
        if (this.ftsPendingOps.get(row.id) === 'delete') {
          this.ftsPendingOps.delete(row.id);
          continue;
        }
        insert.run(row.id, row.body, ftsTokensFor(row.body, row.tag_names ?? '', row.directory_name ?? ''), row.tag_names ?? '', row.directory_name ?? '');
        this.ftsPendingOps.delete(row.id);
      }
      if (rows.length > 0) this.ftsRebuildCursor = rows[rows.length - 1].id;
      if (rows.length === FTS_REBUILD_BATCH_SIZE) {
        this.ftsRebuildTimer = setTimeout(() => this.runFtsRebuildBatch(), 0);
        return;
      }
    } catch (error) {
      this.ftsRebuilding = false;
      this.ftsAvailable = false;
      this.ftsMode = 'LIKE fallback';
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory FTS background rebuild failed; disabled FTS for this run:`, error);
      return;
    }
    /* 游标走完：处理重建期间的挂起增量，再清理幽灵行 */
    try {
      for (const [memoryId, op] of this.ftsPendingOps) {
        if (op === 'delete') {
          this.db.prepare('DELETE FROM memory_fts WHERE id = ?').run(memoryId);
        } else {
          const row = this.db.prepare(`
            SELECT m.id, m.body, d.name AS directory_name,
              COALESCE((SELECT GROUP_CONCAT(t.name, ' ') FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_names
            FROM memories m JOIN memory_directories d ON d.id = m.directory_id
            WHERE m.id = ?
          `).get(memoryId);
          if (row !== undefined) this.db.prepare('INSERT INTO memory_fts (id, body, tokens, tags, directory) VALUES (?, ?, ?, ?, ?)').run(row.id, row.body, ftsTokensFor(row.body, row.tag_names ?? '', row.directory_name ?? ''), row.tag_names ?? '', row.directory_name ?? '');
        }
        this.ftsPendingOps.delete(memoryId);
      }
      this.db.exec('DELETE FROM memory_fts WHERE id NOT IN (SELECT id FROM memories)');
      this.ftsRebuilding = false;
      this.setSetting(MEMORY_SETTING_FTS_TOKENIZER_VERSION, this.ftsRebuildExpectedVersion);
      this.ftsAvailable = true;
      this.ftsMode = 'FTS5 + jieba/二元组分词 + BM25';
    } catch (error) {
      this.ftsRebuilding = false;
      this.ftsAvailable = false;
      this.ftsMode = 'LIKE fallback';
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory FTS background rebuild finalize failed:`, error);
    }
  }

  ensureDirectory(name, remark = '') {
    const directoryName = normalizeDirectoryName(name);
    const existing = this.db.prepare('SELECT * FROM memory_directories WHERE name = ?').get(directoryName);
    if (existing !== undefined) return existing.id;
    const stamp = now();
    const directoryId = id('dir');
    this.db.prepare('INSERT INTO memory_directories (id, name, remark, auto_session_ids, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(directoryId, directoryName, normalizeDirectoryRemark(remark), '[]', stamp, stamp);
    return directoryId;
  }

  persistentByHash(hash) {
    return this.db.prepare('SELECT id FROM memories WHERE content_hash = ?').get(hash)?.id;
  }

  /* ── 临时记忆落盘（2026-12-03，修「蒸馏产物重启即丢」）──────────────────
     历史行为：自动蒸馏产物只进 this.ephemeral 内存 Map，重启即蒸发（312 次蒸馏
     几乎零存活）。现在写通 memory_ephemeral 表：增/改/删四处同步落盘，启动时
     hydrateEphemeral 回灌 Map——行为零变化（UI「临时」tab、段2 召回照旧），只是不再丢。 */
  ephemeralUnsync(memoryId) {
    try {
      this.db.prepare('DELETE FROM memory_ephemeral WHERE id = ?').run(memoryId);
    } catch (error) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] ephemeral unsync failed:`, error);
    }
  }
  /* 临时记忆清理设置：memory_settings 键 'ephemeralCleanup'，{ttlDays:N}（0=关，默认 7 天）。
     判龄 = now - max(updated_at, last_recalled_at)：被召回过算「还在用」，不清理。 */
  ephemeralCleanupSettings() {
    try {
      const raw = this.getSetting('ephemeralCleanup');
      const parsed = raw ? JSON.parse(raw) : {};
      const ttlDays = Math.round(Number(parsed.ttlDays));
      return { ttlDays: Number.isFinite(ttlDays) ? Math.min(365, Math.max(0, ttlDays)) : 7 };
    } catch {
      return { ttlDays: 7 };
    }
  }
  sweepEphemeral() {
    const settings = this.ephemeralCleanupSettings();
    if (!(settings.ttlDays > 0)) return { removed: 0 };
    const cutoff = now() - settings.ttlDays * 86400000;
    const stale = [...this.ephemeral.values()].filter((item) => Math.max(Number(item.updatedAt) || 0, Number(item.lastRecalledAt) || 0) < cutoff);
    for (const item of stale) {
      this.ephemeral.delete(item.id);
      this.ephemeralUnsync(item.id);
    }
    if (stale.length > 0) this.ctx.logger?.info?.(`[${PLUGIN_NAME}] ephemeral sweep: removed ${stale.length} item(s) older than ${settings.ttlDays}d`);
    return { removed: stale.length };
  }
  hydrateEphemeral() {
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS memory_ephemeral (
          id TEXT PRIMARY KEY,
          directory_id TEXT,
          directory_name TEXT,
          body TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          content_hash TEXT NOT NULL,
          tags TEXT NOT NULL DEFAULT '[]',
          source_session_id TEXT,
          source_session_title TEXT,
          source_turn INTEGER,
          creation_method TEXT NOT NULL DEFAULT '',
          distill_usage TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_recalled_at INTEGER NOT NULL DEFAULT 0
        );
      `);
      const rows = this.db.prepare('SELECT * FROM memory_ephemeral ORDER BY created_at').all();
      let restored = 0;
      for (const row of rows) {
        if (this.ephemeral.has(row.id)) continue;
        let tags = [];
        let distillUsage;
        try { tags = JSON.parse(row.tags || '[]'); } catch { tags = []; }
        try { distillUsage = row.distill_usage ? JSON.parse(row.distill_usage) : undefined; } catch { distillUsage = undefined; }
        this.ephemeral.set(row.id, {
          id: row.id,
          text: row.body,
          status: normalizeStatus(row.status, 'active'),
          tags: Array.isArray(tags) ? tags : [],
          directoryId: row.directory_id ?? null,
          directoryName: row.directory_name ?? null,
          hash: row.content_hash,
          sourceSessionId: row.source_session_id ?? '',
          sourceSessionTitle: row.source_session_title ?? '',
          sourceTurn: Number.isSafeInteger(row.source_turn) ? row.source_turn : undefined,
          creationMethod: normalizeCreationMethod(row.creation_method),
          distillUsage,
          createdAt: Number(row.created_at) || 0,
          updatedAt: Number(row.updated_at) || 0,
          lastRecalledAt: Number(row.last_recalled_at) || 0
        });
        restored += 1;
      }
      if (restored > 0) this.ctx.logger?.info?.(`[${PLUGIN_NAME}] ephemeral hydration: ${restored} distill product(s) restored from disk`);
      this.sweepEphemeral();
    } catch (error) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] ephemeral hydration failed:`, error);
    }
  }

}

export function openMemoryStore(ctx, options = {}) {
  return new MemoryStore(ctx, options);
}

/** 在已创建的 store 上挂记忆功能（工具/路由/注入/蒸馏/dream）。记忆迁走后本插件不再调用。 */