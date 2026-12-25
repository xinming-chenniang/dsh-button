/**
 * dsh-button —— 自定义按钮 + 预设隐藏的配置读写（宿主半部）。
 *
 * 为什么放在宿主：renderer 没有文件系统权限，而配置要能**手改、备份、跨端共用**，
 * 所以唯一事实源是一个 JSON 文件，客户端只经路由读写它。
 *
 * 文件位置（按优先级）：
 *   1. 环境变量 `DSH_BUTTON_CONFIG`（可直接指向任意 .json）；
 *   2. `$DSH_HOME/dsh-button/buttons.json`，DSH_HOME 默认 `~/.dsh`。
 *
 * 文件格式（`hidden` / `presets` / `mode` 可省略）：
 *   {
 *     "buttons": [
 *       { "label": "收尾", "text": "收尾" },                          // mode 省略 = send
 *       { "label": "模板", "text": "…", "mode": "insert" },
 *       { "label": "引用", "text": "{{引用选中}}", "mode": "insert" }  // 旧配置里的 quote 字段仍能读
 *     ],
 *     "hidden": ["resend"],          // 隐藏的预设：continue / resend
 *     "presets": { "continue": { "label": "继续", "text": "继续", "mode": "send" } }
 *   }
 *
 * `mode` 有两种：
 *   - `send`   —— 直接发送：把文字填进输入框并立即提交（原有行为，默认值）；
 *   - `insert` —— 填入输入框：只把文字插入到光标处，不提交。
 * **旧引用写法只作兼容读入**（2026-11-09 / 11-10 未发布版）：`quote: true` 与 `mode: "quote"`。
 * 2026-11-10 晚起引用并入变量（`{{引用选中}}` / `{{引用上一条}}` / `{{引用AI回答}}`），
 * 客户端读入时会把旧字段折算掉，宿主这半保留识别只是为了不拒绝旧文件。
 *
 * 文件不存在 = 空配置（不建文件、不报错）；内容坏了 = 明确的错误，不静默当空。
 * 写盘用「临时文件 + rename」，避免写到一半把配置弄坏。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

/** 自定义按钮数量上限。动作条每侧只显示 6 条，其余收进可搜索的「⋯」面板，所以上限可以放宽。 */
export const MAX_BUTTONS = 40
/** 标签长度上限：足够放「收尾」「知识库」这类词。 */
export const MAX_LABEL = 12
/** 发送文本上限：自定义提示词可以长一点，但不该变成第二个输入框。 */
export const MAX_TEXT = 500
/** 菜单按钮（档 6 最小版）里最多装几项：再多就不该塞进一格按钮，直接做成一排。 */
export const MAX_MENU_ITEMS = 8
/**
 * 一条按钮上最多存几个会话的选项（2026-11-23 用户定「多会话各自写各自的」）。
 * 超过就淘汰最久没写的那个 —— 选项是「这一轮」的，旧的本来就该过期；
 * 不做无上限累积，否则开几个会话文件就长几节，且永远没人删。
 */
export const MAX_MENU_SESSIONS = 8
/**
 * 「预判」提案：agent 把当前草稿改写成带芯片的请求（不进会话历史，也不占「继续」）。
 * 按会话各存一份，最多 8 个；超过淘汰最旧的。文字上限与按钮文字一致。
 */
export const MAX_PROPOSALS = 8
/**
 * 按工作区配置按钮（issue #3）：
 *   - 每条按钮可以带 `workspaces: ["<工作区规范路径>", ...]`；缺省 / 空数组 = 所有工作区；
 *   - 顶层 `workspaces` 存每个工作区的呈现方式（`flat` 平铺 / `menu` 收进一颗上拉菜单）。
 * 工作区键用 host 侧规范路径：斜杠统一、Windows 盘符 / UNC 转小写，保证 "D:\\dsh" 与 "d:/dsh/" 是同一个键。
 */
export const WORKSPACE_PRESENTATIONS = ['flat', 'menu']
export const MAX_WORKSPACES = 64
export const MAX_WORKSPACE_KEY = 512

/** 工作区路径 → 配置键。空 / 非字符串返回 ''（由调用方决定是丢弃还是报错）。 */
export function normalizeWorkspacePath(raw) {
  if (typeof raw !== 'string') return ''
  let s = raw.trim().replace(/\\/g, '/')
  if (s === '') return ''
  const unc = s.startsWith('//')
  s = s.replace(/\/{2,}/g, '/')
  if (unc) s = `/${s}`
  if (/^[a-zA-Z]:$/.test(s)) s += '/'
  else if (!/^[a-zA-Z]:\/$/.test(s)) s = s.replace(/\/+$/, '') || '/'
  if (/^[a-zA-Z]:/.test(s) || unc) s = s.toLowerCase()
  return s
}

/** 按钮上的适用工作区列表：去空、归一、去重；不合法项直接丢掉。 */
export function normalizeWorkspaceList(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const value of raw) {
    const key = normalizeWorkspacePath(value)
    if (key === '' || key.length > MAX_WORKSPACE_KEY || out.includes(key)) continue
    out.push(key)
  }
  return out
}

/** 顶层工作区呈现配置：只留规范字段；格式由 validateWorkspaces 报错。 */
export function normalizeWorkspacePrefs(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = normalizeWorkspacePath(rawKey)
    if (key === '' || key.length > MAX_WORKSPACE_KEY) continue
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const presentation = WORKSPACE_PRESENTATIONS.includes(value.presentation) ? value.presentation : 'flat'
    const menuLabel = typeof value.menuLabel === 'string' ? value.menuLabel.trim() : ''
    out[key] = { presentation, ...(menuLabel === '' ? null : { menuLabel }) }
  }
  return out
}

/** 校验顶层 `workspaces` 配置；返回规范化后的对象或明确的错误。 */
export function validateWorkspaces(raw) {
  if (raw === undefined || raw === null) return { ok: true, workspaces: {} }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: 'workspaces 必须是对象（工作区路径 → { presentation, menuLabel? }）' }
  const keys = Object.keys(raw)
  if (keys.length > MAX_WORKSPACES) return { ok: false, message: `最多配置 ${MAX_WORKSPACES} 个工作区（当前 ${keys.length} 个）` }
  const out = {}
  for (const rawKey of keys) {
    const key = normalizeWorkspacePath(rawKey)
    if (key === '' || key.length > MAX_WORKSPACE_KEY) return { ok: false, message: `工作区路径不合法：${String(rawKey).slice(0, 80)}` }
    const entry = raw[rawKey]
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, message: `工作区 ${rawKey} 的配置必须是对象` }
    if (entry.presentation !== undefined && !WORKSPACE_PRESENTATIONS.includes(entry.presentation)) {
      return { ok: false, message: `工作区 ${rawKey} 的呈现方式只能是 flat（平铺）/ menu（上拉菜单）` }
    }
    if (entry.menuLabel !== undefined) {
      if (typeof entry.menuLabel !== 'string') return { ok: false, message: `工作区 ${rawKey} 的上拉菜单名必须是字符串` }
      if (entry.menuLabel.trim().length > MAX_LABEL) return { ok: false, message: `工作区 ${rawKey} 的上拉菜单名超过 ${MAX_LABEL} 字` }
      if (/[\r\n]/.test(entry.menuLabel)) return { ok: false, message: `工作区 ${rawKey} 的上拉菜单名不能换行` }
    }
    const normalized = normalizeWorkspacePrefs({ [key]: entry })[key] ?? { presentation: 'flat' }
    out[key] = normalized
  }
  return { ok: true, workspaces: out }
}

/**
 * 配置载荷的**唯一上限**：HTTP 路由读 body 与 `saveConfig` 写盘共用这一个数。
 *
 * 为什么要有：原来路由把 body 死限在 16 KB，而合法配置的理论上界是
 * `MAX_BUTTONS × (MAX_LABEL + MAX_TEXT + MAX_MENU_ITEMS × (MAX_LABEL + MAX_TEXT))`
 * ≈ 18 万字（中文 3 字节/字 ≈ 550 KB）—— 配置涨到约 30 条满长按钮，设置面板就再也存不回去，
 * 而且报错还误导成「配置必须是数组」。
 *
 * 判据：**工具能写出来的配置，界面一定也要存得回去**。所以两边共用一个数，取 1 MB 留足余量。
 * （2026-12-02 安全审计 F-5）
 */
export const MAX_BODY_BYTES = 1024 * 1024
/**
 * 每个动作的两种点法：
 *   `send`   —— 直接发送（原有行为，默认）；
 *   `insert` —— 填入输入框：只把文字插到光标处，不提交。
 * 「引用」不是点法，是内容怎么放（`quote: true`），与这两种正交。
 * 名字不用「插入」：宿主自带的「插话」是真发出去的消息，容易混。
 */
export const MODES = ['send', 'insert']
/** 旧点法 `quote`（未发布版写过）：读入时折成 insert + quote。 */
export const LEGACY_QUOTE_MODE = 'quote'
/**
 * 按钮外观（可选字段 `style`）。缺省按 `mode` 派生：
 *   send           → `secondary`（浅色实底，和 1.3 的发送按钮一模一样）
 *   insert / quote → `ghost`（透明虚线，和 1.3 的填入按钮一模一样）
 * 显式写了就按写的来 —— 外观与行为解耦：`ghost` 的发送按钮是合法的。
 */
export const STYLES = ['secondary', 'primary', 'ghost', 'danger']
/**
 * 按钮在动作条上的位置（可选字段 `side`）。缺省按 `mode` 派生：
 *   insert / quote → left（填入类默认在左）、send → right（发送类默认在右）—— 和 1.3 的位置完全一致。
 * 位置与动作解耦：左侧的发送按钮、右侧的填入按钮都合法。
 */
export const SIDES = ['left', 'right']
/**
 * 文字的来源（可选字段 `source`），缺省 `static`（就是 `text` 本身）。
 * 其余来源**点击时**才去读运行时数据，再当文字用：
 *   last-user      —— 当前会话里最后一条「我发的」消息（`user/message` 且 `source.kind === 'user'`）；
 *   last-assistant —— 当前会话里最后一条 AI 回答的正文；
 *   draft          —— 输入框里现在的草稿；
 *   selection      —— 输入框里当前选中的文字（或页面里选中的历史对话）；
 *   session-title  —— 当前会话标题；
 *   model          —— 当前会话的模型名；
 *   time           —— 本地时间（会破坏可复现，慎用）。
 * 非 static 时 `text` 变成**模板**（可空）：`{{value}}` 处插入读到的文字，留空 = 原样。
 */
export const SOURCES = ['static', 'last-user', 'last-assistant', 'draft', 'selection', 'session-title', 'model', 'time']
/** 模板里代表「读到的文字」的占位符（与客户端 `lib/client.js` 保持一致）。 */
export const TEMPLATE_TOKEN = '{{value}}'
/** 可以被隐藏的预设按钮（「收口」「按建议执行」已删除，不在其中）。 */
export const PRESET_IDS = ['continue', 'resend']
/**
 * 首次安装（配置文件还不存在）时自带的兜底按钮。
 * 都是"点一下就让 agent 做一件通用事"的只读/低风险动作，不绑定任何人的目录规范；
 * 用户保存过一次配置后就不再出现（文件存在 = 以文件为准，哪怕保存的是空列表）。
 */
export const DEFAULT_BUTTONS = [
  // 2026-11-05：默认改成作者自己长期在用的那一套（用户指示「将现在的设置设为初始默认」）。
  { label: '重发', text: '', mode: 'send', source: 'last-user' },
  /**
   * 「继续」默认是**菜单按钮**（2026-11-16 用户定）：
   * 点一下发「继续」两个字（最常用），悬停展开的那一栏留给 agent 每轮写「下一步选项」。
   * 默认两项都是"让这个会话开始用这个功能"的指令 —— 新装用户不用看文档就知道它干嘛。
   * 不写 `at`：默认项不该带「·旧」标记。
   */
  {
    label: '继续',
    text: '',
    mode: 'send',
    items: [
      { label: '生成选项', text: '把这一轮可能的下一步选项写进「继续」按钮（用 dsh_button 的 set_options，会话 id 会自动填），不要新增按钮；写完告诉我一两句就好。', mode: 'send' },
    ],
  },
  { label: '讨论', text: '只讨论，不要进行改动：\\n', mode: 'insert' },
  { label: '解释', text: '解释：\\n{{value}}', mode: 'send', source: 'selection', side: 'left' },
  {
    label: '总结',
    text: '把这次会话总结成一份收尾报告：做了什么、关键结论与数字、改了哪些文件、还剩什么、下一步建议；不要改任何文件，只在回复里给出。',
    mode: 'send',
    side: 'left',
  },
]
/**
 * 预设按钮的默认标签与文字。
 * 「继续」和自定义按钮一样只是"发一句话"，所以它的标签与文字都可改；
 * 「重发」的内容是动态的（最后一条真人消息原文），只能改标签。
 */
export const DEFAULT_PRESETS = {
  continue: { label: '继续', text: '继续', mode: 'send' },
  resend: { label: '重发上一条', mode: 'send' },
}
/** 路由路径（与 `lib/index.js` 注册的一致）。 */
export const ROUTE = '/api/dsh-button/buttons'

/** 配置文件路径。`env` 可注入，便于测试。 */
export function configPath(env = process.env) {
  if (env.DSH_BUTTON_CONFIG && env.DSH_BUTTON_CONFIG.trim() !== '') return resolve(env.DSH_BUTTON_CONFIG)
  const home = env.DSH_HOME && env.DSH_HOME.trim() !== '' ? env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'dsh-button', 'buttons.json')
}

/**
 * 一个动作的点法。省略 / null → `send`（向后兼容 1.2.x 写的配置）；
 * 其余只接受 MODES 里的值，返回 null 表示不认识。
 * @param {unknown} raw
 * @returns {'send' | 'insert' | 'quote' | null}
 */
export function normalizeMode(raw) {
  if (raw === undefined || raw === null || raw === '') return 'send'
  if (raw === LEGACY_QUOTE_MODE) return 'insert'
  return MODES.includes(raw) ? raw : null
}

/**
 * 外观。省略 / null / 空串 → 按 mode 派生（填入类 ghost、发送类 secondary）；
 * 其余只接受 STYLES 里的值，返回 null 表示不认识。
 * @param {unknown} raw
 * @param {'send' | 'insert' | 'quote' | null} mode
 * @returns {'secondary' | 'primary' | 'ghost' | 'danger' | null}
 */
export function normalizeStyle(raw, mode) {
  if (raw === undefined || raw === null || raw === '') return mode === 'insert' || mode === 'quote' ? 'ghost' : 'secondary'
  return STYLES.includes(raw) ? raw : null
}

/**
 * 位置。省略 / null / 空串 → 按 mode 派生（填入类左、发送右）；其余只接受 SIDES，返回 null 表示不认识。
 * @param {unknown} raw
 * @param {'send' | 'insert' | 'quote' | null} mode
 * @returns {'left' | 'right' | null}
 */
export function normalizeSide(raw, mode) {
  if (raw === undefined || raw === null || raw === '') return mode === 'insert' || mode === 'quote' ? 'left' : 'right'
  return SIDES.includes(raw) ? raw : null
}

/**
 * 文字来源。省略 / null / 空串 → `static`（旧配置就是这个意思）；其余只接受 SOURCES，返回 null 表示不认识。
 * @param {unknown} raw
 * @returns {'static' | 'last-user' | 'draft' | 'selection' | null}
 */
export function normalizeSource(raw) {
  if (raw === undefined || raw === null || raw === '') return 'static'
  return SOURCES.includes(raw) ? raw : null
}

/**
 * 旧配置里已删除的 `icon` 字段（只在未发布的开发分支存在过）。
 * 读入时并进标签，避免丢内容；并入后超过标签上限就放弃图标（配置仍能通过校验）。
 * @param {string} label
 * @param {unknown} rawIcon
 * @returns {string}
 */
function foldLegacyIcon(label, rawIcon) {
  if (typeof rawIcon !== 'string') return label
  const icon = rawIcon.trim()
  if (icon === '' || /\s/.test(icon) || Array.from(icon).length > 2) return label
  const folded = label === '' ? icon : `${icon} ${label}`
  return folded.length <= MAX_LABEL ? folded : label
}

/**
 * 菜单按钮的选项（档 6 最小版）：`[{ label, text, mode? }]`。
 * 只做形状归一（丢掉不认识/缺字段的项），长度与条数的判断交给 `validateConfig` 报，
 * 免得同一件事两套文案。
 * @param {unknown} raw
 * @returns {Array<{label: string, text: string, mode: 'send' | 'insert'}>}
 */
export function normalizeMenuItems(raw) {
  if (!Array.isArray(raw)) return []
  const items = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const label = typeof item.label === 'string' ? item.label.trim() : ''
    const text = typeof item.text === 'string' ? item.text.trim() : ''
    const mode = normalizeMode(item.mode)
    if (label === '' || text === '' || mode === null) continue
    items.push({ label, text, mode })
  }
  return items
}

/**
 * 菜单按钮上**按会话分开**存的选项：`{ "<会话 id>": { items: [...], at } }`。
 *
 * 为什么按会话存（2026-11-23 用户定）：一条菜单按钮只有一格，但多个会话会同时存在，
 * 每个会话的 agent 都要给自己写「下一步选项」。以前是「一批 items + 一个 session」，
 * 后写的直接覆盖前一个 —— 同时只能有一个会话写成功。改成按会话各存一节后，
 * 各写各的、互不覆盖；打开时只取自己那一节。
 *
 * 兼容读入：旧配置是 `items` + `session`（一条按钮只有一批），读入时折算进这里。
 * @param {unknown} raw
 * @returns {Record<string, {items: Array<{label: string, text: string, mode: 'send' | 'insert'}>, at?: string}>}
 */
export function normalizeMenuSessions(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const sessions = {}
  for (const [rawId, entry] of Object.entries(raw)) {
    const id = typeof rawId === 'string' ? rawId.trim() : ''
    if (id === '') continue
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const items = normalizeMenuItems(entry.items)
    if (items.length === 0) continue
    const at = typeof entry.at === 'string' && entry.at.trim() !== '' ? entry.at.trim() : ''
    sessions[id] = { items, ...(at === '' ? null : { at }) }
  }
  return sessions
}

/** 把一条原始配置收成 `{ label, text, mode, source, style, side }`；不是对象就返回 null。 */
export function normalizeButton(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const label = foldLegacyIcon(typeof raw.label === 'string' ? raw.label.trim() : '', raw.icon)
  const text = typeof raw.text === 'string' ? raw.text.trim() : ''
  const mode = normalizeMode(raw.mode)
  const quote = raw.quote === true || raw.mode === LEGACY_QUOTE_MODE
  let items = normalizeMenuItems(raw.items)
  let at = typeof raw.at === 'string' && raw.at.trim() !== '' ? raw.at.trim() : ''
  const session = typeof raw.session === 'string' && raw.session.trim() !== '' ? raw.session.trim() : ''
  const sessions = normalizeMenuSessions(raw.sessions)
  // 旧形状迁移：`items` + `session` = 某一批选项属于那个会话 —— 折进 sessions，别当成共享项。
  if (items.length > 0 && session !== '') {
    if (sessions[session] === undefined) sessions[session] = { items, ...(at === '' ? null : { at }) }
    items = []
    at = ''
  }
  const sessionIds = Object.keys(sessions)
  // 菜单按钮的「配置指令」：主按钮点了照常发文字，同时用这段带 {{…}} 的文字弹填参面板
  // （2026-12-01 用户定：主按钮既发送也弹面板）。非空才写回，旧配置形状不变。
  const fill = typeof raw.fill === 'string' ? raw.fill.trim().slice(0, MAX_TEXT) : ''
  const workspaces = normalizeWorkspaceList(raw.workspaces)
  return {
    label,
    text,
    mode,
    ...(fill !== '' ? { fill } : null),
    // 只在引用时带这个字段：非引用按钮的存盘形状与以前逐字一致。
    ...(quote ? { quote: true } : null),
    // 档 6：有选项才算菜单按钮。`items` 是**共享项**（默认引导、人人都看得到），
    // `sessions` 是各会话自己的那份；两处都没有就不带菜单字段。
    ...(items.length > 0 || sessionIds.length > 0
      ? {
          kind: 'menu',
          ...(items.length > 0 ? { items, ...(at === '' ? null : { at }) } : null),
          ...(sessionIds.length > 0 ? { sessions } : null),
        }
      : null),
    source: normalizeSource(raw.source),
    style: normalizeStyle(raw.style, mode),
    side: normalizeSide(raw.side, mode),
    ...(workspaces.length > 0 ? { workspaces } : null),
  }
}

/** 校验 hidden 列表：只允许已知预设、去重。 */
export function validateHidden(raw) {
  if (raw === undefined || raw === null) return { ok: true, hidden: [] }
  if (!Array.isArray(raw)) return { ok: false, message: 'hidden 必须是数组' }
  const hidden = []
  for (const id of raw) {
    if (typeof id !== 'string' || !PRESET_IDS.includes(id)) {
      return { ok: false, message: `未知的预设按钮：${String(id)}（可选 ${PRESET_IDS.join(' / ')}）` }
    }
    if (!hidden.includes(id)) hidden.push(id)
  }
  return { ok: true, hidden }
}

/** 把预设配置收成完整对象；缺的字段用默认值补上。 */
export function normalizePresets(raw) {
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const pick = (value, fallback) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback)
  const cont = input.continue !== null && typeof input.continue === 'object' ? input.continue : {}
  const resend = input.resend !== null && typeof input.resend === 'object' ? input.resend : {}
  return {
    continue: {
      label: pick(cont.label, DEFAULT_PRESETS.continue.label),
      text: pick(cont.text, DEFAULT_PRESETS.continue.text),
      mode: normalizeMode(cont.mode),
    },
    resend: { label: pick(resend.label, DEFAULT_PRESETS.resend.label), mode: normalizeMode(resend.mode) },
  }
}

/** 校验预设：标签/文字长度、标签不能换行、mode 只能是三种之一。 */
export function validatePresets(raw) {
  const presets = normalizePresets(raw)
  for (const key of PRESET_IDS) {
    const item = presets[key]
    if (item.mode === null) return { ok: false, message: `预设「${key}」的 mode 只能是 send（直接发送）/ insert（填入输入框）` }
    if (item.label.length > MAX_LABEL) return { ok: false, message: `预设「${key}」标签超过 ${MAX_LABEL} 字` }
    if (/[\r\n]/.test(item.label)) return { ok: false, message: `预设「${key}」标签不能换行` }
    if (item.text !== undefined) {
      if (item.text.length > MAX_TEXT) return { ok: false, message: `预设「${key}」文字超过 ${MAX_TEXT} 字` }
      if (/[\r\n]/.test(item.text)) return { ok: false, message: `预设「${key}」文字不能换行` }
    }
  }
  return { ok: true, presets }
}

/**
 * 校验并规范化一份配置。接受两种 JSON 形态：
 *   `[{ label, text, mode? }]` 或 `{ buttons: [{ label, text, mode? }], hidden: [...], presets: {...} }`。
 * @returns {{ok: true, buttons: Array<{label: string, text: string, mode: 'send' | 'insert' | 'quote'}>, hidden: string[], presets: object} | {ok: false, message: string}}
 */
/**
 * 「预判」提案（2026-11-30 起）：`{ "<会话 id>": { text, at } }`。
 * 每个会话一份，按 at 淘汰最旧的；文字沿用按钮上限（≤500），换行允许。
 * @returns {{ok: true, proposals: object} | {ok: false, message: string}}
 */
export function validateProposals(raw) {
  if (raw === undefined || raw === null) return { ok: true, proposals: {} }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: 'proposals 必须是对象' }
  const ids = Object.keys(raw)
  if (ids.length > MAX_PROPOSALS) return { ok: false, message: `最多存 ${MAX_PROPOSALS} 个会话的预判提案（当前 ${ids.length} 个）` }
  const proposals = {}
  for (const id of ids) {
    const entry = raw[id]
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, message: `会话 ${id} 的预判提案必须是对象` }
    }
    const text = typeof entry.text === 'string' ? entry.text : ''
    if (text.trim() === '') return { ok: false, message: `会话 ${id} 的预判提案缺少 text` }
    if (text.length > MAX_TEXT) return { ok: false, message: `会话 ${id} 的预判提案超过 ${MAX_TEXT} 字` }
    const at = typeof entry.at === 'string' && entry.at !== '' ? entry.at : new Date().toISOString()
    proposals[id] = { text, at }
  }
  return { ok: true, proposals }
}

/** 淘汰最旧的提案，只留最近 MAX_PROPOSALS 个会话（写入前调用）。 */
function trimProposals(proposals, keepId) {
  const ids = Object.keys(proposals)
  if (ids.length <= MAX_PROPOSALS) return proposals
  const sorted = ids.sort((a, b) => (Date.parse(String(proposals[a]?.at ?? '')) || 0) - (Date.parse(String(proposals[b]?.at ?? '')) || 0))
  const out = { ...proposals }
  for (const id of sorted) {
    if (Object.keys(out).length <= MAX_PROPOSALS) break
    if (id !== keepId) delete out[id]
  }
  return out
}

export function validateConfig(raw) {
  const list = Array.isArray(raw) ? raw : raw?.buttons
  if (!Array.isArray(list)) return { ok: false, message: '配置必须是数组，或 { buttons: [...] }' }
  if (list.length > MAX_BUTTONS) return { ok: false, message: `最多 ${MAX_BUTTONS} 个自定义按钮（当前 ${list.length} 个）` }
  const buttons = []
  // 报错定位到「第几条 + 标签」：编辑器里序号是跨两区连续的，只说序号用户对不上哪一行。
  const where = (item, i) => (item.label === '' ? `第 ${i + 1} 条` : `第 ${i + 1} 条「${item.label}」`)
  for (let i = 0; i < list.length; i++) {
    const item = normalizeButton(list[i])
    if (item === null) return { ok: false, message: `第 ${i + 1} 条不是对象` }
    if (item.label === '') return { ok: false, message: `第 ${i + 1} 条缺少标签` }
    if (item.source === null) return { ok: false, message: `${where(item, i)}：来源只能是 ${SOURCES.join(' / ')}` }
    // 菜单按钮（档 6）：自己不带文字，文字由选项提供；选项各自的标签/文字仍按同一套上限校验。
    // 判「是不是菜单」看原始配置里有没有 `items` / `sessions`：全被丢掉时也要报清楚，
    // 而不是回退成「缺少要发送的文字」。
    // 2026-11-23 起选项按会话分开存（`sessions`）；旧形状 `items` + `session` 在 normalizeButton 里已折算，
    // 这里按「折算后的每一节」逐节校验。
    const rawButton = list[i]
    const rawItems = Array.isArray(rawButton?.items) ? rawButton.items : []
    const rawSessions = rawButton?.sessions !== null && typeof rawButton?.sessions === 'object' && !Array.isArray(rawButton?.sessions)
      ? rawButton.sessions
      : {}
    const legacySession = typeof rawButton?.session === 'string' && rawButton.session.trim() !== '' ? rawButton.session.trim() : ''
    const migrated = legacySession !== '' && rawItems.length > 0 && rawSessions[legacySession] === undefined
    const menuLike = rawItems.length > 0 || Object.keys(rawSessions).length > 0
    if (menuLike) {
      const normalizedSessions = item.sessions ?? {}
      const sessionIds = Object.keys(normalizedSessions)
      if (sessionIds.length > MAX_MENU_SESSIONS) {
        return { ok: false, message: `${where(item, i)}：最多存 ${MAX_MENU_SESSIONS} 个会话的选项（当前 ${sessionIds.length} 个）` }
      }
      /** 一节选项（共享项或某个会话的）逐项校验；返回错误文案或空串。 */
      const checkSection = (rawList, normalizedList, prefix) => {
        if (rawList.length > MAX_MENU_ITEMS) {
          return `${where(item, i)}：${prefix}菜单最多 ${MAX_MENU_ITEMS} 项（当前 ${rawList.length} 项）`
        }
        if (normalizedList.length !== rawList.length) {
          return `${where(item, i)}：${prefix}每个选项都要有标签和文字（缺一项就不算菜单）`
        }
        for (const option of normalizedList) {
          if (option.label.length > MAX_LABEL) return `${where(item, i)}：选项「${option.label}」标签超过 ${MAX_LABEL} 字`
          if (/[\r\n]/.test(option.label)) return `${where(item, i)}：选项「${option.label}」标签不能换行`
          if (option.text.length > MAX_TEXT) return `${where(item, i)}：选项「${option.label}」文字超过 ${MAX_TEXT} 字`
        }
        return ''
      }
      if (!migrated && rawItems.length > 0) {
        const bad = checkSection(rawItems, Array.isArray(item.items) ? item.items : [], '')
        if (bad !== '') return { ok: false, message: bad }
      }
      for (const sid of Object.keys(rawSessions)) {
        const rawEntry = rawSessions[sid]
        const rawEntryItems = Array.isArray(rawEntry?.items) ? rawEntry.items : []
        const bad = checkSection(rawEntryItems, normalizedSessions[sid]?.items ?? [], `会话 ${sid} 的`)
        if (bad !== '') return { ok: false, message: bad }
      }
      if (migrated) {
        const bad = checkSection(rawItems, normalizedSessions[legacySession]?.items ?? [], `会话 ${legacySession} 的`)
        if (bad !== '') return { ok: false, message: bad }
      }
    }
    // 静态来源必须有文字；动态来源的文字是可选模板（空 = 原样）。菜单按钮的文字由选项提供。
    if (!menuLike && item.source === 'static' && item.text === '') return { ok: false, message: `${where(item, i)}：缺少要发送的文字` }
    if (item.mode === null) return { ok: false, message: `${where(item, i)}：mode 只能是 send（直接发送）/ insert（填入输入框）` }
    // 引用的是点击时读到的内容，写死文字没有意义；文字是引用后的可选提示，写 {{value}} 会重复一次内容。
    if (item.quote === true) {
      if (item.source === 'static') return { ok: false, message: `${where(item, i)}：引用模式的来源不能是静态文字（引用的是点击时读到的内容）` }
      if (item.text.includes(TEMPLATE_TOKEN)) return { ok: false, message: `${where(item, i)}：引用模式的文字是引用后追加的提示，不要写 ${TEMPLATE_TOKEN}` }
    }
    if (item.style === null) return { ok: false, message: `${where(item, i)}：外观只能是 ${STYLES.join(' / ')}` }
    if (item.label.length > MAX_LABEL) return { ok: false, message: `${where(item, i)}：标签超过 ${MAX_LABEL} 字` }
    if (item.text.length > MAX_TEXT) return { ok: false, message: `${where(item, i)}：文字超过 ${MAX_TEXT} 字` }
    const rawWorkspaces = rawButton?.workspaces
    if (rawWorkspaces !== undefined && rawWorkspaces !== null) {
      if (!Array.isArray(rawWorkspaces)) return { ok: false, message: `${where(item, i)}：workspaces 必须是工作区路径数组` }
      if (rawWorkspaces.length > MAX_WORKSPACES) return { ok: false, message: `${where(item, i)}：最多绑定 ${MAX_WORKSPACES} 个工作区（当前 ${rawWorkspaces.length} 个）` }
      for (const value of rawWorkspaces) {
        const key = normalizeWorkspacePath(value)
        if (typeof value !== 'string' || key === '') return { ok: false, message: `${where(item, i)}：workspaces 里每一项都必须是非空的工作区路径` }
        if (key.length > MAX_WORKSPACE_KEY) return { ok: false, message: `${where(item, i)}：工作区路径过长（上限 ${MAX_WORKSPACE_KEY} 字符）` }
      }
    }
    // 标签是按钮上的单行文字；文字内容允许换行（多行消息合法），只有标签不行。
    if (/[\r\n]/.test(item.label)) return { ok: false, message: `${where(item, i)}：标签不能换行` }
    buttons.push(item)
  }
  const hiddenCheck = validateHidden(Array.isArray(raw) ? undefined : raw?.hidden)
  if (!hiddenCheck.ok) return hiddenCheck
  const presetCheck = validatePresets(Array.isArray(raw) ? undefined : raw?.presets)
  if (!presetCheck.ok) return presetCheck
  const proposalsCheck = validateProposals(Array.isArray(raw) ? undefined : raw?.proposals)
  if (!proposalsCheck.ok) return proposalsCheck
  const workspaceCheck = validateWorkspaces(Array.isArray(raw) ? undefined : raw?.workspaces)
  if (!workspaceCheck.ok) return workspaceCheck
  return {
    ok: true,
    buttons,
    hidden: hiddenCheck.hidden,
    presets: presetCheck.presets,
    proposals: proposalsCheck.proposals,
    ...(Object.keys(workspaceCheck.workspaces).length > 0 ? { workspaces: workspaceCheck.workspaces } : null),
  }
}

/** 读配置。文件不存在 → 自带默认按钮与预设；内容坏了 → `ok:false`（不把坏文件当空配置）。 */
export function loadConfig(file = configPath()) {
  if (!existsSync(file)) return { ok: true, buttons: DEFAULT_BUTTONS.map(normalizeButton), hidden: [], presets: DEFAULT_PRESETS, proposals: {}, exists: false, path: file }
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    return { ok: false, buttons: [], hidden: [], presets: DEFAULT_PRESETS, proposals: {}, exists: true, path: file, message: `读不了配置文件：${String(e?.message ?? e)}` }
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch (e) {
    return { ok: false, buttons: [], hidden: [], presets: DEFAULT_PRESETS, proposals: {}, exists: true, path: file, message: `配置文件不是合法 JSON：${String(e?.message ?? e)}` }
  }
  const checked = validateConfig(raw)
  if (!checked.ok) return { ok: false, buttons: [], hidden: [], presets: DEFAULT_PRESETS, proposals: {}, exists: true, path: file, message: checked.message }
  return {
    ok: true,
    buttons: checked.buttons,
    hidden: checked.hidden,
    presets: checked.presets,
    proposals: checked.proposals ?? {},
    ...(Object.keys(checked.workspaces ?? {}).length > 0 ? { workspaces: checked.workspaces } : null),
    exists: true,
    path: file,
  }
}

/** 读盘上已有的提案，供「只改按钮」的保存路径继续带着它们（不让界面保存顺手清掉预判）。 */
function existingProposalsOf(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const checked = validateProposals(parsed?.proposals)
    return checked.ok ? checked.proposals : {}
  } catch {
    return {}
  }
}

/** 读盘上已有的工作区呈现配置，供「只改按钮」的保存路径继续带着它（不让旧调用方保存时把工作区配置清掉）。 */
function existingWorkspacesOf(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const checked = validateWorkspaces(Array.isArray(parsed) ? undefined : parsed?.workspaces)
    return checked.ok ? checked.workspaces : {}
  } catch {
    return {}
  }
}

/** 覆盖前留几份旧配置。5 份够回退到「几次保存之前」，又不至于把配置目录撑成一堆文件。 */
export const BACKUP_KEEP = 5

/**
 * 覆盖前把现有配置复制成 `buttons.json.bak-<时间戳>`，并只留最近 `BACKUP_KEEP` 份。
 *
 * 为什么要有（2026-12-02 安全审计 F-4）：`save` 是整表覆盖，一次工具调用就能把用户手工排好的
 * 几十条按钮全换成别的东西，而写盘前的 `renameSync` 只保证「不写半截」，**保不住上一个版本**。
 * 有了这个快照，配置被换掉之后还能按文件名把旧的捞回来；文件名里带时间戳，也就顺带成了
 * 「什么时候被谁覆盖过」的物证。
 *
 * 失败**不阻断保存**：备份是防丢的附加层，磁盘满/权限异常时让保存本身成功更重要。
 *
 * @returns {string} 备份文件路径；文件本来不存在（首次安装）时返回空串。
 */
function backupBeforeOverwrite(file) {
  if (!existsSync(file)) return ''
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_')
  let target = `${file}.bak-${stamp}`
  // 同一秒里连存两次时别把上一份备份覆盖掉
  for (let i = 2; existsSync(target); i += 1) target = `${file}.bak-${stamp}-${i}`
  copyFileSync(file, target)
  try {
    const dir = dirname(file)
    const prefix = `${basename(file)}.bak-`
    const olds = readdirSync(dir).filter((name) => name.startsWith(prefix)).sort()
    // 时间戳字典序即时间序；只清理超额的最旧几份
    for (const name of olds.slice(0, Math.max(0, olds.length - BACKUP_KEEP))) {
      try {
        unlinkSync(join(dir, name))
      } catch {
        // 删不掉旧备份不影响本次保存，最多多占一点磁盘；下次保存还会再试。
      }
    }
  } catch {
    // 目录读不出来只说明清理做不了，备份本身已经落地，保存照常。
  }
  return target
}

/**
 * 原子写配置：先写临时文件，再 rename 覆盖。
 * `proposals` / `workspaces` 省略 = 保留盘上已有的那份（旧调用方只改按钮时不清掉别的东西）。
 */
export function saveConfig(buttons, hidden, presets, file = configPath(), proposals, workspaces) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const nextProposals = proposals === undefined ? existingProposalsOf(file) : (validateProposals(proposals).ok ? validateProposals(proposals).proposals : {})
    const workspacesCheck = workspaces === undefined ? { ok: true, workspaces: existingWorkspacesOf(file) } : validateWorkspaces(workspaces)
    const nextWorkspaces = workspacesCheck.ok ? workspacesCheck.workspaces : {}
    const payload = `${JSON.stringify({ buttons, hidden, presets, ...(Object.keys(nextProposals).length > 0 ? { proposals: nextProposals } : null), ...(Object.keys(nextWorkspaces).length > 0 ? { workspaces: nextWorkspaces } : null) }, null, 2)}\n`
    // 与 HTTP 路由同一个上限：工具不能写出「界面存不回去」的配置（2026-12-02 安全审计 F-5）
    const bytes = Buffer.byteLength(payload, 'utf8')
    if (bytes > MAX_BODY_BYTES) {
      return {
        ok: false,
        path: file,
        code: 'payload-too-large',
        message: `配置有 ${bytes} 字节，超过 ${MAX_BODY_BYTES} 字节上限；删掉几条满长按钮再试`,
      }
    }
    const tmp = `${file}.tmp-${process.pid}`
    const backup = backupBeforeOverwrite(file)
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, file)
    return { ok: true, path: file, ...(backup !== '' ? { backup } : null) }
  } catch (e) {
    return { ok: false, path: file, message: `写不了配置文件：${String(e?.message ?? e)}` }
  }
}

/**
 * Agent 工具 `dsh_button` 的全部行为（纯函数，宿主工具层只做参数透传）。
 *
 * 与界面读写**同一份文件、同一套校验**：界面走 HTTP 路由，工具直接调这里，
 * 两边不存在"工具改了但界面看不到"的第二份数据。
 *
 * action：
 *   list        —— 读当前配置（含 hidden / presets / 路径 / 是否还是默认值）；
 *   add         —— 追加一条（`button`），整表重新校验；
 *   remove      —— 按 `label` 精确删除；同名多条时必须给 `index`（0 基），否则报歧义；
 *   set_options —— 只改一条按钮的菜单选项（`sessions[会话] = { items, at }`；旧形状是整条一批）；
 *                  `items: []` 摘掉菜单（给了会话只摘那一节）；
 *   save        —— 整表覆盖（`buttons` + 可选 `hidden` / `presets`）。
 *
 * 注意：改完配置，**已打开的界面不会自己刷新**（客户端只在启动与打开编辑器时拉配置），
 * 需要刷新页面或重开会话才看得到新按钮。
 *
 * @param {object} args 工具参数
 * @param {{file?: string}} [options] 可注入配置文件路径（测试用）
 */
/** 某个会话那节选项的写入时间（毫秒）；没写 / 坏时间当最旧（0），用于淘汰。 */
function writtenAtOf(entry) {
  const at = Date.parse(String(entry?.at ?? ''))
  return Number.isFinite(at) ? at : 0
}

/**
 * 按 `label` / `index` 找到要操作的那一条（`remove` 与 `set_options` 共用）。
 * 同名多条时必须给 `index`，否则报歧义 —— 宁可报错也不猜。
 * @returns {{ok: true, target: number} | {ok: false, error: string, message: string}}
 */
function locateButton(buttons, args, actionName) {
  const label = typeof args?.label === 'string' ? args.label.trim() : ''
  const index = Number.isInteger(args?.index) ? args.index : null
  if (index !== null) {
    if (index < 0 || index >= buttons.length) {
      return { ok: false, error: 'bad-argument', message: `index 越界：0–${buttons.length - 1}` }
    }
    return { ok: true, target: index }
  }
  if (label === '') return { ok: false, error: 'bad-argument', message: `${actionName} 需要 label（或 index）` }
  const hits = buttons.map((item, i) => (item.label === label ? i : -1)).filter((i) => i >= 0)
  if (hits.length === 0) return { ok: false, error: 'not-found', message: `没有标签是「${label}」的按钮` }
  if (hits.length > 1) {
    return { ok: false, error: 'ambiguous', message: `有 ${hits.length} 个按钮都叫「${label}」（下标 ${hits.join(' / ')}）；请再给 index` }
  }
  return { ok: true, target: hits[0] }
}

export function runButtonsAction(args, options = {}) {
  const file = options.file ?? configPath()
  const action = typeof args?.action === 'string' && args.action !== '' ? args.action : 'list'
  const loaded = loadConfig(file)
  if (!loaded.ok) return { ok: false, error: 'bad-config', message: loaded.message, path: file }
  const snapshot = () => ({
    ok: true,
    action,
    buttons: loaded.buttons ?? [],
    hidden: loaded.hidden ?? [],
    presets: loaded.presets ?? DEFAULT_PRESETS,
    proposals: loaded.proposals ?? {},
    ...(Object.keys(loaded.workspaces ?? {}).length > 0 ? { workspaces: loaded.workspaces } : null),
    path: file,
    defaults: loaded.exists === false,
  })

  if (action === 'list') return snapshot()

  if (action === 'add') {
    const raw = args?.button
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'bad-argument', message: 'add 需要 button: { label, text, mode?, quote?, source?, style?, side? }' }
    }
    const next = [...loaded.buttons, raw]
    const checked = validateConfig({ buttons: next, hidden: loaded.hidden, presets: loaded.presets, workspaces: loaded.workspaces })
    if (!checked.ok) return { ok: false, error: 'bad-buttons', message: checked.message }
    const saved = saveConfig(checked.buttons, checked.hidden, checked.presets, file, undefined, checked.workspaces)
    if (!saved.ok) return { ok: false, error: 'write-failed', message: saved.message, path: file }
    return { ok: true, action, buttons: checked.buttons, hidden: checked.hidden, presets: checked.presets, ...(Object.keys(checked.workspaces ?? {}).length > 0 ? { workspaces: checked.workspaces } : null), path: file, defaults: false, ...(saved.backup ? { backup: saved.backup } : null), added: checked.buttons[checked.buttons.length - 1] }
  }

  if (action === 'remove') {
    const hit = locateButton(loaded.buttons, args, 'remove')
    if (!hit.ok) return hit
    const target = hit.target
    const removed = loaded.buttons[target]
    const next = loaded.buttons.filter((_, i) => i !== target)
    const checked = validateConfig({ buttons: next, hidden: loaded.hidden, presets: loaded.presets, workspaces: loaded.workspaces })
    if (!checked.ok) return { ok: false, error: 'bad-buttons', message: checked.message }
    const saved = saveConfig(checked.buttons, checked.hidden, checked.presets, file, undefined, checked.workspaces)
    if (!saved.ok) return { ok: false, error: 'write-failed', message: saved.message, path: file }
    return { ok: true, action, buttons: checked.buttons, hidden: checked.hidden, presets: checked.presets, ...(Object.keys(checked.workspaces ?? {}).length > 0 ? { workspaces: checked.workspaces } : null), path: file, defaults: false, ...(saved.backup ? { backup: saved.backup } : null), removed }
  }

  /**
   * 只改**一条**按钮的选项（菜单按钮的「换一批」入口）。
   * 存在的理由：`save` 是整表覆盖且没有备份，让 agent 每次会话结束都用它，
   * 迟早把用户手工排好的其它按钮冲掉；`remove` + `add` 又会打乱顺序。
   */
  if (action === 'set_options') {
    // 先校验参数再定位：参数缺失时不该被「同名歧义」这类信息盖住。
    if (!Array.isArray(args?.items)) {
      return { ok: false, error: 'bad-argument', message: 'set_options 需要 items: [{ label, text, mode? }, …]（1–8 项）；想摘掉菜单就传空数组 []' }
    }
    const hit = locateButton(loaded.buttons, args, 'set_options')
    if (!hit.ok) {
      // 按钮被用户删了时，软触发要**明确停用**，而不是每轮都报同一句错再重试。
      if (hit.error === 'not-found') {
        return { ...hit, message: `${hit.message}（软触发已停用：不要重试，也不要新建同名按钮；需要时让用户自己加回来）` }
      }
      return hit
    }
    const at = typeof args?.at === 'string' && args.at.trim() !== '' ? args.at.trim() : new Date().toISOString()
    // 谁写的：调用方显式给的会话优先，否则用宿主进程的 DSH_SESSION_ID。
    // 2026-11-23 起选项**按会话各存一节**（`sessions[session]`）：多个会话同时写互不覆盖。
    // 以前是「一批 items + 一个 session」，后写的直接盖掉前一个 —— 同时只能有一个会话写成功。
    const envSession = typeof process?.env?.DSH_SESSION_ID === 'string' ? process.env.DSH_SESSION_ID.trim() : ''
    // `shared: true` = 写**共享选项**（所有会话共用的那一节），不按会话各存一份（2026-11-30 用户定，给「组按钮」示例用）。
    const session = args?.shared === true
      ? ''
      : (typeof args?.session === 'string' && args.session.trim() !== '' ? args.session.trim() : envSession)
    const target = loaded.buttons[hit.target]
    // 只接管**菜单按钮**（2026-11-30 实测的坑）：用户自建的同名普通按钮不能被软触发改造成菜单。
    const menuLike = target?.kind === 'menu'
      || (Array.isArray(target?.items) && target.items.length > 0)
      || (target?.sessions !== null && typeof target?.sessions === 'object' && Object.keys(target.sessions ?? {}).length > 0)
    if (!menuLike) {
      return { ok: false, error: 'not-a-menu', message: `「${target?.label ?? ''}」是普通按钮，不是菜单；软触发不接管它。要恢复回填就加一个菜单按钮（或删掉这个同名按钮）。` }
    }
    // 拆掉菜单相关字段再按需重建：共享项（`items` + `at`，所有会话共用的引导）与各会话那份分开。
    const { kind: _kind, items: targetItems, at: targetAt, session: _legacySession, sessions: targetSessions, ...rest } = target
    const sessions = { ...(targetSessions ?? {}) }
    const keptShared = Array.isArray(targetItems) && targetItems.length > 0
      ? { items: targetItems, ...(typeof targetAt === 'string' && targetAt !== '' ? { at: targetAt } : null) }
      : null
    let nextButton
    if (args.items.length === 0) {
      // 空数组 = 摘掉菜单。给了会话就**只摘那一节** —— 别的会话的选项不能因为我不想写了就被清掉；
      // 没给会话（老调用方 / 直接调）沿用旧行为：整条退成普通按钮。
      if (session === '') {
        nextButton = rest
      } else {
        delete sessions[session]
        const left = Object.keys(sessions).length
        nextButton = left === 0 && keptShared === null
          ? rest
          : { ...rest, kind: 'menu', ...(keptShared ?? {}), ...(left === 0 ? null : { sessions }) }
      }
    } else if (session === '') {
      // 没有会话 id：只能写共享那一节（谁打开都看得到），不碰各会话自己的那份。
      nextButton = { ...rest, kind: 'menu', items: args.items, at, ...(Object.keys(sessions).length === 0 ? null : { sessions }) }
    } else {
      sessions[session] = { items: args.items, at }
      // 超过上限就淘汰**最久没写**的那个会话（刚写的这个除外）：选项是「这一轮」的，旧的本就该过期。
      const ids = Object.keys(sessions)
      if (ids.length > MAX_MENU_SESSIONS) {
        const excess = ids.length - MAX_MENU_SESSIONS
        const byAge = ids
          .filter((id) => id !== session)
          .sort((a, b) => writtenAtOf(sessions[a]) - writtenAtOf(sessions[b]))
        for (const id of byAge.slice(0, excess)) delete sessions[id]
      }
      nextButton = { ...rest, kind: 'menu', ...(keptShared ?? {}), sessions }
    }
    const next = loaded.buttons.map((item, i) => (i === hit.target ? nextButton : item))
    const checked = validateConfig({ buttons: next, hidden: loaded.hidden, presets: loaded.presets, workspaces: loaded.workspaces })
    if (!checked.ok) return { ok: false, error: 'bad-buttons', message: checked.message }
    const saved = saveConfig(checked.buttons, checked.hidden, checked.presets, file, undefined, checked.workspaces)
    if (!saved.ok) return { ok: false, error: 'write-failed', message: saved.message, path: file }
    return { ok: true, action, buttons: checked.buttons, hidden: checked.hidden, presets: checked.presets, ...(Object.keys(checked.workspaces ?? {}).length > 0 ? { workspaces: checked.workspaces } : null), path: file, defaults: false, ...(saved.backup ? { backup: saved.backup } : null), updated: checked.buttons[hit.target], target: hit.target, at, session, shared: session === '' && args?.items.length > 0 }
  }

  if (action === 'propose') {
    const session = typeof args?.session === 'string' && args.session.trim() !== '' ? args.session.trim() : ''
    if (session === '') return { ok: false, error: 'bad-argument', message: 'propose 需要会话 id（工具层会自动填）' }
    const text = typeof args?.text === 'string' ? args.text.trim() : ''
    if (text === '') return { ok: false, error: 'bad-argument', message: 'propose 需要 text：把当前请求改写成带 {{名字|A|B}} 芯片的版本' }
    const merged = trimProposals({ ...(loaded.proposals ?? {}), [session]: { text, at: new Date().toISOString() } }, session)
    const checked = validateProposals(merged)
    if (!checked.ok) return { ok: false, error: 'bad-proposal', message: checked.message }
    // 只改 proposals，按钮表原样带回；saveConfig 显式收到 proposals，不会覆盖按钮。
    const saved = saveConfig(loaded.buttons, loaded.hidden, loaded.presets, file, checked.proposals, loaded.workspaces)
    if (!saved.ok) return { ok: false, error: 'write-failed', message: saved.message, path: file }
    return { ok: true, action, buttons: loaded.buttons, hidden: loaded.hidden, presets: loaded.presets, proposals: checked.proposals, ...(Object.keys(loaded.workspaces ?? {}).length > 0 ? { workspaces: loaded.workspaces } : null), path: file, defaults: false, session }
  }

  if (action === 'save') {
    if (!Array.isArray(args?.buttons)) return { ok: false, error: 'bad-argument', message: 'save 需要 buttons: [...]' }
    const checked = validateConfig({
      buttons: args.buttons,
      hidden: args?.hidden ?? loaded.hidden,
      presets: args?.presets ?? loaded.presets,
      workspaces: args?.workspaces ?? loaded.workspaces,
    })
    if (!checked.ok) return { ok: false, error: 'bad-buttons', message: checked.message }
    const saved = saveConfig(checked.buttons, checked.hidden, checked.presets, file, undefined, checked.workspaces)
    if (!saved.ok) return { ok: false, error: 'write-failed', message: saved.message, path: file }
    return { ok: true, action, buttons: checked.buttons, hidden: checked.hidden, presets: checked.presets, ...(Object.keys(checked.workspaces ?? {}).length > 0 ? { workspaces: checked.workspaces } : null), path: file, defaults: false, ...(saved.backup ? { backup: saved.backup } : null) }
  }

  return { ok: false, error: 'unknown-action', message: `action 只能是 list / add / remove / set_options / propose / save（收到 ${action}）` }
}
