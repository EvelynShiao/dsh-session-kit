import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm';
import { stepGate } from './step-gate.js';

/* dream.js 懒加载（2026-12-09 瘦身）：SK 已不再提供记忆层（migrated 到 knowledge），
   只在 attachMemoryFeatures 被真正调用时才需要 dream 能力。
   静态 import 会让宿主加载 memory.js 时连带 1100 行 dream.js——改为动态 import。 */
let dreamModulePromise = null;
async function loadDreamModule() {
  if (dreamModulePromise === null) dreamModulePromise = import('./dream.js');
  return dreamModulePromise;
}
import { defineTool } from '@deepseek-ai/dsh-tools';
import { isAppendSurfaceEvent, isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session/surface';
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
const MEMORY_CONTEXT_SOURCE = 'dsh-session-kit-memory-context';
/* 用户显式要求记住时追加的提示消息来源（仅本插件识别，用于避免同一用户消息重复追加提示）。 */
const MEMORY_REQUEST_SOURCE = 'dsh-session-kit-memory-request';
/* 提示消息正文的固定指纹：用于识别本插件自己写下的提示行，不随文案改动失效。 */
const MEMORY_REQUEST_MARKER = 'dsh-session-kit:memory-request';
const MEMORY_DISTILL_SOURCE = 'dsh-session-kit-memory-distill';
const MEMORY_MANUAL_SOURCE = 'dsh-session-kit-memory-manual';
/* 记忆剔除 tombstone 与 turns-del 的空消息特征保持一致（空 assistant + replace），
   使用独立 provider/model 值以便审计时区分来源；deriveMessages 对空内容一律产出 null。 */
const MEMORY_EJECT_PROVIDER = 'dsh-session-kit-memory-eject';
const MEMORY_EJECT_MODEL = 'tombstone';
/* 判定一条 message source 是否由本插件写入的记忆注入。
   只认自定义 producer kind（v4 起 source.kind 必须是生产者自有标识）；
   不再兼容历史上的 kind:'plugin' + plugin:'memory' 形态——旧格式的注入行
   在读取端已无法解析出 hitIds/snapshot，继续识别只会让它们进入剔除流程
   并写出空 tombstone，故在此彻底排除。 */
function hasMemorySource(source, kind) {
  return source?.kind === kind;
}

/* ── 注入 source 的私有元数据统一存进 sections（form: 'snapshot'）──
   命中 id 与结构化快照以 JSON 文本段随注入事件持久化；正文仍在 message.content，
   模型可见部分完全不受影响（source 不参与 provider 序列化）。
   ContextFormed 是判别联合：form:'snapshot' 只接受 sections，form:'notice' 只接受
   summary，两者的字段不通用，故 snapshot 形态不再携带 summary。
   读取端只解析 sections，不再认顶层平铺字段与历史旧格式。 */
const SECTION_HIT_IDS = 'hitIds';
const SECTION_SNAPSHOT = 'snapshot';
/* 折叠行摘要存于私有段内：snapshot 形态没有 summary 字段，摘要改由快照推导。 */
const SECTION_SUMMARY = 'summary';
function safeJsonArray(value) {
  try {
    const text = JSON.stringify(Array.isArray(value) ? value : []);
    return typeof text === 'string' ? text : '[]';
  } catch {
    return '[]';
  }
}
function safeJsonText(value) {
  try {
    const text = JSON.stringify(typeof value === 'string' ? value : '');
    return typeof text === 'string' ? text : '""';
  } catch {
    return '""';
  }
}
function buildMemorySections(hitIds, snapshot, summary) {
  return [
    { name: SECTION_HIT_IDS, text: safeJsonArray(hitIds) },
    { name: SECTION_SNAPSHOT, text: safeJsonArray(snapshot) },
    { name: SECTION_SUMMARY, text: safeJsonText(summary) }
  ];
}
function buildMemorySource(input) {
  const { kind, hitIds, snapshot, summary } = input;
  return {
    kind,
    form: 'snapshot',
    /* 【显式标记 · 2026-10-16 事故后新增】本插件用 user/message + surfaceOp replace
       轮换自己的记忆快照，形状与「用户删轮」的墓碑一模一样；外部删除检测器只按
       kind 前缀豁免，漏掉后来的 memory-eject 变体 → 把快照轮换当删轮墓碑整轮切除
       （手机 712→467、电脑 2077→1759，表现「每重启一次 DSH 少一大段对话」）。
       这个字段是给外部看的**明确否决**：带 snapshotRotation:true 的事件只遮蔽本插件的
       旧快照节点，与用户删除无关，任何情况下都不许推导整轮。新增 -memory-* 变体必须带上它。 */
    snapshotRotation: true,
    sections: buildMemorySections(hitIds, snapshot, summary)
  };
}
function readMemorySectionArray(source, name) {
  if (!Array.isArray(source?.sections)) return [];
  const section = source.sections.find((entry) => entry?.name === name);
  if (section === undefined || typeof section.text !== 'string' || section.text.length === 0) return [];
  try {
    const parsed = JSON.parse(section.text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
function readMemoryHitIds(source) {
  return readMemorySectionArray(source, SECTION_HIT_IDS);
}
function readMemorySnapshot(source) {
  return readMemorySectionArray(source, SECTION_SNAPSHOT);
}
/* 摘要读取（供未来 UI/调试；当前插件内部不消费，仅保证信息不丢）。 */
function readMemorySummary(source) {
  if (!Array.isArray(source?.sections)) return '';
  const section = source.sections.find((entry) => entry?.name === SECTION_SUMMARY);
  if (section === undefined || typeof section.text !== 'string' || section.text.length === 0) return '';
  try {
    const parsed = JSON.parse(section.text);
    return typeof parsed === 'string' ? parsed : '';
  } catch {
    return '';
  }
}
const MAX_BODY_BYTES = 768 * 1024;
const MAX_MEMORY_TEXT_LENGTH = 20000;
const MAX_DIRECTORY_NAME_LENGTH = 80;
const MAX_DIRECTORY_REMARK_LENGTH = 500;
const MAX_TAG_NAME_LENGTH = 32;
const MAX_TAGS_PER_MEMORY = 12;
/* 自定义标签复用阈值：短标签长度下限 + 允许的长度差。
   "蒸馏"→"蒸馏逻辑"（差 2）合并；"UI" 过短不参与合并；"UI样式"/"性能优化" 非子串不合并。 */
const TAG_REUSE_MIN_CHARS = 3;
const TAG_REUSE_MAX_LENGTH_DELTA = 2;
const MAX_SNAPSHOT_MEMORIES = 1200;
const MAX_DISTILL_INPUT_CHARS = 14000;
const MAX_DISTILL_TOOL_ARG_CHARS = 1600;
const DISTILL_TIMEOUT_MS = 300000;
/* 蒸馏输出上限。原为 1024，但输出含 位置/对象/内容/踩坑/tags 五个字段：
   工具候选变多后（位置可达 20+ 条路径、对象 20+ 符号），1024 token 会在 JSON 中途截断，
   截断的 JSON 触发上游 provider 校验失败（表现为 llm-error: Unexpected non-whitespace
   character after JSON）。提高上限以容纳完整结构化输出。 */
const DISTILL_MAX_OUTPUT_TOKENS = 3072;
/* 交给模型的工具候选上限：避免 prompt 膨胀并诱导模型逐条罗列（见 distillTurnAttempt 注释）。 */
const MAX_DISTILL_PATH_CANDIDATES = 8;
const MAX_DISTILL_SYMBOL_CANDIDATES = 12;
const RECALL_TIME_BUDGET_MS = 30_000;
const MEMORY_TOKEN_USAGE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
/* 单次召回注入总条数上限：既约束四段席位算术（段4 吸收前三段缺口），
   也约束 packHits 的最终打包条数；两者语义同一，共用一个常量。 */
const RECALL_MAX_ITEMS = 20;
/* 单条记忆注入截断上限：结构化记忆的“位置/对象”召回键行完整保留，
   “内容”正文（或非结构化整条）超限截断至该值并标注 id + memory_read 提示；
   记忆存储不限长（用户写多少存多少），注入体积由此保证。 */
const RECALL_ITEM_CONTENT_CHARS = 500;
const RECALL_SEGMENT_ITEMS = 5;
const EPHEMERAL_RECALL_ITEMS = 5;
/* v9 四段式注入：段1 底色（稳定层第一档，5 席）、段2 临时（不可见上下文补偿，5 席）、
   段3 混合竞争（5 席）、段4 纯永久兜底（固定 5 + 全部上游缺口）；候选充足时总注入恒 20。 */
const RECALL_DEDUP_MIN_CHARS = 24;
const RECALL_DEDUP_MAX_MESSAGE_CHARS = 50000;
/* diff 式剔除：正常输入轮召回结果即 top-k 相关性判定——上下文中已注入但本轮
   未进 top-k 的记忆直接剔除，弱输入轮（"继续""10px"）不参与判定、不动上下文。 */
const CUSTOM_TAG_EXACT_WEIGHT = 16;
const CUSTOM_TAG_PARTIAL_WEIGHT = 7;
const CUSTOM_TAG_MAX_WEIGHT = 28;
const CUSTOM_TAG_MAX_MATCHES = 64;
const PROFILE_TAG_MAX_WEIGHT = 4.5;
/* v9 结构分（累加制）：稳定层第一档/第二档标签的身份分，仅按记忆标签计算、与查询无关。 */
const STRUCTURE_TIER1_WEIGHT = 5;
const STRUCTURE_TIER1_MAX_WEIGHT = 20; /* 4 个第一档标签即满档（5×4=20），之后不再累加 */
const STRUCTURE_TIER2_WEIGHT = 3;
const STRUCTURE_TIER2_MAX_WEIGHT = 6;
/* 稳定层标签（时间权重分档 + 结构分身份）：第一档=底色 6 标签；第二档=5 标签；
   非稳定层=日常生活/工作项目，维持原有阶梯衰减（>120 天归零）。
   新增标签的分档依据：接口约束与接口摘要同族、决策记录与项目架构同族，均属长期
   资产故进第二档；排查记录是过程性内容、随时间贬值属合理，故意不进稳定层。 */
const STABLE_TIER1_TAGS = new Set(['用户偏好', '用户画像', '项目画像', '项目架构', '项目约束', '模块路径']);
const STABLE_TIER2_TAGS = new Set(['项目场景', '模块约束', '项目摘要', '模块摘要', '接口摘要', '接口约束', '决策记录']);
const MEMORY_TOOL_DEFAULT_ITEMS = 10;
const MEMORY_TOOL_MAX_ITEMS = 50;
/* ── 用户显式「记住」请求 ──
   判定只作用于用户手打原文（见 humanTextOfMessage），且必须落在句子首部：
   「记住」「帮我记」这类请求是祈使句开头，而「我记住了」「记住了先这样」是回应/收尾，
   句中提及（「你上次怎么记住的」）更不是请求。故前导语允许，位置不宽松。 */
const MEMORY_REQUEST_MAX_LENGTH = 2000;
/* ── 判定用的三块正则 ──
   前缀（可选的礼貌/意愿外壳）与动词（请求核心）分开写：中文里「帮我」「请」「我希望你」
   可以叠加也可以省略，而动词必须存在。动词表要覆盖「记/记住/记下/记一下/记下来」这组
   同源变体——最初只列了「记住/记得/记下」，导致「帮我记一下 X」整体不匹配。 */
/* 前缀 = 可叠加的礼貌/意愿/时间指示外壳。中文里这些词常组合出现
   （「这次也帮我记一下」「以后每次都记住」），故用重复组；但组内每一项都必须
   是可跳过的修饰语，否则「这次」「你」这类指示词会把请求整句挡掉。
   不包含名词「记忆」：像「选拔记忆」「查看记忆」这类短语不能被判成保存请求。 */
const MEMORY_REQUEST_PREFIX = '(?:(?:请|麻烦|帮我|帮忙|给我|替我|你要|你得|一定要|千万|务必|以后|之后|下次|每次都|这次|然后|另外|还有|顺便|也|再|都|就|先|我(?:想|要|希望|要求|请求)(?:你)?|请求你|你)\\s*)*';
/* 动词 = 核心词 + 可选动词后缀（先长后短，避免「记一下」被「记」+「一下」拆错）。
   后缀含「了」：「记住了」按用户要求要算记忆请求（光杆 → 追问），
   而「记住了先这样」「记下了吧」这类带收尾语气词的由 STOPWORDS 整体否决。
   除「记」族外还收「保存/存/收藏/别忘」这组同义说法，它们同样表达长期留存意图。 */
const MEMORY_REQUEST_VERB = '(?:保存下来|保存|存一下|存|收藏|别忘了|别忘记|不要忘记|记住|记得|记下来|记一下|记下|记着|记牢|记好|记录|记)\\s*(?:下来|一下|住|下|了|好|着)?';
/* 永久化/长期化限定词，可出现在动词前。 */
const MEMORY_REQUEST_QUALIFIER = '(?:永久|长期|永远|一直|务必|每次)';
/* 分隔符：冒号/逗号/顿号/句号/分号/破折号等，**可省略**。
   用户往往不打标点（「帮我记一下 我叫喵喵」「帮我记住我的时区是 UTC+8」），
   故这里是「可选 + 零宽」，靠后面的贪婪正文兜住内容；正文不许以分隔符或空白开头。 */
const MEMORY_REQUEST_SEPARATOR = '[:：,，、。.；;!！~～\\-—]?';
/* 正文：紧跟动词之后的内容。只要不是纯分隔符/语气词，就当作要记的对象。 */
const MEMORY_REQUEST_BODY = '(?<body>[\\s\\S]+)';
/* 形态一：请求动词 +（可省分隔符）+ 对象（帮我记住 X、记住：X、帮我记一下 X） */
const MEMORY_REQUEST_BODY_PATTERN = new RegExp(`^${MEMORY_REQUEST_PREFIX}${MEMORY_REQUEST_QUALIFIER}?\\s*${MEMORY_REQUEST_VERB}\\s*${MEMORY_REQUEST_SEPARATOR}\\s*${MEMORY_REQUEST_BODY}$`);
/* 形态二：对象 + 请求动词收尾（把这个 API 地址记住、这段配置记一下） */
const MEMORY_REQUEST_TAIL_PATTERN = new RegExp(`^${MEMORY_REQUEST_PREFIX}(?<lead>[\\s\\S]{1,120}?)\\s*(?:要|得|请)?(?:给我|帮我)?${MEMORY_REQUEST_VERB}\\s*[。.!！~～]?$`);
const MEMORY_REQUEST_PATTERNS = [MEMORY_REQUEST_BODY_PATTERN, MEMORY_REQUEST_TAIL_PATTERN];
/* 光杆请求（只有前缀 + 可选符号，没有任何对象）：「记住：」「帮我记一下，」「记住了」。
   它必须与「有对象」区分开：用户点名的形式应被识别为「记忆请求」，
   但没有可落库的对象——此时不写记忆，只提示模型追问用户要记什么。 */
const MEMORY_REQUEST_BARE = new RegExp(`^${MEMORY_REQUEST_PREFIX}${MEMORY_REQUEST_QUALIFIER}?\\s*${MEMORY_REQUEST_VERB}\\s*${MEMORY_REQUEST_SEPARATOR}\\s*[。.!！?？~～]*$`);
/* 正文必须是「真内容」：不能只是前缀/动词的零碎残留。
   正则回溯时前缀组会把「帮我」吐回来、动词后缀会把「一下」吐回来当正文
   （实测「帮我记」→ body「帮我」、「记一下」→ body「一下」），这类碎片必须否决。
   碎片表 = 外壳词 + 动词后缀 + 语气词，单独列出以便随前缀表一起维护。 */
const MEMORY_REQUEST_FRAGMENTS = [
  '请', '麻烦', '帮我', '帮忙', '给我', '替我', '你要', '你得', '一定要', '千万', '务必',
  '以后', '之后', '下次', '每次都', '这次', '然后', '另外', '还有', '顺便', '都', '就', '先',
  '我', '你', '我们', '你们', '想', '要', '希望', '要求', '请求',
  '记住', '记得', '记忆', '记下', '记着', '记牢', '记好', '记录', '记',
  '一下', '下来', '住', '下', '好', '着', '了', '个', '的', '吧', '啊', '呀', '哦', '嗯', '吗', '呢'
];
const MEMORY_REQUEST_BODY_REJECT = new RegExp(`^(?:${MEMORY_REQUEST_FRAGMENTS.join('|')}){1,4}$`);
/* 允许尾部带标点的碎片正文（「一下,」）。 */
const MEMORY_REQUEST_FRAGMENT_ONLY = new RegExp(`^(?:${MEMORY_REQUEST_FRAGMENTS.join('|')}|[。.!！?？~～,，、;；:：\\s])+$`);
/* 带收尾语气词的光杆（「记住了先这样」「记下了吧」）不是请求；但纯「记住了」按用户要求算请求。 */
const MEMORY_REQUEST_STOPWORDS = /^(?:(?:保存下来|保存|存一下|存|收藏|别忘了|别忘记|不要忘记|记住|记得|记忆|记下来|记一下|记下|记着|记牢|记好|记录|记)\s*(?:下来|一下|住|下|了|好|着|起来)?\s*)?(?:先这样|就这样|这条|这个|这些|吧|啊|呀|哦|嗯|的|吗|呢)[。.!！?？~～,，、;；:：]*$/;
/* 否定前缀：不记住 / 别保存 / 不用记 —— 明确"不要记忆"的指令不得反向建记忆。 */
const MEMORY_REQUEST_NEGATION = /(?:不|别|勿|无需|不用|不要|没必要|不必|禁止)\s*(?:再)?\s*(?:用|要|得|需要)?\s*(?:记住|记下|记得|记录|保存|存|收藏|提醒)/;
/* 句中从句/条件/举例/评述语境：这些位置的「记住」不是面向助手的请求。
   末段覆盖「记住密码这种设计不安全」这类陈述句——它把「记住 X」当话题评述。
   注意必须要求「这种/这个 + 判断词」紧邻（中间只允许极短的名词），
   否则会误伤正常请求：「请记住这个项目用 pnpm 而不是 npm」里
   「这个」与「不是」隔了整个名词短语，属于真请求，不能否决。 */
const MEMORY_REQUEST_GUARD = /(?:如果|假如|要是|假设|一旦|无论|不管|是否|所谓|比如|例如|除非|能否|可否|怎么|如何|为什么|谁|什么|哪里|何时)[\s\S]{0,12}(?:记住|记下|记得|记录|保存)|(?:记住|记下|记得|记录)\s*(?:密码|用户|输入)?\s*(?:这种|这类|那个)[^\s，,。.]{0,6}(?:是|不|很|太|会|能|应该|需要|危险|安全|重要|麻烦)/;
const CONVERSATION_SEARCH_DEFAULT_RESULTS = 10;
const CONVERSATION_SEARCH_MAX_RESULTS = 50;
const CONVERSATION_SEARCH_DEFAULT_SESSIONS = 50;
const CONVERSATION_SEARCH_TIME_DEFAULT_SESSIONS = 100;
const CONVERSATION_SEARCH_MAX_SESSIONS = 100;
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
const MEMORY_SETTING_DISTILL_MODEL_OVERRIDE = 'distillModelOverride';
const MEMORY_SETTING_RECALL_SETTINGS = 'recallSettings';
const DEFAULT_RECALL_SETTINGS = Object.freeze({ mode: 'default', maxItems: 20, segments: Object.freeze({ segment1: 5, segment2: 5, segment3: 5, segment4: 5 }) });
const EXCLUDE_TEMPORARY_RECALL_SETTINGS = Object.freeze({ mode: 'exclude-temporary', maxItems: 15, segments: Object.freeze({ segment1: 5, segment2: 0, segment3: 5, segment4: 5 }) });
const ACTIVITY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/* 进行中活动的兜底超时：任何 beginActivity 后未走到 finishActivity 的条目（异常逃逸、
   插件热重载导致 Map 残留等）超过此值即视为失败，落库并从"进行"列表移除，避免永久卡住。
   取蒸馏超时 + 60s 余量：蒸馏是最长的进行中活动，正常路径会先自行超时失败并收尾。 */
const ACTIVITY_STUCK_TIMEOUT_MS = DISTILL_TIMEOUT_MS + 60000;
const FTS_REBUILD_BATCH_SIZE = 200;
const SESSION_ID_RE = /^(session-)?[0-9a-fA-F-]+$/;
const STATUS_VALUES = new Set(['active', 'inactive']);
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
const CODE_TAGS = new Set(['工作项目', '项目场景', '项目架构', '项目约束', '模块路径', '模块约束', '项目摘要', '模块摘要', '接口摘要', '接口约束', '排查记录', '决策记录']);
const RECALL_PROFILES = Object.freeze({
  general: ['工作项目', '项目画像', '用户画像', '用户偏好', '项目场景', '项目约束', '项目架构', '模块路径', '模块约束', '项目摘要', '模块摘要', '接口摘要', '接口约束', '排查记录', '决策记录', '日常生活'],
  code: ['工作项目', '项目画像', '项目场景', '项目约束', '项目架构', '模块路径', '模块约束', '项目摘要', '模块摘要', '接口摘要', '接口约束', '决策记录'],
  scene: ['工作项目', '项目画像', '用户画像', '用户偏好', '项目场景', '项目约束', '项目架构', '模块路径', '模块约束', '项目摘要', '模块摘要', '接口摘要', '接口约束', '排查记录', '决策记录', '日常生活'],
  /* 约束档聚焦“必须遵守什么”：新增接口约束（接口层面的硬性限制）。 */
  constraint: ['项目约束', '模块约束', '接口约束', '用户画像', '项目画像', '用户偏好', '项目场景'],
  profile: ['用户画像', '用户偏好', '日常生活', '项目约束'],
  summary: ['项目摘要', '模块摘要', '项目场景', '项目架构', '接口摘要', '接口约束', '决策记录', '项目约束']
});
const RECALL_PROFILE_LABELS = Object.freeze({
  general: '默认相关',
  code: '代码定位',
  scene: '场景上下文',
  constraint: '约束偏好',
  profile: '用户画像',
  summary: '摘要聚合'
});
const SEP = '\u001f';

function respond(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolveBody, reject) => {
    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      bytes += typeof chunk === 'string' ? new TextEncoder().encode(chunk).length : chunk.byteLength;
      if (bytes > maxBytes) {
        settled = true;
        reject(new TypeError('request body is too large'));
        return;
      }
      text += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        text += decoder.decode();
        resolveBody(text.trim() === '' ? {} : JSON.parse(text));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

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
function activitySummaryText(value) {
  return normalizePlainText(value, Number.MAX_SAFE_INTEGER);
}

function normalizeDirectoryName(value) {
  const name = normalizePlainText(value, MAX_DIRECTORY_NAME_LENGTH).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ');
  if (name.length === 0) throw new MemoryError('invalid-directory-name', 'directory name must not be empty');
  return name;
}

/* 显式记忆请求的落点：用户没有指定记忆项目时固定写进 default，不跟随内容猜测目录，
   否则「帮我记住我叫喵喵」这类个人信息会被目录名打分算法甩进某个项目目录。
   与 PROTECTED_MEMORY_DIRECTORY_NAMES 同字面量、含义不同，故意分开命名。 */
const EXPLICIT_MEMORY_REQUEST_DIRECTORY = 'default';
/* 显式请求的标签兜底：仅当模型没给标签时生效（避免 memory_add 无标签时按正文瞎猜）。 */
const EXPLICIT_MEMORY_REQUEST_TAGS = ['用户偏好'];

/* 目录备注：仅本地展示用途（项目卡片两行省略 + 悬浮提示全文），不参与召回与注入。
   去控制字符、限长截断；空串表示"无备注"（卡片不渲染备注区）。 */
function normalizeDirectoryRemark(value) {
  return normalizePlainText(value, MAX_DIRECTORY_REMARK_LENGTH);
}

function normalizeTagName(value) {
  const tag = normalizePlainText(value, MAX_TAG_NAME_LENGTH).replace(/[\r\n\t,;]+/g, ' ').replace(/\s+/g, ' ');
  if (tag.length === 0) return '';
  return tag;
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
function humanTextOfMessage(message) {
  if (!isHumanSource(message?.source)) return '';
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

/* 一个句子是否是显式记忆请求。返回 { body } 或 { bare: true }，否则 undefined。
   bare 表示「是记忆请求，但没带对象」（记住：/帮我记一下/记住了）——
   这种情况要触发提示、但不该写记忆，由调用方区分处理。 */
function classifyMemoryRequestSentence(sentence) {
  const raw = normalizePlainText(sentence, MEMORY_REQUEST_MAX_LENGTH).replace(/\s+/g, ' ');
  if (raw.length < 2 || raw.length > MEMORY_REQUEST_MAX_LENGTH) return undefined;
  if (MEMORY_REQUEST_NEGATION.test(raw)) return undefined;
  if (MEMORY_REQUEST_GUARD.test(raw)) return undefined;
  /* 光杆优先：只有前缀（+可选符号）没有对象。必须先判它，否则动词回溯出的
     「帮我」「一下」这类碎片会被当成对象，写出垃圾记忆。 */
  if (MEMORY_REQUEST_BARE.test(raw)) {
    /* 带明确收尾语的光杆（「记住了先这样」「记下了吧」）不是请求，是应答。 */
    return MEMORY_REQUEST_STOPWORDS.test(raw) ? undefined : { bare: true };
  }
  for (const pattern of MEMORY_REQUEST_PATTERNS) {
    const matched = raw.match(pattern);
    if (matched === null) continue;
    const body = normalizePlainText(matched.groups?.body ?? matched.groups?.lead ?? '', MEMORY_REQUEST_MAX_LENGTH);
    if (body.length < 2) continue;
    /* 正文只是外壳/后缀/语气词的碎片组合 → 不是真内容。 */
    if (MEMORY_REQUEST_FRAGMENT_ONLY.test(body)) continue;
    return { body };
  }
  return undefined;
}

/* 兼容旧的「只要正文」调用点（写入侧判定用）。 */
function explicitMemoryRequestBody(sentence) {
  const result = classifyMemoryRequestSentence(sentence);
  return result === undefined ? undefined : result.body;
}

/* 用户消息 → 显式记忆请求。返回 { text, bodies, bare } 或 undefined。
   bodies 为空而 bare=true 表示「用户要求记住但没说记什么」。
   按行与句末标点切分而非整条匹配：用户常一条消息里既下达请求又附带上下文。 */
function explicitMemoryRequest(text) {
  const raw = normalizePlainText(text, MEMORY_REQUEST_MAX_LENGTH);
  if (raw.length === 0) return undefined;
  const bodies = [];
  let bare = false;
  const lines = raw.split(/[\n\r]+/u).map((line) => line.trim()).filter(Boolean);
  /* 跨行合并只处理一种写法：首行是「光杆请求」，下一行才是内容
     （「帮我记一下：\n我喜欢猫」）。整条消息无脑合并会把两个独立请求粘成一条
     （「记住A\n帮我记住B」→ body「A 帮我记住B」），故逐行先判、仅相邻两行做合并。 */
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const own = classifyMemoryRequestSentence(line);
    if (own !== undefined && own.body !== undefined) { bodies.push(own.body); continue; }
    if (own !== undefined && own.bare === true && index + 1 < lines.length) {
      const merged = classifyMemoryRequestSentence(`${line} ${lines[index + 1]}`);
      if (merged !== undefined && merged.body !== undefined) { bodies.push(merged.body); index++; continue; }
      bare = true;
      continue;
    }
    if (own !== undefined && own.bare === true) { bare = true; continue; }
    /* 逐句兜底：同一行里用句号/分号分隔的多个请求。 */
    for (const sentence of line.split(/[。！？!?；;]+/u)) {
      const result = classifyMemoryRequestSentence(sentence);
      if (result === undefined) continue;
      if (result.body !== undefined) bodies.push(result.body);
      else if (result.bare === true) bare = true;
    }
  }
  if (bodies.length === 0 && !bare) return undefined;
  return { text: raw, bodies: uniqueStrings(bodies, 4), bare };
}

/* 提示文案分两种：有对象 → 指示写入；无对象 → 指示追问，禁止凭空造记忆。 */
function explicitMemoryRequestHintText(bodies) {
  const requirements = '要求：正文写成结论性陈述（不要复述「用户要求记住」这类过程语气）；**用户身份/偏好/习惯/生活类内容直接写纯文本**，只有代码/项目类记忆才用 {"位置":[...],"对象":[...],"内容":"...","踩坑":"..."} 的 JSON 形式（空的「位置」「对象」不要套 JSON）；tags 必须填写，先归纳 1~2 个描述性标签，再映射到稳定标签（用户偏好/用户画像/项目画像/项目架构/项目约束/模块路径/模块约束/项目场景/接口摘要/接口约束/项目摘要/模块摘要/排查记录/决策记录）；用户明确要求「每次都带上/固定召回」时把 pinned 设为 true；用户指定了记忆项目则传 directoryName，未指定则留空。';
  if (!Array.isArray(bodies) || bodies.length === 0) {
    return [
      `${MEMORY_REQUEST_MARKER} · 用户表达了「记住」的意图，但没有说明要记住什么内容。`,
      '',
      '请用一句话追问用户想让你记住什么，然后按其回答调用 memory_add 写入长期记忆。',
      '禁止凭猜测自行构造记忆内容，也不要在没得到内容前调用 memory_add。'
    ].join('\n');
  }
  return [
    `${MEMORY_REQUEST_MARKER} · 用户显式要求记住以下内容，请在本轮立即调用 memory_add 工具把其中对后续对话长期有用的事实写入长期记忆：`,
    '',
    ...bodies.map((body) => `- ${body}`),
    '',
    requirements
  ].join('\n');
}

/* 判断两条用户消息是否同一条：便于「一条消息只追加一次提示」，同时容忍平台改写的 id 与内容。 */
function isSameUserMessage(left, right) {
  if (left === undefined || right === undefined) return false;
  if (left === right) return true;
  const leftId = normalizePlainText(left.id ?? '', 128);
  const rightId = normalizePlainText(right.id ?? '', 128);
  if (leftId && rightId && leftId === rightId) return true;
  const leftText = humanTextOfMessage(left);
  const rightText = humanTextOfMessage(right);
  return leftText.length > 0 && leftText === rightText;
}

/* 当前会话是否已为这条用户消息追加过提示。
   「本轮」的边界 = 被 claim 的那条用户消息（anchor）：提示就追加在它之后、轮尾位置，
   故只需检查 anchor 之后的消息，遇到下一条用户消息即停止。
   不能一见提示行就判 true——历史轮次的提示行会让之后所有请求永久失效（实测踩过）；
   也不能只依赖内核消息 id，平台重放/改写后 id 未必稳定，故叠加文本比对。 */
function hasPendingMemoryRequest(session, decidedMessages, anchor) {
  const anchorIndex = decidedMessages.findLastIndex((message) => isSameUserMessage(message, anchor));
  if (anchorIndex < 0) return false;
  for (let index = anchorIndex + 1; index < decidedMessages.length; index++) {
    const message = decidedMessages[index];
    if (isHumanMessage(message)) return false;
    if (hasMemorySource(message?.source, MEMORY_REQUEST_SOURCE)) return true;
    if (humanTextOfMessage(message).startsWith(MEMORY_REQUEST_MARKER)) return true;
  }
  return false;
}

/* 决定本次 pre-step 要注入的显式记忆请求：
   claims 是内核本步「新出现」的用户消息，能区分真实新输入与历史消息重放；
   已在轮尾提示过的同一条消息不重复追加。取最后一条命中的请求为准。 */
function pendingExplicitMemoryRequest(store, agent, claimedMessages, decision) {
  const claimed = Array.isArray(claimedMessages) ? claimedMessages.filter(isHumanMessage) : [];
  const last = claimed[claimed.length - 1];
  if (last === undefined) return undefined;
  const anchorIndex = decision.messages.findLastIndex((message) => isSameUserMessage(message, last));
  /* 找不到锚点（内核给定的 messages 与 claims 不同源）时保守放行：宁可多提示一次，也不漏记。 */
  if (anchorIndex >= 0 && hasPendingMemoryRequest(agent?.session, decision.messages, last)) return undefined;
  const text = humanTextOfMessage(last);
  const requested = explicitMemoryRequest(text);
  if (requested === undefined) return undefined;
  return { request: requested, anchor: last, insertAt: anchorIndex >= 0 ? anchorIndex + 1 : decision.messages.length };
}

/* 把所有命中请求的提示作为一条 user/message 追加到被 claim 的用户消息之后（轮尾）。
   返回本次要注入的请求（原话 + 对象），供紧随其后的 injectRecall 复用同一次判定。 */
function appendExplicitMemoryRequest(store, agent, claimedMessages, decision) {
  const requested = pendingExplicitMemoryRequest(store, agent, claimedMessages, decision);
  if (requested === undefined) return undefined;
  const insertAt = requested.insertAt;
  decision.messages = [
    ...decision.messages.slice(0, insertAt),
    createUserMessage({
      content: [{ type: 'text', text: explicitMemoryRequestHintText(requested.request.bodies) }],
      source: { kind: MEMORY_REQUEST_SOURCE, form: 'notice', summary: 'memory request' }
    }),
    ...decision.messages.slice(insertAt)
  ];
  store.ctx.logger?.info?.(`[${PLUGIN_NAME}] explicit memory request detected: bodies=${requested.request.bodies.length} session=${String(agent?.session?.id ?? '')}`);
  return requested.request;
}

function normalizeStatus(value, fallback = 'inactive') {
  if (value === 'active') return 'active';
  if (value === 'inactive' || value === 'paused') return 'inactive';
  return fallback === 'active' ? 'active' : 'inactive';
}

function normalizeHashText(text) {
  return normalizePlainText(text).replace(/\s+/g, ' ').toLocaleLowerCase();
}

function normalizeQueryIntentText(text) {
  return normalizePlainText(text, 1000)
    .toLocaleLowerCase()
    .replace(/[`'"“”‘’【】\[\]（）(){}<>]/gu, ' ')
    .replace(/[，,。.!！?？:：;；、|\\/]+/gu, ' ')
    .replace(/\b(please|pls|kindly|can you|could you|would you|help me|search|find|query|look up|what|which|show|tell me|summari[sz]e|summary|recap|history|activity|record|records|done|did|worked on|work|task|tasks|thing|things|progress|changed|completed)\b/giu, ' ')
    .replace(/(?:请|麻烦|帮我|帮忙|能不能|可以|一下|查一下|查询|搜索|找一下|看一下|告诉我|说说|总结|汇总|回顾|历史|记录|活动|情况|哪些|什么|啥|关于|有关|相关|方面|做了|干了|搞了|弄了|处理了|完成了|推进了|改了|写了|进行了|工作|事情|任务|进展|内容|一下子)/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function queryIntentTerms(text) {
  return extractSearchTerms(normalizeQueryIntentText(text)).sort();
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

function listFromSeparated(value) {
  if (typeof value !== 'string' || value.length === 0) return [];
  return value.split(SEP).map((item) => item.trim()).filter(Boolean);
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

function isHandleStylePersistence(persistence) {
  return typeof persistence?.open === 'function' && typeof persistence?.readFrom !== 'function';
}

function persistenceHeaderOf(entry) {
  if (entry?.header !== undefined) return entry.header;
  return entry;
}

async function persistenceHeaders(persistence, signal) {
  const entries = await persistence.list(isHandleStylePersistence(persistence) ? { signal } : signal);
  return entries.map(persistenceHeaderOf);
}

function isHumanSource(source) {
  return source?.kind === 'user' || source?.kind === 'user-rpc';
}

function isHumanMessage(message) {
  return isHumanSource(message?.source) && textBlocks(message.content).length > 0;
}

function sessionTitle(session) {
  const events = sessionEvents(session);
  const explicit = events.findLast((event) => event.type === 'session/title' && typeof event.data?.title === 'string')?.data?.title?.trim();
  if (explicit) return explicit;
  const firstPrompt = events.find((event) => event.type === 'user/message' && isHumanSource(event.data?.source));
  const text = textBlocks(firstPrompt?.data?.content).replace(/\s+/g, ' ').trim();
  if (text) return text.length > 60 ? `${text.slice(0, 60)}…` : text;
  const cwd = typeof session?.header?.cwd === 'string' ? basename(session.header.cwd) : '';
  return cwd || `Session ${String(session?.id ?? '').slice(0, 8)}`;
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
const PATH_TOOLS = new Set(['read', 'edit', 'write', 'str_replace_editor', 'multi_edit', 'read_image', 'notebook_edit']);
/* grep 的 path 是精确搜索目标（常为具体文件），同样进「位置」。 */
const GREP_TOOLS = new Set(['grep']);
const TOOL_PATH_KEYS = ['file_path', 'path', 'notebook_path', 'filePath'];

/* 从工具调用参数里取路径。参数是 JSON 字符串（实测 100% 可解析）。 */
function toolPathFromArguments(name, rawArguments) {
  if (!PATH_TOOLS.has(name) && !GREP_TOOLS.has(name)) return '';
  let args;
  try { args = JSON.parse(rawArguments); } catch { return ''; }
  if (args === null || typeof args !== 'object') return '';
  for (const key of TOOL_PATH_KEYS) {
    const value = args[key];
    if (typeof value === 'string' && value.trim().length > 0) return cleanDistillPath(value);
  }
  return '';
}

/* 编程语言关键词：pattern 里出现它们是为了限定定义形态，本身不是标识符。 */
const SYMBOL_KEYWORD_STOP = new Set([
  'function', 'class', 'const', 'let', 'var', 'return', 'async', 'await', 'if', 'else', 'for', 'while',
  'new', 'this', 'typeof', 'instanceof', 'export', 'import', 'default', 'extends', 'implements', 'interface',
  'type', 'enum', 'struct', 'impl', 'trait', 'fn', 'func', 'sub', 'def', 'public', 'private', 'protected',
  'static', 'void', 'int', 'string', 'bool', 'boolean', 'true', 'false', 'null', 'undefined', 'self'
]);
/* 通用词：形态像标识符但无定位价值（与 task.js 的对象黑名单同源，另补 JS 内置）。 */
const SYMBOL_COMMON_STOP = new Set([
  'error', 'string', 'number', 'array', 'object', 'json', 'promise', 'map', 'set', 'date', 'math', 'regexp',
  'found', 'line', 'matches', 'match', 'result', 'results', 'value', 'values', 'name', 'names', 'text',
  'true', 'false', 'null', 'undefined', 'console', 'window', 'document', 'process', 'require', 'module',
  'exports', 'then', 'catch', 'finally', 'async', 'await', 'push', 'slice', 'join', 'filter', 'reduce',
  'keys', 'entries', 'includes', 'indexof', 'foreach', 'tostring', 'length'
]);

/* 文件名/扩展名片段：pattern 里常见 "cordis.patch.yml"、"patch.yml" 这类文件名，
   按点号切开后会产出 yml/json/js 等无意义片段，需整体丢弃。 */
const SYMBOL_FILE_EXTENSIONS = new Set([
  'yml', 'yaml', 'json', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'md', 'css', 'scss', 'html', 'vue',
  'py', 'rb', 'go', 'rs', 'java', 'cs', 'cpp', 'c', 'h', 'sql', 'sh', 'ps1', 'bat', 'toml', 'ini', 'lock'
]);

/* 从正则元字符中剥离出裸标识符，并记录语法线索。 */
function stripRegexForSymbol(segment) {
  const raw = String(segment ?? '');
  /* 线索须在剥离前捕获：前置定义关键词 / 尾随左括号（函数调用）。 */
  const hasDefinitionKeyword = /\b(?:function|class|def|interface|struct|impl|trait|fn|func|sub|enum|type)\b/i.test(raw);
  const hasCallParen = /\\?\(\s*(?:\\s\*)?\)?\s*$/.test(raw) || /\\?\(/.test(raw);
  /* 转义序列整体丢弃（\b \B \s \d \w \. 等）——只丢反斜杠会把 \b 的 b 留成标识符。 */
  let text = raw.replace(/\\[A-Za-z]+/g, ' ');
  /* 正则元字符与结构符号丢弃；保留点号以支持 obj.method 形态。 */
  text = text.replace(/[()[\]{}?*+^$|\\/:;,=<>!~#%&'"`\s-]+/g, ' ').trim();
  return { text, hasDefinitionKeyword, hasCallParen };
}

/* grep pattern → 标识符候选。按 | 切分，逐段剥离正则语法。
   只保留形如标识符的 token；丢弃纯通配符（星号、路径 glob）、语言关键词与通用词。 */
function grepPatternSymbols(pattern) {
  const out = [];
  const seen = new Set();
  for (const segment of String(pattern ?? '').split('|')) {
    const { text, hasDefinitionKeyword, hasCallParen } = stripRegexForSymbol(segment);
    if (text.length === 0) continue;
    for (const token of text.split(/\s+/)) {
      let value = token.replace(/^\.+|\.+$/g, '').trim();
      if (value.length < 2 || seen.has(value)) continue;
      if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(value)) continue;
      /* 文件名整体丢弃：末段是已知扩展名（cordis.patch.yml、patch.yml）时不是符号。 */
      if (SYMBOL_FILE_EXTENSIONS.has(value.split('.').pop().toLocaleLowerCase())) continue;
      const core = value.includes('.') ? value.split('.').pop() : value;
      const lower = core.toLocaleLowerCase();
      if (SYMBOL_KEYWORD_STOP.has(lower) || SYMBOL_COMMON_STOP.has(lower)) continue;
      /* 只保留最后一段做检索键（obj.method → method 更有检索价值），
         但多段形态本身有定位意义，故保留原值。 */
      seen.add(value);
      out.push({ value, hasDefinitionKeyword, hasCallParen });
    }
  }
  return out;
}

/* 汇总本轮工具的「位置」与 grep 符号候选。 */
function collectToolSignals(rows) {
  const paths = [];
  const seenPath = new Set();
  const symbols = [];
  const seenSymbol = new Set();
  for (const row of rows) {
    if (row.role !== '工具调用' || row.tool === undefined) continue;
    const { name, arguments: rawArguments } = row.tool;
    const path = toolPathFromArguments(name, rawArguments);
    if (path && !seenPath.has(path)) {
      seenPath.add(path);
      paths.push(path);
    }
    if (!GREP_TOOLS.has(name)) continue;
    let args;
    try { args = JSON.parse(rawArguments); } catch { continue; }
    if (args === null || typeof args !== 'object' || typeof args.pattern !== 'string') continue;
    for (const symbol of grepPatternSymbols(args.pattern)) {
      if (seenSymbol.has(symbol.value)) continue;
      seenSymbol.add(symbol.value);
      symbols.push(symbol);
    }
  }
  return { paths, symbols };
}

function truncateMiddle(text, maxChars) {
  const value = String(text ?? '');
  if (value.length <= maxChars) return value;
  const head = Math.max(0, Math.floor(maxChars * 0.62));
  const tail = Math.max(0, maxChars - head - 32);
  return `${value.slice(0, head)}\n…（中间已截断）…\n${value.slice(value.length - tail)}`;
}

function renderTranscript(rows) {
  return rows.map((row, index) => `### ${index + 1}. ${row.role}\n${row.text}`).join('\n\n');
}

function normalizeModelSelection(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || typeof value.provider !== 'string' || value.provider.trim() === '' || typeof value.model !== 'string' || value.model.trim() === '') {
    throw new MemoryError('invalid-model-selection', 'modelSelection must contain provider and model', 400);
  }
  const selection = { provider: value.provider.trim(), model: value.model.trim() };
  if (value.reasoningEffort !== undefined) {
    if (typeof value.reasoningEffort !== 'string' || value.reasoningEffort.trim() === '') throw new MemoryError('invalid-model-selection', 'reasoningEffort must be a non-empty string', 400);
    selection.reasoningEffort = value.reasoningEffort.trim();
  }
  return selection;
}

function routeForDistill(agent, session, override) {
  const candidates = [
    override,
    agent?.session?.requestHeader?.()?.config,
    session?.requestHeader?.()?.config,
    agent?.options
  ];
  for (const candidate of candidates) {
    if (typeof candidate?.provider === 'string' && candidate.provider.length > 0 && typeof candidate?.model === 'string' && candidate.model.length > 0) {
      return { provider: candidate.provider, model: candidate.model, ...(typeof candidate.reasoningEffort === 'string' && candidate.reasoningEffort.length > 0 ? { reasoningEffort: candidate.reasoningEffort } : {}) };
    }
  }
}

function stripCodeFence(text) {
  const value = String(text ?? '').trim();
  const fenced = value.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : value;
}

function parseJsonObject(text) {
  const raw = stripCodeFence(text);
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {}
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const slice = raw.slice(start, end + 1);
    try {
      const parsed = JSON.parse(slice);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
    } catch {}
    /* 模型在 JSON 后追加了文字、或连排了第二个对象时，lastIndexOf('}') 会跨过边界，
       切片仍非法。此时取「第一个平衡闭合的 }」再试一次。 */
    const balanced = firstBalancedObject(slice);
    if (balanced !== undefined) {
      try {
        const parsed = JSON.parse(balanced);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
      } catch {}
    }
  }
}

/* 从字符串起始的 { 出发，返回第一个括号平衡的完整对象子串（正确跳过字符串字面量内的括号）。 */
function firstBalancedObject(text) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === '{') depth++;
    else if (char === '}') {
      depth--;
      if (depth === 0) return text.slice(0, index + 1);
    }
  }
  return undefined;
}

function classifyTags(text, transcriptText = '') {
  const haystack = `${text}\n${transcriptText}`;
  const tags = [];
  const add = (tag) => {
    if (!tags.includes(tag)) tags.push(tag);
  };
  if (/项目约束|项目规则|项目规范|全局约束|工作区约束|开发约束|会话约束/.test(haystack)) add('项目约束');
  if (/架构|目录结构|技术栈|组件关系|数据流|部署|启动流程|整体设计/.test(haystack)) add('项目架构');
  if (/约束|限制|必须|不能|不要|规范|规则|兼容|安全|权限|沙箱/.test(haystack)) add('模块约束');
  if (/接口|API|endpoint|route|schema|参数|返回|协议|事件|hook|ctx\.|agent\/pre-step|session\/event/i.test(haystack)) add('接口摘要');
  /* 新增三标签的兜底判定：接口约束须同时含「接口」语义与「约束」语义，避免与
     接口摘要、模块约束互相抢标签；决策记录看选型/取舍类措辞；排查记录看诊断类措辞。 */
  if (/接口约束|API\s*约束|契约约束|接口.{0,6}(?:必须|不能|约定|限制)|(?:必须|不能|约定|限制).{0,6}接口/.test(haystack)) add('接口约束');
  /* 决策记录：不能用裸词「决策」——"自动决策逻辑""等待用户决策"里的决策是名词性
     技术词，会把普通描述误标成决策记录。改看选型/取舍/为何选择这类真正的决策叙述。 */
  if (/决策记录|技术选型|方案选型|选型|取舍|权衡|为何选择|决定采用|定案/.test(haystack)) add('决策记录');
  /* 排查记录：裸词「故障」「踩坑」太宽泛——"故障降级策略""避免踩坑"都是设计性
     描述而非排查过程，会误标。只认真正指向诊断动作的措辞。 */
  if (/排查记录|排查|定位根因|根因|复现|调试记录|报错原因|排查结论/.test(haystack)) add('排查记录');
  if (/[A-Za-z]:\\|(?:^|[\s`'"（(])(?:src|lib|app|packages|node_modules|\.dsh|components|pages)[\\/][\w.\\/ -]+|@[\w.-]+\//i.test(haystack)) add('模块路径');
  if (/生活|家庭|健康|饮食|运动|旅行|日常|习惯|个人/.test(haystack)) add('日常生活');
  if (/场景|上下文|背景|当前正在|持续优化|持续开发|项目状态|任务背景/.test(haystack)) add('项目场景');
  if (/工作|项目|客户|需求|计划|会议|任务|排期|交付|插件|代码|仓库/.test(haystack)) add('工作项目');
  return tags.length > 0 ? tags : ['工作项目'];
}

/* 标签归一化：模型（或用户）给出的标签优先，只做清洗与分档，不做"过滤成空即回落"的误判。
   分档语义：
   - 预设标签：必须命中 MEMORY_PRESET_TAGS 白名单，防止模型臆造似是而非的稳定标签。
   - 描述性标签：作为自定义标签（preset=0）落库，是召回时 customTag 权重的来源；
     不设白名单，否则"UI样式""排查记录"这类最有区分度的标签会被静默丢弃。
   旧实现把两类混在一起过滤，导致模型只给描述性标签时全被滤掉、被误判为"未给标签"
   而回落正则，泛标签由此产生。此处拆开处理：只要模型给了任一合法标签就走模型结果，
   仅当确实没给出任何可用标签（或非 JSON 输出）时才回落 classifyTags 兜底。 */
function normalizeTagNames(value, fallbackText = '', transcriptText = '') {
  const provided = uniqueStrings(Array.isArray(value) ? value : [], MAX_TAGS_PER_MEMORY * 2)
    .map(normalizeTagName)
    .filter(Boolean);
  if (provided.length === 0) return classifyTags(fallbackText, transcriptText);
  const seen = new Set();
  const preset = [];
  const custom = [];
  for (const tag of provided) {
    if (seen.has(tag)) continue;
    seen.add(tag);
    if (MEMORY_PRESET_TAGS.includes(tag)) preset.push(tag);
    else if (preset.length + custom.length < MAX_TAGS_PER_MEMORY) custom.push(tag);
  }
  /* 预设标签优先占位，描述性标签随后补足上限。 */
  return [...preset, ...custom].slice(0, MAX_TAGS_PER_MEMORY);
}

/* 蒸馏键清理：去重 + 清理；max 提供时限制条数（标签过滤语义），未提供时不限
   （蒸馏的位置/对象键全量保留，注入体积由注入侧内容限额保证）。 */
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
const STRUCTURED_MEMORY_TAG_KEYS = new Set(['标签', 'tags']);
const STRUCTURED_MEMORY_PAYLOAD_ONLY_KEYS = new Set(['summary', 'text', 'memory', 'pitfalls']);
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

function structuredMemoryPayloadExtras(value) {
  return Object.fromEntries(Object.entries(structuredMemoryExtras(value)).filter(([key]) => !STRUCTURED_MEMORY_PAYLOAD_ONLY_KEYS.has(key)));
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
function shouldUseStructuredContent(payload) {
  const paths = structuredMemoryField(payload, 'paths');
  const symbols = structuredMemoryField(payload, 'symbols');
  const content = structuredMemoryField(payload, 'content');
  if (Array.isArray(paths) && paths.length > 0) return true;
  if (Array.isArray(symbols) && symbols.length > 0) return true;
  const haystack = String(content ?? '');
  if (detectRecallProfile(haystack) === 'code') return true;
  if (/代码|插件|仓库|文件|路径|函数|方法|组件|class|css|接口|API|api|action|route|endpoint|slot|hook|事件|参数|返回|实现|修改|修复|优化|新增|调整|重构|排查|UI|数据库|SQLite|FTS|BM25|React|primitives|node\s+--check|\.[cm]?[jt]sx?\b/i.test(haystack)) return true;
  return hasCodeIdentifierShape(haystack);
}

/* 代码标识符形态：snake_case、camelCase、带点号/斜杠的多段标识符。
   只认「词内混有下划线或大小写切换」这类强形态，避免把正常英文单词误判；
   要求出现次数 >= 2，进一步压低误伤（单次出现可能是文件名巧合）。 */
function hasCodeIdentifierShape(text) {
  const matches = String(text ?? '').match(/\b(?:[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+|[a-z]+[A-Z][A-Za-z0-9]*|[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9_]+|[A-Za-z][A-Za-z0-9_-]*\/[A-Za-z][A-Za-z0-9_/-]+)\b/g) ?? [];
  /* 路径形态（C:\ 或 /usr/...）单独计，它们本身就是代码类强信号。 */
  const pathLike = /\b[A-Za-z]:\\\\|[A-Za-z]:\\|\/(?:usr|home|var|etc|opt)\//.test(String(text ?? ''));
  if (pathLike) return true;
  const unique = new Set(matches.filter((item) => item.length >= 4));
  return unique.size >= 2;
}

/* 折叠路径值里连续的转义反斜杠：记忆 JSON 注入会话后被模型回抄，路径会带
   \\、\\\\ 等多级转义进入 transcript；蒸馏正则原样捕获，不折叠则每轮翻倍
   （C:\Users → C:\\Users → C:\\\\Users…）。UNC（以 \\ 开头）保持原样。 */
function collapsePathBackslashes(value) {
  const text = normalizePlainText(value, Number.MAX_SAFE_INTEGER);
  if (text.length === 0 || text.startsWith('\\\\')) return text;
  return text.replace(/\\{2,}/gu, '\\');
}

function cleanDistillPath(value) {
  let text = normalizePlainText(value, Number.MAX_SAFE_INTEGER).replace(/[，。；;、)）\]}]+$/g, '');
  const fileExtension = text.match(/\.(?:[cm]?[jt]sx?|css|json|md|sqlite|db|html?|vue|svelte|py|rs|go|java|cs|cpp|c|h|hpp)\b/i);
  if (fileExtension?.index !== undefined) {
    text = text.slice(0, fileExtension.index + fileExtension[0].length);
  } else {
    text = text.replace(/\s+(?:中|里|内|上|下|新增|修复|修改|优化|调整|重构|实现|用于|负责|已|会|被|将|把|使).*$/u, '');
  }
  while (text && /[\\/]$/.test(text)) text = text.slice(0, -1);
  return collapsePathBackslashes(text);
}

function extractDistillPaths(text) {
  const source = String(text ?? '');
  const matches = [];
  for (const match of source.matchAll(/[A-Za-z]:\\[^\r\n`'"，。；;、)）\]}]+/g)) matches.push(cleanDistillPath(match[0]));
  for (const match of source.matchAll(/(?:^|[\s`'"（(])((?:src|lib|app|packages|node_modules|\.dsh|components|pages)[\\/][^\r\n`'"，。；;、)）\]}]+)/gi)) matches.push(cleanDistillPath(match[1]));
  return normalizeDistillList(matches);
}

function stripDistillPaths(text) {
  let source = String(text ?? '');
  for (const filePath of extractDistillPaths(source)) source = source.replaceAll(filePath, ' ');
  return source;
}

function isUsefulDistillSymbol(value) {
  const text = normalizePlainText(value, 240);
  if (text.length < 2) return false;
  if (/^(Users|AppData|Local|Temp|Windows|Program|Files|JSON|API|UI|CSS|HTML|FTS|BM25|SQLite|React|Node|Markdown)$/i.test(text)) return false;
  if (/^\.[a-z0-9_-]+$/i.test(text) && !/^\.dsh-session-kit-/i.test(text)) return false;
  return true;
}

function extractDistillSymbols(text) {
  const source = stripDistillPaths(text);
  const matches = [];
  for (const match of source.matchAll(/\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?\s*\(/g)) matches.push(match[0].replace(/\s*\($/, ''));
  for (const match of source.matchAll(/\b[A-Z][A-Z0-9_]{2,}\b/g)) matches.push(match[0]);
  for (const match of source.matchAll(/\b[A-Z][A-Za-z0-9_$]{2,}\b/g)) matches.push(match[0]);
  for (const match of source.matchAll(/\.[a-z][a-z0-9_-]{2,}\b/g)) matches.push(match[0]);
  for (const match of source.matchAll(/\b[a-z][a-z0-9_-]{2,}\/[a-z][a-z0-9_/-]{2,}\b/gi)) matches.push(match[0]);
  return normalizeDistillList(matches.filter(isUsefulDistillSymbol));
}

function stripCodeLineRefs(text) {
  /* 剥离正文里的行号引用：Line 289 / line 4102-4105 / L289 / 第289行 / file.js:289。 */
  return String(text ?? '')
    .replace(/\s*[（(]?\b(?:Line|line|L)\s*\d+(?:\s*[-–~]\s*\d+)?\b[）)]?/g, '')
    .replace(/\s*[（(]?第\s*\d+\s*(?:[-–~]\s*\d+\s*)?行[）)]?/g, '')
    .replace(/([A-Za-z0-9_./\\-]+\.(?:[cm]?[jt]sx?|css|json|md|sql|vue|svelte|py))\s*:\s*\d+(?:\s*[-–~]\s*\d+)?/g, '$1');
}

function stripVerificationSentences(text) {
  /* 剥离“验证/烟测/node --check/xx/xx 通过”类完成证明句（按句切分，整句命中才删）。 */
  const sentences = String(text ?? '').split(/(?<=[。；;])/u);
  const kept = sentences.filter((sentence) => {
    const probe = sentence.trim();
    if (probe.length === 0) return false;
    if (/^验证[:：]/.test(probe)) return false;
    if (/(?:烟测|node\s+--check|npm\s+test|单元测试|回归测试|测试脚本).{0,80}?(?:通过|通过率|全通过|\d+\s*\/\s*\d+)/i.test(probe)) return false;
    if (/^\d+\s*\/\s*\d+\s*通过/.test(probe)) return false;
    return true;
  });
  return kept.join('').trim();
}

/* 结构化记忆正文：JSON 对象；中文 key 为规范输出，英文 key 可读入。
   已知字段：位置/paths、对象/symbols、内容/content、踩坑/pitfall；未知字段保留。 */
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

function parseStructuredMemoryBody(text) {
  return parseStructuredMemoryBodyOnce(text);
}

/* 蒸馏正文净化：先去行号、再去验证段（顺序固定：验证段可能含行号）。 */
function sanitizeDistilledContent(text) {
  const value = normalizePlainText(text, Number.MAX_SAFE_INTEGER);
  if (value.length === 0) return '';
  return normalizePlainText(stripVerificationSentences(stripCodeLineRefs(value)), Number.MAX_SAFE_INTEGER);
}

/* 结构化落库。
   fallback = 工具来源信号 { paths, symbols }：模型未填某字段时用它补全。
   - 位置：只在模型给空时用工具路径补（read/edit/write 的 file_path、grep 的 path）。
     不再从正文正则收割——「位置」允许为空。
   - 对象：grep 候选符号作为补充，与模型给的取并集（模型优先）。
     不再从 transcript 正则收割：实测会产出 Found/DSH/Desktop/Error 等格式词与关键字。 */
function formatDistilledContent(payload, transcriptText = '', fallback = {}) {
  const payloadContent = structuredMemoryField(payload, 'content') ?? payload?.summary ?? payload?.text ?? payload?.memory ?? '';
  const rawPayloadContent = normalizePlainText(payloadContent, Number.MAX_SAFE_INTEGER);
  if (rawPayloadContent.length < 6) return '';
  const embedded = parseStructuredMemoryBody(rawPayloadContent);
  const content = sanitizeDistilledContent(embedded?.content ?? rawPayloadContent);
  if (content.length < 6) return '';
  const payloadPaths = normalizeDistillList(structuredMemoryField(payload, 'paths'));
  const payloadSymbols = normalizeDistillList(structuredMemoryField(payload, 'symbols'));
  const modelPaths = payloadPaths.length > 0 ? payloadPaths : embedded?.paths ?? [];
  const modelSymbols = payloadSymbols.length > 0 ? payloadSymbols : embedded?.symbols ?? [];
  const pitfallSource = structuredMemoryField(payload, 'pitfall') ?? payload?.pitfalls ?? embedded?.pitfall ?? '';
  const pitfall = sanitizeDistilledContent(normalizePlainText(pitfallSource, Number.MAX_SAFE_INTEGER));
  const structuredPayload = embedded !== undefined || shouldUseStructuredContent({ paths: modelPaths, symbols: modelSymbols, content }, '');
  if (!structuredPayload) return content;
  const toolPaths = normalizeDistillList(fallback?.paths);
  const paths = modelPaths.length > 0 ? modelPaths : toolPaths;
  /* 模型优先：工具候选只补模型未提及的部分。 */
  const symbols = mergeSymbols(modelSymbols, normalizeDistillList((fallback?.symbols ?? []).map((entry) => entry?.value ?? entry)));
  return structuredContentBody(
    paths,
    symbols,
    content,
    pitfall,
    { ...structuredMemoryPayloadExtras(payload), ...(embedded?.extra ?? {}) }
  );
}

/* 对象合并：模型结果优先并保留其顺序，工具候选只追加未出现过的项。 */
function mergeSymbols(modelSymbols, toolSymbols) {
  const out = [];
  const seen = new Set();
  for (const symbol of [...modelSymbols, ...toolSymbols]) {
    const value = normalizePlainText(symbol, 240);
    if (value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function normalizeDistilledMemoryText(text, transcriptText = '', fallback = {}) {
  const raw = normalizePlainText(text, Number.MAX_SAFE_INTEGER);
  if (raw.length < 6) return '';
  const embedded = parseStructuredMemoryBody(raw);
  if (embedded !== undefined) {
    const content = sanitizeDistilledContent(embedded.content);
    const pitfall = sanitizeDistilledContent(embedded.pitfall);
    return structuredContentBody(embedded.paths, embedded.symbols, content, pitfall, embedded.extra);
  }
  const content = sanitizeDistilledContent(raw);
  if (content.length < 6) return '';
  if (!shouldUseStructuredContent({ content }, '')) return content;
  return structuredContentBody(
    normalizeDistillList(fallback?.paths),
    normalizeDistillList((fallback?.symbols ?? []).map((entry) => entry?.value ?? entry)),
    content,
    ''
  );
}

/* 结构化判定：只接受规范 JSON 对象，中文/英文 key 均可。 */
function structuredMemoryText(text) {
  return parseStructuredMemoryBody(text) !== undefined;
}

/* 所有写入入口共用：结构化 JSON 统一规范化；裸代码/项目正文自动包装为 JSON。 */
/* 对象字段里的「伪符号」：模型常把分类词（用户身份/用户偏好/项目约定）当符号填进来，
   它们不是代码标识符，不足以支撑 JSON 结构。 */
const STRUCTURED_MEMORY_PSEUDO_SYMBOLS = new Set([
  '用户身份', '用户信息', '用户偏好', '用户画像', '用户习惯', '用户需求', '用户要求',
  '项目约定', '项目信息', '项目背景', '项目偏好', '偏好', '身份', '习惯', '约定', '信息', '要求', '需求'
]);

/* 结构体是否「值得用 JSON 存」：只有真正带代码/项目定位信息的才值得。
   判定依据（任一成立即可）：
     - 位置 字段非空 —— 有文件路径，JSON 有实际检索价值；
     - 对象 字段含真符号（过滤掉「用户身份」这类分类词）—— 有可检索的代码符号；
     - 内容 命中代码特征词 —— 属代码类记忆。
   全部为空/纯生活偏好时返回 false，调用方据此把它降级成裸文本。 */
function structuredBodyWorthJson(paths, symbols, content) {
  if (Array.isArray(paths) && paths.length > 0) return true;
  const realSymbols = cleanStructuredMemoryFieldValues(symbols).filter((item) => !STRUCTURED_MEMORY_PSEUDO_SYMBOLS.has(item));
  if (realSymbols.length > 0) return true;
  return shouldUseStructuredContent({ content: content ?? '' });
}

/* 结构体降级为裸文本：把「内容」抽出为正文字符串，丢弃全空的壳字段。
   这样「{位置:[],对象:["用户身份"],内容:"用户自称喵喵"}` 会存成「用户自称喵喵」，
   而不是套着空壳的 JSON（注入时省 token，也不再啰嗦）。 */
function collapseStructuredBodyToPlainText(paths, symbols, content, pitfall) {
  const parts = [];
  const body = normalizePlainText(content ?? '', Number.MAX_SAFE_INTEGER);
  if (body.length > 0) parts.push(body);
  const pit = normalizePlainText(pitfall ?? '', Number.MAX_SAFE_INTEGER);
  if (pit.length > 0) parts.push(`踩坑：${pit}`);
  /* 伪符号（「用户身份」这类分类词）不附到正文尾巴，它没有信息量。 */
  const pathList = cleanStructuredMemoryFieldValues(paths);
  const symbolList = cleanStructuredMemoryFieldValues(symbols).filter((item) => !STRUCTURED_MEMORY_PSEUDO_SYMBOLS.has(item));
  if (pathList.length > 0) parts.push(`位置：${pathList.join('、')}`);
  if (symbolList.length > 0) parts.push(`对象：${symbolList.join('、')}`);
  return parts.join('\n').trim();
}

function normalizeMemoryBodyForWrite(text) {
  const raw = normalizePlainText(text, Number.MAX_SAFE_INTEGER);
  if (raw.length === 0) return '';
  const embedded = parseStructuredMemoryBody(raw);
  if (embedded !== undefined) {
    const content = sanitizeDistilledContent(embedded.content);
    const pitfall = sanitizeDistilledContent(embedded.pitfall);
    /* 非代码类结构体降级成裸文本：模型常把「用户自称喵喵」也套成
       {位置:[],对象:["用户身份"],内容:"..."}，空壳字段只会徒增体积。 */
    if (!structuredBodyWorthJson(embedded.paths, embedded.symbols, content)) {
      return collapseStructuredBodyToPlainText(embedded.paths, embedded.symbols, content, pitfall);
    }
    return structuredContentBody(embedded.paths, embedded.symbols, content, pitfall, embedded.extra);
  }
  let parsedJson;
  const looksLikeStructuredJson = /^[{[]/.test(raw) && /["']?(?:位置|paths|对象|symbols|内容|content|踩坑|pitfall)["']?\s*:/.test(raw);
  if (/^[{[]/.test(raw)) {
    try { parsedJson = JSON.parse(raw); } catch {}
    if (structuredMemoryHasKnownField(parsedJson)) throw new MemoryError('invalid-memory-json', 'structured memory JSON is invalid');
  }
  const structured = shouldUseStructuredContent({ content: raw }, '');
  if (/^[{[]/.test(raw) && (looksLikeStructuredJson || parsedJson === undefined && structured)) throw new MemoryError('invalid-memory-json', 'structured memory JSON is invalid');
  if (!structured) return raw;
  const content = sanitizeDistilledContent(raw);
  if (content.length === 0) return '';
  return structuredContentBody(
    extractDistillPaths(content),
    extractDistillSymbols(content),
    content,
    ''
  );
}

function parseDistillation(text, transcriptText, fallback = {}) {
  const parsed = parseJsonObject(text);
  /* 不在这里截断 JSON 字段：生成侧保留完整多行正文；上下文体积由注入侧按 content 字段单条限额保证。 */
  const memory = parsed === undefined
    ? normalizeDistilledMemoryText(stripCodeFence(text), transcriptText, fallback)
    : formatDistilledContent(parsed, transcriptText, fallback);
  if (memory.length < 6) return undefined;
  /* 标签以模型输出的 tags 为准（预设走白名单、描述性标签允许作为自定义标签落库）；
     模型未给（非 JSON 输出、旧格式）时才回落正则 classifyTags 兜底。 */
  const payloadTags = parsed === undefined ? undefined : structuredMemoryField(parsed, 'tags');
  return { memory, tags: normalizeTagNames(payloadTags, memory, transcriptText) };
}

function extractSearchTerms(text) {
  const raw = normalizePlainText(text, 2000).toLocaleLowerCase();
  const terms = [];
  const seen = new Set();
  const add = (term) => {
    const value = term.replace(/^[-_./\\#]+|[-_./\\#]+$/g, '').trim();
    if (value.length < 2 || seen.has(value)) return;
    seen.add(value);
    terms.push(value.slice(0, 48));
  };
  for (const match of raw.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    const value = match[0];
    if (value.length <= 12) add(value);
    else {
      for (let offset = 0; offset < value.length && terms.length < 14; offset += 8) add(value.slice(offset, offset + 12));
    }
  }
  for (const match of raw.matchAll(/[a-z0-9_./\\#-]{2,}/g)) add(match[0]);
  return terms.slice(0, 18);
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

function detectRecallProfile(text) {
  const value = normalizePlainText(text, 4000);
  if (/最近|这几天|近几天|今天|昨日|昨天|本周|这周|上周|这段时间|干了什么|做了什么|推进|进展|最近.*改|最近.*做/.test(value)) return 'scene';
  if (/在哪|哪里|哪个文件|文件|路径|函数|方法|组件|class|css|接口|API|api|action|route|endpoint|slot|hook|事件|参数|返回|实现|代码/.test(value)) return 'code';
  if (/约束|限制|规则|规范|必须|不能|不要|注意|兼容|权限|沙箱|默认行为/.test(value)) return 'constraint';
  if (/我的习惯|我的偏好|我喜欢|我之前说过|用户偏好|画像|个人|日常/.test(value)) return 'profile';
  if (/总结|摘要|概括|汇总|整体|架构|背景|上下文|场景|当前项目|项目情况/.test(value)) return 'summary';
  return 'general';
}

function recallProfileTags(profile) {
  return RECALL_PROFILES[profile] ?? RECALL_PROFILES.general;
}

function recallProfileWeights(profile) {
  const tags = recallProfileTags(profile);
  const weights = new Map();
  tags.forEach((tag, index) => weights.set(tag, Math.max(0.7, 3 - index * 0.18)));
  return weights;
}

/* 行标签解析在打分链路中被多次调用（自定义权重/结构分/时间分/池划分）：
   按 row 对象备忘一次解析结果（行对象每次召回新建，WeakMap 随 GC 回收）。 */
const ROW_TAG_NAMES_CACHE = new WeakMap();

function rowTagNames(row) {
  if (row === null || typeof row !== 'object') return [];
  const cached = ROW_TAG_NAMES_CACHE.get(row);
  if (cached !== undefined) return cached;
  const tags = listFromSeparated(row.tag_names);
  ROW_TAG_NAMES_CACHE.set(row, tags);
  return tags;
}

function tagWeightForRow(row, weights) {
  let weight = 0;
  for (const tag of rowTagNames(row)) weight += weights.get(tag) ?? 0;
  return Math.min(PROFILE_TAG_MAX_WEIGHT, weight);
}

function customTagMatchContext(queryText) {
  const terms = new Set();
  const raw = normalizePlainText(queryText, 2000);
  const normalized = normalizeQueryIntentText(raw);
  if (normalized.length >= 2) terms.add(normalized);
  for (const term of extractSearchTerms(raw)) terms.add(term.toLocaleLowerCase());
  for (const term of extractSearchTerms(normalized)) terms.add(term.toLocaleLowerCase());
  return {
    terms: [...terms].map((term) => normalizeHashText(term)).filter((term) => term.length >= 2),
    compactQuery: memoryDedupText(raw),
    /* 每次召回只算一次：紧凑查询预归一化 + 标签权重备忘，供逐行打分复用（热点优化） */
    compactQueryText: normalizePlainText(memoryDedupText(raw), 2000),
    tagWeightCache: new Map()
  };
}

function customTagContextHasQuery(context) {
  return Array.isArray(context?.terms) && context.terms.length > 0 || normalizePlainText(context?.compactQuery, 2000).length >= 2;
}

function customTagNameWeight(tag, context) {
  if (MEMORY_PRESET_TAGS.includes(tag)) return 0;
  /* 标签词表跨行高度重复：权重按 context 备忘，避免逐行重复归一化（热点优化） */
  if (context && !Array.isArray(context)) {
    context.tagWeightCache ??= new Map();
    const cached = context.tagWeightCache.get(tag);
    if (cached !== undefined) return cached;
    const weight = customTagNameWeightUncached(tag, context);
    context.tagWeightCache.set(tag, weight);
    return weight;
  }
  return customTagNameWeightUncached(tag, context);
}

function customTagNameWeightUncached(tag, context) {
  const terms = Array.isArray(context) ? context : Array.isArray(context?.terms) ? context.terms : [];
  const compactQuery = Array.isArray(context) ? '' : context?.compactQueryText ?? '';
  if (terms.length === 0 && compactQuery.length < 2) return 0;
  const normalizedTag = normalizeHashText(tag);
  if (!normalizedTag) return 0;
  const compactTag = memoryDedupText(tag);
  if (terms.includes(normalizedTag) || (compactTag.length >= 2 && compactQuery.includes(compactTag))) return CUSTOM_TAG_EXACT_WEIGHT;
  return terms.some((term) => normalizedTag.includes(term) || term.includes(normalizedTag)) ? CUSTOM_TAG_PARTIAL_WEIGHT : 0;
}

function customTagWeightForRow(row, context) {
  let weight = 0;
  for (const tag of rowTagNames(row)) weight += customTagNameWeight(tag, context);
  return Math.min(CUSTOM_TAG_MAX_WEIGHT, weight);
}

/* v9 结构分：稳定层标签的身份分（累加制、与查询无关）。
   第一档每个 +5（封顶 20，4 个标签满档），第二档每个 +3（封顶 6）；两档相互独立累加。 */
function structureWeightForRow(row) {
  let tier1 = 0;
  let tier2 = 0;
  for (const tag of rowTagNames(row)) {
    if (STABLE_TIER1_TAGS.has(tag)) tier1 += STRUCTURE_TIER1_WEIGHT;
    else if (STABLE_TIER2_TAGS.has(tag)) tier2 += STRUCTURE_TIER2_WEIGHT;
  }
  return {
    tier1: Math.min(STRUCTURE_TIER1_MAX_WEIGHT, tier1),
    tier2: Math.min(STRUCTURE_TIER2_MAX_WEIGHT, tier2)
  };
}

function mergeRecallRows(...groups) {
  const byId = new Map();
  for (const group of groups) {
    for (const row of Array.isArray(group) ? group : []) {
      const rowId = normalizePlainText(row?.id, 128);
      if (!rowId) continue;
      const existing = byId.get(rowId);
      if (existing === undefined || bm25Weight(row.rank) > bm25Weight(existing.rank)) byId.set(rowId, row);
    }
  }
  return [...byId.values()];
}

function recencyWeightForRow(row, startedAt = now()) {
  /* 常用自我强化：召回次数提供累计使用分，最近召回刷新活跃年龄。
     不是只看编辑时间——经常被召回的旧记忆会比从未使用的新记忆更有竞争力。
     召回分封顶 0.6，避免高频旧记忆完全压倒当前问题相关性。 */
  const tags = rowTagNames(row);
  const updatedAt = Number(row.updated_at) || 0;
  const lastRecalledAt = Number(row.last_recalled_at) || 0;
  const recallCount = Math.max(0, Number(row.recall_count) || 0);
  const usageBoost = Math.min(0.6, Math.log2(recallCount + 1) * 0.15);
  const ageDays = Math.max(0, (startedAt - Math.max(updatedAt, lastRecalledAt)) / 86400000);
  if (updatedAt <= 0 && lastRecalledAt <= 0) return 0;
  if (tags.some((tag) => STABLE_TIER1_TAGS.has(tag))) {
    if (ageDays <= 30) return 1.2 + usageBoost;
    if (ageDays <= 120) return 0.9 + usageBoost;
    return 0.55 + usageBoost;
  }
  if (tags.some((tag) => STABLE_TIER2_TAGS.has(tag))) {
    if (ageDays <= 7) return 1.1 + usageBoost;
    if (ageDays <= 30) return 0.9 + usageBoost;
    if (ageDays <= 120) return 0.55 + usageBoost;
    return 0.25 + usageBoost;
  }
  if (ageDays <= 1) return 1.2 + usageBoost;
  if (ageDays <= 7) return 0.9 + usageBoost;
  if (ageDays <= 30) return 0.55 + usageBoost;
  if (ageDays <= 120) return 0.25 + usageBoost;
  return usageBoost;
}

function bm25Weight(rank) {
  const value = Number(rank);
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(8, -value));
}

/* v9：全量分量计算（每条候选只算一次，段无关），四段按各自矩阵选取子集求和。
   customContext 由调用方构建并传入（查询上下文构建是多轮归一化，禁止逐行重建）。 */
function scoreRowComponents(row, profile, startedAt, customContext) {
  const weights = recallProfileWeights(profile);
  const structure = structureWeightForRow(row);
  return {
    bm25: bm25Weight(row.rank),
    customTag: customTagWeightForRow(row, customContext),
    profileTag: tagWeightForRow(row, weights),
    structureTier1: structure.tier1,
    structureTier2: structure.tier2,
    recency: recencyWeightForRow(row, startedAt)
  };
}

/* 各段分量选择器（v8/v9 分段评分矩阵）：
   段1 底色：BM25+自定义+画像+结构一+时间(第一档曲线)——无第二档结构分（无该成员）；
   段2 临时：BM25+自定义+画像——无结构分（蒸馏自动标签质量参差）、无时间分（恒1.2零区分度）；
   段3 混合：全分量（结构一防第一档 vs 第二档倒挂）；
   段4 兜底：无结构一（成员不含第一档标签）。 */
const SEGMENT_COMPONENT_KEYS = {
  bottom: ['bm25', 'customTag', 'profileTag', 'structureTier1', 'recency'],
  ephemeral: ['bm25', 'customTag', 'profileTag'],
  mixed: ['bm25', 'customTag', 'profileTag', 'structureTier1', 'structureTier2', 'recency'],
  fallback: ['bm25', 'customTag', 'profileTag', 'structureTier2', 'recency']
};

/* v9 段准入判定（模块级）：BM25 命中 / 自定义标签命中 / 四画像下画像标签命中，三选一。 */
function rowMatchesQueryFn(row, customContext, profileWeights, allowProfileTagFallback) {
  return row.rank < 0
    || customTagWeightForRow(row, customContext) > 0
    || (allowProfileTagFallback && tagWeightForRow(row, profileWeights) > 0);
}

function rankRowsBySegment(rows, segment, profile, startedAt, customContext) {
  const keys = SEGMENT_COMPONENT_KEYS[segment] ?? SEGMENT_COMPONENT_KEYS.fallback;
  return rows
    .map((row) => {
      const parts = scoreRowComponents(row, profile, startedAt, customContext);
      let finalRank = 0;
      for (const key of keys) finalRank += parts[key];
      return { row, parts, finalRank };
    })
    .sort((left, right) => right.finalRank - left.finalRank
      || Number(left.row.rank ?? 0) - Number(right.row.rank ?? 0)
      || Number(right.row.updated_at ?? 0) - Number(left.row.updated_at ?? 0));
}

/* 段1 底色补足的标签优先级：靠前的标签先占名额。
   语义是「身份越接近用户本人/项目本体越优先」，与底色池的设计意图一致。 */
const BOTTOM_BACKFILL_TAG_ORDER = Object.freeze([
  '用户画像', '项目画像', '项目架构', '用户偏好', '模块路径', '项目约束'
]);

/* 段1 准入的相关性判定。段1 候选池是两类来源的并集：
   ① bottomTagCandidateRows 直取来的行（rank 恒为 0，没有 FTS 信息）
   ② FTS 命中且恰好带第一档标签的行（rank < 0，本身就是强相关）
   因此先看 FTS 命中，再看标签维度：自定义标签（用户归纳的描述性标签）或当前画像
   标签命中。三者皆无才算与查询无关，交给补足阶段按标签优先级兜底。 */
function bottomRowIsRelevant(row, customContext, profileWeights, allowProfileTagFallback) {
  if (Number(row?.rank) < 0) return true;
  if (customTagWeightForRow(row, customContext) > 0) return true;
  return allowProfileTagFallback && tagWeightForRow(row, profileWeights) > 0;
}

/* 段1 构建：先按相关性准入并竞争，名额不足时按 BOTTOM_BACKFILL_TAG_ORDER
   逐标签补足（每标签 1 条，排除已入选），总量受 segment1 席位约束。

   为什么不再无条件直取：固定召回（pinned）已经承担了「与查询无关也要注入」的
   职责；段1 若继续无条件直取，会在一句话里塞进 5 条与当前需求无关的
   底色记忆，既稀释上下文又挤掉真正相关的条目。 */
function selectBottomSegment(poolRows, count, profile, startedAt, customContext, profileWeights, allowProfileTagFallback) {
  if (count <= 0 || poolRows.length === 0) return [];
  /* 统一按段1 矩阵排序一次：相关性子集与补足都复用该顺序，避免重复打分。 */
  const ranked = rankRowsBySegment(poolRows, 'bottom', profile, startedAt, customContext);
  const selected = [];
  const selectedIds = new Set();
  const push = (entry) => {
    const id = normalizePlainText(entry.row?.id, 128);
    if (!id || selectedIds.has(id)) return false;
    selectedIds.add(id);
    selected.push(entry.row);
    return true;
  };
  for (const entry of ranked) {
    if (selected.length >= count) break;
    if (!bottomRowIsRelevant(entry.row, customContext, profileWeights, allowProfileTagFallback)) continue;
    push(entry);
  }
  if (selected.length >= count) return selected;
  /* 补足：按标签优先级，每个标签取该标签下排序最前的一条（已选中的自然被排除）。 */
  for (const tag of BOTTOM_BACKFILL_TAG_ORDER) {
    if (selected.length >= count) break;
    const entry = ranked.find((item) => !selectedIds.has(normalizePlainText(item.row?.id, 128))
      && rowTagNames(item.row).includes(tag));
    if (entry !== undefined) push(entry);
  }
  return selected;
}

function rerankRecallRows(rows, profile, startedAt = now(), queryText = '') {  /* 兼容入口（memory_search 等工具路径沿用）：全分量合成，等价于竞争段的完整矩阵。 */
  const customContext = customTagMatchContext(queryText);
  return rankRowsBySegment(rows, 'mixed', profile, startedAt, customContext)
    .map(({ row, parts }) => ({
      ...row,
      recall_profile: profile,
      ...parts,
      final_rank: parts.bm25 + parts.customTag + parts.profileTag + parts.structureTier1 + parts.structureTier2 + parts.recency
    }));
}

function profileAllowsTagFallback(profile) {
  return profile === 'scene' || profile === 'summary' || profile === 'constraint' || profile === 'profile';
}

function ftsQuery(text) {
  const terms = buildQueryTerms(text).filter((term) => !/^(the|and|for|with|from|this|that|http|https)$/.test(term));
  if (terms.length === 0) return '';
  /* 列过滤：只匹配派生词元列与标签/目录列，原文 body 列不参与（避免长 run 稀释 BM25） */
  return `{tokens tags directory} : (${terms.map(ftsPhrase).join(' OR ')})`;
}

function scoreFallback(row, terms) {
  const haystack = `${row.body}\n${row.directory_name ?? ''}\n${row.tag_names ?? ''}`.toLocaleLowerCase();
  let score = 0;
  for (const term of terms) {
    if (haystack.includes(term)) score += CODE_TAGS.has(term) ? 4 : Math.max(1, Math.min(6, term.length));
  }
  return score;
}

function ephemeralRecallRow(item, terms) {
  const row = {
    id: item.id,
    persisted: false,
    body: item.text,
    status: normalizeStatus(item.status),
    directory_id: item.directoryId ?? null,
    directory_name: item.directoryName ?? null,
    tag_ids: '',
    tag_names: Array.isArray(item.tags) ? item.tags.join(SEP) : '',
    created_at: item.createdAt,
    updated_at: item.updatedAt,
    rank: 0
  };
  const score = scoreFallback(row, terms);
  return { ...row, rank: score > 0 ? -score : 0 };
}

function formatDateShort(value) {
  const date = new Date(Number(value));
  if (!Number.isFinite(date.getTime())) return '';
  return date.toISOString().slice(0, 10);
}

function padDatePart(value) {
  return String(value).padStart(2, '0');
}

function formatLocalDateShort(value) {
  const date = new Date(Number(value));
  if (!Number.isFinite(date.getTime())) return '';
  return `${date.getFullYear()}-${padDatePart(date.getMonth() + 1)}-${padDatePart(date.getDate())}`;
}

function formatLocalDateTimeShort(value) {
  const date = new Date(Number(value));
  if (!Number.isFinite(date.getTime())) return '';
  return `${formatLocalDateShort(value)} ${padDatePart(date.getHours())}:${padDatePart(date.getMinutes())}`;
}

function startOfLocalDay(value = now()) {
  const date = new Date(Number(value));
  if (!Number.isFinite(date.getTime())) return undefined;
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function rangeFromLocalDate(year, month, day) {
  const start = new Date(year, month - 1, day);
  if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) return undefined;
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start: start.getTime(), end: end.getTime(), label: formatLocalDateShort(start.getTime()) };
}

function dayRange(offset, reference = now(), label = '') {
  const today = startOfLocalDay(reference);
  if (today === undefined) return undefined;
  const start = new Date(today);
  start.setDate(start.getDate() + offset);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start: start.getTime(), end: end.getTime(), label: label || formatLocalDateShort(start.getTime()) };
}

function weekRange(offset, reference = now(), label = '') {
  const base = startOfLocalDay(reference);
  if (base === undefined) return undefined;
  const start = new Date(base);
  const mondayOffset = (start.getDay() + 6) % 7;
  start.setDate(start.getDate() - mondayOffset + offset * 7);
  const end = new Date(start);
  end.setDate(end.getDate() + 7);
  return { start: start.getTime(), end: end.getTime(), label: label || `${formatLocalDateShort(start.getTime())}~${formatLocalDateShort(end.getTime() - 1)}` };
}

function monthRange(offset, reference = now(), label = '') {
  const date = new Date(Number(reference));
  if (!Number.isFinite(date.getTime())) return undefined;
  const start = new Date(date.getFullYear(), date.getMonth() + offset, 1);
  const end = new Date(start.getFullYear(), start.getMonth() + 1, 1);
  return { start: start.getTime(), end: end.getTime(), label: label || `${formatLocalDateShort(start.getTime())}~${formatLocalDateShort(end.getTime() - 1)}` };
}

function parseCalendarDateRange(text, reference = now()) {
  const value = normalizePlainText(text, 160);
  const withYear = value.match(/(\d{4})\s*(?:年|-|\/|\.)\s*(\d{1,2})\s*(?:月|-|\/|\.)\s*(\d{1,2})\s*(?:日|号)?/u);
  if (withYear) return rangeFromLocalDate(Number(withYear[1]), Number(withYear[2]), Number(withYear[3]));
  const monthDay = value.match(/(?:^|[^\d])(\d{1,2})\s*(?:月|\/|\.)\s*(\d{1,2})\s*(?:日|号)?(?:$|[^\d])/u);
  if (monthDay) {
    const current = new Date(Number(reference));
    return rangeFromLocalDate(current.getFullYear(), Number(monthDay[1]), Number(monthDay[2]));
  }
  return undefined;
}

function parseNaturalTimeRange(text, reference = now()) {
  const value = normalizePlainText(text, 240);
  if (!value) return undefined;
  const recentDays = value.match(/(?:最近|近|过去)\s*(\d{1,3})\s*天/u);
  if (recentDays) {
    const days = Math.max(1, Math.min(120, Number(recentDays[1])));
    const start = dayRange(1 - days, reference, `最近${days}天`)?.start;
    const end = dayRange(1, reference)?.start;
    return start === undefined || end === undefined ? undefined : { start, end, label: `最近${days}天` };
  }
  const daysAgo = value.match(/(\d{1,3})\s*天前/u);
  if (daysAgo) return dayRange(-Math.max(0, Math.min(120, Number(daysAgo[1]))), reference, `${daysAgo[1]}天前`);
  if (/大前天|three days ago/i.test(value)) return dayRange(-3, reference, '大前天');
  if (/前天|before yesterday/i.test(value)) return dayRange(-2, reference, '前天');
  if (/昨日|昨天|yesterday/i.test(value)) return dayRange(-1, reference, '昨天');
  if (/今日|今天|today/i.test(value)) return dayRange(0, reference, '今天');
  if (/上周|last week/i.test(value)) return weekRange(-1, reference, '上周');
  if (/本周|这周|this week/i.test(value)) return weekRange(0, reference, '本周');
  if (/上月|上个月|last month/i.test(value)) return monthRange(-1, reference, '上月');
  if (/本月|这个月|this month/i.test(value)) return monthRange(0, reference, '本月');
  if (/最近|近几天|这几天|这段时间|recently/i.test(value)) {
    const start = dayRange(-6, reference, '最近7天')?.start;
    const end = dayRange(1, reference)?.start;
    return start === undefined || end === undefined ? undefined : { start, end, label: '最近7天' };
  }
  return parseCalendarDateRange(value, reference);
}

function parseTimeBoundary(text, boundary = 'start', reference = now()) {
  const value = normalizePlainText(text, 160);
  if (!value) return undefined;
  const natural = parseNaturalTimeRange(value, reference);
  if (natural !== undefined) return boundary === 'end' ? natural.end : natural.start;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function resolveToolTimeRange(queryText, options = {}) {
  const fromText = normalizePlainText(options.from, 160);
  const toText = normalizePlainText(options.to, 160);
  if (fromText || toText) {
    const start = fromText ? parseTimeBoundary(fromText, 'start') : 0;
    const end = toText ? parseTimeBoundary(toText, 'end') : Number.MAX_SAFE_INTEGER;
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) return { start, end, label: `${fromText || '开始'}~${toText || '现在'}` };
    return undefined;
  }
  const hint = normalizePlainText(options.date ?? options.timeRange, 240);
  return parseNaturalTimeRange(hint || queryText);
}

function inTimeRange(value, range) {
  if (range === undefined) return true;
  const time = Number(value);
  return Number.isFinite(time) && time >= range.start && time < range.end;
}

function stripTimeQueryNoise(text, range) {
  const value = normalizePlainText(text, 1000);
  if (range === undefined) return value;
  return value
    .replace(/\d{4}\s*(?:年|-|\/|\.)\s*\d{1,2}\s*(?:月|-|\/|\.)\s*\d{1,2}\s*(?:日|号)?/gu, ' ')
    .replace(/(?:^|[^\d])\d{1,2}\s*(?:月|\/|\.)\s*\d{1,2}\s*(?:日|号)?(?:$|[^\d])/gu, ' ')
    .replace(/(?:最近|近|过去)\s*\d{1,3}\s*天|\d{1,3}\s*天前|大前天|前天|昨日|昨天|yesterday|今日|今天|today|上周|last week|本周|这周|this week|上月|上个月|last month|本月|这个月|this month|recently|最近|近几天|这几天|这段时间/giu, ' ')
    .replace(/干了什么|做了什么|做过什么|改了什么|完成了什么|推进了什么|有哪些|什么|回顾|总结|查一下|查询|搜索|历史|记录|活动|进展|情况/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clampToolLimit(value, fallback, max) {
  const number = Math.floor(Number(value));
  if (!Number.isSafeInteger(number) || number <= 0) return fallback;
  return Math.min(number, max);
}

function toolTextBlock(text) {
  return [{ type: 'text', text: String(text ?? '') }];
}

function normalizeToolSessionId(value, fallback = '') {
  const sessionId = normalizePlainText(value, 128) || normalizePlainText(fallback, 128);
  return SESSION_ID_RE.test(sessionId) ? sessionId : '';
}

function tokenCount(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : undefined;
}

const MEMORY_CREATION_METHODS = new Set(['', 'manual', 'auto-distill', 'manual-distill', 'memory_add', 'import']);

function normalizeCreationMethod(value) {
  const text = normalizePlainText(value, 32);
  return MEMORY_CREATION_METHODS.has(text) ? text : '';
}

function normalizeTokenUsage(usage) {
  if (usage === undefined || usage === null || typeof usage !== 'object') return undefined;
  const inputTokens = tokenCount(usage.inputTokens ?? usage.uncachedInputTokens);
  const outputTokens = tokenCount(usage.outputTokens);
  const cacheReadTokens = tokenCount(usage.cacheReadTokens);
  const cacheWriteTokens = tokenCount(usage.cacheWriteTokens);
  const reasoningTokens = tokenCount(usage.reasoningTokens);
  const derivedTotal = [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens]
    .filter((value) => value !== undefined)
    .reduce((sum, value) => sum + value, 0);
  const totalTokens = tokenCount(usage.totalTokens) ?? (derivedTotal > 0 ? derivedTotal : undefined);
  if (totalTokens === undefined && inputTokens === undefined && outputTokens === undefined) return undefined;
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(usage.estimated === true ? { estimated: true } : {})
  };
}

function rowTags(row) {
  const tagIds = listFromSeparated(row.tag_ids);
  const tags = listFromSeparated(row.tag_names);
  return { tagIds, tags };
}

function memoryFromRow(row, persisted = true) {
  const { tagIds, tags } = rowTags(row);
  return {
    id: row.id,
    persisted,
    text: row.body,
    status: normalizeStatus(row.status),
    directoryId: row.directory_id ?? null,
    directoryName: row.directory_name ?? null,
    tagIds,
    tags,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    lastRecalledAt: Number(row.last_recalled_at) || 0,
    recallCount: Number(row.recall_count) || 0,
    supersededBy: typeof row.superseded_by === 'string' && row.superseded_by !== '' ? row.superseded_by : null,
    pinned: Number(row.pinned) === 1,
    summaryHead: typeof row.summary_head === 'string' && row.summary_head.trim() !== '' ? row.summary_head.trim() : null,
    creationMethod: normalizeCreationMethod(row.creation_method)
  };
}

function compactMemory(memory) {
  return {
    id: String(memory.id),
    text: memory.text ?? '',
    status: normalizeStatus(memory.status),
    directoryId: memory.directoryId ?? '',
    directoryName: memory.directoryName ?? '',
    tags: Array.isArray(memory.tags) ? memory.tags : [],
    createdAt: Number(memory.createdAt) || 0,
    updatedAt: Number(memory.updatedAt) || 0,
    lastRecalledAt: Number(memory.lastRecalledAt) || 0,
    pinned: memory.pinned === true,
    creationMethod: normalizeCreationMethod(memory.creationMethod)
  };
}

function renderManualMemoryInjection(hit) {
  const tags = Array.isArray(hit.tags) && hit.tags.length > 0 ? hit.tags.join('、') : '未标记';
  const date = formatDateShort(hit.updatedAt);
  return [
    '以下是手动注入的记忆。若与用户最新消息或显式指令冲突，以用户最新消息和显式指令为准。',
    '',
    '标注"已截断"的记忆仅含前缀；与当前任务相关时应调用 memory_read 工具（传对应 id）查看全文。',
    '',
    `目录：${hit.directoryName || '未命名目录'}；标签：${tags}；更新：${date || '-'}`,
    hit.text || ''
  ].join('\n').trim();
}

function currentMemoryHitIds(session) {
  const messages = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : [];
  const ids = existingMemoryHitIds(messages);
  /* 手动上下文不进入自动召回/小面板，但仍参与“是否已注入”的 ID 去重。 */
  for (const message of Array.isArray(messages) ? messages : []) {
    const source = message?.source;
    if (!hasMemorySource(source, MEMORY_MANUAL_SOURCE)) continue;
    for (const value of readMemoryHitIds(source)) {
      const id = normalizePlainText(String(value ?? ''), 128);
      if (id) ids.add(id);
    }
  }
  return ids;
}

function renderMemoryInjection(hits) {
  const lines = [
    '以下是当前会话已启用记忆项目中召回的相关记忆。若与用户最新消息或显式指令冲突，以用户最新消息和显式指令为准。',
    ''
  ];
  if (hits.some((hit) => hit.truncated === true)) {
    lines.push('标注"已截断"的记忆仅含前缀；与当前任务相关时应调用 memory_read 工具（传对应 id）查看全文。', '');
  }
  if (hits.some((hit) => hit.summaryOnly === true)) {
    lines.push('标注"【摘要】"的记忆只含摘要头；与当前任务相关时应调用 memory_read 工具（传对应 id）获取全文。', '');
  }
  hits.forEach((hit, index) => {
    const tags = hit.tags.length > 0 ? hit.tags.join('、') : '未标记';
    const date = formatDateShort(hit.updatedAt);
    lines.push(`${index + 1}.${hit.pinned === true ? '【固定召回】' : ''} 目录：${hit.directoryName || '未命名目录'}；标签：${tags}${date ? `；更新：${date}` : ''}`);
    lines.push(hit.text);
    lines.push('');
  });
  return lines.join('\n').trim();
}

function memoryDedupText(value) {
  return normalizePlainText(value, RECALL_DEDUP_MAX_MESSAGE_CHARS)
    .toLocaleLowerCase()
    .replace(/[\s\u200b\u200c\u200d\ufeff]+/gu, '')
    .replace(/[`'"“”‘’【】\[\]（）(){}<>《》]/gu, '')
    .replace(/[，,。.!！?？:：;；、|\\/\-—_~]+/gu, '');
}

function memoryContentCandidates(text) {
  const raw = normalizePlainText(text, MAX_MEMORY_TEXT_LENGTH);
  const candidates = [];
  const add = (value) => {
    const normalized = memoryDedupText(value);
    if (normalized.length >= RECALL_DEDUP_MIN_CHARS && !candidates.includes(normalized)) candidates.push(normalized);
  };
  add(raw);
  const structured = parseStructuredMemoryBody(raw);
  if (structured !== undefined) add(structured.content);
  const parsed = parseJsonObject(raw);
  if (parsed !== undefined) {
    add(structuredMemoryField(parsed, 'content'));
    add(parsed.summary);
    add(parsed.text);
  }
  return candidates;
}

function existingMemoryHitIds(messages) {
  const ids = new Set();
  for (const message of Array.isArray(messages) ? messages : []) {
    const source = message?.source;
    if (!hasMemorySource(source, MEMORY_CONTEXT_SOURCE)) continue;
    for (const idValue of readMemoryHitIds(source)) {
      const value = normalizePlainText(String(idValue ?? ''), 128);
      if (value) ids.add(value);
    }
  }
  return ids;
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

function filterFreshMemoryHits(hits, messages) {
  if (!Array.isArray(hits) || hits.length === 0) return [];
  const existingIds = existingMemoryHitIds(messages);
  const existingText = existingMessageDedupText(messages);
  return hits.filter((hit) => {
    const idValue = normalizePlainText(String(hit?.id ?? ''), 128);
    if (idValue && existingIds.has(idValue)) return false;
    if (!existingText) return true;
    return !memoryContentCandidates(hit?.text).some((candidate) => existingText.includes(candidate));
  });
}

function contextMemoryHitIds(messages) {
  const ids = [];
  const seen = new Set();
  for (const message of Array.isArray(messages) ? messages : []) {
    const source = message?.source;
    if (!hasMemorySource(source, MEMORY_CONTEXT_SOURCE)) continue;
    for (const idValue of readMemoryHitIds(source)) {
      const idText = normalizePlainText(String(idValue ?? ''), 128);
      if (!idText || seen.has(idText)) continue;
      seen.add(idText);
      ids.push(idText);
    }
  }
  return ids;
}

/* 弱输入判定：短续作、纯应答、纯数值/单位/代码片段等。这类输入的召回结果与当前主题
   关联性弱，不能作为剔除已注入记忆的依据，否则"继续""10px"会把活跃主题记忆误剔。 */
function isWeakQueryText(text) {
  const raw = normalizePlainText(text, 2000);
  const compact = raw.replace(/\s+/g, '');
  if (compact.length === 0) return true;
  /* 有效内容太短（如"继续""好的""10px""1"） */
  if (compact.length < 6) return true;
  /* 纯续作/应答短语 */
  if (/^(继续|接着|请继续|继续吧|好的|嗯|哦|ok|okay|yes|no|是|不是|对|好|收到|了解了|明白了|知道了|吧|嗯嗯|继续请|请|然后呢|怎么办|为什么)[。.！!？?～~]*$/i.test(compact)) return true;
  /* 去掉数字/单位/标点/常见代码片段后没有实质内容 */
  const stripped = compact
    .replace(/[0-9a-fA-F]+/g, '')
    .replace(/(px|em|rem|vh|vw|%|ms|s|min|h|kb|mb|gb|pt|dp|sp)\b/gi, '')
    .replace(/[+\-*/=<>!&|^~%$/,;:."'`()[\]{}#@\\|?！，。；：""''（）【】<>《》—…·]+/g, '');
  if (stripped.replace(/\s/g, '').length < 4) return true;
  return false;
}

/* JSON 结构感知限额：只截断 content 字段，位置/对象/踩坑与未知字段完整保留。
   返回 { text, truncated }，truncated 仅表示 content 被截断。 */
function limitStructuredMemoryText(text, contentChars) {
  const raw = typeof text === 'string' ? text : String(text ?? '');
  const structured = parseStructuredMemoryBody(raw);
  if (structured !== undefined) {
    if (structured.content.length <= contentChars) return { text: raw, truncated: false };
    const limitedContent = structured.content.slice(0, contentChars);
    return {
      text: structuredContentBody(structured.paths, structured.symbols, limitedContent, structured.pitfall, structured.extra),
      truncated: true
    };
  }
  if (raw.length <= contentChars) return { text: raw, truncated: false };
  return { text: raw.slice(0, contentChars), truncated: true };
}

/* 注入侧包装：JSON content 超限时追加 id + memory_read 提示；位置/对象/踩坑及未知字段不参与 content 限额。 */
function truncateMemoryTextForInjection(id, text) {
  const { text: limited, truncated } = limitStructuredMemoryText(text, RECALL_ITEM_CONTENT_CHARS);
  if (!truncated) return { text: limited, truncated: false };
  return { text: `${limited}\n…（该记忆已截断 · id: ${id} · 调用 memory_read 工具可查看全文）`, truncated: true };
}

function packHits(rows, maxItems = RECALL_MAX_ITEMS) {
  /* v9：四段席位已在上游选定，条数即数量边界；
     单条体积由注入截断保证（JSON 的位置/对象/踩坑/未知字段完整保留，仅 content 受限 + memory_read 提示）。
     2026-12-02 索引化注入：有 summary_head 的记忆只注入摘要头 + memory_read 指针，
     不再截断正文（对标 Claude Code「注入层只放索引，细节按需拉」）；
     无摘要头回落原 500 字符截断路径。 */
  const hits = [];
  for (const row of rows) {
    if (hits.length >= maxItems) break;
    const item = memoryFromRow(row, row.persisted !== false);
    const summaryHead = typeof row.summary_head === 'string' && row.summary_head.trim() !== '' ? row.summary_head.trim() : '';
    if (summaryHead !== '') {
      hits.push({
        ...item,
        text: `【摘要】${summaryHead}\n（摘要式注入 · 全文约 ${item.text.length} 字 · id: ${item.id} · memory_read 可取全文）`,
        truncated: false,
        summaryOnly: true,
        pinned: row.pinned === true,
        rank: Number(row.rank ?? 0)
      });
      continue;
    }
    const { text, truncated } = truncateMemoryTextForInjection(item.id, item.text);
    hits.push({ ...item, text, truncated, pinned: row.pinned === true, rank: Number(row.rank ?? 0) });
  }
  return hits;
}

function renderMemoryToolList(memories) {
  if (!Array.isArray(memories) || memories.length === 0) return '未找到记忆。';
  return memories.map((memory, index) => {
    const tags = Array.isArray(memory.tags) && memory.tags.length > 0 ? memory.tags.join('、') : '未标记';
    const date = formatDateShort(memory.updatedAt);
    return `${index + 1}. ${memory.id} · ${memory.directoryName || '未命名目录'} · ${memory.status || 'inactive'} · ${tags}${date ? ` · ${date}` : ''}\n${memory.text || ''}`;
  }).join('\n\n');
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
function foldTurnContextMemory(events) {
  const result = new Map();
  if (!Array.isArray(events) || events.length === 0) return result;
  const alive = new Set();
  const bySeq = new Map();
  let activeTurn;
  const collectAliveHits = () => {
    const hits = [];
    for (const seq of [...alive].sort((left, right) => left - right)) {
      const source = bySeq.get(seq)?.data?.source;
      if (!hasMemorySource(source, MEMORY_CONTEXT_SOURCE)) continue;
      /* 行内 hitIds 是该行实际内容的权威清单（遗留重写行的快照可能仍是旧全量），
         快照仅为这些 id 提供召回时文本。 */
      const snapshots = new Map();
      for (const hit of readMemorySnapshot(source)) {
        const id = normalizePlainText(String(hit?.id ?? ''), 128);
        if (id) snapshots.set(id, hit);
      }
      for (const idValue of readMemoryHitIds(source)) {
        const id = normalizePlainText(String(idValue ?? ''), 128);
        if (!id || hits.some((hit) => hit.id === id)) continue;
        const snapshot = snapshots.get(id);
        hits.push({ id, text: String(snapshot?.text ?? ''), directoryName: String(snapshot?.directoryName ?? ''), tags: Array.isArray(snapshot?.tags) ? snapshot.tags.map(String) : [], pinned: snapshot?.pinned === true });
      }
    }
    return hits;
  };
  activeTurn = undefined;
  for (const event of events) {
    bySeq.set(event.seq, event);
    if (event.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) activeTurn = event.data.turn;
    if (isAppendSurfaceEvent(event)) alive.add(event.seq);
    else if (isReplacementSurfaceEvent(event)) {
      /* v3 起 replace op 键为 startSeq/endSeq；旧日志仍为 start/end，两者都接受 */
      const start = Number(event.surfaceOp?.startSeq ?? event.surfaceOp?.start);
      const end = Number(event.surfaceOp?.endSeq ?? event.surfaceOp?.end);
      if (Number.isSafeInteger(start) && Number.isSafeInteger(end)) {
        for (let seq = start; seq <= end; seq++) alive.delete(seq);
      }
      alive.add(event.seq);
    }
    if (event.type === 'turn/end' && activeTurn === event.data?.turn) {
      result.set(activeTurn, collectAliveHits());
      activeTurn = undefined;
    }
  }
  if (activeTurn !== undefined) result.set(activeTurn, collectAliveHits());
  return result;
}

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

function conversationRowDedupeKey(row) {
  const sessionId = String(row.session?.id ?? row.session?.header?.id ?? '');
  return `${sessionId}:${Number.isSafeInteger(row.turn) ? row.turn : -1}:${row.role}:${String(row.text || '').slice(0, 80)}`;
}

/* 相关度打分：精确子串命中 12 分，词元命中按词长 1~6 分累加。
   纯时间范围查询（无词元）返回 1 分，使时间过滤本身即可产出结果。 */
function scoreConversationRow(row, terms, queryText, timeRange) {
  const haystack = row.text.toLocaleLowerCase();
  const exact = queryText && haystack.includes(queryText.toLocaleLowerCase()) ? 12 : 0;
  const lexical = exact + terms.reduce((score, term) => score + (haystack.includes(term) ? Math.max(1, Math.min(6, term.length)) : 0), 0);
  if (lexical > 0) return lexical;
  return timeRange !== undefined && terms.length === 0 ? 1 : 0;
}

function compactConversationResult(row, score) {
  const session = row.session;
  const text = row.text.length > 700 ? `${row.text.slice(0, 680)}\n…（结果已截断）` : row.text;
  const time = Number(row.time) || 0;
  return {
    sessionId: String(session?.id ?? session?.header?.id ?? ''),
    title: sessionTitle(session),
    turn: Number.isSafeInteger(row.turn) ? row.turn : -1,
    role: row.role,
    text,
    time,
    date: formatLocalDateTimeShort(time),
    score: Math.round(score * 100) / 100
  };
}

function renderConversationToolList(results) {
  if (!Array.isArray(results) || results.length === 0) return '未找到跨会话结果。';
  return results.map((item, index) => `${index + 1}. ${item.sessionId} · ${item.title || '未命名会话'} · ${item.date || '-'} · turn ${item.turn} · ${item.role}\n${item.text}`).join('\n\n');
}

function normalizeActiveRecallArgs(toolName, args = {}) {
  const rawQuery = normalizePlainText(args.query, 1000);
  const timeRange = resolveToolTimeRange(rawQuery, args);
  const searchIntent = stripTimeQueryNoise(rawQuery, timeRange);
  const explicitDate = normalizePlainText(args.date ?? args.timeRange, 240);
  const relevant = {
    query: normalizeQueryIntentText(searchIntent),
    terms: queryIntentTerms(searchIntent),
    timeStart: timeRange?.start,
    timeEnd: timeRange?.end,
    explicitTime: Boolean(explicitDate || normalizePlainText(args.from, 160) || normalizePlainText(args.to, 160)),
    directoryId: normalizePlainText(args.directoryId, 128),
    directoryName: normalizeQueryIntentText(args.directoryName ?? args.directory),
    scope: normalizePlainText(args.scope, 16) || undefined,
    status: normalizePlainText(args.status, 16) || undefined,
    tags: normalizeDistillList(args.tags ?? args.tagNames, MAX_TAGS_PER_MEMORY).map(normalizeQueryIntentText).sort(),
    includeCurrent: args.includeCurrent === false ? false : undefined,
    includeSubagents: args.includeSubagents === true ? true : undefined,
    includeArchived: args.includeArchived === false ? false : undefined
  };
  return `${toolName}:${JSON.stringify(relevant)}`;
}

function activeRecallTurn(exec = {}) {
  const callId = normalizePlainText(exec.callId, 128);
  const events = sessionEvents(exec.agent?.session);
  if (callId) {
    const callEvent = events.findLast?.((event) => event.type === 'tool/call' && event.data?.callId === callId);
    if (Number.isSafeInteger(callEvent?.data?.turn)) return callEvent.data.turn;
  }
  const boundary = events.findLast?.((event) => event.type === 'turn/start' || event.type === 'turn/end');
  return Number.isSafeInteger(boundary?.data?.turn) ? boundary.data.turn : -1;
}

function lastHumanMessageText(events) {
  let text = '';
  for (const event of events) {
    if (event.type !== 'user/message' || !isAppendSurfaceEvent(event) || !isHumanSource(event.data?.source)) continue;
    const value = textBlocks(event.data?.content);
    if (value) text = value;
  }
  return text;
}

function activityUserMessageForToolCall(session, callId) {
  const normalizedCallId = normalizePlainText(callId, 128);
  const events = sessionEvents(session);
  const fallback = () => ({ callId: normalizedCallId, turn: undefined, text: lastHumanMessageText(events) });
  if (!normalizedCallId) return fallback();
  const callEvent = events.findLast?.((event) => event.type === 'tool/call' && event.data?.callId === normalizedCallId);
  if (callEvent === undefined) return fallback();
  const callSeq = Number(callEvent?.seq);
  const turn = Number.isSafeInteger(callEvent?.data?.turn) ? callEvent.data.turn : undefined;
  if (!Number.isSafeInteger(callSeq) || turn === undefined) return fallback();
  const start = events.findLast?.((event) => event.type === 'turn/start' && event.data?.turn === turn && Number(event.seq) < callSeq);
  if (start === undefined || !Number.isSafeInteger(Number(start.seq))) return fallback();
  return { callId: normalizedCallId, turn, text: lastHumanMessageText(events.filter((event) => {
    const seq = Number(event.seq);
    return Number.isSafeInteger(seq) && seq > Number(start.seq) && seq < callSeq;
  })) };
}

function activeRecallAlreadySatisfiedText(toolName) {
  return `${toolName} 已在本轮对话中执行过相同查询；请直接使用上一次工具结果回答，不要重复调用。`;
}

/* 工作区绑定键归一化：统一正斜杠、去尾斜杠、小写——Windows 路径的大小写与分隔符漂移免疫。
   写入端（HTTP 路由）与读取端（召回/自动匹配）都过这一把尺子，键永不漂移。 */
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

function autoMatchTextTerms(text) {
  return new Set(extractSearchTerms(normalizeQueryIntentText(text)).map((term) => normalizeHashText(term)).filter((term) => term.length >= 2));
}

function scoreDirectoryNameForAutoMatch(directory, textTerms, compactText) {
  const name = normalizePlainText(directory?.name, MAX_DIRECTORY_NAME_LENGTH);
  if (!name || PROTECTED_MEMORY_DIRECTORY_NAMES.has(name)) return 0;
  const normalizedName = normalizeHashText(name);
  const nameTerms = directoryNameTerms(name).map((term) => normalizeHashText(term)).filter((term) => term.length >= 2);
  let score = 0;
  if (normalizedName && compactText.includes(normalizedName)) score += 28 + Math.min(28, normalizedName.length);
  for (const term of nameTerms) {
    if (textTerms.has(term) || compactText.includes(term)) score += Math.max(6, Math.min(16, term.length * 2));
    else {
      for (const textTerm of textTerms) {
        if (term.includes(textTerm) || textTerm.includes(term)) {
          score += Math.max(3, Math.min(10, Math.min(term.length, textTerm.length) * 2));
          break;
        }
      }
    }
  }
  return score;
}

function autoMatchKeywordTerms(...values) {
  const stop = /^(default|memory|project|the|and|for|with|from|this|that|项目|记忆|会话|对话|开关|按钮|新增|添加|修改|调整|优化|当前|默认|启用|关闭|打开)$/;
  const terms = new Set();
  for (const value of values) {
    for (const term of extractSearchTerms(value)) {
      const normalized = normalizeHashText(term);
      if (normalized.length >= 2 && !stop.test(normalized)) terms.add(normalized);
    }
  }
  return [...terms].slice(0, 80);
}

function scoreMemoryRowForAutoMatch(row, textTerms, compactText) {
  const haystack = normalizeHashText(`${row?.body ?? ''}\n${row?.directory_name ?? ''}\n${row?.tag_names ?? ''}`);
  let score = 0;
  for (const term of textTerms) {
    if (haystack.includes(term)) score += Math.max(4, Math.min(14, term.length * 2));
  }
  for (const term of autoMatchKeywordTerms(row?.directory_name, row?.tag_names, row?.body)) {
    if (textTerms.has(term) || compactText.includes(term)) score += Math.max(6, Math.min(16, term.length * 2));
  }
  return score;
}

function autoMatchNoticeText(matchedDirectories) {
  const names = matchedDirectories.map((directory) => directory.name).filter(Boolean).join('、');
  return `对话自动匹配项目已启用：${names}。这些项目已为当前会话打开“当前会话已启用”开关。`;
}

function directoryNameTerms(name) {
  const normalized = normalizeHashText(name);
  const terms = new Set();
  if (normalized) terms.add(normalized);
  for (const term of extractSearchTerms(name)) terms.add(term.toLocaleLowerCase());
  for (const part of normalized.split(/[^0-9a-z\u3400-\u9fff]+/i)) {
    if (part.length >= 2) terms.add(part);
  }
  return [...terms].filter((term) => !/^(default|memory|project|the|and|for|with)$/.test(term));
}

function scoreDirectoryNameAgainstText(name, text) {
  if (PROTECTED_MEMORY_DIRECTORY_NAMES.has(name)) return 0;
  const haystack = normalizeHashText(text);
  if (!haystack) return 0;
  const normalizedName = normalizeHashText(name);
  let score = 0;
  if (normalizedName && haystack.includes(normalizedName)) score += 24 + Math.min(24, normalizedName.length);
  for (const term of directoryNameTerms(name)) {
    if (term === normalizedName) continue;
    if (haystack.includes(term)) score += Math.max(2, Math.min(10, term.length));
  }
  return score;
}

function guessDirectoryIdByContent(directoryRows, text) {
  let best;
  let bestScore = 0;
  for (const row of directoryRows) {
    const score = scoreDirectoryNameAgainstText(row.name, text);
    if (score > bestScore || (score === bestScore && score > 0 && Number(row.updated_at ?? 0) > Number(best?.updated_at ?? 0))) {
      best = row;
      bestScore = score;
    }
  }
  return bestScore >= 6 ? best?.id : undefined;
}

function lastCompletedTurn(session) {
  const event = sessionEvents(session).findLast((item) => item.type === 'turn/end' && item.data?.reason?.kind === 'completed' && Number.isSafeInteger(item.data?.turn));
  return event?.data?.turn;
}

function estimateTextTokens(text) {
  return Math.ceil(String(text ?? '').length / 4) + 8;
}

function estimateDistillUsage(prompt, output) {
  const inputTokens = estimateTextTokens(prompt);
  const outputTokens = String(output ?? '').trim().length === 0 ? 0 : estimateTextTokens(output);
  return normalizeTokenUsage({ inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, estimated: true });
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

  distillModelOverride() {
    const raw = this.getSetting(MEMORY_SETTING_DISTILL_MODEL_OVERRIDE);
    if (!raw) return undefined;
    try {
      return normalizeModelSelection(JSON.parse(raw));
    } catch (error) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] invalid stored distill model override ignored:`, error);
      return undefined;
    }
  }

  setDistillModelOverride(value) {
    if (value === null || value === undefined) {
      this.db.prepare('DELETE FROM memory_settings WHERE key = ?').run(MEMORY_SETTING_DISTILL_MODEL_OVERRIDE);
      return;
    }
    const selection = normalizeModelSelection(value);
    this.setSetting(MEMORY_SETTING_DISTILL_MODEL_OVERRIDE, JSON.stringify(selection));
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

  setRecallSettings(value) {
    const settings = normalizeRecallSettings(value);
    this.setSetting(MEMORY_SETTING_RECALL_SETTINGS, JSON.stringify(settings));
    return settings;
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
  workspaceBoundDirectoryNames(sessionId) {
    const sid = String(sessionId ?? '');
    if (!sid) return [];
    const map = this.workspaceDirectoryMap();
    if (Object.keys(map).length === 0) return [];
    try {
      const registry = this.ctx.workspaceRegistry;
      if (registry && typeof registry.list === 'function') {
        for (const ws of registry.list()) {
          const ids = Array.isArray(ws?.sessionIds) ? ws.sessionIds.map(String) : [];
          if (!ids.includes(sid)) continue;
          const names = map[normalizeWorkspaceKey(ws?.path)];
          return Array.isArray(names) ? names : [];
        }
      }
    } catch { /* registry 异常按未绑定处理 */ }
    return [];
  }

  setFirstTurnAutoMatch(input = {}) {
    this.setBooleanSetting(MEMORY_SETTING_FIRST_TURN_AUTO_MATCH, input.enabled === true);
  }

  setAllSessionsEnabled(input = {}) {
    const enabled = input.enabled === true;
    this.setBooleanSetting(MEMORY_SETTING_ALL_SESSIONS_ENABLED, enabled);
    if (!enabled) {
      const directoryId = this.ensureDirectory(DEFAULT_MEMORY_DIRECTORY_NAME);
      this.db.prepare('DELETE FROM memory_session_directories WHERE directory_id = ?').run(directoryId);
    }
  }

  setAutoDistill(input = {}) {
    this.setBooleanSetting(MEMORY_SETTING_AUTO_DISTILL, input.enabled !== false);
  }

  /* 只读健康快照（GET /memory/health）：表行数、FTS 一致性、孤儿引用、目录分布、
     生效设置。全程只读不修；表缺失/损坏按 null 报告不抛错——体检本身绝不能把宿主打挂。 */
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
  clearActivityLogs() {
    const removed = this.db.prepare('DELETE FROM memory_activity_logs').run().changes;
    return { removed: Number(removed) || 0 };
  }

  beginActivity(kind, details = {}) {
    this.reapStuckActivities();
    const activity = { id: id('activity'), kind, status: 'running', triggerKind: ['auto', 'tool'].includes(details.triggerKind) ? details.triggerKind : 'manual', ...details, sessionTitle: details.sessionTitle || '', startedAt: now(), updatedAt: now() };
    this.activeActivities.set(activity.id, activity);
    return activity;
  }

  /* 进行中活动兜底清理：正常路径由 finishActivity 收尾，但异常逃逸（finishActivity 之外的
     未捕获分支）、插件热重载残留等会让条目永久留在内存 Map 里，"进行"列表无法自愈。
     按 ACTIVITY_STUCK_TIMEOUT_MS 扫描，超时条目按失败落库并移出；beginActivity 与
     读取 progress 快照前各触发一次，无需后台定时器。 */
  reapStuckActivities() {
    if (this.activeActivities.size === 0) return;
    const deadline = now() - ACTIVITY_STUCK_TIMEOUT_MS;
    for (const activity of [...this.activeActivities.values()]) {
      if (Number(activity.startedAt ?? 0) > deadline) continue;
      this.finishActivity(activity, 'failed', { errorCode: 'stuck-timeout', errorMessage: `activity stuck for over ${Math.round(ACTIVITY_STUCK_TIMEOUT_MS / 60000)} minutes and was reaped` });
    }
  }

  finishActivity(activity, outcome, details = {}) {
    if (!activity) return;
    this.activeActivities.delete(activity.id);
    if (activity.stuckReaped === true) return; /* 已被兜底清理落库（failed/stuck-timeout），挂起的原路径迟到完成时不再重复写一条 */
    const triggerKind = ['auto', 'tool'].includes(activity.triggerKind) ? activity.triggerKind : 'manual';
    try {
      this.db.prepare(`INSERT INTO memory_activity_logs (id, kind, outcome, session_id, turn, call_id, memory_id, summary, error_code, error_message, session_title, trigger_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(activity.id, activity.kind, outcome, activity.sessionId ?? null, activity.turn ?? null, activity.callId ?? null, details.memoryId ?? activity.memoryId ?? null, details.summary ?? activity.summary ?? null, details.errorCode ?? null, details.errorMessage ?? null, activity.sessionTitle || null, triggerKind, now());
    } catch (error) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] activity log write failed:`, error);
    } finally {
      if (outcome === 'failed' && details.errorCode === 'stuck-timeout') {
        activity.stuckReaped = true; /* 兜底落库成功后打标，拦截原路径迟到的重复 finishActivity */
      }
    }
  }

  activitySnapshot(view = 'progress', limit = 50, before) {
    if (view === 'progress') {
      this.reapStuckActivities();
      const items = [...this.activeActivities.values()];
      return { items, count: items.length, hasMore: false, nextBefore: null };
    }
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
    const rows = this.db.prepare('SELECT * FROM memory_activity_logs WHERE (? IS NULL OR created_at < ?) ORDER BY created_at DESC LIMIT ?').all(before ?? null, before ?? null, safeLimit + 1);
    const items = rows.slice(0, safeLimit).map((row) => ({ id: row.id, kind: row.kind, outcome: row.outcome, sessionId: row.session_id, sessionTitle: row.session_title || '', turn: row.turn, memoryId: row.memory_id, summary: row.summary, errorCode: row.error_code, errorMessage: row.error_message, triggerKind: ['auto', 'tool'].includes(row.trigger_kind) ? row.trigger_kind : 'manual', createdAt: row.created_at }));
    return { items, hasMore: rows.length > safeLimit, nextBefore: items.at(-1)?.createdAt ?? null };
  }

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

  reindexMemory(memoryId) {
    if (this.ftsRebuilding) {
      /* 后台重建进行中：挂起单行索引，由重建收尾统一处理 */
      this.ftsPendingOps.set(memoryId, 'index');
      return;
    }
    if (!this.ftsAvailable) return;
    try {
      const row = this.db.prepare(`
        SELECT m.id, m.body, d.name AS directory_name,
          COALESCE((SELECT GROUP_CONCAT(t.name, ' ') FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_names
        FROM memories m JOIN memory_directories d ON d.id = m.directory_id
        WHERE m.id = ?
      `).get(memoryId);
      this.db.prepare('DELETE FROM memory_fts WHERE id = ?').run(memoryId);
      if (row !== undefined) this.db.prepare('INSERT INTO memory_fts (id, body, tokens, tags, directory) VALUES (?, ?, ?, ?, ?)').run(row.id, row.body, ftsTokensFor(row.body, row.tag_names ?? '', row.directory_name ?? ''), row.tag_names ?? '', row.directory_name ?? '');
    } catch (error) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory FTS row update failed; rebuilding index:`, error);
      this.startFtsRebuild();
    }
  }

  snapshot(sessionId = '') {
    const sid = typeof sessionId === 'string' ? sessionId : '';
    const allSessions = this.allSessionsEnabled();
    const directories = this.db.prepare(`
      SELECT d.*,
        (SELECT COUNT(*) FROM memories m WHERE m.directory_id = d.id) AS memory_count,
        (SELECT COUNT(*) FROM memories m WHERE m.directory_id = d.id AND m.status = 'active') AS active_memory_count,
        (SELECT enabled FROM memory_session_directories s WHERE s.session_id = ? AND s.directory_id = d.id) AS manual_enabled
      FROM memory_directories d
      ORDER BY CASE d.name WHEN 'default' THEN 0 ELSE 1 END, d.updated_at DESC, lower(d.name) ASC
    `).all(sid).map((row) => {
      const allSessionsForSession = allSessions && row.name === DEFAULT_MEMORY_DIRECTORY_NAME;
      const manualEnabled = allSessionsForSession || Number(row.manual_enabled) === 1;
      return {
        id: row.id,
        name: row.name,
        remark: normalizeDirectoryRemark(row.remark),
        autoForSession: false,
        allSessionsForSession,
        manualEnabled,
        enabledForSession: manualEnabled,
        memoryCount: Number(row.memory_count) || 0,
        activeMemoryCount: Number(row.active_memory_count) || 0,
        protected: false, /* default 只读限制已解除：与其他项目一样可改名；空项目可删除。 */
        createdAt: Number(row.created_at) || 0,
        updatedAt: Number(row.updated_at) || 0
      };
    });
    const presetTagOrder = new Map(MEMORY_PRESET_TAGS.map((tag, index) => [tag, index]));
    const tags = this.db.prepare('SELECT id, name, preset, status, created_at, updated_at FROM memory_tags').all().map((row) => ({
      id: row.id,
      name: row.name,
      preset: row.preset === 1,
      status: row.preset === 1 ? 'active' : normalizeStatus(row.status, 'active'),
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0
    })).sort((left, right) => {
      if (left.preset !== right.preset) return left.preset ? -1 : 1;
      if (left.preset && right.preset) return (presetTagOrder.get(left.name) ?? 999) - (presetTagOrder.get(right.name) ?? 999);
      if (left.status !== right.status) return left.status === 'active' ? -1 : 1;
      return left.name.localeCompare(right.name, undefined, { sensitivity: 'base' });
    });
    const activeTagIdByName = new Map(tags.filter((tag) => tag.status === 'active').map((tag) => [tag.name, tag.id]));
    const persistedRows = this.db.prepare(`
      SELECT m.*, d.name AS directory_name,
        COALESCE((SELECT GROUP_CONCAT(t.id, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_ids,
        COALESCE((SELECT GROUP_CONCAT(t.name, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_names
      FROM memories m JOIN memory_directories d ON d.id = m.directory_id
      ORDER BY m.updated_at DESC
      LIMIT ?
    `).all(MAX_SNAPSHOT_MEMORIES);
    const memories = persistedRows.map((row) => memoryFromRow(row, true));
    for (const item of this.ephemeral.values()) {
      memories.push({
        id: item.id,
        persisted: false,
        text: item.text,
        status: normalizeStatus(item.status),
        directoryId: item.directoryId ?? null,
        directoryName: item.directoryName ?? null,
        tagIds: item.tags.map((tag) => activeTagIdByName.get(tag)).filter(Boolean),
        tags: item.tags.filter((tag) => activeTagIdByName.has(tag)),
        sourceSessionId: item.sourceSessionId,
        sourceSessionTitle: item.sourceSessionTitle,
        sourceTurn: item.sourceTurn,
        distillUsage: item.distillUsage,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        lastRecalledAt: item.lastRecalledAt ?? 0,
        creationMethod: normalizeCreationMethod(item.creationMethod)
      });
    }
    memories.sort((left, right) => right.updatedAt - left.updatedAt || String(left.id).localeCompare(String(right.id)));
    return {
      dbPath: this.dbPath,
      ftsEnabled: this.ftsAvailable,
      ftsMode: this.ftsMode,
      bm25Enabled: this.ftsAvailable,
      presetTags: MEMORY_PRESET_TAGS,
      autoDistillEnabled: this.autoDistillEnabled(),
      allSessionsDirectoryEnabled: allSessions,
      firstTurnAutoMatchEnabled: this.autoMatchEnabled(),
      workspaceBindingEnabled: this.workspaceBindingEnabled(),
      workspaceBindingMap: this.workspaceDirectoryMap(),
      distillModelOverride: this.distillModelOverride() ?? null,
      recallSettings: this.recallSettings(),
      sessionId: sid,
      directories,
      tags,
      memories
    };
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

  createDirectory(input = {}) {
    const activity = this.beginActivity('directory_create', { sessionTitle: '', summary: activitySummaryText(input.name), triggerKind: 'manual' });
    try {
      const directoryId = this.ensureDirectory(input.name, input.remark);
      this.finishActivity(activity, 'success', { summary: activitySummaryText(this.db.prepare('SELECT name FROM memory_directories WHERE id = ?').get(directoryId)?.name || input.name) });
    } catch (error) {
      this.finishActivity(activity, 'failed', { errorCode: error?.code, errorMessage: error?.message || String(error) });
      throw error;
    }
  }

  updateDirectory(input = {}) {
    const directoryId = normalizePlainText(input.directoryId, 128);
    const existing = this.db.prepare('SELECT * FROM memory_directories WHERE id = ?').get(directoryId);
    if (existing === undefined) throw new MemoryError('directory-not-found', 'directory was not found', 404);
    const nextName = input.name === undefined ? existing.name : normalizeDirectoryName(input.name);
    /* remark 未提供时保持原值；提供空串即清空备注。 */
    const nextRemark = input.remark === undefined ? normalizeDirectoryRemark(existing.remark) : normalizeDirectoryRemark(input.remark);
    const renamed = nextName !== existing.name;
    const remarkChanged = nextRemark !== normalizeDirectoryRemark(existing.remark);
    const summary = renamed ? `${existing.name} → ${nextName}` : nextName;
    const activity = this.beginActivity('directory_update', { sessionTitle: '', summary: activitySummaryText(summary), triggerKind: 'manual' });
    try {
      this.db.prepare('UPDATE memory_directories SET name = ?, remark = ?, auto_session_ids = ?, updated_at = ? WHERE id = ?')
        .run(nextName, nextRemark, '[]', now(), directoryId);
      this.startFtsRebuild();
      this.finishActivity(activity, 'success', { summary: activitySummaryText(remarkChanged && !renamed ? `${summary}（备注已更新）` : summary) });
    } catch (error) {
      this.finishActivity(activity, 'failed', { errorCode: error?.code, errorMessage: error?.message || String(error) });
      throw error;
    }
  }

  deleteDirectory(input = {}) {
    const directoryId = normalizePlainText(input.directoryId, 128);
    const directory = this.db.prepare('SELECT * FROM memory_directories WHERE id = ?').get(directoryId);
    if (directory === undefined) throw new MemoryError('directory-not-found', 'directory was not found', 404);
    /* 用户明确确认「项目连同记忆一起删」后级联删除（UI 有二次确认）。
       顺序：FTS 条目 → 标签关联 → 记忆 → 会话启用关系 → 项目，避免留下孤儿引用。 */
    const count = Number(this.db.prepare('SELECT COUNT(*) AS count FROM memories WHERE directory_id = ?').get(directoryId)?.count) || 0;
    const activity = this.beginActivity('directory_delete', { sessionTitle: '', summary: activitySummaryText(`${directory.name}（含 ${count} 条记忆）`), triggerKind: 'manual' });
    try {
      this.db.prepare('DELETE FROM memory_fts WHERE id IN (SELECT id FROM memories WHERE directory_id = ?)').run(directoryId);
      this.db.prepare('DELETE FROM memory_tag_links WHERE memory_id IN (SELECT id FROM memories WHERE directory_id = ?)').run(directoryId);
      this.db.prepare('DELETE FROM memories WHERE directory_id = ?').run(directoryId);
      this.db.prepare('DELETE FROM memory_session_directories WHERE directory_id = ?').run(directoryId);
      this.db.prepare('DELETE FROM memory_directories WHERE id = ?').run(directoryId);
      this.startFtsRebuild();
      this.finishActivity(activity, 'success');
    } catch (error) {
      this.finishActivity(activity, 'failed', { errorCode: error?.code, errorMessage: error?.message || String(error) });
      throw error;
    }
  }

  /* 复用优先的标签落库：避免"蒸馏"/"蒸馏逻辑"这类同义碎片各占一个标签。
     判定保守化——仅当一个是另一个的子串且短者长度 ≥3、长度差 ≤2 时视为同一标签，
     防止过短标签（UI、tag）吞并无关标签，也避免把"UI样式"与"性能优化"误合并。
     只在"本次待建标签 vs 库中已有标签"之间判断，不回溯合并历史标签。 */
  reuseTagName(name) {
    const existing = this.db.prepare("SELECT name FROM memory_tags WHERE status = 'active'").all().map((row) => row.name).filter(Boolean);
    if (existing.includes(name)) return name;
    for (const candidate of existing) {
      const shorter = candidate.length <= name.length ? candidate : name;
      const longer = shorter === candidate ? name : candidate;
      if (shorter.length < TAG_REUSE_MIN_CHARS) continue;
      if (longer.length - shorter.length > TAG_REUSE_MAX_LENGTH_DELTA) continue;
      if (longer.includes(shorter)) return candidate;
    }
    return name;
  }

  ensureTags(tagNames) {
    const requested = uniqueStrings(tagNames, MAX_TAGS_PER_MEMORY).map(normalizeTagName).filter(Boolean);
    const names = [...new Set(requested.map((name) => this.reuseTagName(name)))];
    const stamp = now();
    const insert = this.db.prepare("INSERT OR IGNORE INTO memory_tags (id, name, preset, status, created_at, updated_at) VALUES (?, ?, 0, 'active', ?, ?)");
    for (const tag of names) insert.run(id('tag'), tag, stamp, stamp);
    if (names.length === 0) return [];
    const rows = names.map((tag) => this.db.prepare("SELECT id, name FROM memory_tags WHERE name = ? AND status = 'active'").get(tag)).filter(Boolean);
    return rows.map((row) => ({ id: row.id, name: row.name }));
  }

  createTag(input = {}) {
    const name = normalizeTagName(input.name);
    if (!name) throw new MemoryError('invalid-tag-name', 'tag name must not be empty');
    const existing = this.db.prepare("SELECT id FROM memory_tags WHERE name = ? AND status = 'active'").get(name);
    const activity = this.beginActivity('tag_create', { sessionTitle: '', summary: activitySummaryText(name), triggerKind: 'manual' });
    try {
      this.ensureTags([name]);
      this.finishActivity(activity, existing !== undefined ? 'duplicate' : 'success');
    } catch (error) {
      this.finishActivity(activity, 'failed', { errorCode: error?.code, errorMessage: error?.message || String(error) });
      throw error;
    }
  }

  setTagStatus(input = {}) {
    const tagId = normalizePlainText(input.tagId, 128);
    const row = this.db.prepare('SELECT * FROM memory_tags WHERE id = ?').get(tagId);
    if (row === undefined) throw new MemoryError('tag-not-found', 'tag was not found', 404);
    if (row.preset === 1) return;
    const nextStatus = normalizeStatus(input.status, 'active');
    const statusText = { active: '已启用', inactive: '已停用' };
    const summary = `${row.name}：${statusText[row.status] || row.status} → ${statusText[nextStatus] || nextStatus}`;
    const activity = this.beginActivity('tag_update', { sessionTitle: '', summary: activitySummaryText(summary), triggerKind: 'manual' });
    try {
      this.db.prepare('UPDATE memory_tags SET status = ?, updated_at = ? WHERE id = ?').run(nextStatus, now(), tagId);
      this.startFtsRebuild();
      this.finishActivity(activity, 'success', { summary: activitySummaryText(summary) });
    } catch (error) {
      this.finishActivity(activity, 'failed', { errorCode: error?.code, errorMessage: error?.message || String(error) });
      throw error;
    }
  }

  deleteTag(input = {}) {
    const tagId = normalizePlainText(input.tagId, 128);
    const row = this.db.prepare('SELECT * FROM memory_tags WHERE id = ?').get(tagId);
    if (row === undefined) throw new MemoryError('tag-not-found', 'tag was not found', 404);
    if (row.preset === 1) throw new MemoryError('preset-tag-readonly', 'preset tags cannot be deleted');
    const activity = this.beginActivity('tag_delete', { sessionTitle: '', summary: activitySummaryText(row.name), triggerKind: 'manual' });
    try {
      this.db.prepare('DELETE FROM memory_tags WHERE id = ?').run(tagId);
      this.startFtsRebuild();
      this.finishActivity(activity, 'success');
    } catch (error) {
      this.finishActivity(activity, 'failed', { errorCode: error?.code, errorMessage: error?.message || String(error) });
      throw error;
    }
  }

  setMemoryTags(memoryId, tagNames) {
    const tags = this.ensureTags(tagNames);
    this.db.prepare('DELETE FROM memory_tag_links WHERE memory_id = ?').run(memoryId);
    const insert = this.db.prepare('INSERT OR IGNORE INTO memory_tag_links (memory_id, tag_id) VALUES (?, ?)');
    for (const tag of tags.slice(0, MAX_TAGS_PER_MEMORY)) insert.run(memoryId, tag.id);
  }

  persistentByHash(hash) {
    return this.db.prepare('SELECT id FROM memories WHERE content_hash = ?').get(hash)?.id;
  }

  /* ── 临时记忆落盘（2026-12-03，修「蒸馏产物重启即丢」）──────────────────
     历史行为：自动蒸馏产物只进 this.ephemeral 内存 Map，重启即蒸发（312 次蒸馏
     几乎零存活）。现在写通 memory_ephemeral 表：增/改/删四处同步落盘，启动时
     hydrateEphemeral 回灌 Map——行为零变化（UI「临时」tab、段2 召回照旧），只是不再丢。 */
  ephemeralToRow(item) {
    return {
      id: item.id,
      directory_id: item.directoryId ?? null,
      directory_name: item.directoryName ?? null,
      body: item.text,
      status: item.status,
      content_hash: item.hash,
      tags: JSON.stringify(item.tags ?? []),
      source_session_id: item.sourceSessionId ?? null,
      source_session_title: item.sourceSessionTitle ?? null,
      source_turn: Number.isSafeInteger(item.sourceTurn) ? item.sourceTurn : null,
      creation_method: item.creationMethod ?? '',
      distill_usage: item.distillUsage === undefined ? null : JSON.stringify(item.distillUsage),
      created_at: item.createdAt,
      updated_at: item.updatedAt,
      last_recalled_at: item.lastRecalledAt ?? 0
    };
  }
  ephemeralSync(item) {
    try {
      this.db.prepare(`INSERT INTO memory_ephemeral (id, directory_id, directory_name, body, status, content_hash, tags, source_session_id, source_session_title, source_turn, creation_method, distill_usage, created_at, updated_at, last_recalled_at)
        VALUES (@id, @directory_id, @directory_name, @body, @status, @content_hash, @tags, @source_session_id, @source_session_title, @source_turn, @creation_method, @distill_usage, @created_at, @updated_at, @last_recalled_at)
        ON CONFLICT(id) DO UPDATE SET
          directory_id=@directory_id, directory_name=@directory_name, body=@body, status=@status, content_hash=@content_hash,
          tags=@tags, source_session_id=@source_session_id, source_session_title=@source_session_title, source_turn=@source_turn,
          creation_method=@creation_method, distill_usage=@distill_usage, updated_at=@updated_at, last_recalled_at=@last_recalled_at`)
        .run(this.ephemeralToRow(item));
    } catch (error) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] ephemeral sync failed:`, error);
    }
  }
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

  addEphemeralMemory({ text, tags, session, sourceTurn, distillUsage, directoryId, creationMethod }) {
    const body = normalizePlainText(text, Number.MAX_SAFE_INTEGER);
    if (body.length < 6) return { status: 'skipped', reason: 'memory-too-short' };
    const hash = memoryHash(body);
    const persistentId = this.persistentByHash(hash);
    if (persistentId !== undefined) return { status: 'duplicate', memoryId: persistentId };
    for (const item of this.ephemeral.values()) {
      if (item.hash === hash) {
        item.updatedAt = now();
        const distilled = normalizeTokenUsage(distillUsage);
        if (distilled !== undefined) item.distillUsage = distilled;
        if (!item.creationMethod) item.creationMethod = normalizeCreationMethod(creationMethod);
        if (Number.isSafeInteger(sourceTurn)) item.sourceTurn = sourceTurn;
        this.ephemeralSync(item);
        return { status: 'duplicate', memoryId: item.id };
      }
    }
    const stamp = now();
    const resolvedDirectoryId = directoryId ? this.resolveToolDirectoryId({ directoryId }, String(session.id), body) : this.resolveToolDirectoryId({}, String(session.id), body);
    const directory = this.db.prepare('SELECT id, name FROM memory_directories WHERE id = ?').get(resolvedDirectoryId);
    const item = {
      id: id('mem'),
      text: body,
      tags: normalizeTagNames(tags, body),
      status: structuredMemoryText(body) ? 'active' : 'inactive',
      directoryId: directory?.id ?? null,
      directoryName: directory?.name ?? null,
      hash,
      sourceSessionId: String(session.id),
      sourceSessionTitle: sessionTitle(session),
      sourceTurn: Number.isSafeInteger(sourceTurn) ? sourceTurn : undefined,
       creationMethod: normalizeCreationMethod(creationMethod),
      distillUsage: normalizeTokenUsage(distillUsage),
      createdAt: stamp,
      updatedAt: stamp,
      lastRecalledAt: 0
    };
    this.ephemeral.set(item.id, item);
    this.ephemeralSync(item);
    return { status: 'created', memoryId: item.id, directoryId: item.directoryId ?? null };
  }

  createMemory(input = {}, options = {}) {
    const activity = options.logActivity === true ? this.beginActivity('memory_add', { sessionId: '', sessionTitle: '', summary: activitySummaryText(input.text), triggerKind: 'manual' }) : null;
    try {
      const directoryId = normalizePlainText(input.directoryId, 128);
      const directory = this.db.prepare('SELECT id FROM memory_directories WHERE id = ?').get(directoryId);
      if (directory === undefined) throw new MemoryError('directory-not-found', 'directory was not found', 404);
      const body = normalizeMemoryBodyForWrite(input.text);
      if (body.length < 6) throw new MemoryError('invalid-memory-text', 'memory text must not be empty');
      const hash = memoryHash(body);
      const duplicate = this.persistentByHash(hash);
      if (duplicate !== undefined) {
        this.finishActivity(activity, 'duplicate', { memoryId: duplicate, summary: activitySummaryText(body) });
        return duplicate;
      }
      const stamp = now();
      const persistentId = id('mem');
      /* UI 手动新建默认 manual；仅供未来导入入口以 options.creationMethod 显式标记 import。 */
      const creationMethod = normalizeCreationMethod(options.creationMethod) || 'manual';
      this.db.prepare('INSERT INTO memories (id, directory_id, body, status, content_hash, creation_method, created_at, updated_at, last_recalled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)')
        .run(persistentId, directoryId, body, normalizeStatus(input.status, 'active'), hash, creationMethod, stamp, stamp);
      this.setMemoryTags(persistentId, Array.isArray(input.tagNames) ? input.tagNames : []);
      this.reindexMemory(persistentId);
      this.finishActivity(activity, 'success', { memoryId: persistentId, summary: activitySummaryText(body) });
      return persistentId;
    } catch (error) {
      this.finishActivity(activity, 'failed', { errorCode: error?.code, errorMessage: error?.message || String(error) });
      throw error;
    }
  }

  persistMemory(input = {}, options = {}) {
    const activity = options.logActivity === true ? this.beginActivity('memory_add', { sessionId: '', sessionTitle: '', summary: activitySummaryText(input.text), triggerKind: 'manual' }) : null;
    try {
      const memoryId = normalizePlainText(input.memoryId, 128);
      const item = this.ephemeral.get(memoryId);
      if (item === undefined) throw new MemoryError('ephemeral-memory-not-found', 'ephemeral memory was not found', 404);
      if (activity !== null) {
        activity.sessionId = String(item.sourceSessionId || '');
        activity.sessionTitle = String(item.sourceSessionTitle || '');
      }
      const body = normalizeMemoryBodyForWrite(input.text ?? item.text);
      if (body.length < 6) throw new MemoryError('invalid-memory-text', 'memory text must not be empty');
      const directoryId = input.directoryId ? normalizePlainText(input.directoryId, 128) : this.resolveToolDirectoryId(input, item.sourceSessionId, body);
      const directory = this.db.prepare('SELECT id FROM memory_directories WHERE id = ?').get(directoryId);
      if (directory === undefined) throw new MemoryError('directory-not-found', 'directory was not found', 404);
      const hash = memoryHash(body);
      const duplicate = this.persistentByHash(hash);
      if (duplicate !== undefined) {
        this.ephemeral.delete(memoryId);
        this.ephemeralUnsync(memoryId);
        this.finishActivity(activity, 'duplicate', { memoryId: duplicate, summary: activitySummaryText(body) });
        return duplicate;
      }
      const tagNames = Array.isArray(input.tagNames) ? input.tagNames : item.tags;
      const stamp = now();
      const persistentId = id('mem');
      /* 临时记忆转正：创建方式与 last_recalled_at 均随迁，保留最初来源。 */
      this.db.prepare('INSERT INTO memories (id, directory_id, body, status, content_hash, creation_method, created_at, updated_at, last_recalled_at, pinned) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(persistentId, directoryId, body, normalizeStatus(input.status, 'active'), hash, normalizeCreationMethod(item.creationMethod), stamp, stamp, Number(item.lastRecalledAt) || 0, input.pinned === true ? 1 : 0);
      this.setMemoryTags(persistentId, tagNames);
      this.reindexMemory(persistentId);
      /* 蒸馏记忆转正：用量行的 memory_id 回填为持久化 id（原为临时 id） */
      try {
        this.db.prepare("UPDATE memory_token_usage SET memory_id = ? WHERE memory_id = ? AND kind IN ('auto-distill', 'manual-distill')").run(persistentId, memoryId);
      } catch (error) {
        this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory token usage relink failed:`, error);
      }
      this.ephemeral.delete(memoryId);
      this.ephemeralUnsync(memoryId);
      this.finishActivity(activity, 'success', { memoryId: persistentId, summary: activitySummaryText(body) });
      return persistentId;
    } catch (error) {
      this.finishActivity(activity, 'failed', { errorCode: error?.code, errorMessage: error?.message || String(error) });
      throw error;
    }
  }

  updateMemory(input = {}, options = {}) {
    const memoryId = normalizePlainText(input.memoryId, 128);
    const ephemeral = this.ephemeral.get(memoryId);
    const manualActivity = options.logActivity === true ? this.beginActivity('memory_update', { memoryId, sessionId: ephemeral !== undefined ? String(ephemeral.sourceSessionId || '') : '', sessionTitle: ephemeral !== undefined ? String(ephemeral.sourceSessionTitle || '') : options.sessionTitle || '', summary: '' }) : null;
    if (ephemeral !== undefined) {
      try {
        if (input.text !== undefined) {
          const text = normalizeMemoryBodyForWrite(input.text);
          if (text.length < 6) throw new MemoryError('invalid-memory-text', 'memory text must not be empty');
          ephemeral.text = text;
          ephemeral.hash = memoryHash(text);
        }
        if (input.status !== undefined) ephemeral.status = normalizeStatus(input.status, ephemeral.status);
        if (Array.isArray(input.tagNames)) ephemeral.tags = uniqueStrings(input.tagNames, MAX_TAGS_PER_MEMORY).map(normalizeTagName).filter(Boolean);
        ephemeral.updatedAt = now();
        this.ephemeralSync(ephemeral);
        this.finishActivity(manualActivity, 'success', { memoryId, summary: activitySummaryText(ephemeral.text || '') });
      } catch (error) {
        this.finishActivity(manualActivity, 'failed', { memoryId, errorCode: error?.code, errorMessage: error?.message || String(error) });
        throw error;
      }
      return;
    }
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(memoryId);
    if (row === undefined) {
      this.finishActivity(manualActivity, 'failed', { memoryId, errorCode: 'memory-not-found', errorMessage: 'memory was not found' });
      throw new MemoryError('memory-not-found', 'memory was not found', 404);
    }
    try {
      const body = input.text === undefined ? row.body : normalizeMemoryBodyForWrite(input.text);
      if (body.length < 6) throw new MemoryError('invalid-memory-text', 'memory text must not be empty');
      const hash = memoryHash(body);
      const duplicate = this.persistentByHash(hash);
      if (duplicate !== undefined && duplicate !== memoryId) throw new MemoryError('duplicate-memory', 'a memory with the same text already exists', 409);
      const directoryId = input.directoryId === undefined ? row.directory_id : normalizePlainText(input.directoryId, 128);
      if (this.db.prepare('SELECT id FROM memory_directories WHERE id = ?').get(directoryId) === undefined) throw new MemoryError('directory-not-found', 'directory was not found', 404);
      const status = normalizeStatus(input.status, row.status);
      const pinned = input.pinned === undefined ? (Number(row.pinned) === 1 ? 1 : 0) : (input.pinned === true ? 1 : 0);
      this.db.prepare('UPDATE memories SET directory_id = ?, body = ?, status = ?, content_hash = ?, pinned = ?, updated_at = ? WHERE id = ?')
        .run(directoryId, body, status, hash, pinned, now(), memoryId);
      if (Array.isArray(input.tagNames)) this.setMemoryTags(memoryId, input.tagNames);
      this.reindexMemory(memoryId);
      this.finishActivity(manualActivity, 'success', { memoryId, summary: activitySummaryText(body) });
    } catch (error) {
      this.finishActivity(manualActivity, 'failed', { memoryId, errorCode: error?.code, errorMessage: error?.message || String(error) });
      throw error;
    }
  }

  deleteMemory(input = {}) {
    const memoryId = normalizePlainText(input.memoryId, 128);
    const ephemeral = this.ephemeral.get(memoryId);
    if (ephemeral !== undefined) {
      const activity = this.beginActivity('memory_delete', { memoryId, sessionId: String(ephemeral.sourceSessionId || ''), sessionTitle: String(ephemeral.sourceSessionTitle || ''), summary: activitySummaryText(ephemeral.text || ''), triggerKind: 'manual' });
      try {
        this.ephemeral.delete(memoryId);
        this.ephemeralUnsync(memoryId);
        this.finishActivity(activity, 'success');
      } catch (error) {
        this.finishActivity(activity, 'failed', { errorCode: error?.code, errorMessage: error?.message || String(error) });
        throw error;
      }
      return;
    }
    const old = this.db.prepare('SELECT m.id, m.body, d.name AS directory_name FROM memories m LEFT JOIN memory_directories d ON d.id = m.directory_id WHERE m.id = ?').get(memoryId);
    if (old === undefined) return;
    const activity = this.beginActivity('memory_delete', { memoryId, sessionTitle: '', summary: activitySummaryText(old.body || ''), triggerKind: 'manual' });
    try {
      this.db.prepare('DELETE FROM memories WHERE id = ?').run(memoryId);
      if (this.ftsRebuilding) {
        this.ftsPendingOps.set(memoryId, 'delete');
      } else if (this.ftsAvailable) {
        try { this.db.prepare('DELETE FROM memory_fts WHERE id = ?').run(memoryId); }
        catch { this.startFtsRebuild(); }
      }
      this.finishActivity(activity, 'success', { memoryId, summary: activitySummaryText(old.body || '') });
    } catch (error) {
      this.finishActivity(activity, 'failed', { memoryId, errorCode: error?.code, errorMessage: error?.message || String(error) });
      throw error;
    }
  }

  setSessionDirectory(input = {}) {
    const sessionId = normalizePlainText(input.sessionId, 128);
    if (!SESSION_ID_RE.test(sessionId)) throw new MemoryError('invalid-session-id', 'sessionId is invalid');
    const directoryId = normalizePlainText(input.directoryId, 128);
    const directory = this.db.prepare('SELECT id, name FROM memory_directories WHERE id = ?').get(directoryId);
    if (directory === undefined) throw new MemoryError('directory-not-found', 'directory was not found', 404);
    if (directory.name === DEFAULT_MEMORY_DIRECTORY_NAME && this.allSessionsEnabled() && input.enabled !== true) return;
    if (input.enabled === true) {
      const stamp = now();
      this.db.prepare(`
        INSERT INTO memory_session_directories (session_id, directory_id, enabled, created_at, updated_at)
        VALUES (?, ?, 1, ?, ?)
        ON CONFLICT(session_id, directory_id) DO UPDATE SET enabled = 1, updated_at = excluded.updated_at
      `).run(sessionId, directoryId, stamp, stamp);
    } else {
      this.db.prepare('DELETE FROM memory_session_directories WHERE session_id = ? AND directory_id = ?').run(sessionId, directoryId);
    }
  }

  enabledDirectoryIds(sessionId) {
    const sid = String(sessionId ?? '');
    if (!sid) return [];
    const rows = this.db.prepare(`
      SELECT d.id, d.name,
        (SELECT enabled FROM memory_session_directories s WHERE s.session_id = ? AND s.directory_id = d.id) AS manual_enabled
      FROM memory_directories d
    `).all(sid);
    /* 项目级工作区归属（2026-11-23 用户最终拍板）：
       给项目选过工作区 → 该项目仅在这些工作区生效；在其他工作区被过滤。
       没选工作区的项目 → 不受限制，仍按 default/会话启用等原规则。
       不再要求任何总开关；项目有绑定表即自动生效。 */
    const allSessions = this.allSessionsEnabled();
    const enabled = rows.filter((row) => (allSessions && row.name === DEFAULT_MEMORY_DIRECTORY_NAME) || Number(row.manual_enabled) === 1).map((row) => row.id);
    const boundNames = this.workspaceBoundDirectoryNames(sid);
    const allowed = new Set(enabled);
    for (const name of boundNames) {
      const row = rows.find((entry) => entry.name === name);
      if (row) allowed.add(row.id);
    }
    const bindingMap = this.workspaceDirectoryMap();
    const scopedNames = new Set(Object.values(bindingMap).flat());
    if (scopedNames.size === 0) return [...allowed];
    return [...allowed].filter((directoryId) => {
      const row = rows.find((entry) => entry.id === directoryId);
      return !row || !scopedNames.has(row.name) || boundNames.includes(row.name);
    });
  }

  customTagCandidateRows(directoryIds, customContext, options = {}) {
    if (!Array.isArray(directoryIds) || directoryIds.length === 0 || !customTagContextHasQuery(customContext)) return [];
    const matchedTags = this.db.prepare("SELECT id, name FROM memory_tags WHERE preset = 0 AND status = 'active'").all()
      .map((row) => ({ ...row, match_weight: customTagNameWeight(row.name, customContext) }))
      .filter((row) => row.match_weight > 0)
      .sort((left, right) => right.match_weight - left.match_weight || String(left.name).localeCompare(String(right.name)))
      .slice(0, CUSTOM_TAG_MAX_MATCHES);
    if (matchedTags.length === 0) return [];
    const directoryPlaceholders = directoryIds.map(() => '?').join(', ');
    const tagPlaceholders = matchedTags.map(() => '?').join(', ');
    const status = normalizePlainText(options.status, 16);
    const statusSql = status && status !== 'all' ? 'AND m.status = ?' : '';
    const statusArgs = status && status !== 'all' ? [normalizeStatus(status, 'active')] : [];
    const timeRange = options.timeRange;
    const timeSql = timeRange !== undefined ? 'AND ((m.created_at >= ? AND m.created_at < ?) OR (m.updated_at >= ? AND m.updated_at < ?))' : '';
    const timeArgs = timeRange !== undefined ? [timeRange.start, timeRange.end, timeRange.start, timeRange.end] : [];
    return this.db.prepare(`
      SELECT m.*, d.name AS directory_name,
        COALESCE((SELECT GROUP_CONCAT(t.id, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_ids,
        COALESCE((SELECT GROUP_CONCAT(t.name, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_names,
        0 AS rank
      FROM memories m JOIN memory_directories d ON d.id = m.directory_id
      WHERE m.directory_id IN (${directoryPlaceholders}) ${statusSql} ${timeSql}
        AND EXISTS (SELECT 1 FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active' AND l.tag_id IN (${tagPlaceholders}))
    `).all(...directoryIds, ...statusArgs, ...timeArgs, ...matchedTags.map((row) => row.id));
  }

  /* 段1 底色候选：按第一档标签名无条件拉取已启用目录下的永久记忆，不经过 FTS 字面命中
     与查询相关性准入。理由：底色记忆的身份已由「目录（项目）归属 + 第一档标签」两者确认，
     段1 席位（5）独立于其它段，数量通常远小于席位；再叠加相关性筛选会把已确认归属的
     记忆误挡在场外（FTS 只匹配 tokens/tags/directory 三列，正文不参与，易漏召）。
     返回行 rank=0（无 BM25 信息），段1 竞争仍按结构分/画像分/时间分排序。 */
  bottomTagCandidateRows(directoryIds, activeTagNames, options = {}) {
    if (!Array.isArray(directoryIds) || directoryIds.length === 0) return [];
    const names = [...STABLE_TIER1_TAGS].filter((name) => activeTagNames.has(name));
    if (names.length === 0) return [];
    const directoryPlaceholders = directoryIds.map(() => '?').join(', ');
    const tagPlaceholders = names.map(() => '?').join(', ');
    const status = normalizePlainText(options.status, 16);
    const statusSql = status && status !== 'all' ? 'AND m.status = ?' : '';
    const statusArgs = status && status !== 'all' ? [normalizeStatus(status, 'active')] : [];
    return this.db.prepare(`
      SELECT m.*, d.name AS directory_name,
        COALESCE((SELECT GROUP_CONCAT(t.id, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_ids,
        COALESCE((SELECT GROUP_CONCAT(t.name, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_names,
        0 AS rank
      FROM memories m JOIN memory_directories d ON d.id = m.directory_id
      WHERE m.directory_id IN (${directoryPlaceholders}) ${statusSql}
        AND EXISTS (SELECT 1 FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active' AND t.name IN (${tagPlaceholders}))
    `).all(...directoryIds, ...statusArgs, ...names);
  }

  /* 固定召回候选：只要所属项目在该会话启用，就无条件进入注入集合。
     跳过 FTS 字面命中、相关性准入、标签门槛与本轮查询的一切筛选——
     「固定」的语义就是不依赖查询内容。返回行带 pinned 标记，供 packHits 区分。 */
  pinnedCandidateRows(directoryIds, options = {}) {
    if (!Array.isArray(directoryIds) || directoryIds.length === 0) return [];
    const directoryPlaceholders = directoryIds.map(() => '?').join(', ');
    const status = normalizePlainText(options.status, 16);
    const statusSql = status && status !== 'all' ? 'AND m.status = ?' : '';
    const statusArgs = status && status !== 'all' ? [normalizeStatus(status, 'active')] : [];
    return this.db.prepare(`
      SELECT m.*, d.name AS directory_name,
        COALESCE((SELECT GROUP_CONCAT(t.id, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_ids,
        COALESCE((SELECT GROUP_CONCAT(t.name, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_names,
        0 AS rank
      FROM memories m JOIN memory_directories d ON d.id = m.directory_id
      WHERE m.directory_id IN (${directoryPlaceholders}) AND m.pinned = 1 ${statusSql}
    `).all(...directoryIds, ...statusArgs);
  }

  /* v9 出窗判定：单遍扫描会话事件流，产出
     boundary = 最后一条 compaction/summary（或 compaction/end）的 seq（无压缩记录时 null）
     turnStartSeqs = Map(turn → turn/start 的 seq)
     结果按 (sessionId, 事件流规模+临时池规模) 缓存，同一轮内不重复扫描。 */
  compactionSnapshot(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { boundary: null, turnStartSeqs: new Map() };
    const stamp = `${sessionEvents(this.ctx.sessions?.get?.(sessionId)).length}:${this.ephemeral.size}`;
    const latest = this.ephemeralBoundaryCache.get(sessionId);
    if (latest !== undefined && latest.stamp === stamp) return latest.value;
    let boundary = null;
    const turnStartSeqs = new Map();
    try {
      for (const event of sessionEvents(this.ctx.sessions?.get?.(sessionId))) {
        if (event?.type === 'compaction/summary' || event?.type === 'compaction/end') {
          const seq = Number(event.seq);
          if (Number.isSafeInteger(seq)) boundary = boundary === null ? seq : Math.max(boundary, seq);
        } else if (event?.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) {
          const turn = event.data.turn;
          if (!turnStartSeqs.has(turn)) turnStartSeqs.set(turn, Number(event.seq));
        }
      }
    } catch {
      boundary = null;
      turnStartSeqs.clear();
    }
    const value = { boundary, turnStartSeqs };
    this.ephemeralBoundaryCache.set(sessionId, { stamp, value });
    return value;
  }

  /* 段2 临时候选行：准入 = 跨会话临时 ∪（本会话临时 ∧ 来源轮已出窗）；本会话未出窗丢弃；
     sourceTurn 缺失或非整数直接跳过（宁漏不补）；boundary 为 null（无压缩记录）时本会话
     临时记忆整体丢弃，跨会话不受影响。限定已启用目录；与查询零相关不入场。
     最终排序交给统一的段竞争（rankRowsBySegment），此处只做准入与候选行构建。 */
  ephemeralSegmentRows(sessionId, enabledSet, terms, customContext, profileWeights, allowProfileTagFallback, activeTagNames) {
    const { boundary, turnStartSeqs } = this.compactionSnapshot(sessionId);
    const rows = [];
    for (const item of this.ephemeral.values()) {
      if (item.status !== 'active' || !item.directoryId || !enabledSet.has(item.directoryId)) continue;
      const isCrossSession = sessionId.length === 0 || item.sourceSessionId !== sessionId;
      if (!isCrossSession) {
        /* 本会话临时：来源轮已出窗才准入（未出窗 = 与对话历史重复） */
        if (boundary === null) continue;
        const sourceTurn = Number(item.sourceTurn);
        if (!Number.isSafeInteger(sourceTurn)) continue;
        const turnStartSeq = turnStartSeqs.get(sourceTurn);
        if (turnStartSeq === undefined || turnStartSeq >= boundary) continue;
      }
      const row = ephemeralRecallRow({ ...item, tags: Array.isArray(item.tags) ? item.tags.filter((tag) => activeTagNames.has(tag)) : [] }, terms);
      if (!(row.rank < 0 || customTagWeightForRow(row, customContext) > 0 || (allowProfileTagFallback && tagWeightForRow(row, profileWeights) > 0))) continue;
      rows.push(row);
    }
    return rows;
  }

  recall(sessionId, queryText, options = {}) {
    /* 四段式注入：段1/2/3 使用配置上限，段4 动态吸收总配额剩余名额。
       段4 = maxItems - 实际选中的段1 - 段2 - 段3；候选不足时自然吸收上游缺口。 */
    const recallConfig = options.recallSettings ?? this.recallSettings();
    const startedAt = now();
    const sessionIdText = String(sessionId ?? '');
    const deadline = startedAt + (options.timeBudgetMs ?? RECALL_TIME_BUDGET_MS);
    const enabled = this.enabledDirectoryIds(sessionId);
    if (enabled.length === 0 || now() > deadline) return [];
    const profile = options.profile ?? detectRecallProfile(queryText);
    const terms = extractSearchTerms(queryText);
    const profileTags = recallProfileTags(profile);
    /* 取数顺序说明：固定召回与查询内容无关，必须在「本轮查询无可检索词」的早退之前取到，
       否则一句无实词的提问（如「继续」）会把固定召回一起吞掉。 */
    const enabledSet = new Set(enabled);
    const pinnedRowsEarly = now() > deadline ? [] : this.pinnedCandidateRows(enabled, { status: 'active' });
    if (terms.length === 0 && profileTags.length === 0) {
      return pinnedRowsEarly.length === 0 ? [] : packHits(pinnedRowsEarly.map((row) => ({ ...row, pinned: true })), pinnedRowsEarly.length);
    }
    const placeholders = enabled.map(() => '?').join(', ');
    const maxItems = options.maxItems ?? recallConfig.maxItems;
    const customContext = customTagMatchContext(queryText);
    const profileWeights = recallProfileWeights(profile);
    const allowProfileTagFallback = profileAllowsTagFallback(profile);
    const activeTagNames = new Set(this.db.prepare("SELECT name FROM memory_tags WHERE status = 'active'").all().map((row) => row.name).filter(Boolean));
    const ephemeralRows = recallConfig.segments.segment2 > 0
      ? this.ephemeralSegmentRows(sessionIdText, enabledSet, terms, customContext, profileWeights, allowProfileTagFallback, activeTagNames)
      : [];
    let customRows;
    const getCustomRows = () => {
      if (customRows === undefined) customRows = now() > deadline ? [] : this.customTagCandidateRows(enabled, customContext, { status: 'active' });
      return customRows;
    };
    /* 底色直取：段1 的身份确认通道，绕过 FTS 与相关性准入（见 bottomTagCandidateRows 注释） */
    let bottomCandidateRows;
    const getBottomRows = () => {
      if (bottomCandidateRows === undefined) bottomCandidateRows = now() > deadline ? [] : this.bottomTagCandidateRows(enabled, activeTagNames, { status: 'active' });
      return bottomCandidateRows;
    };
    /* 固定召回：只是多了 pinned 属性的普通记忆，照常参与各段竞争；
       复用早退前那次取数结果，避免重复查库。 */
    const pinnedRows = pinnedRowsEarly;
    /* 候选收集：FTS 主路 + LIKE 兜底路，不截断——全部候选进入统一三池划分后按段竞争 */
    let permanentRows = [];
    if (this.ftsAvailable) {
      const query = ftsQuery(queryText);
      if (query) {
        try {
          permanentRows = this.db.prepare(`
            SELECT m.*, d.name AS directory_name,
              COALESCE((SELECT GROUP_CONCAT(t.id, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_ids,
              COALESCE((SELECT GROUP_CONCAT(t.name, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_names,
              bm25(memory_fts) AS rank
            FROM memory_fts JOIN memories m ON memory_fts.id = m.id JOIN memory_directories d ON d.id = m.directory_id
            WHERE memory_fts MATCH ? AND m.status = 'active' AND m.directory_id IN (${placeholders})
            ORDER BY rank ASC
          `).all(query, ...enabled);
        } catch (error) {
          this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory FTS recall failed; using LIKE fallback:`, error);
          permanentRows = [];
        }
      }
    }
    if (permanentRows.length === 0 && now() <= deadline) {
      const rows = this.db.prepare(`
        SELECT m.*, d.name AS directory_name,
          COALESCE((SELECT GROUP_CONCAT(t.id, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_ids,
          COALESCE((SELECT GROUP_CONCAT(t.name, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_names,
          0 AS rank
        FROM memories m JOIN memory_directories d ON d.id = m.directory_id
        WHERE m.status = 'active' AND m.directory_id IN (${placeholders})
      `).all(...enabled)
        .map((row) => ({ ...row, rank: -scoreFallback(row, terms) }));
      permanentRows = rows.filter((row) => rowMatchesQueryFn(row, customContext, profileWeights, allowProfileTagFallback));
    }
    /* 固定召回只是「多一个 pinned 属性」的普通记忆：它照常进入三池、照常按各段
       矩阵参与竞争，因此这里只做去重登记与标记，不再把它剔除出池。
       保证不漏由末尾的合并步骤负责（见 merged）。 */
    const pinnedSet = new Set();
    const pinnedRows_ = [];
    for (const row of pinnedRows) {
      const id = normalizePlainText(row?.id, 128);
      if (!id || pinnedSet.has(id)) continue;
      pinnedSet.add(id);
      pinnedRows_.push({ ...row, pinned: true });
    }
    permanentRows = mergeRecallRows(permanentRows, getCustomRows(), getBottomRows());
    /* 三池划分 */
    const bottomPool = [];
    const regularPool = [];
    const seen = new Set();
    for (const row of permanentRows) {
      const id = normalizePlainText(row?.id, 128);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      /* 固定记忆留在池里参与竞争，仅补上 pinned 标记供注入时区分。 */
      const tagged = pinnedSet.has(id) ? { ...row, pinned: true } : row;
      if (rowTagNames(tagged).some((tag) => STABLE_TIER1_TAGS.has(tag))) bottomPool.push(tagged);
      else regularPool.push(tagged);
    }
    /* 四段构建：每段用本段矩阵竞争选拔 */
    const segment = (poolRows, segmentKey, count) => rankRowsBySegment(poolRows, segmentKey, profile, startedAt, customContext).slice(0, count).map((entry) => entry.row);
    const bottomCount = Math.min(recallConfig.segments.segment1, bottomPool.length);
    /* 段1 先按相关性准入、再按标签优先级补足，总量恒不超过 segment1 席位。 */
    const bottomRows = selectBottomSegment(bottomPool, bottomCount, profile, startedAt, customContext, profileWeights, allowProfileTagFallback);
    const ephemeralCount = Math.min(recallConfig.segments.segment2, ephemeralRows.length);
    const ephemeralSelected = ephemeralCount > 0 ? segment(ephemeralRows, 'ephemeral', ephemeralCount) : [];
    const bottomSet = new Set(bottomRows.map((row) => normalizePlainText(row.id, 128)));
    const mixedPool = [
      ...bottomPool.filter((row) => !bottomSet.has(normalizePlainText(row.id, 128))),
      ...regularPool
    ];
    const mixedCount = Math.min(recallConfig.segments.segment3, mixedPool.length);
    const mixedRows = segment(mixedPool, 'mixed', mixedCount);
    const mixedSet = new Set(mixedRows.map((row) => normalizePlainText(row.id, 128)));
    const fallbackCount = Math.max(0, recallConfig.maxItems - bottomRows.length - ephemeralSelected.length - mixedRows.length);
    const fallbackPool = regularPool.filter((row) => !mixedSet.has(normalizePlainText(row.id, 128)));
    const fallbackRows = segment(fallbackPool, 'fallback', fallbackCount);
    const combined = [...bottomRows, ...ephemeralSelected, ...mixedRows, ...fallbackRows];
    /* 固定召回在四段筛选之后合并：固定记忆本身也是普通记忆，已在池中的会照常
       参与各段竞争并入选（去重后不会重复）；只在池外（未命中任何取数通道）的才
       经 missed 补入。因此固定记忆既不额外挤占各段席位，又保证一条都不漏。
       代价是注入总量可能超过 maxItems——maxItems 约束的是四段筛选规模，
       不是最终注入条数。固定记忆排在最前，便于模型优先读到。 */
    if (now() > deadline) return [];
    const combinedIds = new Set(combined.map((row) => normalizePlainText(row.id, 128)));
    const missedPinned = pinnedRows_.filter((row) => !combinedIds.has(normalizePlainText(row.id, 128)));
    const merged = [...missedPinned, ...combined];
    if (merged.length === 0) return [];
    return packHits(merged, merged.length);
  }

  async distillTurn(session, turn, modelSelection, triggerKind = 'manual') {
    const rows = turnTranscript(session, turn);
    const firstUserText = rows.find((row) => row.role === '用户')?.text || '';
    const activity = this.beginActivity('distill', { sessionId: String(session?.id ?? ''), sessionTitle: sessionTitle(session), turn, summary: activitySummaryText(firstUserText), triggerKind });
    try {
      const result = await this.distillTurnCore(session, turn, modelSelection, triggerKind);
      const outcome = result?.status === 'created' ? 'success' : result?.status === 'duplicate' ? 'duplicate' : result?.status === 'skipped' ? 'skipped' : 'failed';
      this.finishActivity(activity, outcome, { memoryId: result?.memoryId, errorCode: result?.reason, errorMessage: result?.message });
      return result;
    } catch (error) {
      this.finishActivity(activity, 'failed', { errorCode: 'exception', errorMessage: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  async distillTurnCore(session, turn, modelSelection, triggerKind = 'manual') {
    /* 2026-11-09 链条接管执行：按顺序逐项尝试，某项失败（403/配额/超时/无可用输出/无路由）
       自动换下一项；与模型无关的前置失败（无用户正文/正文过短）直接结束，不浪费后续模型。
       全链耗尽 = 本轮 failed（不写任何记忆，宁缺毋滥）。链条为空 = 旧单模型逻辑。 */
    const chain = (this.distillChainProvider?.() ?? []).filter((item) => item && (item.type === 'session' || (item.type === 'fixed' && typeof item.provider === 'string' && item.provider.length > 0 && typeof item.model === 'string' && item.model.length > 0)));
    if (chain.length > 0) {
      const cooldownMs = Math.max(0, Number(this.distillFailureCooldownProvider?.() ?? 0)) * 60000;
      const agent = this.ctx.agents?.get?.(session.id);
      const attempts = [];
      let cooldownSkipped = 0;
      for (const item of chain) {
        let selection;
        if (item.type === 'fixed') {
          selection = { provider: item.provider, model: item.model, ...(typeof item.reasoningEffort === 'string' && item.reasoningEffort.length > 0 ? { reasoningEffort: item.reasoningEffort } : {}) };
        } else {
          /* session 项：显式解析当前会话模型，不依赖外部传入的 modelSelection（自动蒸馏时会是 undefined）。 */
          selection = routeForDistill(agent, session, undefined) ?? modelSelection;
        }
        /* 失败冷却：该模型最近一次调用失败后未出冷却期 → 直接跳过，不发起请求（不烧时间不烧 token）。 */
        const failureKey = selection?.provider && selection?.model ? `${selection.provider} ${selection.model} ${selection.reasoningEffort ?? ''}` : null;
        const failedAt = failureKey !== null ? this.distillFailures.get(failureKey) : undefined;
        if (cooldownMs > 0 && failedAt !== undefined && now() - failedAt < cooldownMs) {
          attempts.push({ provider: selection?.provider ?? null, model: selection?.model ?? null, status: 'skipped', reason: 'cooldown' });
          cooldownSkipped += 1;
          continue;
        }
        const result = await this.distillTurnAttempt(session, turn, selection, triggerKind);
        if (result.status === 'skipped' && (result.reason === 'no-user-transcript' || result.reason === 'transcript-too-short')) return result;
        if (result.status === 'created' || result.status === 'duplicate') {
          if (failureKey !== null) this.distillFailures.delete(failureKey);
          return { ...result, chainTried: attempts.length + 1, chainAttempts: attempts };
        }
        if (result.status === 'failed' && failureKey !== null) this.distillFailures.set(failureKey, now());
        attempts.push({ provider: selection?.provider ?? null, model: selection?.model ?? null, status: result.status, reason: result.reason ?? null });
      }
      return { status: 'failed', reason: 'chain-exhausted', message: `蒸馏链条 ${chain.length} 项全部未成功${cooldownSkipped > 0 ? `（其中 ${cooldownSkipped} 项冷却中跳过）` : ''}`, chainAttempts: attempts, turn };
    }
    const override = this.distillModelOverride();
    const primary = override ?? modelSelection;
    const primaryResult = await this.distillTurnAttempt(session, turn, primary, triggerKind);
    const retryable = override !== undefined && primary === override && (primaryResult.status === 'failed' || primaryResult.status === 'skipped' && primaryResult.reason === 'no-usable-output');
    if (!retryable) return primaryResult;
    const fallback = routeForDistill(this.ctx.agents?.get?.(session.id), session, modelSelection);
    if (fallback === undefined || (fallback.provider === override.provider && fallback.model === override.model && fallback.reasoningEffort === override.reasoningEffort)) return { ...primaryResult, retry: { attempted: false, reason: 'same-route' } };
    const fallbackResult = await this.distillTurnAttempt(session, turn, fallback, triggerKind);
    return { ...fallbackResult, retry: { attempted: true, kind: 'default', outcome: fallbackResult.status === 'created' || fallbackResult.status === 'duplicate' ? 'success' : 'failed' } };
  }

  async distillTurnAttempt(session, turn, modelSelection, triggerKind = 'manual') {
    const rows = turnTranscript(session, turn);
    const context = { sessionId: String(session?.id ?? ''), turn, rows: rows.length };
    if (!rows.some((row) => row.role === '用户') || rows.length === 0) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory distill skipped: no user transcript ${JSON.stringify(context)}`);
      return { status: 'skipped', reason: 'no-user-transcript', turn };
    }
    const transcriptText = truncateMiddle(renderTranscript(rows), MAX_DISTILL_INPUT_CHARS);
    context.transcriptLength = transcriptText.length;
    if (transcriptText.length < 20) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory distill skipped: transcript too short ${JSON.stringify(context)}`);
      return { status: 'skipped', reason: 'transcript-too-short', turn };
    }
    /* 工具来源信号：位置候选与 grep 符号候选，作为「位置」「对象」的参考交给模型。
       候选数量设上限：无上限时一轮密集 grep 可产出 20+ 路径与 20+ 符号，
       会把 prompt 撑大并诱导模型逐条罗列，导致输出超长/截断。 */
    const signals = collectToolSignals(rows);
    const toolSignals = {
      paths: signals.paths.slice(0, MAX_DISTILL_PATH_CANDIDATES),
      symbols: signals.symbols.slice(0, MAX_DISTILL_SYMBOL_CANDIDATES)
    };
    context.toolPaths = toolSignals.paths.length;
    context.toolSymbols = toolSignals.symbols.length;
    context.toolPathsTotal = signals.paths.length;
    context.toolSymbolsTotal = signals.symbols.length;
    const agent = this.ctx.agents?.get?.(session.id);
    const route = routeForDistill(agent, session, modelSelection);
    if (route === undefined) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory distill skipped: no provider/model route ${JSON.stringify(context)}`);
      return { status: 'skipped', reason: 'no-route', turn };
    }
    context.route = route;
    this.ctx.logger?.info?.(`[${PLUGIN_NAME}] memory distill started ${JSON.stringify(context)}`);
    const controller = new AbortController();
    /* 蒸馏超时可设置（2026-11-23）：读设置项 distillTimeoutSec（秒，30-240），缺省回历史常量 DISTILL_TIMEOUT_MS。 */
    const distillTimeoutMs = Math.max(30_000, Math.min(300_000, Math.round((Number(this.distillTimeoutSecProvider?.()) || 300) * 1000)));
    const timeout = setTimeout(() => controller.abort(new Error(`memory distillation timeout (${Math.round(distillTimeoutMs / 1000)}s)`)), distillTimeoutMs);
    try {
      const prompt = [
        '你是 dsh-session-kit 的本地记忆蒸馏器。请只从下面这一轮对话中提取一条对未来对话长期有用的记忆正文。',
        '要求：',
        '- 只保留稳定事实、用户偏好、项目场景、项目约束、项目架构、模块约束、接口、接口约束、排查记录、决策记录、路径、函数、组件、类名、工作项目或日常生活信息。',
        '- 输出记忆正文 JSON，并额外输出 tags 数组（见下方标签规则）。不要输出 memory、confidence 等其他字段。',
        '- JSON 固定格式：{"位置":["文件或项目路径"],"对象":["函数/组件/类名/接口名/API action/CSS class/事件/slot/hook"],"内容":"做了什么/约束/摘要/偏好","踩坑":"实际踩过的坑；没有则为空字符串","tags":["标签"]}；也接受 paths/symbols/content/pitfall/tags 英文 key。',
        '- paths 用于文件路径、项目路径、模块路径；没有则输出空数组。',
        '- symbols 用于函数、组件、类名、接口名、API action、CSS class、事件、slot、hook、配置项、数据库表等；没有则输出空数组。',
        '- content 必须是一条简洁中文正文，说明做了什么、约束、摘要或偏好。',
        '- content 必须是结论性陈述，不能是思考过程、分析草稿、自问自答、计划或待办；不要出现 "Let me"、"I need to"、"让我"、"等等" 这类过程语气。写完后自检：这段话能否直接当作既有事实引用？不能就重写。',
        '- pitfall 只记录本轮真实发生过的排查失败、反直觉问题、容易重复踩的踩坑；没有实际踩坑过程时必须输出空字符串，不得猜测。',
        '- tags 数组按两段式生成：',
        '  ① 先归纳 1~2 个描述性标签：这条记忆本质上在讲什么？用具体、有区分度的词（如 "UI样式""排查记录""性能优化""记忆治理"），不要用泛词。',
        '  ② 再对每个描述性标签问「它本质在描述什么」，映射到下面的稳定标签，映射得上的【一并】写入 tags：',
        '     用户本人的信息/特征 → 用户画像；用户对 AI 行为的约定/偏好 → 用户偏好；',
        '     项目整体定位/目标 → 项目画像；架构/结构/数据流/技术栈 → 项目架构；',
        '     硬性限制/不可违反/规范 → 项目约束；文件路径/目录结构 → 模块路径；',
        '     局部的约束/限制/兼容性要求 → 模块约束；当前进展/任务背景/上下文 → 项目场景；',
        '     对外接口/API/事件/hook → 接口摘要；阶段性总结/整体概览 → 项目摘要 或 模块摘要；',
        '     接口层面的硬性限制（必须/不能/约定的入参出参、协议约束） → 接口约束；',
        '     问题定位过程与根因（报错、复现、排查结论） → 排查记录；',
        '     技术选型与取舍（为何选 A 不选 B、方案确定） → 决策记录。',
        '- tags 数量倾向：稳定标签映射几个写几个（不超过 4 个）；描述性标签不超过 2 个。宁缺毋滥，不要为凑数写泛词。',
        '- 禁止把 "工作项目""日常生活" 当作默认标签：只有本轮内容确实是通用工作记录、与上面任何稳定标签都无关时才用。',
        '- tags 确实没有合适内容时输出 ["工作项目"]，不要输出空数组。',
        '- 代码/项目类记忆最终按规范 JSON 保存；未知字段可以保留，内容和踩坑允许使用换行。',
        '- 禁止写入源码行号（如 Line 289、第 289 行、client.js:289）；使用函数名、类名、字典键、CSS 选择器等稳定符号定位。',
        '- 禁止写入验证/完成证明段落（如 node --check 通过、烟测 43/43 通过）；这些不是长期知识。',
        '- 如果涉及代码修改、排查、UI 组件或接口，必须尽量填写 paths 和 symbols；只有本轮确实没有具体对象时才留空。',
        '- symbols 只记录类名、函数名、方法名、组件名、接口名；不要记录变量名、常量名、属性名、配置项、数据库表名（噪音，数量过多且无定位价值）。',
        '- 若下方给出「本轮 grep 候选符号」，请从中挑选属于「类/函数/方法」的写入 symbols，其余（变量、常量、属性）丢弃。判断依据是语法形态与用法上下文；注意不同语言的定义形式不同（JS 的 function/class、Python 的 def/class、Go 的 func/type、Rust 的 fn/struct 等）。',
        '- symbols 若同时来自你的判断与候选清单，以你的判断为准；候选清单只用于补全你未提及的函数/类名。',
        '- 不要记录一次性寒暄、临时状态、敏感密钥、无用过程。',
        '- 如果没有值得记忆的内容，输出 {"paths":[],"symbols":[],"content":"","tags":[]}。',
        '- 输出严格 JSON，不要 Markdown。',
        '- 只输出一个 JSON 对象：第一个字符必须是 {，最后一个字符必须是 }。禁止在 JSON 之后追加任何解释、总结、补充说明或第二个 JSON；这些会被解析失败。',
        '- 位置与对象只记录本轮真正相关的项，不要罗列全部候选：位置最多 6 条，对象最多 10 条。',
        '',
        '会话：',
        `- ID: ${String(session.id)}`,
        `- 名称: ${sessionTitle(session)}`,
        '',
        '本轮对话（含工具调用请求，即"读了哪个文件、搜了什么、改了什么"；不含工具返回的内容正文）：',
        transcriptText,
        ...(toolSignals.paths.length > 0 || toolSignals.symbols.length > 0 ? [
          '',
          '工具来源参考（由程序从本轮工具调用参数提取，供你填写「位置」「对象」时参考）：',
          ...(toolSignals.paths.length > 0 ? [`- 位置候选（工具读写的文件与 grep 的搜索目标）：${toolSignals.paths.join('、')}`] : []),
          ...(toolSignals.symbols.length > 0 ? [`- 本轮 grep 候选符号（含语法线索，请从中挑选类/函数/方法）：${
            toolSignals.symbols.map((symbol) => {
              const cue = symbol.hasDefinitionKeyword ? '定义' : symbol.hasCallParen ? '调用' : '';
              return cue ? `${symbol.value}(${cue})` : symbol.value;
            }).join('、')
          }`] : [])
        ] : [])
      ].join('\n');
      const messages = [createUserMessage({
        content: [{ type: 'text', text: prompt }],
        source: { kind: MEMORY_DISTILL_SOURCE, form: 'notice', summary: 'memory distill' }
      })];
      const assembler = new BlockAssembler();
      for await (const chunk of this.ctx.llm.stream({
        provider: route.provider,
        model: route.model,
        messages,
        maxTokens: DISTILL_MAX_OUTPUT_TOKENS,
        ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
        sessionId: session.id,
        purpose: 'memory-distill',
        signal: controller.signal
      })) {
        controller.signal.throwIfAborted();
        assembler.push(chunk);
      }
      const blocks = assembler.blocks();
      const finish = assembler.finish ?? { kind: 'stop' };
      const blockTypes = blocks.map((block) => block.type);
      context.blockTypes = blockTypes;
      context.finish = finish.kind;
      if (finish.kind === 'error' || finish.kind === 'aborted') {
        const failureMessage = finish.failure?.message || `LLM stream finished with ${finish.kind}`;
        this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory distillation terminal failure ${JSON.stringify({ ...context, message: failureMessage, code: finish.failure?.code })}`);
        return { status: 'failed', reason: finish.kind === 'aborted' ? 'timeout' : 'llm-error', message: failureMessage, turn };
      }
      const textBlocks = blocks.filter((block) => block.type === 'text').map((block) => block.text).filter(Boolean);
      const reasoningBlocks = blocks.filter((block) => block.type === 'reasoning').map((block) => block.text).filter(Boolean);
      /* 只取 text 块作蒸馏结果。reasoning 是模型的思考过程，不是可落库的知识；
         旧实现在无 text 时回退到 reasoning，会把分析草稿当成记忆正文写入。
         无 text 输出即判定本轮无可用产物，交由下方 no-usable-output 分支处理。 */
      const output = textBlocks.join('\n').trim();
      context.outputLength = output.length;
      this.ctx.logger?.info?.(`[${PLUGIN_NAME}] memory distillation output ${JSON.stringify({ ...context, textBlockCount: textBlocks.length, reasoningBlockCount: reasoningBlocks.length })}`);
      if (output.length === 0) {
        this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory distill produced no text output ${JSON.stringify(context)}`);
        return { status: 'skipped', reason: 'no-usable-output', turn };
      }
      const distilled = parseDistillation(output, transcriptText, toolSignals);
      if (distilled === undefined) {
        this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory distill produced no usable memory ${JSON.stringify(context)}`);
        return { status: 'skipped', reason: 'no-usable-output', turn };
      }
      const distillUsage = normalizeTokenUsage(assembler.usage) ?? estimateDistillUsage(prompt, output);
      const stored = this.addEphemeralMemory({
        text: distilled.memory,
        tags: distilled.tags,
        session,
        sourceTurn: turn,
        creationMethod: triggerKind === 'auto' ? 'auto-distill' : 'manual-distill',
        distillUsage
      });
      if (stored?.status === 'created') {
        this.recordMemoryTokenUsage({
          kind: triggerKind === 'auto' ? 'auto-distill' : 'manual-distill',
          directoryId: stored.directoryId,
          sessionId: String(session.id),
          memoryScope: 'ephemeral',
          memoryId: stored.memoryId,
          model: `${route.provider}/${route.model}`,
          reasoning: route.reasoningEffort ?? null,
          tokens: distillUsage?.totalTokens,
          createdAt: now()
        });
        this.ctx.logger?.info?.(`[${PLUGIN_NAME}] memory distilled ${JSON.stringify({ ...context, status: 'created', memoryId: stored.memoryId, chars: distilled.memory.length })}`);
        return { status: 'created', memoryId: stored.memoryId, turn };
      }
      if (stored?.status === 'duplicate') {
        this.ctx.logger?.info?.(`[${PLUGIN_NAME}] memory distill duplicate ${JSON.stringify({ ...context, status: 'duplicate', memoryId: stored.memoryId })}`);
        return { status: 'duplicate', memoryId: stored.memoryId, turn };
      }
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory distill skipped after storage ${JSON.stringify({ ...context, status: stored?.status ?? 'unknown' })}`);
      return { status: 'skipped', reason: stored?.reason ?? 'storage-skipped', turn };
    } catch (error) {
      const timedOut = controller.signal.aborted;
      const reason = timedOut ? 'timeout' : 'llm-error';
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory distillation failed (${reason}) ${JSON.stringify({ ...context, message: error instanceof Error ? error.message : String(error) })}`);
      return { status: 'failed', reason, message: error instanceof Error ? error.message : String(error), turn };
    } finally {
      clearTimeout(timeout);
    }
  }

  /** 对话自动匹配项目：每轮以输入文本对项目名/记忆内容评分，仅对新命中且未启用的项目开启会话开关（每轮至多 3 个）。 */
  autoMatchDirectories(session, directText) {
    const sessionId = String(session?.id ?? '');
    if (!sessionId || !this.autoMatchEnabled()) return [];
    const compactText = normalizeHashText(normalizeQueryIntentText(directText));
    const textTerms = autoMatchTextTerms(directText);
    if (!compactText && textTerms.size === 0) return [];
    /* 项目级归属：只排除“选了其他工作区、但没选当前工作区”的项目；
       未绑定项目仍可自动匹配，当前工作区没有绑定时也不是全库禁用。 */
    const boundNames = this.workspaceBoundDirectoryNames(sessionId);
    const boundSet = new Set(boundNames);
    const scopedNames = new Set(Object.values(this.workspaceDirectoryMap()).flat());
    const candidateNames = scopedNames.size === 0 ? null : new Set(
      this.db.prepare('SELECT name FROM memory_directories').all()
        .map((row) => row.name)
        .filter((name) => !scopedNames.has(name) || boundSet.has(name))
    );
    /* 增量语义：已启用（手动/自动/全部会话开关）的项目跳过，不重复写入、不重复通知 */
    const enabledBefore = new Set(this.enabledDirectoryIds(sessionId));
    const rows = this.db.prepare(`
      SELECT id, name, updated_at
      FROM memory_directories
      ORDER BY updated_at DESC, lower(name) ASC
    `).all().filter((row) => candidateNames === null || candidateNames.has(row.name));
    if (rows.length === 0) return [];
    const scores = new Map(rows.map((row) => [row.id, scoreDirectoryNameForAutoMatch(row, textTerms, compactText)]));
    const memoryRows = this.db.prepare(`
      SELECT m.body, d.id AS directory_id, d.name AS directory_name,
        COALESCE((SELECT GROUP_CONCAT(t.name, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_names
      FROM memories m JOIN memory_directories d ON d.id = m.directory_id
      WHERE m.status = 'active'
    `).all().filter((row) => candidateNames === null || candidateNames.has(row.directory_name));
    for (const row of memoryRows) {
      if (PROTECTED_MEMORY_DIRECTORY_NAMES.has(row.directory_name)) continue;
      scores.set(row.directory_id, (scores.get(row.directory_id) ?? 0) + scoreMemoryRowForAutoMatch(row, textTerms, compactText));
    }
    const matches = rows
      .map((row) => ({ ...row, auto_match_score: scores.get(row.id) ?? 0 }))
      .filter((row) => row.auto_match_score >= 8)
      .filter((row) => !enabledBefore.has(row.id))
      .sort((left, right) => right.auto_match_score - left.auto_match_score || Number(right.updated_at ?? 0) - Number(left.updated_at ?? 0))
      .slice(0, 3);
    for (const match of matches) this.setSessionDirectory({ sessionId, directoryId: match.id, enabled: true });
    return matches.map((match) => ({ id: match.id, name: match.name }));
  }

  queueDistill(session, turn) {
    const key = String(session.id);
    this.ctx.logger?.info?.(`[${PLUGIN_NAME}] memory distill queued for session ${key} turn ${String(turn)}`);
    const previous = this.distillQueues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.distillTurn(session, turn, undefined, 'auto'));
    this.distillQueues.set(key, next);
    void next.catch((error) => {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory distillation queue failed:`, error);
    }).finally(() => {
      if (this.distillQueues.get(key) === next) this.distillQueues.delete(key);
    });
  }

  /**
   * diff 式剔除（top-k 语义）：把上下文中已注入、但本轮召回未进入 top-k 的记忆，
   * 从会话活动 surface 上剔除（surface replace 覆盖为空消息，deriveMessages 不再产出）。
   * 仍被召回的记忆原样保留（缓存前缀稳定）；部分存活的注入消息原地重写剩余内容。
   * 弱输入轮（weakQuery=true）召回不可靠，完全不参与判定、不动上下文。
   * @param session - live session。
   * @param hitIds - 本轮召回命中的记忆 id（来自原始召回，未做 fresh 过滤）。
   * @param weakQuery - 本轮用户输入是否弱输入。
   * @returns 实际剔除的记忆 id 列表（用于日志与调试）。
   */
  ejectStaleInjectedMemories(session, hitIds, weakQuery) {
    if (weakQuery) return [];
    const sessionId = String(session?.id ?? '');
    if (!normalizePlainText(sessionId, 128)) return [];
    const events = sessionEvents(session);
    const bySeq = new Map(events.map((event) => [event.seq, event]));
    const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : undefined;
    if (!Array.isArray(nodes)) return [];
    const injectedOnSurface = [];
    for (const seq of nodes) {
      const event = bySeq.get(seq);
      if (event?.type !== 'user/message' || !isAppendSurfaceEvent(event)) continue;
      const source = event.data?.source;
      if (!hasMemorySource(source, MEMORY_CONTEXT_SOURCE)) continue;
      if (readMemoryHitIds(source).length === 0) continue;
      injectedOnSurface.push(event);
    }
    if (injectedOnSurface.length === 0) return [];

    /* top-k 判定：本轮召回命中的保留，未命中的剔除 */
    const hitSet = new Set((Array.isArray(hitIds) ? hitIds : []).map((id) => normalizePlainText(String(id ?? ''), 128)).filter(Boolean));
    const ejected = [];
    const survivorsBySeq = new Map();
    for (const event of injectedOnSurface) {
      const messageHitIds = readMemoryHitIds(event.data.source).map((id) => normalizePlainText(String(id ?? ''), 128)).filter(Boolean);
      const survivors = messageHitIds.filter((id) => hitSet.has(id));
      if (survivors.length === messageHitIds.length) continue;
      for (const id of messageHitIds) if (!hitSet.has(id)) ejected.push(id);
      survivorsBySeq.set(event.seq, survivors);
    }
    if (ejected.length === 0) return [];

    /* 落盘：剔除。整条全灭 → surface replace 为空 user/message（tombstone：
       两个官方适配器都跳过空文本 user 消息，不进入模型上下文；
       v3 禁止空 assistant 替换，system/message 受 open-step 关系校验约束）；
       部分存活 → 原地重写为剩余记忆内容。 */
    for (const event of injectedOnSurface) {
      const survivors = survivorsBySeq.get(event.seq);
      if (survivors === undefined) continue;
      const source = event.data.source;
      if (survivors.length > 0) {
        const keptHits = survivors.map((id) => {
          const memory = this.memoryById(id);
          if (memory === undefined) return undefined;
          const limited = truncateMemoryTextForInjection(memory.id, memory.text ?? '');
          return {
            id: memory.id,
            text: limited.text,
            truncated: limited.truncated,
            directoryName: memory.directoryName ?? '',
            tags: Array.isArray(memory.tags) ? memory.tags : [],
            /* 固定标记取记忆库当前值：重写后的面板徽标与「下一轮会再注入」的事实一致，
               不冻结首次注入时的旧值（用户可在两轮之间取消固定）。 */
            pinned: memory.pinned === true,
            updatedAt: memory.updatedAt ?? 0
          };
        }).filter(Boolean);
        if (keptHits.length === 0) {
          session.append('user/message', createUserMessage({
            content: [],
            source: {
            kind: MEMORY_EJECT_PROVIDER,
            /* 显式标记（2026-10-16 事故后）：告诉外部删除检测器「这不是用户删轮」。
               缺了它，消费方只能靠 kind 前缀豁免 —— memory-eject 就是这么被漏掉、
               进而整轮切除用户对话的。 */
            snapshotRotation: true
          }
          }), { surfaceOp: { op: 'replace', startSeq: event.seq, endSeq: event.seq }, sourceEventSeqs: [event.seq] });
          continue;
        }
        const text = renderMemoryInjection(keptHits);
        session.append('user/message', {
          ...event.data,
          content: [{ type: 'text', text }],
          /* 重写使用与首次注入相同的 JSON 解析/截断链，并用新正文重建快照，
             保证面板、注入正文与模型上下文三者一致。
             注意：元数据存在 sections 内，必须整体重建，不能只覆盖顶层字段。 */
          source: buildMemorySource({
            kind: source.kind,
            hitIds: keptHits.map((hit) => hit.id),
            snapshot: keptHits.map((hit) => ({ id: hit.id, text: hit.text, directoryName: hit.directoryName, tags: hit.tags, pinned: hit.pinned === true })),
            summary: `命中 ${keptHits.length} 条`
          })
        }, { surfaceOp: { op: 'replace', startSeq: event.seq, endSeq: event.seq }, sourceEventSeqs: [event.seq] });
      } else {
        session.append('user/message', createUserMessage({
          content: [],
          source: {
            kind: MEMORY_EJECT_PROVIDER,
            /* 显式标记（2026-10-16 事故后）：告诉外部删除检测器「这不是用户删轮」。
               缺了它，消费方只能靠 kind 前缀豁免 —— memory-eject 就是这么被漏掉、
               进而整轮切除用户对话的。 */
            snapshotRotation: true
          }
        }), { surfaceOp: { op: 'replace', startSeq: event.seq, endSeq: event.seq }, sourceEventSeqs: [event.seq] });
      }
    }
    this.ctx.logger?.info?.(`[${PLUGIN_NAME}] memory eject: removed ${ejected.length} stale injected memories from session ${sessionId}`);
    return ejected;
  }

  async injectRecall(agent, claimedMessages, decision, signal, turn, requested, options = {}) {
    if (decision.kind !== 'enter' || signal?.aborted) return decision;
    const sessionId = String(agent?.session?.id ?? '');
    /* 显式记忆请求：提示行已由 appendExplicitMemoryRequest 追加到轮尾（对本步模型可见），
       此处不再注入任何消息，只决定本步是否跳过记忆召回。 */
    const requestedText = typeof requested?.text === 'string' ? requested.text : '';
    let baseContextMessages = [];
    try {
      baseContextMessages = typeof agent?.session?.deriveMessages === 'function' ? agent.session.deriveMessages() : [];
    } catch {
      baseContextMessages = [];
    }
    const contextMessages = (messages) => [...baseContextMessages, ...(Array.isArray(messages) ? messages : [])];
    /* 多 step 轮：本轮上下文已带记忆注入（上一 step 注入并已落盘），不重复注入，
       也不做剔除判定（step 内召回输入与轮输入不同，不是可靠的剔除依据）。 */
    if (contextMemoryHitIds(decision.messages).length > 0) {
      return decision;
    }
    const directText = claimedMessages.filter(isHumanMessage).map((message) => textBlocks(message.content)).join('\n\n').trim();
    if (!directText) {
      return decision;
    }
    const insertAt = decision.messages.findIndex(isHumanMessage);
    if (insertAt < 0) {
      return decision;
    }
    let matchedDirectories = [];
    /* 「对话自动匹配记忆项目」是独立注入源（默认关，见注入源开关）。关闭时不匹配、
       不产生提示行；已注入记忆的剔除逻辑不受影响。 */
    if (options.firstTurnMatch !== false) {
      try {
        matchedDirectories = this.autoMatchDirectories(agent.session, directText);
      } catch (error) {
        this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] first-turn project auto-match failed:`, error);
      }
    }
    /* 显式记忆请求轮：跳过记忆召回，避免召回内容挤占注意力、也避免本步先检索再写入。
       目录自动匹配与剔除照旧执行（不影响「原来功能」，且保持已注入记忆的缓存前缀稳定）。 */
    const skipRecall = requestedText.length > 0;
    let hits = [];
    let rawHitIds = [];
    if (!skipRecall) {
      try {
        hits = this.recall(agent.session.id, directText, { recallSettings: this.recallSettings() });
        rawHitIds = hits.map((hit) => hit.id);
      } catch (error) {
        this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory recall failed:`, error);
      }
    }
    /* 召回打点：本轮召回命中的记忆统一刷新 last_recalled_at。与工具写同模式走
       queueToolWrite 延迟队列（setTimeout(0) 宏任务执行，不阻塞当前流程）；
       只影响卡片展示，失败仅记 warn。临时记忆在内存对象上即时打点（快照读取
       依赖内存值，且无 I/O）；永久记忆批量 UPDATE 在队列中执行。 */
    const recalledStamp = now();
    try {
      const hitIds = [...new Set(hits.map((hit) => String(hit?.id ?? '')).filter(Boolean))];
      const ephemeralIds = new Set(this.ephemeral.keys());
      for (const hitId of hitIds) {
        if (!ephemeralIds.has(hitId)) continue;
        const item = this.ephemeral.get(hitId);
        if (item !== undefined) item.lastRecalledAt = recalledStamp;
      }
      const persistentIds = hitIds.filter((hitId) => !ephemeralIds.has(hitId));
      if (persistentIds.length > 0) {
        this.queueToolWrite(() => {
          /* 单语句批量刷新（同一时间戳，IN 列表一次原子提交）；
             召回上限 20 条远低于 SQLite 变量数上限，无需分片 */
          const placeholders = persistentIds.map(() => '?').join(', ');
          this.db.prepare(`UPDATE memories SET last_recalled_at = ?, recall_count = COALESCE(recall_count, 0) + 1 WHERE id IN (${placeholders})`)
            .run(recalledStamp, ...persistentIds);
        });
      }
    } catch (error) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory last-recalled stamp failed:`, error);
    }
    if (signal?.aborted) return decision;
    /* diff 式剔除（top-k 语义）：弱输入轮（"继续""10px"等）召回不可靠，不动上下文；
       正常轮直接剔除本轮未进 top-k 的已注入记忆，再注入本轮新召回。
       显式记忆请求轮（skipRecall=true）不做剔除：召回被跳过时 rawHitIds 为空集，
       会把全部已注入记忆误判为 stale 并清空，违背上文「保持缓存前缀稳定」的本意。 */
    const weakQuery = isWeakQueryText(directText);
    try {
      const ejected = this.ejectStaleInjectedMemories(agent.session, rawHitIds, weakQuery || skipRecall);
      if (ejected.length > 0) {
        baseContextMessages = typeof agent?.session?.deriveMessages === 'function' ? agent.session.deriveMessages() : baseContextMessages;
      }
    } catch (error) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory eject failed:`, error);
    }
    if (!skipRecall) hits = filterFreshMemoryHits(hits, contextMessages(decision.messages));
    if (hits.length === 0 && matchedDirectories.length === 0) {
      return decision;
    }
    const content = [
      matchedDirectories.length > 0 ? autoMatchNoticeText(matchedDirectories) : '',
      hits.length > 0 ? renderMemoryInjection(hits) : ''
    ].filter(Boolean).join('\n\n');
    const message = createUserMessage({
      content: [{ type: 'text', text: content }],
      source: buildMemorySource({
        kind: MEMORY_CONTEXT_SOURCE,
        /* 注入时命中记忆的结构化快照（与正文 1:1）：随注入事件持久化，供记忆
           小面板跨重启解析文本（含临时记忆），并保证面板文本 = 模型当时实际所见。 */
        hitIds: hits.map((hit) => hit.id),
        snapshot: hits.map((hit) => ({ id: hit.id, text: hit.text ?? '', directoryName: hit.directoryName ?? '', tags: Array.isArray(hit.tags) ? hit.tags : [], pinned: hit.pinned === true })),
        summary: matchedDirectories.length > 0 && hits.length > 0 ? `自动启用 ${matchedDirectories.length} 个项目，命中 ${hits.length} 条` : matchedDirectories.length > 0 ? `自动启用 ${matchedDirectories.length} 个项目` : `命中 ${hits.length} 条`
      })
    });
    const messages = [...decision.messages.slice(0, insertAt), message, ...decision.messages.slice(insertAt)];
    return {
      ...decision,
      messages
    };
  }

  async withDistillSession(sessionId, callback) {
    const idText = normalizePlainText(sessionId, 128);
    if (!idText) throw new MemoryError('invalid-session-id', 'sessionId is invalid', 400);
    const live = this.ctx.sessions?.get?.(idText);
    if (live !== undefined) return callback(live);
    const persistence = this.ctx.sessionPersistence;
    if (isHandleStylePersistence(persistence)) {
      let handle;
      try {
        handle = await persistence.open(idText, 'read');
        const result = await handle.read(0, Number.MAX_SAFE_INTEGER);
        const events = Array.isArray(result?.events) ? result.events : [];
        const header = handle.header ?? { id: idText };
        const detached = Object.freeze({
          id: header.id ?? idText,
          header,
          snapshotEvents: () => events
        });
        return await callback(detached);
      } catch (error) {
        if (error instanceof MemoryError) throw error;
        if (error?.name === 'SessionPersistenceNotFoundError') throw new MemoryError('session-not-found', 'session was not found', 404);
        this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] cold session distill access failed for ${idText}:`, error);
        throw new MemoryError('session-unavailable', 'session could not be loaded for distillation', 503);
      } finally {
        try { await handle?.close?.(); } catch (error) { this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] cold session handle release failed for ${idText}:`, error); }
      }
    }
    if (typeof persistence?.borrowSession !== 'function') throw new MemoryError('session-unavailable', 'session is not loaded and cold-session access is unavailable', 503);
    let borrowed;
    try {
      borrowed = await persistence.borrowSession(idText);
      const detached = borrowed?.source === 'prepared' ? borrowed.preparedSession : this.ctx.sessions?.get?.(idText);
      if (detached === undefined) throw new MemoryError('session-not-found', 'session was not found', 404);
      return await callback(detached);
    } catch (error) {
      if (error instanceof MemoryError) throw error;
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] cold session distill access failed for ${idText}:`, error);
      throw new MemoryError('session-unavailable', 'session could not be loaded for distillation', 503);
    } finally {
      try { borrowed?.[Symbol.dispose]?.(); } catch (error) { this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] cold session lease release failed for ${idText}:`, error); }
    }
  }

  injectMemoryIntoSession(sessionId, memoryId) {
    const sid = normalizePlainText(sessionId, 128);
    const idText = normalizePlainText(memoryId, 128);
    if (!sid) throw new MemoryError('invalid-session-id', 'sessionId is required', 400);
    if (!idText) throw new MemoryError('invalid-memory-id', 'memoryId is required', 400);
    const session = this.ctx.sessions?.get?.(sid);
    if (session === undefined || session === null) throw new MemoryError('session-not-found', 'session was not found', 404);
    if (typeof session.append !== 'function') throw new MemoryError('session-unavailable', 'session cannot accept messages', 409);
    const memory = this.memoryById(idText);
    if (memory === undefined) throw new MemoryError('memory-not-found', 'memory was not found', 404);
    const existingIds = currentMemoryHitIds(session);
    if (existingIds.has(memory.id)) {
      return { injected: false, duplicate: true, memoryId: memory.id, approxChars: 0 };
    }
    const limited = truncateMemoryTextForInjection(memory.id, memory.text ?? '');
    const hit = {
      id: memory.id,
      text: limited.text,
      truncated: limited.truncated,
      directoryName: memory.directoryName ?? '',
      tags: Array.isArray(memory.tags) ? memory.tags : [],
      updatedAt: memory.updatedAt ?? 0,
      rank: 0
    };
    const text = renderManualMemoryInjection(hit);
    const message = createUserMessage({
      content: [{ type: 'text', text }],
      source: buildMemorySource({
        kind: MEMORY_MANUAL_SOURCE,
        hitIds: [memory.id],
        snapshot: [{ id: memory.id, text: limited.text, directoryName: hit.directoryName, tags: hit.tags }],
        summary: '手动注入 1 条记忆'
      })
    });
    /* 手动注入也走步边界写盘门：用户完全可能在某个工具正在跑的那几秒里点「注入」，
       那一刻直写会把消息插进 tool/call 与 tool/result 之间 → 模型侧整轮被 provider 拒收
       （tool_use ids were found without tool_result blocks immediately after）。
       没有工具在跑时依旧直写，行为与延迟都不变。 */
    const gateResult = stepGate.appendOrDefer(session, message, { source: 'memory-manual', memoryId: memory.id });
    return {
      injected: true,
      duplicate: false,
      memoryId: memory.id,
      approxChars: text.length,
      ...(gateResult.deferred ? { queued: true, note: '有工具尚未结算，已排队到下一次步边界落盘' } : {})
    };
  }

  async handleActivity(req, res) {
    if (req.method !== 'GET') return respond(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'GET required' } });
    const url = new URL(req.url || '/dsh-session-kit/memory/activity', 'http://dsh.local');
    const view = url.searchParams.get('view') === 'logs' ? 'logs' : 'progress';
    const limit = Number(url.searchParams.get('limit') || 50);
    const before = url.searchParams.get('before');
    return respond(res, 200, { ok: true, value: this.activitySnapshot(view, limit, before ? Number(before) : undefined) });
  }

  async handle(req, res) {
    if (req.method === 'GET') {
      const url = new URL(req.url || MEMORY_ROUTE, 'http://dsh.local');
      const sessionId = normalizePlainText(url.searchParams.get('sessionId') ?? '', 128);
      return respond(res, 200, { ok: true, value: this.snapshot(sessionId) });
    }
    if (req.method !== 'POST') return respond(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'POST required' } });
    const contentType = req.headers?.['content-type'];
    if (typeof contentType !== 'string' || !contentType.toLowerCase().startsWith('application/json')) return respond(res, 415, { ok: false, error: { code: 'invalid-request', message: 'application/json required' } });
    try {
      const body = await readJsonBody(req);
      const action = typeof body?.action === 'string' ? body.action : 'snapshot';
      switch (action) {
        case 'snapshot': break;
        case 'inject-memory': {
          const sessionId = normalizePlainText(body.sessionId, 128);
          const result = this.injectMemoryIntoSession(sessionId, body.memoryId);
          return respond(res, 200, { ok: true, value: { ...this.snapshot(sessionId), injection: result } });
        }
        case 'turn-memory-hits': {
          const sessionId = normalizePlainText(body.sessionId, 128);
          const session = this.ctx.sessions?.get?.(sessionId);
          if (session === undefined) throw new MemoryError('session-not-found', 'session was not found', 404);
          let turn = Number(body.turn);
          if (!Number.isSafeInteger(turn) || turn < 0) {
            const messageId = normalizePlainText(body.messageId, 128);
            if (!messageId) throw new MemoryError('invalid-turn', 'turn or messageId is required', 400);
            turn = undefined;
            for (const event of sessionEvents(session)) {
              if (event.type !== 'assistant/message') continue;
              if (String(event.data?.message?.id ?? '') !== messageId) continue;
              if (Number.isSafeInteger(event.data?.turn)) {
                turn = event.data.turn;
                break;
              }
            }
            if (turn === undefined) throw new MemoryError('turn-not-found', 'turn was not found for the given messageId', 404);
          }
          /* 纯会话日志计算（无内存快照、无外部存储）：读时扫描召回记录解析
             展示来源（强轮自身 / 弱轮继承背景或显示自身，跳过已删除轮次），
             回退注入事件 hitIds（旧会话）；重启后可完整重算。 */
          const foldMap = foldTurnContextMemory(sessionEvents(session));
          const hits = foldMap.get(turn) ?? [];
          const previousTurn = [...foldMap.keys()].filter((candidate) => candidate < turn).sort((left, right) => right - left)[0];
          const previousIds = new Set((previousTurn === undefined ? [] : foldMap.get(previousTurn) ?? []).map((hit) => hit.id));
          const memories = [];
          for (const hit of hits) {
            if (hit.text !== '') {
              memories.push({ ...hit, newRecall: !previousIds.has(hit.id) });
              continue;
            }
            /* 遗留注入（无快照）的兜底：以记忆库实时解析，查不到（已删）丢弃 */
            const memory = this.memoryById(hit.id);
            if (memory !== undefined) memories.push({ id: hit.id, text: memory.text ?? '', directoryName: memory.directoryName ?? '', tags: memory.tags ?? [], pinned: memory.pinned === true, newRecall: !previousIds.has(hit.id) });
          }
          return respond(res, 200, { ok: true, value: { turn, hitIds: memories.map((memory) => memory.id), memories, mode: 'events' } });
        }
        case 'create-directory': this.createDirectory(body); break;
        case 'update-directory': this.updateDirectory(body); break;
        case 'delete-directory': this.deleteDirectory(body); break;
        case 'create-tag': this.createTag(body); break;
        case 'set-tag-status': this.setTagStatus(body); break;
        case 'clear-activity-logs': {
          const cleared = this.clearActivityLogs();
          return respond(res, 200, { ok: true, value: { ...this.snapshot(body?.sessionId), ...cleared } });
        }
        case 'cleanup-token-usage': return respond(res, 200, { ok: true, value: this.cleanupTokenUsage() });
        case 'usage-overview': return respond(res, 200, { ok: true, value: this.usageOverview() });
        case 'cleanup-report': return respond(res, 200, { ok: true, value: this.memoryCleanupReport() });
        case 'bulk-set-memory-status': return respond(res, 200, { ok: true, value: { ...this.snapshot(body?.sessionId), ...this.bulkSetMemoryStatus(body) } });
        case 'supersede-memories': return respond(res, 200, { ok: true, value: { ...this.snapshot(body?.sessionId), ...this.supersedeMemories(body) } });
        case 'delete-tag': this.deleteTag(body); break;
        case 'create-memory': this.createMemory(body, { logActivity: true }); break;
        case 'persist-memory': this.persistMemory(body, { logActivity: true }); break;
        case 'update-memory': this.updateMemory(body, { logActivity: true }); break;
        case 'delete-memory': this.deleteMemory(body); break;
        case 'set-session-directory': this.setSessionDirectory(body); break;
        case 'set-auto-distill': this.setAutoDistill(body); break;
        case 'set-all-sessions-enabled': this.setAllSessionsEnabled(body); break;
        case 'set-first-turn-auto-match': this.setFirstTurnAutoMatch(body); break;
        case 'set-distill-model': this.setDistillModelOverride(body.modelSelection === null ? null : body.modelSelection); break;
        case 'set-recall-settings': this.setRecallSettings(body.recallSettings ?? body); break;
        case 'debug-distill': {
          const sessionId = normalizePlainText(body.sessionId, 128);
          const session = this.ctx.sessions?.get?.(sessionId);
          const agent = this.ctx.agents?.get?.(sessionId);
          const lastTurn = session === undefined ? undefined : lastCompletedTurn(session);
          const turnRows = session !== undefined && lastTurn !== undefined ? turnTranscript(session, lastTurn) : [];
          const header = session?.requestHeader?.();
          return respond(res, 200, {
            ok: true,
            value: {
              sessionId,
              sessionFound: session !== undefined,
              agentFound: agent !== undefined,
              autoDistillEnabled: this.autoDistillEnabled(),
              firstTurnAutoMatchEnabled: this.autoMatchEnabled(),
              allSessionsDirectoryEnabled: this.allSessionsEnabled(),
              lastCompletedTurn: lastTurn,
              totalEvents: sessionEvents(session).length,
              turnEndEvents: sessionEvents(session).filter((e) => e.type === 'turn/end').length,
              turnEndCompleted: sessionEvents(session).filter((e) => e.type === 'turn/end' && e.data?.reason?.kind === 'completed').length,
              turnRowsCount: turnRows.length,
              turnRowsRoles: turnRows.map((r) => r.role),
              transcriptLength: turnRows.length > 0 ? truncateMiddle(renderTranscript(turnRows), MAX_DISTILL_INPUT_CHARS).length : 0,
              headerConfig: header?.config ? { provider: header.config.provider, model: header.config.model } : undefined,
              agentOptions: agent?.options ? { provider: agent.options.provider, model: agent.options.model } : undefined,
              route: agent !== undefined || session !== undefined ? routeForDistill(agent, session) : undefined
            }
          });
        }
        case 'distill-turn': {
          const sessionId = normalizePlainText(body.sessionId, 128);
          const requestedTurn = Number(body.turn);
          const messageId = normalizePlainText(body.messageId, 128);
          if ((!Number.isSafeInteger(requestedTurn) || requestedTurn < 0) && !messageId) throw new MemoryError('invalid-turn', 'turn or messageId is required', 400);
          const modelSelection = normalizeModelSelection(body.modelSelection);
          const distill = await this.withDistillSession(sessionId, async (session) => {
            let turn = requestedTurn;
            if (!Number.isSafeInteger(turn) || turn < 0) {
              /* assistant-actions slot 只提供 assistant messageId；在 live/cold session 中反查真实轮次。 */
              turn = undefined;
              for (const event of sessionEvents(session)) {
                if (event.type !== 'assistant/message') continue;
                if (String(event.data?.message?.id ?? '') !== messageId) continue;
                if (Number.isSafeInteger(event.data?.turn) && event.data.turn >= 0) {
                  turn = event.data.turn;
                  break;
                }
              }
              if (turn === undefined) throw new MemoryError('turn-not-found', 'turn was not found for the given messageId', 404);
            }
            if (!sessionEvents(session).some((event) => event.type === 'turn/end' && event.data?.turn === turn)) throw new MemoryError('turn-not-found', 'turn was not found', 404);
            return this.distillTurn(session, turn, modelSelection);
          });
          return respond(res, 200, { ok: true, value: { ...this.snapshot(sessionId), distill } });
        }
        case 'distill-now': {
          const sessionId = normalizePlainText(body.sessionId, 128);
          const modelSelection = normalizeModelSelection(body.modelSelection);
          const distill = await this.withDistillSession(sessionId, async (session) => {
            const turn = lastCompletedTurn(session);
            if (turn === undefined) throw new MemoryError('no-completed-turn', 'no completed turn was found', 409);
            return this.distillTurn(session, turn, modelSelection);
          });
          return respond(res, 200, { ok: true, value: { ...this.snapshot(sessionId), distill } });
        }
        default: throw new MemoryError('unknown-action', `unknown memory action: ${action}`);
      }
      return respond(res, 200, { ok: true, value: this.snapshot(body?.sessionId) });
    } catch (error) {
      if (error instanceof MemoryError) return respond(res, error.status, { ok: false, error: { code: error.code, message: error.message } });
      if (error instanceof TypeError || error instanceof SyntaxError) return respond(res, 400, { ok: false, error: { code: 'invalid-request', message: error.message } });
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory route failed:`, error);
      return respond(res, 500, { ok: false, error: { code: 'memory-failed', message: error instanceof Error ? error.message : String(error) } });
    }
  }

  memoryRow(memoryId) {
    const idText = normalizePlainText(memoryId, 128);
    if (!idText) return undefined;
    return this.db.prepare(`
      SELECT m.*, d.name AS directory_name,
        COALESCE((SELECT GROUP_CONCAT(t.id, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_ids,
        COALESCE((SELECT GROUP_CONCAT(t.name, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_names
      FROM memories m JOIN memory_directories d ON d.id = m.directory_id
      WHERE m.id = ?
    `).get(idText);
  }

  /* 效用埋点（2026-12-04）：memory_read 深读 = 记忆被真正使用的信号，供 dream stats。 */
  logMemoryRead(memoryId) {
    try {
      this.db.prepare("INSERT INTO memory_activity_logs (id, kind, outcome, memory_id, trigger_kind, created_at) VALUES (?, 'memory_read', 'success', ?, 'tool', ?)").run(id('activity'), memoryId, now());
    } catch (error) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory_read log failed:`, error);
    }
  }

  /* 记忆创建的 token 消耗记录：kind = auto-distill / manual-distill / memory_add。
     memory_add 无 LLM 调用，tokens/model 为 NULL；蒸馏记录成功那次尝试的用量与模型。 */
  recordMemoryTokenUsage({ kind, directoryId, sessionId, memoryScope, memoryId, model, reasoning, tokens, createdAt }) {
    try {
      this.db.prepare('INSERT INTO memory_token_usage (kind, directory_id, session_id, memory_scope, memory_id, model, reasoning, tokens, created_at, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(kind, directoryId ?? null, sessionId ?? null, memoryScope, memoryId ?? null, model ?? null, reasoning ?? null, Number.isSafeInteger(tokens) ? tokens : null, createdAt ?? now(), id('mtu'));
    } catch (error) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory token usage record failed:`, error);
    }
  }

  cleanupTokenUsage() {
    try {
      const cutoff = now() - MEMORY_TOKEN_USAGE_RETENTION_MS;
      const oldest = this.db.prepare('SELECT MIN(created_at) AS created_at FROM memory_token_usage').get()?.created_at;
      if (!Number.isFinite(Number(oldest)) || Number(oldest) >= cutoff) return { removed: 0 };
      const result = this.db.prepare('DELETE FROM memory_token_usage WHERE created_at < ?').run(cutoff);
      return { removed: Number(result.changes) || 0 };
    } catch (error) {
      this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] token usage cleanup failed:`, error);
      return { removed: 0 };
    }
  }

  /* 总览聚合：今天/本周/本月/最近四个窗口（本地时区边界）。四窗口为嵌套包含
     关系，单次扫描（从最早窗口起点起）+ JS 单遍分桶：每行只遍历一次、对
     满足条件的窗口累加（窗口数恒定 4），替代原先 4 次全表查询取行物化。 */
  usageOverview() {
    const startOfDay = new Date(now());
    startOfDay.setHours(0, 0, 0, 0);
    const startOfWeek = new Date(startOfDay);
    startOfWeek.setDate(startOfDay.getDate() - ((startOfDay.getDay() + 6) % 7));
    const startOfMonth = new Date(startOfDay.getFullYear(), startOfDay.getMonth(), 1);
    const startOfRecent = now() - MEMORY_TOKEN_USAGE_RETENTION_MS;
    const scanFrom = Math.min(startOfMonth.getTime(), startOfRecent);
    const windows = [
      ['today', startOfDay.getTime()],
      ['week', startOfWeek.getTime()],
      ['month', startOfMonth.getTime()],
      ['recent', startOfRecent]
    ];
    const makeBucket = () => ({ total: 0, models: new Map(), kinds: new Map(), projects: new Map() });
    const buckets = { today: makeBucket(), week: makeBucket(), month: makeBucket(), recent: makeBucket() };
    const rows = this.db.prepare('SELECT kind, directory_id, model, created_at, tokens FROM memory_token_usage WHERE created_at >= ? AND tokens IS NOT NULL AND tokens > 0').all(scanFrom);
    for (const row of rows) {
      const tokens = Number(row.tokens) || 0;
      const model = row.model || '';
      const kind = row.kind || '';
      const project = row.directory_id || '';
      for (const [name, from] of windows) {
        if (Number(row.created_at) < from) continue;
        const bucket = buckets[name];
        bucket.total += tokens;
        bucket.models.set(model, (bucket.models.get(model) || 0) + tokens);
        bucket.kinds.set(kind, (bucket.kinds.get(kind) || 0) + tokens);
        bucket.projects.set(project, (bucket.projects.get(project) || 0) + tokens);
      }
    }
    const directoryNames = new Map(this.db.prepare('SELECT id, name FROM memory_directories').all().map((entry) => [entry.id, entry.name]));
    const ranked = (map, decorate) => [...map.entries()]
      .map(([key, value]) => ({ key, tokens: value, ...decorate(key) }))
      .sort((left, right) => right.tokens - left.tokens);
    return {
      today: { total: buckets.today.total, models: ranked(buckets.today.models, () => ({})), kinds: ranked(buckets.today.kinds, () => ({})), projects: ranked(buckets.today.projects, (key) => ({ directoryId: key, name: directoryNames.get(key) ?? null })) },
      week: { total: buckets.week.total, models: ranked(buckets.week.models, () => ({})), kinds: ranked(buckets.week.kinds, () => ({})), projects: ranked(buckets.week.projects, (key) => ({ directoryId: key, name: directoryNames.get(key) ?? null })) },
      month: { total: buckets.month.total, models: ranked(buckets.month.models, () => ({})), kinds: ranked(buckets.month.kinds, () => ({})), projects: ranked(buckets.month.projects, (key) => ({ directoryId: key, name: directoryNames.get(key) ?? null })) },
      recent: { total: buckets.recent.total, models: ranked(buckets.recent.models, () => ({})), kinds: ranked(buckets.recent.kinds, () => ({})), projects: ranked(buckets.recent.projects, (key) => ({ directoryId: key, name: directoryNames.get(key) ?? null })) }
    };
  }

  memoryById(memoryId) {
    const idText = normalizePlainText(memoryId, 128);
    const ephemeral = this.ephemeral.get(idText);
    if (ephemeral !== undefined) return compactMemory({
      id: ephemeral.id,
      text: ephemeral.text,
      status: ephemeral.status,
      directoryId: ephemeral.directoryId ?? '',
      directoryName: ephemeral.directoryName ?? '',
      tags: ephemeral.tags,
      createdAt: ephemeral.createdAt,
      updatedAt: ephemeral.updatedAt,
      lastRecalledAt: ephemeral.lastRecalledAt ?? 0,
       creationMethod: ephemeral.creationMethod
    });
    const row = this.memoryRow(idText);
    return row === undefined ? undefined : compactMemory(memoryFromRow(row, true));
  }

  /* allowContentGuess=false 用于「用户显式要求记住」这一路径：用户没指定记忆项目时固定落
     default。注意不能只关掉内容打分——「唯一非 default 目录」「只启用了一个目录」这两条
     捷径同样会把记忆甩出 default，故它们也必须一起受该开关约束。
     其余调用方默认 true，行为与原来完全一致。 */
  resolveToolDirectoryId(input = {}, sessionId = '', text = '', { allowContentGuess = true } = {}) {
    const directoryId = normalizePlainText(input.directoryId, 128);
    if (directoryId) {
      if (this.db.prepare('SELECT id FROM memory_directories WHERE id = ?').get(directoryId) === undefined) throw new MemoryError('directory-not-found', 'directory was not found', 404);
      return directoryId;
    }
    const directoryName = normalizePlainText(input.directoryName ?? input.directory, MAX_DIRECTORY_NAME_LENGTH);
    if (directoryName) return this.ensureDirectory(directoryName);
    /* 工作区选择注入开启时的工作区落点：未指定项目时，优先写入当前工作区的绑定项目。
       唯一绑定=直接落；多个绑定=按正文相关性在绑定项目内猜，仍猜不到则落第一个
       （确定性，避免又回流 default）；当前工作区未绑定则保持 default 兜底。
       用户显式指定 directoryName 的调用已在上面返回，绝不受这里影响。 */
    {
      const boundNames = this.workspaceBoundDirectoryNames(sessionId);
      if (boundNames.length > 0) {
        const placeholders = boundNames.map(() => '?').join(', ');
        const boundRows = this.db.prepare(`SELECT id, name, updated_at FROM memory_directories WHERE name IN (${placeholders}) ORDER BY updated_at DESC, lower(name)`).all(...boundNames);
        if (boundRows.length === 1) return boundRows[0].id;
        if (boundRows.length > 1) {
          const guessed = guessDirectoryIdByContent(boundRows, text);
          return guessed || boundRows[0].id;
        }
      }
    }
    if (allowContentGuess) {
      const enabled = this.enabledDirectoryIds(sessionId);
      if (enabled.length === 1) return enabled[0];
      if (enabled.length > 1) {
        const placeholders = enabled.map(() => '?').join(', ');
        const rows = this.db.prepare(`SELECT id, name, updated_at FROM memory_directories WHERE id IN (${placeholders})`).all(...enabled);
        const nonDefaultRows = rows.filter((row) => !PROTECTED_MEMORY_DIRECTORY_NAMES.has(row.name));
        if (nonDefaultRows.length === 1) return nonDefaultRows[0].id;
        const guessed = guessDirectoryIdByContent(nonDefaultRows.length > 0 ? nonDefaultRows : rows, text);
        if (guessed) return guessed;
      }
    }
    return this.ensureDirectory(DEFAULT_MEMORY_DIRECTORY_NAME);
  }

  /* 工具写操作异步队列：LLM 调用 memory_add/memory_update 时只做同步预校验并入队，
     实际写入在 setTimeout(0) 宏任务中执行（工具结果先送达 LLM，写库随后进行，FIFO 保序）。
     失败不再抛给对话流，只记 warn 日志与活动日志（可在记忆管理弹窗日志页查看）。 */
  queueToolWrite(run) {
    const timer = setTimeout(() => {
      this.toolWriteTimers.delete(timer);
      try {
        run();
      } catch (error) {
        this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] async memory tool write failed:`, error);
      }
    }, 0);
    this.toolWriteTimers.add(timer);
    if (typeof timer?.unref === 'function') timer.unref();
    return timer;
  }

  /* explicit=true 表示该调用由「用户显式要求记住」触发：目录不按正文猜，标签缺省兜底为用户偏好。
     其余调用方保持原行为（目录按内容猜、标签按正文推断）。 */
  addToolMemory(input = {}, sessionId = '', activityContext = {}, options = {}) {
    const explicit = options.explicit === true;
    const userSummary = activityContext.userText || input.text || input.content;
    const activity = this.beginActivity('memory_add', { sessionId: '', sessionTitle: '', turn: activityContext.turn, callId: activityContext.callId, summary: activitySummaryText(userSummary), triggerKind: 'tool' });
    const body = normalizeMemoryBodyForWrite(input.text ?? input.content);
    if (body.length < 6) {
      this.finishActivity(activity, 'failed', { errorCode: 'invalid-memory-text', errorMessage: 'memory text must not be empty' });
      throw new MemoryError('invalid-memory-text', 'memory text must not be empty');
    }
    const run = () => {
      try {
        const hash = memoryHash(body);
        const duplicate = this.persistentByHash(hash);
        if (duplicate !== undefined) {
          this.finishActivity(activity, 'duplicate', { memoryId: duplicate });
          return;
        }
        const directoryId = this.resolveToolDirectoryId(input, sessionId, body, { allowContentGuess: !explicit });
        /* 标签来源三级：模型显式给的 > 显式请求兜底（用户偏好） > 按正文推断。
           原行为（未给标签即按正文推断）只在非显式路径保留。 */
        const providedTags = Array.isArray(input.tags) || Array.isArray(input.tagNames)
          ? uniqueStrings(input.tags ?? input.tagNames, MAX_TAGS_PER_MEMORY).map(normalizeTagName).filter(Boolean)
          : [];
        const tagNames = providedTags.length > 0
          ? providedTags
          : explicit
            ? uniqueStrings(EXPLICIT_MEMORY_REQUEST_TAGS, MAX_TAGS_PER_MEMORY)
            : normalizeTagNames(undefined, body);
        const status = normalizeStatus(input.status, 'active');
        const stamp = now();
        const memoryId = id('mem');
        this.db.prepare('INSERT INTO memories (id, directory_id, body, status, content_hash, creation_method, created_at, updated_at, last_recalled_at, pinned) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)')
          .run(memoryId, directoryId, body, status, hash, 'memory_add', stamp, stamp, input.pinned === true ? 1 : 0);
        this.setMemoryTags(memoryId, tagNames);
        /* 明确取代：只处理调用方给出的旧 id，不靠模糊相似度误伤。
           旧记忆退出召回并留下 superseded_by；pinned 旧记忆也允许被明确取代。 */
        const supersedes = Array.isArray(input.supersedes) ? [...new Set(input.supersedes.map((value) => String(value ?? '').trim()).filter((value) => value && value !== memoryId))] : [];
        for (const oldId of supersedes) {
          const exists = this.db.prepare('SELECT id FROM memories WHERE id = ?').get(oldId);
          if (!exists) continue;
          this.db.prepare("UPDATE memories SET status = 'inactive', superseded_by = ?, updated_at = ? WHERE id = ?").run(memoryId, stamp, oldId);
          this.reindexMemory(oldId);
        }
        this.reindexMemory(memoryId);
        this.recordMemoryTokenUsage({
          kind: 'memory_add',
          directoryId,
          sessionId,
          memoryScope: 'persistent',
          memoryId,
          tokens: null,
          createdAt: stamp
        });
        this.finishActivity(activity, 'success', { memoryId });
      } catch (error) {
        this.finishActivity(activity, 'failed', { errorCode: error?.code, errorMessage: error?.message || String(error) });
        throw error;
      }
    };
    this.queueToolWrite(run);
    return { accepted: true };
  }

  /* 冷记忆整理：只生成候选与统计，不自动删除/停用。
     重复组按规范化正文哈希聚类；同组保留最近更新的一条作为建议保留项。 */
  memoryCleanupReport() {
    const staleBefore = now() - 90 * 86400000;
    const rows = this.db.prepare(`
      SELECT m.id, m.body, m.updated_at, m.last_recalled_at, COALESCE(m.recall_count, 0) AS recall_count,
             m.superseded_by, d.name AS directory_name
      FROM memories m JOIN memory_directories d ON d.id = m.directory_id
      WHERE m.status = 'active' AND COALESCE(m.pinned, 0) = 0
        /* 派生记忆不参与冷清理（2026-12-05 事故：刚生成的项目地图召回数为 0，
           被「从未召回」一键停用误杀）。地图/体检报告是 dream 维护的常驻资产。 */
        AND NOT EXISTS (
          SELECT 1 FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id
          WHERE l.memory_id = m.id AND t.name IN ('项目地图', '知识库体检')
        )
    `).all();
    const summarize = (row) => ({
      id: row.id,
      directoryName: row.directory_name,
      updatedAt: Number(row.updated_at) || 0,
      lastRecalledAt: Number(row.last_recalled_at) || 0,
      recallCount: Number(row.recall_count) || 0,
      supersededBy: row.superseded_by || null,
      preview: String(row.body ?? '').replace(/\s+/g, ' ').slice(0, 180)
    });
    const neverRecalled = rows.filter((row) => !row.last_recalled_at).sort((a, b) => a.updated_at - b.updated_at).map(summarize);
    const stale = rows.filter((row) => row.last_recalled_at && Number(row.last_recalled_at) < staleBefore)
      .sort((a, b) => a.last_recalled_at - b.last_recalled_at).map(summarize);
    const groups = new Map();
    for (const row of rows) {
      const hash = normalizeHashText(row.body);
      if (hash.length < 24) continue;
      if (!groups.has(hash)) groups.set(hash, []);
      groups.get(hash).push(row);
    }
    const duplicates = [...groups.values()].filter((group) => group.length > 1).map((group) => {
      group.sort((a, b) => b.updated_at - a.updated_at);
      return { keepId: group[0].id, items: group.map(summarize) };
    });
    return {
      generatedAt: now(),
      activeCount: rows.length,
      neverRecalled,
      stale,
      duplicates,
      note: '停用只退出自动召回，不删除正文；可在永久记忆中重新激活。固定召回记忆不参与清理。'
    };
  }

  /* 人工确认同主题替换：keepId 为当前有效记忆，旧 id 退出召回并留 superseded_by。 */
  supersedeMemories(input = {}) {
    const keepId = String(input.keepId ?? '').trim();
    const ids = Array.isArray(input.ids) ? [...new Set(input.ids.map((value) => String(value ?? '').trim()).filter((value) => value && value !== keepId))].slice(0, 100) : [];
    if (!keepId || ids.length === 0) throw new MemoryError('invalid-supersede', 'keepId and old ids are required', 400);
    if (!this.db.prepare('SELECT id FROM memories WHERE id = ?').get(keepId)) throw new MemoryError('memory-not-found', 'keep memory was not found', 404);
    const stamp = now();
    const placeholders = ids.map(() => '?').join(', ');
    const result = this.db.prepare(`UPDATE memories SET status = 'inactive', superseded_by = ?, updated_at = ? WHERE id IN (${placeholders})`).run(keepId, stamp, ...ids);
    this.startFtsRebuild();
    return { changed: result.changes };
  }

  bulkSetMemoryStatus(input = {}) {
    const ids = Array.isArray(input.ids) ? [...new Set(input.ids.map((value) => String(value ?? '').trim()).filter(Boolean))].slice(0, 200) : [];
    const status = normalizeStatus(input.status, '');
    if (ids.length === 0 || !STATUS_VALUES.has(status)) throw new MemoryError('invalid-bulk-status', 'invalid ids or status', 400);
    const placeholders = ids.map(() => '?').join(', ');
    const result = this.db.prepare(`UPDATE memories SET status = ?, updated_at = ? WHERE id IN (${placeholders}) AND COALESCE(pinned, 0) = 0`).run(status, now(), ...ids);
    this.startFtsRebuild();
    return { changed: result.changes };
  }

  stopMemory(input = {}) {
    const memoryId = normalizePlainText(input.memoryId, 128);
    if (!memoryId) throw new MemoryError('invalid-memory-id', 'memoryId must not be empty', 400);
    this.updateMemory({ memoryId, status: 'inactive' });
    const memory = this.memoryById(memoryId);
    if (memory === undefined) throw new MemoryError('memory-not-found', 'memory was not found', 404);
    return memory;
  }

  updateToolMemory(input = {}, sessionId = '') {
    const memoryId = normalizePlainText(input.memoryId, 128);
    if (!memoryId) throw new MemoryError('invalid-memory-id', 'memoryId must not be empty', 400);
    const hasText = input.text !== undefined || input.content !== undefined;
    const hasStatus = input.status !== undefined;
    const hasTags = Array.isArray(input.tags) || Array.isArray(input.tagNames);
    const hasDirectory = input.directoryId !== undefined || input.directoryName !== undefined || input.directory !== undefined;
    const hasPinned = typeof input.pinned === 'boolean';
    if (!hasText && !hasStatus && !hasTags && !hasDirectory && !hasPinned) throw new MemoryError('empty-update', 'provide text, tags, status, pinned, or directory to update', 400);
    const before = this.memoryById(memoryId);
    if (before === undefined) throw new MemoryError('memory-not-found', 'memory was not found', 404);
    const activity = this.beginActivity('memory_update', { sessionId: '', sessionTitle: '', memoryId, summary: activitySummaryText(before.text || `memory ${memoryId}`), triggerKind: 'tool' });
    const payload = { memoryId };
    if (hasText) payload.text = input.text ?? input.content;
    if (hasStatus) payload.status = input.status;
    if (hasTags) payload.tagNames = input.tags ?? input.tagNames;
    if (hasPinned) payload.pinned = input.pinned;
    if (input.directoryId !== undefined) payload.directoryId = input.directoryId;
    else if (input.directoryName !== undefined || input.directory !== undefined) payload.directoryId = this.resolveToolDirectoryId(input);
    const run = () => {
      try {
        this.updateMemory(payload);
        const memory = this.memoryById(memoryId);
        if (memory === undefined) throw new MemoryError('memory-not-found', 'memory was not found', 404);
        this.finishActivity(activity, 'success', { memoryId, summary: activitySummaryText(memory.text) });
      } catch (error) {
        this.finishActivity(activity, 'failed', { memoryId, errorCode: error?.code, errorMessage: error?.message || String(error) });
        throw error;
      }
    };
    this.queueToolWrite(run);
    return { accepted: true };
  }

  activeRecallGuard(toolName, args = {}, exec = {}) {
    const sessionId = normalizeToolSessionId(exec.agent?.session?.id, args.sessionId);
    const turn = activeRecallTurn(exec);
    const key = `${sessionId || 'no-session'}:${turn}`;
    const stamp = now();
    const entry = this.activeRecallByTurn.get(key) ?? { signatures: new Set(), updatedAt: stamp };
    const signature = normalizeActiveRecallArgs(toolName, args);
    if (entry.signatures.has(signature)) {
      entry.updatedAt = stamp;
      this.activeRecallByTurn.set(key, entry);
      return { blocked: true, reason: 'duplicate' };
    }
    entry.signatures.add(signature);
    entry.updatedAt = stamp;
    this.activeRecallByTurn.set(key, entry);
    for (const [entryKey, value] of this.activeRecallByTurn) {
      if (this.activeRecallByTurn.size <= 200 && stamp - Number(value.updatedAt ?? 0) <= 3600000) continue;
      this.activeRecallByTurn.delete(entryKey);
    }
    return { blocked: false };
  }

  memorySearchDirectoryIds(input = {}, sessionId = '') {
    const directoryId = normalizePlainText(input.directoryId, 128);
    if (directoryId) {
      if (this.db.prepare('SELECT id FROM memory_directories WHERE id = ?').get(directoryId) === undefined) throw new MemoryError('directory-not-found', 'directory was not found', 404);
      return [directoryId];
    }
    const directoryName = normalizePlainText(input.directoryName ?? input.directory, MAX_DIRECTORY_NAME_LENGTH);
    if (directoryName) {
      const row = this.db.prepare('SELECT id FROM memory_directories WHERE lower(name) = lower(?)').get(directoryName);
      return row === undefined ? [] : [row.id];
    }
    if (input.scope === 'enabled') return this.enabledDirectoryIds(sessionId);
    return this.db.prepare('SELECT id FROM memory_directories').all().map((row) => row.id);
  }

  searchMemories(queryText, options = {}) {
    const startedAt = now();
    const limit = clampToolLimit(options.limit, MEMORY_TOOL_DEFAULT_ITEMS, MEMORY_TOOL_MAX_ITEMS);
    const sessionId = normalizeToolSessionId(options.sessionId, options.fallbackSessionId);
    const directoryIds = this.memorySearchDirectoryIds(options, sessionId);
    if (directoryIds.length === 0) return [];
    const timeRange = resolveToolTimeRange(queryText, options);
    const searchText = stripTimeQueryNoise(queryText, timeRange);
    const terms = extractSearchTerms(searchText);
    const query = ftsQuery(searchText);
    const placeholders = directoryIds.map(() => '?').join(', ');
    const status = normalizePlainText(options.status, 16);
    const statusSql = status && status !== 'all' ? 'AND m.status = ?' : '';
    const statusArgs = status && status !== 'all' ? [normalizeStatus(status, 'active')] : [];
    const timeSql = timeRange !== undefined ? 'AND ((m.created_at >= ? AND m.created_at < ?) OR (m.updated_at >= ? AND m.updated_at < ?))' : '';
    const timeArgs = timeRange !== undefined ? [timeRange.start, timeRange.end, timeRange.start, timeRange.end] : [];
    const customContext = customTagMatchContext(searchText || queryText);
    const customRows = this.customTagCandidateRows(directoryIds, customContext, { status, timeRange });
    let rows = [];
    if (this.ftsAvailable && query) {
      try {
        rows = mergeRecallRows(this.db.prepare(`
          SELECT m.*, d.name AS directory_name,
            COALESCE((SELECT GROUP_CONCAT(t.id, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_ids,
            COALESCE((SELECT GROUP_CONCAT(t.name, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_names,
            bm25(memory_fts) AS rank
          FROM memory_fts JOIN memories m ON memory_fts.id = m.id JOIN memory_directories d ON d.id = m.directory_id
          WHERE memory_fts MATCH ? AND m.directory_id IN (${placeholders}) ${statusSql} ${timeSql}
          ORDER BY rank ASC
        `).all(query, ...directoryIds, ...statusArgs, ...timeArgs), customRows);
      } catch (error) {
        this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory_search FTS failed; using fallback:`, error);
      }
    }
    if (rows.length === 0) {
      rows = this.db.prepare(`
        SELECT m.*, d.name AS directory_name,
          COALESCE((SELECT GROUP_CONCAT(t.id, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_ids,
          COALESCE((SELECT GROUP_CONCAT(t.name, char(31)) FROM memory_tag_links l JOIN memory_tags t ON t.id = l.tag_id WHERE l.memory_id = m.id AND t.status = 'active'), '') AS tag_names,
          0 AS rank
        FROM memories m JOIN memory_directories d ON d.id = m.directory_id
        WHERE m.directory_id IN (${placeholders}) ${statusSql} ${timeSql}
      `).all(...directoryIds, ...statusArgs, ...timeArgs)
        .map((row) => ({ ...row, rank: -scoreFallback(row, terms) }))
        .filter((row) => terms.length === 0 || row.rank < 0 || customTagWeightForRow(row, customContext) > 0 || timeRange !== undefined);
    }
    rows = mergeRecallRows(rows, customRows);
    const wantedTags = normalizeDistillList(options.tags ?? options.tagNames, MAX_TAGS_PER_MEMORY);
    if (wantedTags.length > 0) rows = rows.filter((row) => rowTagNames(row).some((tag) => wantedTags.includes(tag)));
    const profile = options.profile ?? detectRecallProfile(queryText);
    return rerankRecallRows(rows, profile, startedAt, searchText || queryText).slice(0, limit).map((row) => compactMemory(memoryFromRow(row, true)));
  }

  async searchConversations(queryText, options = {}) {
    const query = normalizePlainText(queryText, 1000);
    const timeRange = resolveToolTimeRange(query, options);
    const searchText = stripTimeQueryNoise(query, timeRange);
    const terms = extractSearchTerms(searchText);
    if (timeRange === undefined && searchText.length < 2 && terms.length === 0) return [];
    const limit = clampToolLimit(options.limit, CONVERSATION_SEARCH_DEFAULT_RESULTS, CONVERSATION_SEARCH_MAX_RESULTS);
    const sessionLimit = clampToolLimit(options.sessionLimit, timeRange === undefined ? CONVERSATION_SEARCH_DEFAULT_SESSIONS : CONVERSATION_SEARCH_TIME_DEFAULT_SESSIONS, CONVERSATION_SEARCH_MAX_SESSIONS);
    const includeSubagents = options.includeSubagents === true;
    const includeCurrent = options.includeCurrent !== false;
    const includeArchived = options.includeArchived !== false;
    const archivedSessionIds = new Set((this.ctx.workspaceRegistry?.archivedSessionIds ?? []).map(String));
    const currentSessionId = normalizeToolSessionId(options.currentSessionId, options.fallbackSessionId);
    const seen = new Set();
    const sessions = [];
    const shouldInclude = (session) => {
      const idText = String(session?.id ?? session?.header?.id ?? '');
      if (!idText || seen.has(idText)) return false;
      if (!includeCurrent && currentSessionId && idText === currentSessionId) return false;
      if (!includeArchived && archivedSessionIds.has(idText)) return false;
      if (!includeSubagents && (session?.header?.parentSession !== undefined || session?.header?.origin === 'subagent')) return false;
      return true;
    };
    for (const session of this.ctx.sessions?.list?.() ?? []) {
      if (sessions.length >= sessionLimit) break;
      if (!shouldInclude(session)) continue;
      seen.add(String(session.id ?? session.header?.id));
      sessions.push(session);
    }
    const persistence = this.ctx.sessionPersistence;
    const handleStylePersistence = isHandleStylePersistence(persistence);
    const canInspectColdSessions = typeof persistence?.list === 'function'
      && (handleStylePersistence || typeof persistence?.inspect === 'function');
    if (sessions.length < sessionLimit && canInspectColdSessions) {
      const headers = await persistenceHeaders(persistence, options.signal).catch((error) => {
        this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] conversation_search list failed:`, error);
        return [];
      });
      for (const header of [...headers].sort((left, right) => Number(right.createdAt ?? 0) - Number(left.createdAt ?? 0))) {
        if (sessions.length >= sessionLimit) break;
        const idText = String(header?.id ?? '');
        if (!idText || seen.has(idText)) continue;
        if (!includeCurrent && currentSessionId && idText === currentSessionId) continue;
        if (!includeArchived && archivedSessionIds.has(idText)) continue;
        if (!includeSubagents && (header?.parentSession !== undefined || header?.origin === 'subagent')) continue;
        try {
          options.signal?.throwIfAborted?.();
          let session;
          if (handleStylePersistence) {
            let handle;
            let failure;
            try {
              handle = await persistence.open(idText, 'read', { signal: options.signal });
              const result = await handle.read(0, Number.MAX_SAFE_INTEGER, { signal: options.signal });
              const events = Array.isArray(result?.events) ? result.events : [];
              session = { id: header.id, header, events };
            } catch (error) {
              failure = error;
              throw error;
            } finally {
              try {
                await handle?.close?.();
              } catch (error) {
                if (failure === undefined) throw error;
              }
            }
          } else {
            const inspection = await persistence.inspect(idText, options.signal);
            const meta = persistenceHeaderOf(inspection?.meta);
            session = { id: meta.id, header: meta, events: inspection.events };
          }
          seen.add(idText);
          sessions.push(session);
        } catch (error) {
          if (options.signal?.aborted) throw error;
          this.ctx.logger?.warn?.(`[${PLUGIN_NAME}] conversation_search cold session read failed for ${idText}:`, error);
        }
      }
    }
    const bestByKey = new Map();
    for (const session of sessions) {
      for (const row of searchableSessionRows(session)) {
        if (!inTimeRange(row.time, timeRange)) continue;
        const score = scoreConversationRow(row, terms, searchText, timeRange);
        if (score <= 0) continue;
        const key = conversationRowDedupeKey(row);
        const previous = bestByKey.get(key);
        if (previous === undefined || score > previous.score || (score === previous.score && Number(row.time ?? 0) > Number(previous.row.time ?? 0))) bestByKey.set(key, { row, score });
      }
    }
    const results = [...bestByKey.values()].map(({ row, score }) => compactConversationResult(row, score));
    return results.sort((left, right) => right.score - left.score || Number(right.time ?? 0) - Number(left.time ?? 0) || String(right.sessionId).localeCompare(String(left.sessionId))).slice(0, limit);
  }
}

function memoryItemSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', required: true },
      text: { type: 'string', required: true },
      status: { type: 'string', required: true, enum: ['active', 'inactive'] },
      directoryId: { type: 'string', required: true },
      directoryName: { type: 'string', required: true },
      tags: { type: 'array', required: true, items: { type: 'string' } },
      createdAt: { type: 'integer', required: true },
      updatedAt: { type: 'integer', required: true },
      lastRecalledAt: { type: 'integer', required: true },
      pinned: { type: 'boolean', required: true },
      creationMethod: { type: 'string', required: true, enum: ['', 'manual', 'auto-distill', 'manual-distill', 'memory_add', 'import'] }
    }
  };
}

function registerMemoryTools(ctx, store, tools) {
  if (typeof tools?.register !== 'function') return () => {};
  const memorySchema = memoryItemSchema();
  const memoryListSchema = {
    type: 'array',
    required: true,
    items: memorySchema
  };
  const conversationResultSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      sessionId: { type: 'string', required: true },
      title: { type: 'string', required: true },
      turn: { type: 'integer', required: true },
      role: { type: 'string', required: true },
      text: { type: 'string', required: true },
      time: { type: 'integer', required: true },
      date: { type: 'string', required: true },
      score: { type: 'number', required: true }
    }
  };
  const statusParam = { type: 'string', enum: ['active', 'inactive'], description: 'Memory status: active is recalled, inactive is stored but not recalled.' };
  const commonMemoryParams = {
    directoryId: { type: 'string', description: 'Existing memory project/directory id. Takes precedence over directoryName.' },
    directoryName: { type: 'string', description: '记忆项目名（不存在会创建）。通常留空：归属当前工作区的项目会自动成为技术/项目记忆落点；只有跨工作区的个人事实或用户明确指定项目时才填写。' },
    tags: { type: 'array', items: { type: 'string' }, description: '记忆标签。必须主动填写，不要省略：①先归纳 1~2 个描述性标签（具体、有区分度，如"UI样式""性能优化"）；②再映射到稳定标签（用户偏好/用户画像/项目画像/项目架构/项目约束/模块路径/模块约束/项目场景/接口摘要/接口约束/项目摘要/模块摘要/排查记录/决策记录），映射得上的与描述性标签一并列出。其中接口约束指接口层面的硬性限制、排查记录指问题定位与根因、决策记录指技术选型与取舍。不要用"工作项目"这类无区分度的泛词凑数。' },
    status: statusParam,
    supersedes: { type: 'array', items: { type: 'string' }, description: '本记忆明确取代的旧记忆 id 数组。仅在同主题新结论使旧结论作废时填写；写入后旧记忆自动 inactive 并记录 superseded_by，正文保留可恢复。不要因主题相似就取代不同事实。' },
    pinned: { type: 'boolean', description: '固定召回：设为 true 后，只要该记忆所属项目在会话中启用，就保证被注入（与其他记忆一同参与相关性排序；排序未入选时在四段筛选之后额外补入，因此注入总量可能超过召回条数设置）。仅用于用户明确要求"每次都带上/固定召回/必须记住"的少数关键记忆，默认不要传。' }
  };
  const disposers = [];
  disposers.push(tools.register(defineTool({
    name: 'memory_add',
    description: '新增一条长期记忆。只在用户明确要求记住、保存偏好/约束/项目事实，或当前信息明显需要长期保留时使用。用户说了「记住」「帮我记」「记一下」「保存下来」这类话时，本工具是唯一落库途径，必须调用；系统会另发一条提示列出用户要求记住的内容，按提示写入即可。项目设置工作区归属后，本工作区的技术/项目记忆默认写入归属当前工作区的项目；其他工作区的项目不要混写。新结论与旧结论冲突时，先 memory_search 找同主题旧记忆：明确被取代的旧 id 传 supersedes，旧记忆会退出召回并留取代链；不要新旧并存。用户明确指定 directoryName 时始终优先。状态为 active。',
    parameters: {
      text: { type: 'string', required: true, description: '记忆正文。**只有代码/项目类记忆**才写成 JSON 对象：{"位置":["..."],"对象":["..."],"内容":"...","踩坑":"..."}（也接受 paths/symbols/content/pitfall 英文 key）；位置和对象必须是字符串数组，内容和踩坑允许换行。**用户身份、偏好、习惯、生活类信息一律直接写纯文本结论**，不要套 JSON 外壳——把「位置」「对象」留空的 JSON 会被程序降级处理，等于白写。不要写源码行号或验证/测试通过段落；正文必须是结论性陈述，不能是思考过程或分析草稿。注意 tags 是独立参数，不要写进正文。' },
      ...commonMemoryParams
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accepted: { type: 'boolean', required: true }
        }
      },
      render: (_args, value) => toolTextBlock(value?.accepted === true
        ? '已受理，正在后台写入记忆。可用 memory_search 确认结果；若写入失败会记录在记忆管理弹窗的日志页。'
        : '已受理，正在后台写入记忆。')
    },
    execute(args, exec) {
      const sessionId = normalizeToolSessionId(args.sessionId, exec.agent?.session?.id);
      const activityContext = activityUserMessageForToolCall(exec.agent?.session, exec.callId);
      /* 该调用是否由「用户显式要求记住」触发：影响目录与标签兜底（见 addToolMemory 注释）。
         判定复用同一套显式请求解析，只认用户手打原文，不认助手自己的措辞。 */
      const explicit = explicitMemoryRequest(activityContext.userText) !== undefined;
      return store.addToolMemory(args, sessionId, activityContext, { explicit });
    },
    presentCall: (args) => ({ card: 'generic', title: 'Memory add', kind: 'other', rawInput: args })
  })));
  disposers.push(tools.register(defineTool({
    name: 'memory_stop',
    description: '停用一条记忆，将状态改为 inactive；inactive 记忆不会参与自动召回，但仍保留在记忆库中。',
    parameters: {
      memoryId: { type: 'string', required: true, description: '要停用的记忆 id。' }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { memory: { ...memorySchema, required: true } }
      },
      render: (_args, value) => toolTextBlock(`已停用记忆：\n${renderMemoryToolList([value.memory])}`)
    },
    execute(args) {
      return { memory: store.stopMemory(args) };
    },
    presentCall: (args) => ({ card: 'generic', title: 'Memory disable', kind: 'other', rawInput: args })
  })));
  disposers.push(tools.register(defineTool({
    name: 'memory_search',
    description: '搜索本地记忆库。适合主动查询偏好、项目约束、代码位置、场景摘要、某天/昨天/最近保存过什么记忆，或需要确认已有记忆时使用。支持从 query 自动解析今天/昨天/前天/最近N天/本周/上周/本月/上月/具体日期。相同或语义等价查询会被去重；已有结果后不要重复调用。',
    parameters: {
      query: { type: 'string', required: true, description: '搜索关键词或问题，可包含今天/昨天/前天/最近N天/本周/上周/本月/上月/具体日期等时间表达。' },
      date: { type: 'string', description: '可选时间范围提示，例如 today、yesterday、今天、昨天、前天、最近7天、上周、2026-09-01；省略时从 query 自动解析。' },
      from: { type: 'string', description: '可选开始时间或日期，优先于 date/query 自动解析。' },
      to: { type: 'string', description: '可选结束时间或日期，优先于 date/query 自动解析；日期按当天结束处理。' },
      sessionId: { type: 'string', description: '可选会话 id；scope=enabled 时用它限定当前会话启用的记忆项目。默认使用当前会话。' },
      scope: { type: 'string', enum: ['all', 'enabled'], description: 'all 搜索全部记忆项目；enabled 仅搜索该会话启用的项目。默认 all。' },
      status: { type: 'string', enum: ['active', 'inactive', 'all'], description: '按状态过滤；默认 active。' },
      limit: { type: 'integer', description: `最多返回条数，最大 ${MEMORY_TOOL_MAX_ITEMS}。` },
      directoryId: { type: 'string', description: '按记忆项目 id 过滤。' },
      directoryName: { type: 'string', description: '按记忆项目名称过滤。' },
      tags: { type: 'array', items: { type: 'string' }, description: '按标签过滤，匹配任一标签。' }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          memories: memoryListSchema,
          count: { type: 'integer', required: true },
          notice: { type: 'string' }
        }
      },
      render: (_args, value) => toolTextBlock(value.notice || renderMemoryToolList(value.memories))
    },
    execute(args, exec) {
      const guard = store.activeRecallGuard('memory_search', args, exec);
      if (guard.blocked) {
        exec.concludeTurn?.();
        return { memories: [], count: 0, notice: activeRecallAlreadySatisfiedText('memory_search') };
      }
      const memories = store.searchMemories(args.query, {
        ...args,
        fallbackSessionId: exec.agent?.session?.id,
        status: args.status ?? 'active',
        scope: args.scope ?? 'all'
      });
      return { memories, count: memories.length };
    },
    presentCall: (args) => ({ card: 'generic', title: 'Memory search', kind: 'other', rawInput: args })
  })));
  disposers.push(tools.register(defineTool({
    name: 'memory_read',
    description: '查看一条记忆的完整正文。注入上下文中的记忆若标注"已截断"，且与当前任务相关，应调用本工具（传对应 id）获取全文后再继续。',
    parameters: {
      memoryId: { type: 'string', required: true, description: '要查看的记忆 id（来自注入条目标注的 id）。' }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          memory: { ...memorySchema, required: true },
          notice: { type: 'string' }
        }
      },
      render: (_args, value) => toolTextBlock(value.notice || renderMemoryToolList([value.memory]))
    },
    execute(args) {
      const memoryId = normalizePlainText(args.memoryId, 128);
      if (!memoryId) return { notice: 'memoryId 无效。' };
      const memory = store.memoryById(memoryId);
      if (memory === undefined || memory.status !== 'active') return { notice: '记忆不存在或未启用。' };
      /* 效用埋点（2026-12-04）：深读 = 记忆被真正使用的信号，供 dream stats 评估。 */
      try { store.logMemoryRead(memoryId); } catch { /* 埋点失败不影响读取 */ }
      return { memory };
    },
    presentCall: (args) => ({ card: 'generic', title: 'Memory view', kind: 'other', rawInput: args })
  })));
  disposers.push(tools.register(defineTool({
    name: 'memory_update',
    description: '更新一条已有记忆的正文、标签、状态或所属记忆项目。只在用户明确要求修正/更新记忆，或需要消除旧记忆冲突时使用。',
    parameters: {
      memoryId: { type: 'string', required: true, description: '要更新的记忆 id。' },
      text: { type: 'string', description: '新的记忆正文；不提供则不修改正文。代码/项目相关内容使用 JSON 对象：{"位置":["..."],"对象":["..."],"内容":"...","踩坑":"..."}；也接受 paths/symbols/content/pitfall 英文 key；位置和对象必须是字符串数组，内容和踩坑允许换行；不要写源码行号或验证/测试通过段落。' },
      pinned: { type: 'boolean', description: '固定召回：设为 true 后，只要该记忆所属项目在会话中启用，就保证被注入（与其他记忆一同参与相关性排序；排序未入选时在四段筛选之后额外补入，因此注入总量可能超过召回条数设置）；false 取消固定。不提供则保持不变。' },
      ...commonMemoryParams
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { accepted: { type: 'boolean', required: true } }
      },
      render: (_args, value) => toolTextBlock(value?.accepted === true
        ? '已受理，正在后台更新记忆。可用 memory_search 确认结果；若写入失败会记录在记忆管理弹窗的日志页。'
        : '已受理，正在后台更新记忆。')
    },
    execute(args, exec) {
      return store.updateToolMemory(args, exec.agent?.session?.id);
    },
    presentCall: (args) => ({ card: 'generic', title: 'Memory update', kind: 'other', rawInput: args })
  })));
  disposers.push(tools.register(defineTool({
    name: 'conversation_search',
    description: '跨会话搜索历史对话、助手消息和工具轨迹。适合用户询问“之前/最近/上次/今天/昨天/前天/某天做过什么”、工作回顾，或需要从会话历史而非记忆库查找信息时使用。支持从 query 自动解析今天/昨天/前天/最近N天/本周/上周/本月/上月/具体日期。相同或语义等价查询会被去重；已有结果后不要重复调用。',
    parameters: {
      query: { type: 'string', required: true, description: '搜索关键词或问题，可包含今天/昨天/前天/最近N天/本周/上周/本月/上月/具体日期等时间表达；若只有时间问题，也会按时间范围返回历史活动。' },
      date: { type: 'string', description: '可选时间范围提示，例如 today、yesterday、今天、昨天、前天、最近7天、上周、2026-09-01；省略时从 query 自动解析。' },
      from: { type: 'string', description: '可选开始时间或日期，优先于 date/query 自动解析。' },
      to: { type: 'string', description: '可选结束时间或日期，优先于 date/query 自动解析；日期按当天结束处理。' },
      limit: { type: 'integer', description: `最多返回结果数，最大 ${CONVERSATION_SEARCH_MAX_RESULTS}。` },
      sessionLimit: { type: 'integer', description: `最多扫描会话数，最大 ${CONVERSATION_SEARCH_MAX_SESSIONS}。` },
      includeCurrent: { type: 'boolean', description: '是否包含当前会话，默认 true。' },
      includeSubagents: { type: 'boolean', description: '是否包含子代理/派生会话，默认 false。' },
      includeArchived: { type: 'boolean', description: '是否包含已归档会话，默认 true。' }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          results: { type: 'array', required: true, items: conversationResultSchema },
          count: { type: 'integer', required: true },
          notice: { type: 'string' }
        }
      },
      render: (_args, value) => toolTextBlock(value.notice || renderConversationToolList(value.results))
    },
    async execute(args, exec) {
      const guard = store.activeRecallGuard('conversation_search', args, exec);
      if (guard.blocked) {
        exec.concludeTurn?.();
        return { results: [], count: 0, notice: activeRecallAlreadySatisfiedText('conversation_search') };
      }
      const results = await store.searchConversations(args.query, {
        ...args,
        fallbackSessionId: exec.agent?.session?.id,
        currentSessionId: exec.agent?.session?.id,
        signal: exec.signal
      });
      return { results, count: results.length };
    },
    presentCall: (args) => ({ card: 'generic', title: 'Conversation search', kind: 'other', rawInput: args })
  })));
  return () => {
    for (const dispose of disposers.reverse()) dispose();
  };
}

/* 内置记忆使用说明（常驻系统提示，无需用户开启全局提示词）。
   重点覆盖用户显式「记住」的请求：插件会另行追加一条提示消息，但模型跳过提示直接
   调 memory_add 也必须落库，所以规则同时写在这里。 */
const MEMORY_GUIDE_SECTION = 'dsh-session-kit:memory-guide';
const MEMORY_GUIDE_ORDER = 20;
const MEMORY_GUIDE_TEXT = [
  '## 长期记忆（dsh-session-kit）',
  '- 用户说「记住」「帮我记」「记一下」「保存下来」「别忘了」这类话时，必须调用 memory_add 工具把要记的内容写入长期记忆；系统会同时追加一条提示消息列出用户要求记住的内容，按它写入即可。用户要求「每次都带上/固定召回」时把 pinned 设为 true。',
  '- 写记忆时正文要是结论性陈述（不要复述"用户要求记住"这类过程语气）。用户身份/偏好/习惯/生活类内容**直接写纯文本**；只有代码/项目类记忆才用 {"位置":[...],"对象":[...],"内容":"...","踩坑":"..."} 的 JSON（「位置」「对象」为空时不要套 JSON）。并按两段式填 tags：先 1~2 个描述性标签，再映射到稳定标签（用户偏好/用户画像/项目画像/项目架构/项目约束/模块路径/模块约束/项目场景/接口摘要/接口约束/项目摘要/模块摘要/排查记录/决策记录）。',
  '- 用户指定了记忆项目就传 directoryName；没指定就留空。项目设置工作区归属后，本工作区的技术/项目记忆会自动写入归属当前工作区的项目，不要堆进 default，也不要写进其他工作区的项目；个人身份、跨工作区偏好等跟人走的事实仍可明确写 default。',
  '- 新结论与旧结论冲突时，先 memory_search 找同主题旧记忆：明确被取代的旧 id 通过 memory_add 的 supersedes 写入，旧记忆会自动 inactive 并留 superseded_by；不要新旧并存，也不要仅凭相似度取代不同事实。',
  '- 用户明确要求修正/更新记忆时用 memory_update，要求不再使用某条记忆时用 memory_stop；不要用 memory_add 堆叠同义新记忆。',
  '- 本层是三层知识里的「第一层 · 长期记忆」（记忆项目 + 记忆条目）。'
].join('\n');

/* 跨层提示：只有在 knowledge-sqlite 插件确实启用（服务存在）时才追加，
   避免插件没开时还描述不存在的工具能力（2026-12-05 用户要求）。 */
function crossLayerGuideLines(ctx) {
  try {
    const knowledge = ctx.get?.('knowledge');
    if (!knowledge) return [];
    return [
      '## 其余两层（当前已启用）',
      '- 第二层 · 知识条目（items）：knowledge_search（既有结论/偏好/经历/项目事实）、knowledge_list、knowledge_tags；knowledge_write/update/delete 写入；knowledge_vec 体检向量。',
      '- 第三层 · 对话档案（arch_*）：archives_search（原始对话切片，要原话/上下文时用；可能混有助手创作的小说，引用时区分「用户说过」与「故事设定」）。',
      '',
      '检索顺序（2026-12-05 定，避免只查一层就下结论）',
      '- 个人事实/经历/情感/偏好/家庭与朋友 → 先 knowledge_search（第二层），再 archives_search（第三层）找原话。',
      '- 插件/项目/排查/决策 → 先 memory_search（第一层，本层），再 knowledge_search（第二层），最后 archives_search（第三层）。',
      '- 说「没有记录」之前，必须至少试过 knowledge_search 与 memory_search 两层；只查一层就断言没有是错误。'
    ];
  } catch {
    return [];
  }
}

/* 内置段落只在宿主提供 systemPrompt 服务时挂载；失败不影响记忆功能本体。
   注入源开关（isEnabled）默认关闭：段落照挂，但 text 用函数每轮现算——关着就返回空串，
   开关一翻立即生效，无需重装 section。 */
function installMemoryGuideSection(ctx, isEnabled, store) {
  if (typeof ctx.systemPrompt?.section !== 'function') return;
  const enabled = typeof isEnabled === 'function' ? isEnabled : () => false;
  /* 项目用途说明：remark 从“仅本地备注”升级为可编辑的项目描述。
     没写描述时给默认语义，AI 按项目名理解；写了则以人工描述为准。 */
  const directoryGuideLines = () => {
    if (!store || Object.keys(store.workspaceDirectoryMap()).length === 0) return [];
    try {
      const rows = store.db.prepare('SELECT name, remark FROM memory_directories ORDER BY lower(name)').all();
      return rows.map((row) => {
        const description = normalizeDirectoryRemark(row.remark) || `默认：存放与「${row.name}」项目/工作区相关的结论、偏好、约束与排查记录。`;
        return `- 项目「${row.name}」：${description}`;
      });
    } catch {
      return [];
    }
  };
  const workspaceGuideLines = (agent) => {
    if (!store || Object.keys(store.workspaceDirectoryMap()).length === 0) return [];
    try {
      const sessionId = String(agent?.session?.id ?? '');
      const boundNames = store.workspaceBoundDirectoryNames(sessionId);
      if (boundNames.length === 0) return ['- 当前会话所属工作区未选择记忆项目：技术记忆不要凭猜测跨项目写入；用户明确指定项目时再写。'];
      return [`- 当前会话工作区选择的项目：${boundNames.join('、')}。本工作区的技术/项目记忆优先写入这些项目；其他工作区的项目不要因为名字相似而混入。`];
    } catch {
      return [];
    }
  };
  try {
    ctx.systemPrompt.section(Object.freeze({
      name: MEMORY_GUIDE_SECTION,
      order: MEMORY_GUIDE_ORDER,
      text: () => (enabled() === true ? [MEMORY_GUIDE_TEXT, ...crossLayerGuideLines(ctx)].join('\n') : '')
    }));
    ctx.systemPrompt.section(Object.freeze({
      name: 'dsh-session-kit:memory-workspace-guide',
      order: MEMORY_GUIDE_ORDER + 1,
      text: () => {
        if (enabled() !== true || !store || Object.keys(store.workspaceDirectoryMap()).length === 0) return '';
        return [
          '## 记忆项目与工作区对应关系',
          '记忆项目可按工作区归属分类：项目一旦选择工作区，就只在这些工作区注入；未选择工作区的项目仍按原规则运行。本工作区的技术记忆应归入归属项目，不要全部堆进 default。',
          ...directoryGuideLines()
        ].join('\n');
      }
    }));
  } catch (error) {
    ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory guide section install failed:`, error);
  }
}

/* 共享助手导出：dream.js 走注入（防循环 import），自测脚本从这里取同一批实现。 */
export {
  sessionTitle, sessionEvents, turnTranscript, collectToolSignals,
  stripCodeFence, parseJsonObject, firstBalancedObject,
  memoryHash, normalizeTagNames, normalizeMemoryBodyForWrite,
  normalizeStatus, normalizeModelSelection, normalizePlainText, normalizeTokenUsage,
  MemoryError, respond, readJsonBody, packHits, renderMemoryInjection
};

export async function installMemoryFeature(ctx, options = {}) {
  return attachMemoryFeatures(ctx, openMemoryStore(ctx, options), options);
}

/** 只创建 store（打开 memory.sqlite、建全部表），不注册任何工具/路由/注入。
    2026-12-07：任务档案与记忆同库，记忆功能迁走后任务档案仍需要这个 db 句柄。 */
export function openMemoryStore(ctx, options = {}) {
  return new MemoryStore(ctx, options);
}

/** 在已创建的 store 上挂记忆功能（工具/路由/注入/蒸馏/dream）。记忆迁走后本插件不再调用。 */
export async function attachMemoryFeatures(ctx, store, options = {}) {
  const handle = (path, handler) => ctx.webServer.register({ kind: 'exact', path, handler });
  /* dream.js 懒加载（2026-12-09）：只有真正挂记忆功能时才拉这 1100 行。 */
  const { createDreamApi, MEMORY_DREAM_ROUTE } = await loadDreamModule();
  /* ── Dreaming 记忆整理（2026-12-02，提案制离线整合）──────────────────
     对标 Anthropic Managed Agents Dreams：dry-run 只写 dreams/dream_proposals，
     memories 表一个字节不动；人工 apply 才落库（apply 前自动备份 + 批末 WAL checkpoint）。
     助手经 helpers 注入（dream.js 不反向 import 本文件，防循环）；llmStream 注入供自测。 */
  const dreamApi = createDreamApi(store, {
    /* knowledge 写桥（2026-12-05 用户要求 knowledge 也能改库）：走 knowledge-sqlite 的 dreamApply seam。 */
    knowledgeBridge: {
      update: async ({ id, content }) => {
        const service = ctx.get('knowledge');
        if (!service?.dreamApply) throw new Error('knowledge seam 不可用：dsh-knowledge-sqlite 需更新到含 dreamApply 的版本');
        return service.dreamApply({ op: 'update', id, content });
      },
      remove: async ({ id }) => {
        const service = ctx.get('knowledge');
        if (!service?.dreamApply) throw new Error('knowledge seam 不可用：dsh-knowledge-sqlite 需更新到含 dreamApply 的版本');
        return service.dreamApply({ op: 'delete', id });
      }
    },
    helpers: {
      sessionTitle, sessionEvents, turnTranscript, collectToolSignals,
      stripCodeFence, parseJsonObject, firstBalancedObject, memoryHash,
      normalizeTagNames, normalizeMemoryBodyForWrite, normalizeStatus,
      normalizeModelSelection, normalizePlainText, normalizeTokenUsage,
      MemoryError, respond, readJsonBody, BlockAssembler, createUserMessage
    },
    llmStream: (callOptions) => ctx.llm.stream(callOptions),
    log: (message, details) => ctx.logger?.info?.(`[${PLUGIN_NAME}] ${message}`, details ?? ''),
    warn: (message, details) => ctx.logger?.warn?.(`[${PLUGIN_NAME}] ${message}`, details ?? '')
  });
  dreamApi.ensureSchema();
  dreamApi.recoverInterrupted();
  /* webServer 的 exact 路由不投递子路径（/detail /apply 等会 405）——每个子路径单独注册。 */
  for (const suffix of ['', '/detail', '/apply', '/reject', '/discard', '/settings', '/stats']) {
    ctx.effect(() => handle(MEMORY_DREAM_ROUTE + suffix, (req, res) => dreamApi.handle(req, res)), `${PLUGIN_NAME}: memory dream HTTP route ${suffix || '/(list)'}`);
  }
  ctx.effect(() => handle(MEMORY_ROUTE, (req, res) => store.handle(req, res)), `${PLUGIN_NAME}: memory HTTP route`);
  ctx.effect(() => handle(MEMORY_DISTILL_ROUTE, (req, res) => store.handle(req, res)), `${PLUGIN_NAME}: memory distill HTTP route`);
  ctx.effect(() => handle('/dsh-session-kit/memory/activity', (req, res) => store.handleActivity(req, res)), `${PLUGIN_NAME}: memory activity route`);
  ctx.effect(() => handle('/dsh-session-kit/memory/cleanup-report', (req, res) => {
    if (req.method !== 'GET') return respond(res, 405, { ok: false, error: 'method-not-allowed' });
    return respond(res, 200, { ok: true, value: store.memoryCleanupReport() });
  }), `${PLUGIN_NAME}: memory cleanup report route`);
  const tools = ctx.get?.('tools', false);
  if (typeof tools?.register === 'function') ctx.effect(() => registerMemoryTools(ctx, store, tools), `${PLUGIN_NAME}: memory tools`);
  installMemoryGuideSection(ctx, options.isGuideEnabled, store);
  ctx.effect(function* () {
    yield () => { store.close(); dreamApi.close(); };
    yield ctx.on('session/event', (session, event) => {
      if (event.type !== 'turn/end') return;
      const reasonKind = event.data?.reason?.kind;
      const autoEnabled = store.autoDistillEnabled();
      ctx.logger?.info?.(`[${PLUGIN_NAME}] session/event turn/end received: session=${String(session?.id)} turn=${String(event.data?.turn)} reason=${String(reasonKind)} autoDistill=${autoEnabled ? 'on' : 'off'}`);
      if (reasonKind === 'completed' && autoEnabled) store.queueDistill(session, event.data.turn);
    });
    yield ctx.on('agent/pre-step', async ({ agent, messages, turn, signal }, next) => {
      const decision = await next();
      /* 注入源开关（默认全关，见 /dsh-session-kit/injection-sources）：
         ① 记忆召回关掉 = 本轮不注入任何记忆正文，直接放行；
         ② 「记住」提示行与「对话自动匹配项目」各自独立开关。 */
      const recallEnabled = options.isRecallEnabled?.() === true;
      const requestEnabled = options.isMemoryRequestEnabled?.() === true;
      if (!recallEnabled && !requestEnabled) return decision;
      /* 记忆注入是增值功能，绝不允许把宿主的一轮 turn 拖死：
         数据库损坏 / 单条脏记忆都只让本轮注入静默跳过（2026-10-22 事故教训）。 */
      try {
        const requested = requestEnabled ? appendExplicitMemoryRequest(store, agent, messages, decision) : { text: '' };
        if (!recallEnabled) return decision;
        const recalledDecision = store.injectRecall(agent, messages, decision, signal, turn, requested, {
          firstTurnMatch: options.isFirstTurnMatchEnabled?.() === true
        });
        /* 当前工作区归位提示：只在注入源总开关与记忆指引都开启时追加。
           这里直接拿 agent.session，比猜 systemPrompt.text 的参数可靠。 */
        if (options.isGuideEnabled?.() === true && Object.keys(store.workspaceDirectoryMap()).length > 0) {
          const boundNames = store.workspaceBoundDirectoryNames(agent?.session?.id);
          if (boundNames.length > 0) {
            const guideText = `【当前工作区记忆归位】本会话工作区选择的记忆项目：${boundNames.join('、')}。本工作区的技术/项目记忆优先写入这些项目；其他工作区的项目不要因为名字相似而混入。项目用途以记忆管理中的「项目用途描述」为准。`;
            const insertAt = recalledDecision.messages.findIndex(isHumanMessage);
            if (insertAt >= 0) {
              const guideMessage = createUserMessage({
                content: [{ type: 'text', text: guideText }],
                source: { kind: 'dsh-session-kit-memory-workspace-guide', form: 'notice', summary: '当前工作区记忆归位提示' }
              });
              return {
                ...recalledDecision,
                messages: [...recalledDecision.messages.slice(0, insertAt), guideMessage, ...recalledDecision.messages.slice(insertAt)]
              };
            }
          }
        }
        return recalledDecision;
      } catch (error) {
        ctx.logger?.warn?.(`[${PLUGIN_NAME}] memory recall skipped:`, error);
        return decision;
      }
    }, { prepend: true });
  }, `${PLUGIN_NAME}: memory runtime`);
  return store;
}
