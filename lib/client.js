/**
 * dsh-button —— 客户端半部：输入框上方那一行动作。
 *
 * 所有动作（继续 / 自定义 / 重发）都在 `conversation.input.dock` 里由同一个组件渲染成一行：
 *   左侧 = 「插入文字」类（对着输入框的附件键）
 *   右侧 = 「直接发送」类（对着输入框的发送键），末尾是「＋」编辑器入口。
 * 这样输入框的控件行只留附件、权限、模型和发送键，模型名不再被按钮挤掉。
 *
 * 「继续」默认把「继续」两个字发进当前会话（"没异议、往下走"的通用答复）；
 * 「自定义」是用户自己配的按钮（标签 + 文字），配置在宿主侧 JSON，末尾「＋」打开编辑器；
 * 「重发上一条」把最后一条**真人**用户消息原样再发一条。
 *
 * **每个动作有两种点法**（v1.3 起，存配置里的 `mode`）：
 *   - `send`   直接发送：填进输入框并立即提交（1.2.x 的原有行为，默认）；
 *   - `insert` 填入输入框：只把文字插到光标处，不提交（用宿主 `insertText`，不碰 DOM）。
 * 编辑器按这两种方式分区，不再按「预设 / 我的」分区。
 *
 * **「收尾」不再是写死的按钮**：需要就加一条 `收尾 = 收尾` 的按钮。
 * **「收口」已删除**（2026-10-22）：它依赖外部 `closeout` CLI，对没装的用户是坏格子。
 *
 * 直接发送恒为排队（`submit()` 默认 queue）；手打 Enter 才受 `busyEnter` 设置影响。
 * 直接发送在输入框有草稿时不发；填入则相反 —— 它就是用来往草稿里加字的。
 *
 * 形态照 `@deepseek-ai/dsh-client-*` 的模块表约定：宿主 Web 端用
 * `window.__ModuleLoader__.load({ id, factory })` 加载，factory 里 `require('react')`
 * （react 是平台种子模块，不是依赖），返回一个 cordis 插件对象 `{ name, inject, apply }`。
 *
 * 重发的数据来源（宿主公开面，不是猜的）：
 *   - `sessions.binding(sessionId).eventSource.getSnapshot().entries`，
 *     元素形如 `{ event: { type, seq, time, data } }`；
 *   - 真人消息 = `event.type === 'user/message'` 且 `event.data.source.kind === 'user'`
 *     （注入、引用、技能调用、压缩检查点都不是）；
 *   - 提交 = `conversation.input.for(scope).setDraft(text)` + `.submit()`；
 *   - 填入 = 同一个门面的 `caretSpan()` + `snapshot.draftRev` → `insertText(text, span)`。
 *
 * 草稿有两套坐标（见下方「草稿的两套坐标」）：`caretSpan()` 是 detect 坐标（结构节点折成 1 格），
 * 而 `draftSnapshot.text` 是 clipboard 投影（结构节点展开）。任何切片 / 拼接都先经 `clipboardRangeOf()`。
 *
 * 刻意不做的事：不写全局 DOM —— 唯一例外是编辑器浮层 portal 到 `document.body`（只追加自己的节点、
 * 不改宿主节点；否则会被聊天区的「回到底部」箭头盖住）；不注册路由、不碰凭据、不出网。
 * 重发只发**文本**：附件、图片、引用不会随按钮复制。
 */

window.__ModuleLoader__.load({
  id: 'dsh-button',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    /**
     * 编辑器浮层要 portal 到 `document.body`：
     * 宿主聊天区的「回到底部」浮动箭头在聊天的层叠上下文里 `z-index: 8`，而输入框这一格所在容器的
     * 层叠级别更低 —— 留在插槽里时，即使浮层写 z-index 21 亿也会被那个箭头盖住（2026-10-24 截图实测）。
     * 挂到 body 后按根层叠上下文比较，才盖得住它。
     */
    let ReactDOM = null
    try { ReactDOM = require('react-dom') } catch { /* 老宿主没有这个种子模块：退回原地渲染 */ }

    /** 与包名一致（`cordis.patch.yml` 的 insert id 也是它）。 */
    const NAMESPACE = 'dsh-button'
    /**
     * 三种显示方案（编辑器里的「动作行位置」，localStorage 记住）：
     *   below 卡片下方（B1：portal 到 `[data-composer-dock]` 前面，整行）
     *   card  卡片底部（append 进卡片，控制行下面）
     *   bar   控制行（两格：insert 进 input.left，send + ＋ 进 input.right）
     * below/card 是同一格 dock；bar 换成两个公开插槽，所以切换会重新注册格子。
     */
    const SLOT_DOCK = 'conversation.composer.dock'
    const SLOT_INSERT = 'conversation.input.left'
    const SLOT_SEND = 'conversation.input.right'
    const ORDER_DOCK = 10
    const ORDER_INSERT = 4
    const ORDER_SEND = 5
    const ID_ACTIONS = `${NAMESPACE}:actions`
    const ID_INSERT = `${NAMESPACE}:insert`
    const ID_SEND = `${NAMESPACE}:send`
    const LAYOUTS = ['below', 'card', 'bar']
    /**
     * 首次安装的默认布局 = ar（控制行）：用的是公开插槽，最稳。
     * 2026-10-26 试过改成 elow（卡片下方）当默认，用户决定仍以控制行为默认，改回。
     */
    const DEFAULT_LAYOUT = 'bar'
    const LAYOUT_KEY = 'dsh-button:layout'

    function readActionLayout() {
      try {
        const value = globalThis.localStorage?.getItem(LAYOUT_KEY)
        if (LAYOUTS.includes(value)) return value
      } catch { /* localStorage 不可用就用默认值 */ }
      return DEFAULT_LAYOUT
    }

    function writeActionLayout(layout) {
      try { globalThis.localStorage?.setItem(LAYOUT_KEY, layout) } catch { /* 存不下就不存 */ }
    }

    /** 模型「只显示图标」的实验开关：localStorage 记住，用宿主内部 CSS 变量强制收起。 */
    const MODEL_COMPACT_KEY = 'dsh-button:model-compact'
    function readModelCompact() {
      try {
        const value = globalThis.localStorage?.getItem(MODEL_COMPACT_KEY)
        return value === null || value === undefined ? true : value === '1'
      } catch { return true }
    }
    function writeModelCompact(enabled) {
      try { globalThis.localStorage?.setItem(MODEL_COMPACT_KEY, enabled ? '1' : '0') } catch { /* 存不下就不存 */ }
    }
    /**
     * 注入到 `<head>` 的全局样式要能卸载：统一登记，插件禁用/卸载时整批移除。
     * `applyModelCompact` / `applyActionSize` / `injectPanelSkin` 三处都走这里。
     */
    const injectedStyleTags = new Set()
    function attachStyle(attr, text) {
      if (typeof document === 'undefined' || document.head === undefined || document.head === null) return null
      if (typeof document.createElement !== 'function') return null
      const style = document.createElement('style')
      style.setAttribute('data-dsh-button', attr)
      style.textContent = text
      document.head.appendChild(style)
      injectedStyleTags.add(style)
      return style
    }
    /** 卸载时移除本插件注入的样式与根属性（宿主里重新启用时会重新注入）。 */
    function removeInjectedStyles() {
      for (const style of injectedStyleTags) {
        try { style.remove() } catch { /* 已经没了 */ }
      }
      injectedStyleTags.clear()
      try {
        document.documentElement?.removeAttribute?.('data-dsh-button-model-compact')
        document.documentElement?.removeAttribute?.('data-dsh-button-size')
      } catch { /* 非浏览器环境没有 documentElement */ }
    }

    let modelCompactStyle = false
    function applyModelCompact(enabled) {
      if (typeof document === 'undefined' || document.documentElement === undefined || document.documentElement === null) return
      if (!modelCompactStyle && typeof document.createElement === 'function' && document.head !== undefined && document.head !== null) {
        const style = attachStyle('model-compact', 'html[data-dsh-button-model-compact]{--dsh-composer-model-text-display:none;--dsh-composer-model-icon-display:block}')
        modelCompactStyle = style !== null
      }
      if (enabled) document.documentElement.setAttribute('data-dsh-button-model-compact', '')
      else document.documentElement.removeAttribute('data-dsh-button-model-compact')
    }

    /** 动作条按钮大小：只影响动作条，不动设置面板里的控件。 */
    const SIZE_KEY = 'dsh-button:size'
    const SIZES = ['compact', 'standard', 'large']
    function readActionSize() {
      try {
        const value = globalThis.localStorage?.getItem(SIZE_KEY)
        if (SIZES.includes(value)) return value
      } catch { /* localStorage 不可用就用紧凑档 */ }
      return 'compact'
    }
    function writeActionSize(size) {
      try { globalThis.localStorage?.setItem(SIZE_KEY, size) } catch { /* 存不下就不存 */ }
    }
    /**
     * 菜单按钮的悬停提示（说明「点一下发继续、会话结束会往里写方案」）：
     * 默认开，设置里可关。存 localStorage，和按钮大小/模型图标同一套记法。
     */
    const MENU_TIP_KEY = 'dsh-button:menu-tip'
    function readMenuTip() {
      try {
        const value = globalThis.localStorage?.getItem(MENU_TIP_KEY)
        if (value === '0') return false
      } catch { /* localStorage 不可用就当开启 */ }
      return true
    }
    function writeMenuTip(enabled) {
      try { globalThis.localStorage?.setItem(MENU_TIP_KEY, enabled ? '1' : '0') } catch { /* 存不下就不存 */ }
    }
    /**
     * 跨会话菜单的「生成本轮选项」兜底（2026-11-22 用户要求可在设置里关闭）：
     * 默认开 —— 别的会话写的菜单只显示一行「生成本轮选项」；
     * 关掉后不再按会话隔离，直接显示那批选项（可能已过时，由「·旧」标记兜底）。
     */
    const FOREIGN_MENU_KEY = 'dsh-button:foreign-menu-hint'
    function readForeignMenuHint() {
      try {
        if (globalThis.localStorage?.getItem(FOREIGN_MENU_KEY) === '0') return false
      } catch { /* localStorage 不可用就当开启 */ }
      return true
    }
    function writeForeignMenuHint(enabled) {
      try { globalThis.localStorage?.setItem(FOREIGN_MENU_KEY, enabled ? '1' : '0') } catch { /* 存不下就不存 */ }
    }
    let actionSizeStyle = false
    function applyActionSize(size) {
      const value = SIZES.includes(size) ? size : 'standard'
      if (typeof document === 'undefined' || document.documentElement === undefined || document.documentElement === null) return
      if (!actionSizeStyle && typeof document.createElement === 'function' && document.head !== undefined && document.head !== null) {
        const style = attachStyle('action-size', 'html[data-dsh-button-size="compact"]{--dsh-btn-h:24px;--dsh-btn-px:8px;--dsh-btn-fs:12px;--dsh-btn-radius:6px;--dsh-btn-gap:6px}html[data-dsh-button-size="standard"]{--dsh-btn-h:28px;--dsh-btn-px:10px;--dsh-btn-fs:12px;--dsh-btn-radius:6px;--dsh-btn-gap:6px}html[data-dsh-button-size="large"]{--dsh-btn-h:32px;--dsh-btn-px:12px;--dsh-btn-fs:13px;--dsh-btn-radius:8px;--dsh-btn-gap:8px}')
        actionSizeStyle = style !== null
      }
      if (value === 'standard') document.documentElement.removeAttribute('data-dsh-button-size')
      else document.documentElement.setAttribute('data-dsh-button-size', value)
    }

    /** 自定义按钮配置的读写路由（`lib/index.js` 的 BUTTONS_ROUTE）。 */
    const BUTTONS_URL = '/api/dsh-button/buttons'
    /** 自定义按钮上限：与宿主 `lib/buttons.js` 的 MAX_BUTTONS 保持一致。 */
    const MAX_CUSTOM = 40
    /** 动作条每侧最多显示几条；更多的收进「⋯」面板（可搜索），避免挤掉模型选择器。 */
    const MAX_VISIBLE_PER_SIDE = 6
    const MAX_CUSTOM_LABEL = 12
    const MAX_CUSTOM_TEXT = 500
    /** 悬浮提示里的文字预览上限：原生 tooltip 撑不下 500 字的自定义文字。 */
    const TITLE_PREVIEW = 120

    /** 长文字截断，给悬浮提示用（完整文字仍在配置里）。 */
    function previewText(text) {
      const value = typeof text === 'string' ? text : ''
      return value.length > TITLE_PREVIEW ? `${value.slice(0, TITLE_PREVIEW)}…` : value
    }

    /** 极简 `%s` 替换：`t()` 的回退实现不带参数，这里自己来。 */
    function formatText(template, value) {
      return String(template).replace('%s', String(value))
    }

    /**
     * B1 落点：卡片和统计行之间的宿主容器。
     * 在 `[data-composer-dock]` 前面插一个自己的 block 容器并复用；行 portal 进去，
     * 就落在卡片下方、统计上方；card 模式则 append 进卡片（控制行下面）。
     * 找不到宿主（单测/旧宿主）返回 null，调用方退回原地渲染。
     */
    function actionRowHost(layout) {
      if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null
      const dock = document.querySelector('[data-composer-dock]')
      if (dock === null || dock.parentElement === null) return null
      const mode = layout === 'card' ? 'card' : 'below'
      const parent = mode === 'card' ? dock.previousElementSibling : dock.parentElement
      if (parent === null || parent === undefined) return null
      if (parent.children !== undefined) {
        for (let i = 0; i < parent.children.length; i++) {
          const child = parent.children[i]
          if (child !== null && typeof child.hasAttribute === 'function' && child.getAttribute?.('data-dsh-action-row') === mode) return child
        }
      }
      if (typeof document.createElement !== 'function') return null
      const host = document.createElement('div')
      host.setAttribute('data-dsh-action-row', mode)
      host.style.display = 'flex'
      host.style.flexDirection = 'column'
      if (mode === 'card') {
        if (typeof parent.appendChild !== 'function') return null
        host.style.width = '100%'
        host.style.boxSizing = 'border-box'
        host.style.padding = '0 8px 6px'
        parent.appendChild(host)
      } else {
        if (typeof parent.insertBefore !== 'function') return null
        // composer 根是 flex column + align-items:center；宿主块必须自己撑满，行才能和卡片同宽。
        host.style.width = '100%'
        host.style.maxWidth = 'var(--dsh-composer-card-max-width, 100%)'
        host.style.margin = '0 auto'
        parent.insertBefore(host, dock)
      }
      return host
    }

    /** 切布局/重新注册前清掉旧宿主容器，避免残留空行。 */
    function removeActionHosts() {
      if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return
      const hosts = document.querySelectorAll('[data-dsh-action-row]')
      for (const host of hosts) host.remove?.()
    }

    function buttonsUrl() {
      try {
        const origin = globalThis.location?.origin
        return origin && origin !== 'null' ? `${origin}${BUTTONS_URL}` : BUTTONS_URL
      } catch {
        return BUTTONS_URL
      }
    }

    /** 所有动作都是普通按钮；旧 `presets.continue` 在读取时并成第一条。 */
    let customCache // { buttons: Array<{label,text,mode}> }
    let customLoad
    let customLoadError = ''

    async function requestButtons(init) {
      // 路由挂住时不能让「＋」永远 pending：3s 后 abort，交给 ensureCustomButtons 的 catch。
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = controller === null ? null : setTimeout(() => controller.abort(), 3000)
      try {
        const res = await fetch(buttonsUrl(), controller === null ? init : { ...init, signal: controller.signal })
        const payload = await res.json().catch(() => null)
        if (!res.ok || payload === null || payload.ok !== true) {
          throw new Error((payload && payload.message) || `HTTP ${res.status}`)
        }
        return payload
      } finally {
        if (timer !== null) { try { clearTimeout(timer) } catch { /* 定时器不可用就算了 */ } }
      }
    }

    const DEFAULT_CONTINUE_LABEL = '继续'
    const DEFAULT_CONTINUE_TEXT = '继续'
    /**
     * 两种点法（与宿主 `MODES` 一致）：
     *   `send`   直接发送（默认）；
     *   `insert` 只填进输入框。
     */
    const MODE_SEND = 'send'
    const MODE_INSERT = 'insert'
    /**
     * 旧版点法（2026-11-09 / 11-10 未发布版）：`mode: "quote"` 与 `quote: true`。
     * 2026-11-10 晚起**引用并入变量**（`{{引用选中}}`），这两种旧写法只在读入时折算，不再产出。
     */
    const LEGACY_QUOTE_MODE = 'quote'
    const MODES = [MODE_SEND, MODE_INSERT]
    /** 填入类（不发送、光标处插入）：默认外观 ghost、位置左。 */
    function isFillMode(mode) {
      return mode === MODE_INSERT
    }
    /** 一条配置的 mode；不认识的按 send（旧版兼容）；旧 `quote` 点法 = 填入。 */
    function modeOfButton(item) {
      return item?.mode === MODE_INSERT || item?.mode === LEGACY_QUOTE_MODE ? MODE_INSERT : MODE_SEND
    }
    /** 旧版引用按钮的识别（只用于迁移，客户端不再产出这个字段）。 */
    function isLegacyQuote(item) {
      return item?.quote === true || item?.mode === LEGACY_QUOTE_MODE
    }
    /**
     * 按钮外观（与宿主 `lib/buttons.js` 的 STYLES 一致）。缺省按 `mode` 派生：
     * send → secondary（浅色实底）、insert → ghost（透明 + 中性描边）。
     * 注意：1.3 的填入按钮是**虚线**，1.3.1 改成中性描边（虚线在大厂规范里表示「占位/未完成」，容易被误读）。
     * 外观与行为解耦：`ghost` 的发送按钮、`danger` 的填入按钮都合法。
     */
    const STYLES = ['secondary', 'primary', 'ghost', 'danger']
    /** 按钮在动作条上的位置（与宿主 buttons.js 的 SIDES 一致）。缺省按 mode 派生：insert 左、send 右。 */
    const SIDES = ['left', 'right']
    /**
     * 文字的来源（与宿主 buttons.js 的 SOURCES 一致）。缺省 `static`：
     *   last-user      —— 当前会话最后一条「我发的」消息；
     *   last-assistant —— 当前会话最后一条 AI 回答的正文；
     *   draft          —— 输入框里现在的草稿；
     *   selection      —— 输入框里当前选中的文字（或页面里选中的历史对话）；
     *   session-title  —— 当前会话标题；
     *   model          —— 当前会话的模型名；
     *   time           —— 本地时间（慎用：会破坏可复现）。
     * 非 static 时 `text` 是模板：`{{value}}` 处插入读到的文字；留空 = 原样。
     */
    const SOURCES = ['static', 'last-user', 'last-assistant', 'draft', 'selection', 'session-title', 'model', 'time']
    const TEMPLATE_TOKEN = '{{value}}'

    /** 一条按钮的文字来源：显式写了就用，没写按静态文字。 */
    function sourceOfButton(item) {
      return SOURCES.includes(item?.source) ? item.source : 'static'
    }

    /**
     * 点击按钮那一刻捕获的页面选区（历史对话里选中的文字）。
     * 点击本身可能把页面 Selection 清掉，所以在 `mousedown` 里先存一份，`click` 时用。
     */
    let pageSelectionSnapshot = ''
    /**
     * 档 6 菜单的「鼠标离开后延迟关闭」定时器：悬停展开时，从按钮移到叠上要跨过 6px 缝隙，
     * 立刻关会闪；给 180ms 的宽限，移进叠里就取消。module 作用域，三个动作位共用一份。
     */
    let menuCloseTimer = null
    /**
     * 悬停「展开」的判定时间（2026-11-17 用户定）：鼠标停够这么久才展开。
     * 理由：点击「继续」也要把指针移到按钮上，若立即展开，正常点一下就会先闪出选项再发出去。
     * 220ms 比正常点击的停留（80–150ms）略长，既拦得住误触，又不至于像卡住；
     */
    const MENU_OPEN_DELAY = 220
    /** 待执行的「延时展开」（鼠标移开或点击时取消）。 */
    let menuOpenTimer = null
    /**
     * 页面里选中的文字——可能是聊天记录，不是输入框。
     * 输入框内选区由宿主 `caretSpan()` 提供（可精确替换），这里只兜底「选中历史对话」这种页面选区。
     */
    function pageSelectionText() {
      try {
        const selection = globalThis.getSelection?.()
        if (selection === null || selection === undefined) return ''
        return typeof selection.toString === 'function' ? String(selection.toString()) : ''
      } catch { /* 试探式读取：拿不到页面选区就当没有 */ }
      return ''
    }

    /** 一条按钮最终用的外观：显式写了就用，没写按 mode 派生（填入类 ghost、发送类 secondary）。 */
    function styleOfButton(item) {
      // 2026-11-10 起外观固定、不再可选：一律按方式派生（发送 = 浅底；填入 = 描边）。
      // 配置里旧的 `style` 字段照收不报错，但不再生效。
      return isFillMode(modeOfButton(item)) ? 'ghost' : 'secondary'
    }

    /** 一条按钮的位置：显式写了就用，没写按 mode 派生（填入类左、发送右）。 */
    function sideOfButton(item) {
      return SIDES.includes(item?.side) ? item.side : (isFillMode(modeOfButton(item)) ? 'left' : 'right')
    }

    /**
     * 菜单按钮（档 6）：`kind: "menu"` + 选项。
     *
     * 2026-11-23 起选项**按会话各存一节**：`sessions: { "<会话 id>": { items, at } }`，
     * 多个会话同时写互不覆盖；`items` / `at` 是**共享项**（默认引导那种，谁打开都看得到）。
     * 旧配置是「一批 `items` + 一个 `session`」，读入时折算进 `sessions`，不丢内容。
     * 点开上拉、选一条执行 —— 选项由 agent 写进配置（宿主 `dsh_button`），用户不必为每个选项各占一格。
     * `at` 是写入时间，超过 24h 的选项标「·旧」（内容可能已过时）。
     */
    const MAX_MENU_ITEMS = 8
    const MAX_MENU_SESSIONS = 8
    const MENU_STALE_MS = 24 * 60 * 60 * 1000
    /** 按工作区配置（issue #3）：与宿主 buttons.js 同一套键归一规则。 */
    const WORKSPACE_PRESENTATIONS = ['flat', 'menu']
    const MAX_WORKSPACES = 64
    const MAX_WORKSPACE_KEY = 512
    const WS_MENU_OPEN = 'workspace'

    function normalizeWorkspacePath(raw) {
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

    function normalizeWorkspaceList(raw) {
      if (!Array.isArray(raw)) return []
      const out = []
      for (const value of raw) {
        const key = normalizeWorkspacePath(value)
        if (key === '' || key.length > MAX_WORKSPACE_KEY || out.includes(key)) continue
        out.push(key)
      }
      return out
    }

    function normalizeWorkspacePrefs(raw) {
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

    /** 一条配置里的共享选项（谁都能看的那一节）：形状不对的项直接跳过，不渲染空白行。 */
    function menuItemsOf(item) {
      const items = Array.isArray(item?.items) ? item.items : []
      return items
        .filter((option) => option !== null && typeof option === 'object'
          && typeof option.label === 'string' && option.label.trim() !== ''
          && typeof option.text === 'string' && option.text.trim() !== '')
        .map((option) => ({ label: option.label.trim(), text: option.text, mode: modeOfButton(option) }))
    }

    /** 按会话存的那几节：`{ 会话 id: { items, at } }`（坏形状直接跳过）。 */
    function menuSessionsOf(item) {
      const map = item?.sessions
      if (map === null || typeof map !== 'object' || Array.isArray(map)) return {}
      const sessions = {}
      for (const [rawId, entry] of Object.entries(map)) {
        const id = typeof rawId === 'string' ? rawId.trim() : ''
        if (id === '' || entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
        const items = menuItemsOf(entry)
        if (items.length === 0) continue
        sessions[id] = { items, ...(typeof entry.at === 'string' && entry.at !== '' ? { at: entry.at } : null) }
      }
      return sessions
    }

    /**
     * 一条配置的菜单全貌：`{ items, at, sessions }`。
     * 旧形状（`items` + `session`）在这里折算成 `sessions[session]` —— 只在内存里折，不改写原文。
     */
    function menuModelOf(item) {
      const sessions = menuSessionsOf(item)
      let items = menuItemsOf(item)
      let at = typeof item?.at === 'string' && item.at !== '' ? item.at : undefined
      const legacySession = typeof item?.session === 'string' ? item.session.trim() : ''
      if (legacySession !== '' && items.length > 0 && sessions[legacySession] === undefined) {
        sessions[legacySession] = { items, ...(at === undefined ? null : { at }) }
        items = []
        at = undefined
      }
      return { items, at, sessions }
    }

    /**
     * 某个会话该看到哪批选项：自己的那节优先；没有就用共享项（默认引导）；都没有 = 空。
     * @returns {{ items: Array<{label: string, text: string, mode: string}>, at?: string, sessions: object }}
     */
    function menuOptionsOf(item, sessionId) {
      const model = menuModelOf(item)
      if (typeof sessionId === 'string' && sessionId !== '' && model.sessions[sessionId] !== undefined) {
        return { items: model.sessions[sessionId].items, at: model.sessions[sessionId].at, sessions: model.sessions }
      }
      return { items: model.items, at: model.at, sessions: model.sessions }
    }

    /** 是不是菜单按钮：有共享项或任一会话的选项就算（别人的选项也算「是菜单」，只是当前会话看不到内容）。 */
    function isMenuButton(item) {
      const model = menuModelOf(item)
      return model.items.length > 0 || Object.keys(model.sessions).length > 0
    }

    /** 选项是不是「旧」的：写入时间超过 24 小时（没写 `at` 就当未知，不标旧）。 */
    function menuStaleOf(entry) {
      const at = Date.parse(String(typeof entry === 'string' ? entry : entry?.at ?? ''))
      if (!Number.isFinite(at)) return false
      return Date.now() - at > MENU_STALE_MS
    }

    /**
     * 把路由 payload 收成 `{ buttons }`。
     * 旧配置的 `presets.continue` 并成第一条普通按钮；`hidden: ['continue']` 表示已经并过/用户删了，
     * 不再补。`presets.resend` 已废弃，忽略。
     */
    function normalizeConfig(payload) {
      const buttons = Array.isArray(payload?.buttons)
        ? payload.buttons
          .filter((item) => item !== null && typeof item === 'object')
          .map((raw) => {
            // 旧版 `quote: true` 先折算成文字里的 `{{引用…}}`，后面全按普通按钮处理。
            const item = migrateLegacyQuote(raw)
            const mode = modeOfButton(item)
            // 档 6：菜单选项与写入时间要原样带下去，否则渲染前就丢了。
            // 选项分「共享项」与「各会话那节」，旧形状（items + session）已在 menuModelOf 里折算。
            const menuModel = menuModelOf(item)
            const sessionCount = Object.keys(menuModel.sessions).length
            const menuLike = menuModel.items.length > 0 || sessionCount > 0
            return {
              label: typeof item.label === 'string' ? item.label : '',
              text: typeof item.text === 'string' ? item.text : '',
              mode,
              // 菜单按钮的配置指令（主按钮点了既发文字又弹面板）：原样带到渲染层
              ...(typeof item.fill === 'string' && item.fill !== '' ? { fill: item.fill } : null),
              ...(menuLike
                ? {
                    kind: 'menu',
                    ...(menuModel.items.length > 0
                      ? { items: menuModel.items, ...(menuModel.at === undefined ? null : { at: menuModel.at }) }
                      : null),
                    ...(sessionCount > 0 ? { sessions: menuModel.sessions } : null),
                  }
                : null),
              source: sourceOfButton(item),
              style: isFillMode(mode) ? 'ghost' : 'secondary',
              side: SIDES.includes(item.side) ? item.side : (isFillMode(mode) ? 'left' : 'right'),
              ...(normalizeWorkspaceList(item.workspaces).length > 0 ? { workspaces: normalizeWorkspaceList(item.workspaces) } : null),
            }
          })
        : []
      const hidden = Array.isArray(payload?.hidden) ? payload.hidden : []
      const preset = payload?.presets?.continue !== null && typeof payload?.presets?.continue === 'object'
        ? payload.presets.continue
        : {}
      const label = typeof preset.label === 'string' && preset.label.trim() !== '' ? preset.label.trim() : DEFAULT_CONTINUE_LABEL
      const text = typeof preset.text === 'string' && preset.text.trim() !== '' ? preset.text.trim() : DEFAULT_CONTINUE_TEXT
      // 预设「继续」只有发送 / 填入两种形态（它只是一句固定的「继续」）。
      const mode = preset.mode === MODE_INSERT ? MODE_INSERT : MODE_SEND
      // 已经有一条同标签的**菜单**按钮（默认配置里「继续」就是菜单）时不再补预设，
      // 否则首次安装会看到两个「继续」。
      const hasSameLabel = buttons.some((item) => item.label === label
        && (item.text === text || isMenuButton(item)))
      if (!hidden.includes('continue') && buttons.length < MAX_CUSTOM && !hasSameLabel) {
        buttons.unshift({ label, text, mode, style: isFillMode(mode) ? 'ghost' : 'secondary', side: isFillMode(mode) ? 'left' : 'right' })
      }
      // 「预判」提案：只留字符串字段，坏数据当没有。
      const proposals = {}
      if (payload?.proposals !== null && typeof payload?.proposals === 'object' && !Array.isArray(payload?.proposals)) {
        for (const [sid, entry] of Object.entries(payload.proposals)) {
          if (entry !== null && typeof entry === 'object' && typeof entry.text === 'string' && entry.text.trim() !== '') {
            proposals[sid] = { text: entry.text, at: typeof entry.at === 'string' ? entry.at : '' }
          }
        }
      }
      return { buttons, proposals, workspaces: normalizeWorkspacePrefs(payload?.workspaces) }
    }

    /** 读一次配置；失败记下原因并按空配置继续（「＋」入口仍然可用）。 */
    function ensureCustomButtons() {
      if (customCache !== undefined) return Promise.resolve(customCache)
      if (customLoad === undefined) {
        customLoad = requestButtons({ method: 'GET', headers: { accept: 'application/json' } })
          .then((payload) => {
            customCache = normalizeConfig(payload)
            customLoadError = ''
            deliverProposals(customCache.proposals)
            deliverWorkspacePrefs(customCache.workspaces)
            return customCache
          })
          .catch((e) => {
            customCache = normalizeConfig({ buttons: [] })
            customLoadError = String((e && e.message) || e)
            return customCache
          })
          .finally(() => {
            customLoad = undefined
          })
      }
      return customLoad
    }

    /**
     * 丢掉内存里的配置缓存，下次 `ensureCustomButtons()` 会重新拉一次。
     * 用途：agent 在会话中途用 `dsh_button` 改了配置（比如 `set_options` 换一批菜单项），
     * 而客户端只在启动时读一次 —— 不重拉的话用户必须手动刷新页面才看得到。
     */
    function invalidateCustomButtons() {
      customCache = undefined
      customLoadError = ''
    }

    /**
     * 配置的「活」同步（2026-11-22 用户反馈：agent 写完菜单按钮要刷新页面才看得到）。
     *
     * 为什么需要：宿主侧的写入（agent 的 `dsh_button`、另一个窗口的 ⋮ 设置、手改 JSON）不会通知页面；
     * 客户端以前只在挂载时读一次、窗口重新获得焦点时再读一次 —— 而写配置通常发生在**用户正看着**
     * 这一轮对话跑的时候，窗口本来就聚焦，focus 事件不会来。
     *
     * 做法：模块级轮询器 + 订阅表。动作行最多三格（bar 布局是左右两格），每格各自一份 React 状态，
     * 拉到新配置后统一广播，三格才不会一新一旧。节奏按会话忙闲自适应：
     * 会话在跑 → 1.2s（agent 随时可能写）；空闲 → 8s（兜底别的会话 / 手改文件）；页面隐藏 → 跳过。
     * 内容没变不推状态（不会让输入框上方无谓重渲染）。
     */
    const POLL_ACTIVE_MS = 1200
    const POLL_IDLE_MS = 8000
    /** 订阅者：各格按钮的 setButtons。 */
    const configWatchers = new Set()
    /** 最近一次广播出去的配置指纹：内容没变就不再推一次。 */
    let configBroadcastKey = ''
    /** 轮询用的 ctx（订阅时记下第一个；同一页面只有一份）。 */
    let configPollCtx = null
    let configPollTimer = null
    let configPollBusy = false

    /** 配置指纹：只用来判断「变了没有」，不做等价语义比较。 */
    function configKeyOf(buttons) {
      try { return JSON.stringify(buttons) } catch { return '' }
    }

    /** 把新配置推给所有在挂的格；内容没变就什么都不做。 */
    function broadcastCustomButtons(buttons) {
      const key = configKeyOf(buttons)
      if (key === configBroadcastKey) return false
      configBroadcastKey = key
      for (const fn of [...configWatchers]) {
        try {
          fn(buttons)
        } catch (e) {
          try { console.warn(`[${NAMESPACE}] 配置订阅者失败：`, e) } catch { /* 控制台不可用就算了 */ }
        }
      }
      return true
    }

    // 「预判」提案单独走一条通道：它不在按钮数组里，内容变了按钮指纹不会变。
    const proposalWatchers = new Set()
    let lastProposalKey = ''
    /** 工作区呈现配置也单独通知：它不在按钮数组里，改「平铺/上拉」时按钮指纹不会变。 */
    const workspacePrefWatchers = new Set()
    let lastWorkspacePrefsKey = ''
    function deliverWorkspacePrefs(prefs) {
      let key = ''
      try { key = JSON.stringify(prefs ?? {}) } catch { key = '' }
      if (key === lastWorkspacePrefsKey) return false
      lastWorkspacePrefsKey = key
      for (const fn of [...workspacePrefWatchers]) {
        try { fn(prefs ?? {}) } catch { /* 一个订阅者坏了不影响别的格 */ }
      }
      return true
    }
    function subscribeWorkspacePrefs(fn) {
      workspacePrefWatchers.add(fn)
      return () => { workspacePrefWatchers.delete(fn) }
    }
    /** 最近一次已经弹过面板的提案时间：多格共用，避免同一份提案弹两次。 */
    let proposalHandledAt = ''

    /** 有新的提案就通知订阅者（内容不变不重复通知）。 */
    function deliverProposals(proposals) {
      let key = ''
      try { key = JSON.stringify(proposals ?? {}) } catch { key = '' }
      if (key === lastProposalKey) return false
      lastProposalKey = key
      for (const fn of [...proposalWatchers]) {
        try { fn(proposals ?? {}) } catch { /* 一个订阅者坏了不影响别的格 */ }
      }
      return true
    }

    function subscribeProposals(fn) {
      proposalWatchers.add(fn)
      // 订阅时把缓存里已有的提案补一份：首次挂载时轮询还没跑，不能漏掉刚写到的提案。
      if (customCache?.proposals !== undefined) {
        try { fn(customCache.proposals) } catch { /* 调用方自己处理 */ }
      }
      return () => { proposalWatchers.delete(fn) }
    }

    /**
     * 拉一次配置并广播。失败**沿用当前这一份**（轮询不能因为一次 500 就把按钮栏清空 ——
     * 那正是 `ensureCustomButtons` 首次加载时的降级行为，不能拿来当轮询语义）。
     */
    async function refreshCustomButtons() {
      if (configPollBusy) return false
      if (customLoad !== undefined) return false
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false
      configPollBusy = true
      try {
        const payload = await requestButtons({ method: 'GET', headers: { accept: 'application/json' } })
        customCache = normalizeConfig(payload)
        customLoadError = ''
        broadcastCustomButtons(customCache.buttons)
        deliverProposals(customCache.proposals)
        deliverWorkspacePrefs(customCache.workspaces)
        return true
      } catch {
        return false
      } finally {
        configPollBusy = false
      }
    }

    /** 下一次轮询的间隔：会话在跑就快一点。 */
    function pollDelayMs() {
      try {
        if (configPollCtx !== null && runningOf(configPollCtx, currentSessionId(configPollCtx)) === true) {
          return POLL_ACTIVE_MS
        }
      } catch { /* 状态读不到就按空闲节奏 */ }
      return POLL_IDLE_MS
    }

    function scheduleConfigPoll() {
      if (configPollTimer !== null || configPollCtx === null || configWatchers.size === 0) return
      configPollTimer = setTimeout(async () => {
        configPollTimer = null
        await refreshCustomButtons()
        scheduleConfigPoll()
      }, pollDelayMs())
      // Node 里跑单测时别让这个定时器把进程吊住（浏览器没有 unref）。
      try { configPollTimer?.unref?.() } catch { /* 浏览器里没有 unref */ }
    }

    function stopConfigPolling() {
      if (configPollTimer === null) return
      try { clearTimeout(configPollTimer) } catch { /* 定时器不可用就算了 */ }
      configPollTimer = null
    }

    /**
     * 订阅配置变化；返回退订函数（组件卸载时调用）。
     * 只在浏览器里起轮询：单测没有 document，起来会跟用例抢 fetch。
     */
    function subscribeCustomButtons(ctx, fn) {
      configWatchers.add(fn)
      if (ctx !== null && ctx !== undefined) configPollCtx = ctx
      if (typeof document !== 'undefined') {
        if (configBroadcastKey === '' && customCache !== undefined) configBroadcastKey = configKeyOf(customCache.buttons)
        scheduleConfigPoll()
      }
      return () => {
        configWatchers.delete(fn)
        if (configWatchers.size === 0) stopConfigPolling()
      }
    }

    /**
     * 保存配置。写盘时把 `hidden: ['continue']` 一起带上：旧宿主保留预设字段，
     * 但下一次读取不会再补一条继续 —— 继续已经作为普通按钮存在数组里。
     */
    async function saveCustomButtons(list, workspaces) {
      const payload = await requestButtons({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ buttons: list, hidden: ['continue'], ...(workspaces === undefined ? null : { workspaces }) }),
      })
      customCache = normalizeConfig(payload)
      // 另一侧那格是独立组件：这里广播一次，它不用等下一次轮询就跟上。
      broadcastCustomButtons(customCache.buttons)
      deliverProposals(customCache.proposals)
      deliverWorkspacePrefs(customCache.workspaces)
      return customCache
    }

    /** 编辑器里的一条空行。`mode` 决定点一下做什么，`side` 决定它落在左区还是右区（缺省按 mode 派生）。 */
    function blankCustomRow(mode = MODE_SEND, side) {
      const value = MODES.includes(mode) ? mode : MODE_SEND
      const place = SIDES.includes(side) ? side : (isFillMode(value) ? 'left' : 'right')
      return { label: '', text: '', mode: value, source: 'static', style: isFillMode(value) ? 'ghost' : 'secondary', side: place }
    }

    /**
     * 把第 from 条挪到 to（编辑器 ↑ / ↓ 用）。
     * 越界或原地不动就返回原数组；真的搬了返回**新数组**（不改入参，交给 setState 走函数式更新）。
     * @param {Array<{label: string, text: string, mode?: string}>} list
     * @param {number} from
     * @param {number} to
     */
    function moveRow(list, from, to) {
      if (!Array.isArray(list)) return list
      if (!Number.isInteger(from) || !Number.isInteger(to)) return list
      if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return list
      const next = list.slice()
      const [item] = next.splice(from, 1)
      next.splice(to, 0, item)
      return next
    }

    /** 同区（同一侧）相邻的下一行下标；没有就 -1。↑↓ 只在本侧内换位。 */
    function sectionNeighbor(list, index, direction) {
      if (!Array.isArray(list) || !Number.isInteger(index) || index < 0 || index >= list.length) return -1
      const side = sideOfButton(list[index])
      for (let i = index + direction; i >= 0 && i < list.length; i += direction) {
        if (sideOfButton(list[i]) === side) return i
      }
      return -1
    }

    /**
     * 在**本区**内上移/下移一行（编辑器分区后，↑↓ 只跟同一区的邻居换位）。
     * 另一区的行不参与排序：跳过它们、交换两条同区行的数组位置。
     * @param {Array<{label: string, text: string, mode?: string}>} list
     * @param {number} index
     * @param {number} direction -1 上移 / +1 下移
     */
    function moveInSection(list, index, direction) {
      const target = sectionNeighbor(list, index, direction)
      if (target < 0) return list
      return moveRow(list, index, target)
    }

    /**
     * 编辑器行 → 配置。规则尽量松：
     *   - 标签和文字都空的**静态**行走掉（不报错，方便边加边删）；
     *   - 动态来源（last-user / draft / selection）的行只要有标签，文字是可选模板；
     *   - 只填了一半的行才报错，并指出是第几条；
     *   - 其余按 host 同样的上限校验；`mode` / `source` 原样带上。
     * @param {Array<{label: string, text: string, mode?: string, source?: string}>} rows
     * @returns {{ok: true, buttons: Array<{label: string, text: string, mode: string, source: string}>} | {ok: false, message: string}}
     */
    function validateCustomRows(rows) {
      const list = Array.isArray(rows) ? rows : []
      const buttons = []
      // 报错里用「侧别 + 标签」而不是全局序号：编辑器是左右两区，说「第 6 条」用户看不出来是哪一行。
      const nameOf = (row, i) => {
        const label = typeof row?.label === 'string' ? row.label.trim() : ''
        if (label === '') return `第 ${i + 1} 条`
        return `${sideOfButton(row) === 'left' ? '左侧' : '右侧'}「${label}」`
      }
      for (let i = 0; i < list.length; i++) {
        const row = migrateLegacyQuote(list[i])
        const label = typeof row?.label === 'string' ? row.label.trim() : ''
        const value = typeof row?.text === 'string' ? row.text.trim() : ''
        const source = sourceOfButton(row)
        const mode = modeOfButton(row)
        // 菜单按钮（档 6）：文字由选项提供，主按钮自己的 text 可以为空。
        // 选项分「共享项」与「按会话各一节」两处；保存时原样带回去 —— 别把别的会话那份冲掉。
        const menuModel = menuModelOf(row)
        const sessionIds = Object.keys(menuModel.sessions)
        const isMenu = menuModel.items.length > 0 || sessionIds.length > 0
        const where = nameOf(row, i)
        const rawWorkspaces = row?.workspaces
        if (rawWorkspaces !== undefined && rawWorkspaces !== null && !Array.isArray(rawWorkspaces)) {
          return { ok: false, message: `${where}：workspaces 必须是工作区路径数组` }
        }
        if (Array.isArray(rawWorkspaces)) {
          for (const value of rawWorkspaces) {
            const key = normalizeWorkspacePath(value)
            if (typeof value !== 'string' || key === '') return { ok: false, message: `${where}：workspaces 里每一项都必须是非空的工作区路径` }
            if (key.length > MAX_WORKSPACE_KEY) return { ok: false, message: `${where}：工作区路径过长（上限 ${MAX_WORKSPACE_KEY} 字符）` }
          }
        }
        const workspaces = normalizeWorkspaceList(rawWorkspaces)
        if (label === '' && value === '' && source === 'static' && !isMenu) continue
        if (label === '') return { ok: false, message: `第 ${i + 1} 条：标签不能为空` }
        if (isMenu) {
          if (sessionIds.length > MAX_MENU_SESSIONS) {
            return { ok: false, message: `${where}：最多存 ${MAX_MENU_SESSIONS} 个会话的选项（当前 ${sessionIds.length} 个）` }
          }
          const sections = [
            { items: menuModel.items, prefix: '' },
            ...sessionIds.map((sid) => ({ items: menuModel.sessions[sid].items, prefix: `会话 ${sid} 的` })),
          ]
          for (const section of sections) {
            if (section.items.length > MAX_MENU_ITEMS) {
              return { ok: false, message: `${where}：${section.prefix}菜单最多 ${MAX_MENU_ITEMS} 项（当前 ${section.items.length} 项）` }
            }
            for (const option of section.items) {
              if (option.label.length > MAX_CUSTOM_LABEL) return { ok: false, message: `${where}：选项「${option.label}」标签超过 ${MAX_CUSTOM_LABEL} 字` }
              if (/[\r\n]/.test(option.label)) return { ok: false, message: `${where}：选项「${option.label}」标签不能换行` }
              if (option.text.length > MAX_CUSTOM_TEXT) return { ok: false, message: `${where}：选项「${option.label}」文字超过 ${MAX_CUSTOM_TEXT} 字` }
            }
          }
        } else if (source === 'static' && value === '') {
          return { ok: false, message: `${where}：文字不能为空 —— 想读选中 / 上一条等内容，点 {} 插入 {{选中}} 这类变量` }
        }
        if (label.length > MAX_CUSTOM_LABEL) return { ok: false, message: `${where}：标签超过 ${MAX_CUSTOM_LABEL} 字` }
        if (value.length > MAX_CUSTOM_TEXT) return { ok: false, message: `${where}：文字超过 ${MAX_CUSTOM_TEXT} 字` }
        const style = isFillMode(mode) ? 'ghost' : 'secondary'
        const side = SIDES.includes(row?.side) ? row.side : (isFillMode(mode) ? 'left' : 'right')
        const menu = isMenu
          ? {
              kind: 'menu',
              ...(menuModel.items.length > 0
                ? { items: menuModel.items, ...(menuModel.at === undefined ? null : { at: menuModel.at }) }
                : null),
              ...(sessionIds.length > 0 ? { sessions: menuModel.sessions } : null),
            }
          : null
        buttons.push({ label, text: value, mode, source, style, side, ...(menu ?? null), ...(workspaces.length > 0 ? { workspaces } : null) })
      }
      if (buttons.length > MAX_CUSTOM) return { ok: false, message: `最多 ${MAX_CUSTOM} 条（当前 ${buttons.length} 条）` }
      return { ok: true, buttons }
    }

    const zh = {
      'continue.label': '继续',
      'continue.queued': '已排队 · 本轮结束后发送',
      'continue.sent': '已发送',
      'continue.submitted': '已提交',
      'continue.draft': '有草稿，未发送',
      'continue.drafted': '已填入，按回车',
      'continue.nosession': '没有打开的会话',
      'custom.manage': '⋮',
      'custom.manageTitle': '设置',
      'custom.sourceTitle': '来源',
      'custom.sourceStatic': '静态文字',
      'custom.sourceLastUser': '上一条我发的',
      'custom.sourceDraft': '当前草稿',
      'custom.sourceSelection': '当前选区',
      'custom.sourceLastAssistant': '上一条 AI 回答',
      'custom.sourceSessionTitle': '会话标题',
      'custom.sourceModel': '当前模型',
      'custom.sourceTime': '当前时间',
      'fill.title': '填写这几项',
      'fill.hint': '带选项的直接点；没选项的在这里写。留空也可以。',
      'fill.multilineHint': '一行一条；Shift+Enter 换行，Enter 执行',
      'fill.ok': '执行',
      'fill.cancel': '取消',
      'custom.addVar': '＋ 变量',
      'custom.addVarHint': '自动读取：点击按钮时自己读（选中的文字、上一条、AI 回答…）；引用块：读到的原文以「> 」引用块插进消息；问我：点击时弹框让你填',
      'custom.addVarCustom': '自定义',
      'custom.addVarCustomName': '自定义名',
      'custom.varGroupAuto': '自动读取',
      'custom.varGroupQuote': '引用块',
      'custom.varGroupAsk': '问我',
      'custom.varLang': 'zh',
      'custom.displayOptions': '显示选项',
      'custom.displayOptionsHint': '位置、按钮大小、模型只显示图标',
      'custom.labelAutoHint': '标签（可空）：留空 = 用文字开头',
      'custom.varsInUse': '点击时会先问你填：',
      'custom.varBadge': ' · 变量 ',
      'custom.rowSettings': '设置：方式 / 变量',
      'custom.modeSendShort': '发',
      'custom.modeInsertShort': '填',
      'custom.none': '没有可用的内容',
      'custom.menuCount': '个选项',
      'custom.menuStale': '·旧',
      'custom.menuStaleHint': '写于 24 小时前，可能已过时',
      'custom.menuHint': '点开选一项',
      'custom.menuTipText': '点击发送「继续」；会话结束时会把下一步选项自动放进这一栏。设置里可关闭此提示。',
      'custom.menuTipClose': '不再显示这个提示',
      'custom.menuWriteOptions': '生成本轮选项',
      'custom.foreignMenuSetting': '跨会话兜底',
      'custom.foreignMenuSettingHint': '菜单是别的会话写的时：勾选 = 只显示一行「生成本轮选项」，点它让本会话接手重写；取消勾选 = 直接把这一格按钮藏起来（不显示、也不发送）。',
      'custom.menuTipSetting': '菜单提示',
      'custom.menuTipSettingHint': '展开菜单时显示一句说明（说明按钮怎么用）。关掉后不再显示。',
      'custom.workspaces': '工作区',
      'custom.workspaceAll': '全部工作区',
      'custom.workspaceAllShort': '全部',
      'custom.workspaceMenuTitle': '适用工作区',
      'custom.workspaceHint': '选了哪些工作区，这颗按钮就只在那些工作区出现；都不选 = 所有工作区。',
      'custom.workspaceScope': '工作区',
      'custom.workspaceGlobal': '全部（默认）',
      'custom.workspaceGlobalHint': '新按钮默认在全部工作区显示',
      'custom.workspaceEditHint': '新按钮默认只用于这个工作区',
      'custom.workspacePresentation': '显示方式',
      'custom.workspaceFlat': '平铺在动作条',
      'custom.workspaceMenu': '收进上拉菜单',
      'custom.workspaceMenuLabelPlaceholder': '上拉菜单名（默认：动作）',
      'custom.workspaceMenuLabelDefault': '动作',
      'custom.workspaceMenuHint': '这个工作区的普通按钮会收进一颗上拉菜单',
      'custom.editorTitle': '设置',
      'custom.hint': '拖动 ⠿ 排序，拖到另一侧即换区；{} 插入变量（含引用块）；发 / 填 选动作；标签可留空。',
      'custom.hintFull': '一条一个动作：标签 + 文字；「发送」点一下就发出去，「填入」只填到光标处。标签留空 = 用文字开头；{} 插入变量 —— 自动读取（{{选中}} 这类）、引用块（读到的原文以 > 引用块插进消息）、问我（点击时弹框）。按住 ⠿ 拖动排序，拖到另一侧分区即换区。每侧超过 6 条会收进「⋯ 全部动作」，那里可以搜索。',
      'custom.dragHint': '拖动标题栏移动面板；双击标题栏复位',
      'custom.dragToast': '位置已保存 · 双击标题栏或点 ⟲ 可复位',
      'custom.resetPos': '复位面板位置',
      'custom.layoutTitle': '位置',
      'custom.layoutHint': '切换会关闭编辑器，未保存的修改会丢失；控制行是两格：插入在左、发送在右。',
      'custom.layoutBelow': '卡片下方',
      'custom.layoutCard': '卡片底部',
      'custom.layoutBar': '控制行（会挤模型）',
      'custom.modelCompact': '模型图标',
      'custom.modelCompactTitle': '强制模型选择器收起成图标；依赖宿主内部 CSS 变量，DSH 升级后可能失效',
      'custom.sizeTitle': '按钮大小',
      'custom.sizeHint': '只影响动作条按钮；设置面板控件保持标准大小',
      'custom.sizeCompact': '紧凑',
      'custom.sizeStandard': '标准',
      'custom.sizeLarge': '大',
      'custom.labelPlaceholder': '标签',
      'custom.textLabel': '文字',
      'custom.textPlaceholder': '写要说的话；点 {} 插变量',
      'custom.add': '＋ 新按钮',
      'custom.presetsTitle': '预设按钮',
      'custom.presetsHint': '能力示例，选中即加进上面的列表',
      'custom.presetsAddHint': '选一个示例，把整份配置加进列表，再照着改',
      'custom.presetsAdd': '从示例添加',
      'custom.presetsAdded': '已添加',
      'custom.presetContinueHint': '示范「动态写入」：agent 每轮把下一步写进菜单，你点选推进',
      'custom.presetClarifyHint': '示范「草稿来源 + agent 写回」：发送前把草稿改写成带芯片的请求',
      'custom.presetChipsHint': '示范「可点选项」：{{名字|A|B}} 点开是一排能点选的值，不用打字',
      'custom.presetGroupHint': '组按钮：点主按钮把使用说明填进输入框；点「选项一 / 选项二」弹填参面板（逐行写「标签：内容」），agent 用 set_options(shared) 配好',
      'custom.presetGroupHint': 'Group button: the main click fills the usage note into the composer; 选项一 / 选项二 open the fill-in panel (one 「label: content」 per line), then the agent writes shared options via set_options(shared)',
      'custom.presetExplainHint': '示范「选区来源」：读选中的文字，加「解释：」直接发送',
      'custom.remove': '删除',
      'custom.moveUp': '上移',
      'custom.moveDown': '下移',
      'custom.restore': '恢复',
      'custom.sectionLeft': '输入框左侧',
      'custom.sectionLeftHint': '附件键旁',
      'custom.sectionRight': '输入框右侧',
      'custom.sectionRightHint': '发送键旁',
      'custom.addLeft': '新按钮（左侧）',
      'custom.addRight': '新按钮（右侧）',
      'custom.moveToLeft': '移到左侧',
      'custom.moveToRight': '移到右侧',
      'custom.modeSend': '发送',
      'custom.modeInsert': '填入',
      'custom.modeTitle': '点一下做什么',
      'custom.ctrlSendHint': 'Ctrl + 点击直接发送',
      'custom.dragRow': '拖动排序；拖到另一区可换侧',
      'custom.removeRow': '删除这条',
      'custom.presetRemove': '从按钮条移除「%s」',
      'custom.presetRestore': '恢复「%s」',
      'custom.saveTitle': '保存到配置文件',
      'custom.saving': '保存中…',
      'custom.cancelTitle': '放弃修改',
      'custom.closeTitle': '关闭编辑器',
      'custom.emptyStart': '还没有按钮。从一个示例开始：',
      'custom.emptyHint': '点一下整份加进来，再照着改；也可以点下面的「＋ 新按钮」自己建一条。',
      'custom.addedLeft': '已加到输入框左侧',
      'custom.addedRight': '已加到输入框右侧',
      'custom.empty': '还没有按钮，点下面「＋ 新按钮」添加。',
      'custom.atLimit': `最多 ${MAX_CUSTOM} 条`,
      'custom.allActions': '全部动作（可搜索）',
      'custom.searchActions': '搜索动作…',
      'custom.noMatchActions': '没有匹配的动作',
      'custom.closePanel': '关闭面板',
      'preset.continue.label': '继续',
      'preset.resend.label': '重发上一条',
      'preset.resend.dynamic': '最后一条我发的消息（动态）',
      'custom.save': '保存',
      'custom.cancel': '取消',
      'custom.unsaved': '未保存的修改',
      'custom.unsavedEsc': '再按 Esc 放弃修改',
      'custom.saved': '已保存',
      'custom.sending': '已排队 · 本轮结束后发送',
      'custom.queued': '已排队 · 本轮结束后发送',
      'custom.sent': '已发送',
      'custom.submitted': '已提交',
      'custom.draft': '有草稿，未发送',
      'custom.drafted': '已填入，按回车',
      'custom.nosession': '没有打开的会话',
      'custom.inserted': '已填入',
      'custom.insertedEnd': '已填入末尾',
      'custom.insertFailed': '没填进去',
      'custom.loadFailed': '自定义按钮配置没读到',
      'resend.label': '重发上一条',
      'resend.title': '重发上一条：把最后一条我发的消息原样再发一次（只发文本）',
      'resend.sent': '已重发',
      'resend.queued': '已排队 · 本轮结束后发送',
      'resend.submitted': '已提交',
      'resend.drafted': '已填入，按回车',
      'resend.draft': '有草稿，未发送',
      'resend.none': '没有可重发的消息',
      'resend.nosession': '没有打开的会话',
      'insert.inserted': '已填入',
      'insert.insertedEnd': '已填入末尾',
      'insert.failed': '没填进去',
      'resend.insertTitle': '把最后一条我发的消息填到光标处，不发送',
    }
    const en = {
      'continue.label': 'Continue',
      'continue.queued': 'Queued — sends after this turn',
      'continue.sent': 'Sent',
      'continue.submitted': 'Submitted',
      'continue.draft': 'Draft present — not sent',
      'continue.drafted': 'Drafted — press Enter',
      'continue.nosession': 'No open session',
      'custom.manage': '⋮',
      'custom.manageTitle': 'Settings',
      'custom.sourceTitle': 'Source',
      'custom.sourceStatic': 'Static text',
      'custom.sourceLastUser': 'My last message',
      'custom.sourceDraft': 'Current draft',
      'custom.sourceSelection': 'Current selection',
      'custom.sourceLastAssistant': 'Last answer',
      'custom.sourceSessionTitle': 'Session title',
      'custom.sourceModel': 'Current model',
      'custom.sourceTime': 'Current time',
      'fill.title': 'Fill in',
      'fill.hint': 'Click an option, or type your own. Leaving it blank is fine.',
      'fill.multilineHint': 'One entry per line; Shift+Enter for a new line, Enter to run',
      'fill.ok': 'Run',
      'fill.cancel': 'Cancel',
      'custom.addVar': '+ variable',
      'custom.addVarHint': 'Auto: read when you click (selection, last message, last answer…); Quote block: the read text goes in as a "> " blockquote; Ask: prompts you to fill it in',
      'custom.addVarCustom': 'Custom',
      'custom.addVarCustomName': 'Custom name',
      'custom.varGroupAuto': 'Auto',
      'custom.varGroupQuote': 'Quote block',
      'custom.varGroupAsk': 'Ask',
      'custom.varLang': 'en',
      'custom.displayOptions': 'Display',
      'custom.displayOptionsHint': 'Position, button size, model icon only',
      'custom.labelAutoHint': 'Label (optional): empty = start of the text',
      'custom.varsInUse': 'Asks before it runs: ',
      'custom.varBadge': ' · vars ',
      'custom.rowSettings': 'Settings: mode / variables',
      'custom.modeSendShort': 'send',
      'custom.modeInsertShort': 'fill',
      'custom.none': 'Nothing to use',
      'custom.menuCount': 'options',
      'custom.menuStale': '·stale',
      'custom.menuStaleHint': 'written over 24h ago, may be outdated',
      'custom.menuHint': 'click to choose',
      'custom.menuTipText': 'Click sends “Continue”; when a turn ends the next-step options are written into this slot. Turn this hint off in settings.',
      'custom.menuTipClose': 'Hide this hint',
      'custom.menuWriteOptions': 'Generate options',
      'custom.foreignMenuSetting': 'Other sessions',
      'custom.foreignMenuSettingHint': 'When a menu was written by another session: checked = show a single “Generate options” item so this session can rewrite it; unchecked = hide that button entirely.',
      'custom.menuTipSetting': 'Menu hint',
      'custom.menuTipSettingHint': 'Show a one-line explanation when a menu opens.',
      'custom.workspaces': 'Workspaces',
      'custom.workspaceAll': 'All workspaces',
      'custom.workspaceAllShort': 'All',
      'custom.workspaceMenuTitle': 'Workspaces',
      'custom.workspaceHint': 'Choose where this button appears; nothing selected = every workspace.',
      'custom.workspaceScope': 'Workspace',
      'custom.workspaceGlobal': 'All (default)',
      'custom.workspaceGlobalHint': 'New buttons appear in every workspace by default',
      'custom.workspaceEditHint': 'New buttons created here apply to this workspace only',
      'custom.workspacePresentation': 'Show as',
      'custom.workspaceFlat': 'Flat on the action bar',
      'custom.workspaceMenu': 'One pull-up menu',
      'custom.workspaceMenuLabelPlaceholder': 'Menu label (default: Actions)',
      'custom.workspaceMenuLabelDefault': 'Actions',
      'custom.workspaceMenuHint': 'Ordinary buttons of this workspace collapse into one pull-up menu',
      'custom.editorTitle': 'Settings',
      'custom.hint': 'Drag ⠿ to reorder; drop on the other side to switch sides. {} inserts variables (including quote blocks); send / fill picks the action; the label may be empty.',
      'custom.hintFull': 'One action per row: label + text. "Send" submits it; "Insert" only puts it at the caret. An empty label uses the start of the text; {} inserts variables — auto ({{selection}} etc.), quote block (the read text goes in as a "> " blockquote), ask (prompted when clicked). Drag ⠿ to reorder; drop on the other side to switch sides. Beyond 6 per side, the rest go into "⋯ All actions", which is searchable.',
      'custom.dragHint': 'Drag the title bar to move the panel; double-click it to reset',
      'custom.dragToast': 'Position saved — double-click the title bar or click ⟲ to reset',
      'custom.resetPos': 'Reset panel position',
      'custom.layoutTitle': 'Position',
      'custom.layoutHint': 'Switching closes the editor and discards unsaved changes. Control row uses two cells: insert left, send right.',
      'custom.layoutBelow': 'Below card',
      'custom.layoutCard': 'Card bottom',
      'custom.layoutBar': 'Control row (may squeeze model)',
      'custom.modelCompact': 'Model icon',
      'custom.modelCompactTitle': 'Force the model selector to collapse to its icon; depends on host CSS variables and may break after a DSH upgrade',
      'custom.sizeTitle': 'Button size',
      'custom.sizeHint': 'Affects action-bar buttons only; the settings panel stays standard',
      'custom.sizeCompact': 'Compact',
      'custom.sizeStandard': 'Standard',
      'custom.sizeLarge': 'Large',
      'custom.labelPlaceholder': 'Label',
      'custom.textLabel': 'Text',
      'custom.textPlaceholder': 'What it should say; {} inserts a variable',
      'custom.add': '+ New button',
      'custom.presetsTitle': 'Preset buttons',
      'custom.presetsHint': 'Capability examples — pick one to add',
      'custom.presetsAddHint': 'Pick an example to append its full config, then adapt it',
      'custom.presetsAdd': 'Add an example',
      'custom.presetsAdded': 'Added',
      'custom.presetContinueHint': 'Demo “live write”: the agent writes next steps into this menu each turn; you pick one',
      'custom.presetClarifyHint': 'Demo “draft source + agent write-back”: the draft is rewritten into a request with chips before sending',
      'custom.presetChipsHint': 'Demo “clickable options”: {{name|A|B}} opens as a row of pickable values — no typing',
      'custom.presetExplainHint': 'Demo “selection source”: reads the selected text, prefixes it with “解释：” and sends it directly',
      'custom.remove': 'Remove',
      'custom.moveUp': 'Move up',
      'custom.moveDown': 'Move down',
      'custom.restore': 'Restore',
      'custom.sectionLeft': 'Left of the input',
      'custom.sectionLeftHint': 'Next to attach',
      'custom.sectionRight': 'Right of the input',
      'custom.sectionRightHint': 'Next to send',
      'custom.addLeft': 'New button (left)',
      'custom.addRight': 'New button (right)',
      'custom.moveToLeft': 'Move to the left',
      'custom.moveToRight': 'Move to the right',
      'custom.modeSend': 'Send',
      'custom.modeInsert': 'Insert',
      'custom.modeTitle': 'What a click does',
      'custom.ctrlSendHint': 'Ctrl + click sends it now',
      'custom.dragRow': 'Drag to reorder; drop on the other side to move it there',
      'custom.removeRow': 'Remove this row',
      'custom.presetRemove': 'Remove "%s" from the button bar',
      'custom.presetRestore': 'Restore "%s"',
      'custom.saveTitle': 'Save to the config file',
      'custom.saving': 'Saving…',
      'custom.cancelTitle': 'Discard changes',
      'custom.closeTitle': 'Close the editor',
      'custom.emptyStart': 'No buttons yet — start from an example:',
      'custom.emptyHint': 'Pick one to add it whole, then adapt it — or click “+ New button” below to build one yourself.',
      'custom.addedLeft': 'Added on the left',
      'custom.addedRight': 'Added on the right',
      'custom.empty': 'No buttons yet — add one below.',
      'custom.atLimit': `Up to ${MAX_CUSTOM}`,
      'custom.allActions': 'All actions (searchable)',
      'custom.searchActions': 'Search actions…',
      'custom.noMatchActions': 'No matching action',
      'custom.closePanel': 'Close panel',
      'preset.continue.label': 'Continue',
      'preset.resend.label': 'Resend last',
      'preset.resend.dynamic': 'Your last message (dynamic)',
      'custom.save': 'Save',
      'custom.cancel': 'Cancel',
      'custom.unsaved': 'Unsaved changes',
      'custom.unsavedEsc': 'Press Esc again to discard',
      'custom.saved': 'Saved',
      'custom.sending': 'Queued — sends after this turn',
      'custom.queued': 'Queued — sends after this turn',
      'custom.sent': 'Sent',
      'custom.submitted': 'Submitted',
      'custom.draft': 'Draft present — not sent',
      'custom.drafted': 'Drafted — press Enter',
      'custom.nosession': 'No open session',
      'custom.inserted': 'Inserted',
      'custom.insertedEnd': 'Inserted at the end',
      'custom.insertFailed': 'Not inserted',
      'custom.loadFailed': 'Could not load custom buttons',
      'resend.label': 'Resend last',
      'resend.title': 'Resend the last message you sent (text only)',
      'resend.sent': 'Resent',
      'resend.queued': 'Queued — sends after this turn',
      'resend.submitted': 'Submitted',
      'resend.drafted': 'Drafted — press Enter',
      'resend.draft': 'Draft present — not sent',
      'resend.none': 'No message to resend',
      'resend.nosession': 'No open session',
      'insert.inserted': 'Inserted',
      'insert.insertedEnd': 'Inserted at the end',
      'insert.failed': 'Not inserted',
      'resend.insertTitle': 'Put your last message at the caret without sending',
    }

    /** 取 sessions 服务（旧宿主可能只有 `ctx.sessions` 代理）。 */
    function sessionsOf(ctx) {
      return ctx.get?.('sessions') ?? ctx.sessions
    }

    /**
     * 当前主视图里的会话 id。取不到就返回 undefined（按钮据此禁用，而不是抛错）。
     * @param {object} ctx cordis 上下文
     */
    function currentSessionId(ctx) {
      try {
        const sessions = sessionsOf(ctx)
        const state = sessions?.list?.getSnapshot?.()
        if (state === undefined) return undefined
        if (typeof state.current === 'string' && state.current !== '') return state.current
        for (const [sid, row] of Object.entries(state.byId ?? {})) {
          if ((row?.retainedBy?.mainView ?? 0) > 0) return sid
        }
        return undefined
      } catch {
        // 试探式读取：宿主快照形状不认识时按钮禁用即可，不把整条输入框带崩。
        return undefined
      }
    }

    /** 取 workspaces 服务（DSH 0.3+ 的客户端工作区注册表；旧宿主没有就返回 undefined）。 */
    function workspacesOf(ctx) {
      return ctx.get?.('workspaces') ?? ctx.workspaces
    }

    /** 宿主已注册的工作区：`{ key, path, title, sessionIds }`（规范路径当配置键）。 */
    function workspaceRowsOf(ctx) {
      try {
        const snapshot = workspacesOf(ctx)?.list?.getSnapshot?.()
        const items = Array.isArray(snapshot?.items) ? snapshot.items : (Array.isArray(snapshot) ? snapshot : [])
        const out = []
        for (const item of items) {
          if (item === null || typeof item !== 'object') continue
          const rawPath = typeof item.path === 'string' ? item.path : (typeof item.cwd === 'string' ? item.cwd : '')
          const key = normalizeWorkspacePath(rawPath)
          if (key === '') continue
          const title = typeof item.title === 'string' && item.title.trim() !== ''
            ? item.title.trim()
            : (String(rawPath).split(/[\\/]/).filter(Boolean).pop() || rawPath)
          out.push({
            key,
            path: rawPath,
            title,
            sessionIds: Array.isArray(item.sessionIds) ? item.sessionIds : [],
          })
        }
        return out
      } catch {
        // 试探式读取：老宿主没有 workspaces 服务时当作「不知道有哪些工作区」。
        return []
      }
    }

    /**
     * 某个会话当前所属的工作区。优先用会话列表快照里的 cwd 对照工作区注册表；
     * 找不到再退回工作区成员表（sessionIds）。都没有就返回 null（只显示全局按钮）。
     * @returns {{key: string, path: string, title: string} | null}
     */
    function currentWorkspaceOf(ctx, sessionId) {
      try {
        if (typeof sessionId !== 'string' || sessionId === '') return null
        const rows = workspaceRowsOf(ctx)
        const state = sessionsOf(ctx)?.list?.getSnapshot?.()
        const row = state?.byId?.[sessionId]
        const cwdKey = normalizeWorkspacePath(row?.cwd ?? '')
        if (cwdKey !== '') {
          const byPath = rows.find((item) => item.key === cwdKey)
          if (byPath !== undefined) return byPath
        }
        const byMember = rows.find((item) => item.sessionIds.includes(sessionId))
        if (byMember !== undefined) return byMember
        if (cwdKey !== '') {
          return { key: cwdKey, path: row.cwd, title: String(row.cwd).split(/[\\/]/).filter(Boolean).pop() || row.cwd }
        }
        return null
      } catch {
        return null
      }
    }

    /** 一条按钮是否在某个工作区（key='' 表示当前会话没有工作区信息）显示。 */
    function buttonAppliesToWorkspace(item, workspaceKey) {
      const list = normalizeWorkspaceList(item?.workspaces)
      if (list.length === 0) return true
      return workspaceKey !== '' && list.includes(workspaceKey)
    }

    /** 取当前会话的输入框门面（这些按钮共用）。 */
    function inputOf(ctx, sessionId) {
      const sessions = sessionsOf(ctx)
      const scope = sessions?.scope?.(sessionId)
      if (scope === undefined) return undefined
      const conversation = ctx.get?.('conversation') ?? ctx.conversation
      if (conversation === undefined) return undefined
      return conversation.input.for(scope)
    }

    /** 当前草稿文本；读不到就返回 ''（不因为宿主门面差异阻塞按钮）。 */
    function currentDraftOf(input) {
      try {
        const snapshot = input?.draftSnapshot
        if (snapshot !== null && typeof snapshot === 'object' && typeof snapshot.text === 'string') return snapshot.text
        if (typeof input?.snapshot?.draft === 'string') return input.snapshot.draft
      } catch { /* 试探式读取：旧宿主没有 draftSnapshot 时按空草稿处理 */ }
      return ''
    }

    /**
     * ── 草稿的两套坐标（2026-11-09）──────────────────────────────────────────
     * 宿主对同一份草稿维护两套偏移（ui-conversation 的 `$composerLayout`）：
     *   detect    投影：每个结构节点（`@文件`/skill/文件夹/session 引用、已认领的 `/命令`、
     *                     引用卡）折叠成 **1 个字符** `￼`（U+FFFC）；`caretSpan()` 用这套偏移。
     *   clipboard 投影：同一个节点展开成完整文本（`clipboardText` / 命令 token / Markdown 引用块）；
     *                     `snapshot.draft` 与 `draftSnapshot.text` 是这套。
     * 插件只拿得到 clipboard 文本，所以 detect 偏移**必须先折算再切片**——草稿里只要有一个结构
     * 节点（用户先 `@` 一个文件就会），直接 `draft.slice(caret.start, caret.end)` 读出来的是错字，
     * 多行填入还会插到错误位置（1.3.3 的实际行为，2026-11-09 离线复现）。
     * 折算要的三个数据源都在宿主公开面上：
     *   - `snapshot.occurrences`：references 的 clipboard 偏移与长度；
     *   - `draftSnapshot.quotes`：引用卡的 clipboard 偏移与长度（宿主 0.2.2 起）；
     *   - `snapshot.claim.token`：已认领命令 chip 的 token（clipboard 里占 trimEnd 后的 token，
     *                    尾部分隔空格是普通文字节点）。
     * 老宿主缺这些字段 → 当作「没有结构节点」，行为与 1.3.3 一致。
     */

    /**
     * 结构节点在 **clipboard** 偏移里的范围（`length` = 展开后的字符数）。
     * detect 投影里每个节点只占 1 个字符，所以偏移换算只需要这一张表。
     * @param {object} input 输入门面
     * @returns {{offset: number, length: number}[]} 按 clipboard 偏移升序
     */
    function clipboardSpansOf(input) {
      const spans = []
      try {
        const snapshot = input?.snapshot
        const occurrences = Array.isArray(snapshot?.occurrences) ? snapshot.occurrences : []
        for (const occ of occurrences) {
          if (!Number.isInteger(occ?.offset) || !Number.isInteger(occ?.length) || occ.length < 1) continue
          spans.push({ offset: occ.offset, length: occ.length })
        }
        const quotes = Array.isArray(input?.draftSnapshot?.quotes) ? input.draftSnapshot.quotes : []
        for (const quote of quotes) {
          if (!Number.isInteger(quote?.offset) || !Number.isInteger(quote?.length) || quote.length < 1) continue
          spans.push({ offset: quote.offset, length: quote.length })
        }
        // 命令 chip：detect 里 1 个字符、clipboard 里是 trimEnd 后的 token（尾部分隔空格是普通文字节点）。
        const token = snapshot?.phase === 'claimed' && typeof snapshot?.claim?.token === 'string'
          ? snapshot.claim.token
          : ''
        const spelling = token.trimEnd()
        if (spelling !== '' && currentDraftOf(input).startsWith(spelling)) {
          spans.push({ offset: 0, length: spelling.length })
        }
      } catch { /* 试探式读取：宿主快照形状不认识就当没有结构节点 */ }
      return spans.sort((a, b) => a.offset - b.offset)
    }

    /**
     * detect 偏移 → clipboard 偏移。每个「完整落在偏移之前」的结构节点都会让后面的位置多出
     * `length - 1` 个字符；偏移正好落在节点的 1 个字符上时按节点起点算（宿主只能整体替换
     * 节点、不拆）。
     * @param {{offset: number, length: number}[]} spans clipboard 坐标的结构节点表
     * @param {number} detectOffset detect 坐标的偏移
     * @returns {number} clipboard 坐标的偏移
     */
    function detectToClipboardOffset(spans, detectOffset) {
      let shift = 0
      for (const span of spans) {
        const detectStart = span.offset - shift
        if (detectOffset <= detectStart) break
        shift += span.length - 1
      }
      return detectOffset + shift
    }

    /**
     * detect 选区 → clipboard 选区。`caretSpan()` 给的是 detect 坐标、草稿文本是 clipboard
     * 投影，读选区文字和拼多行草稿都先过这一步。
     * @param {object} input 输入门面
     * @param {{start: number, end: number}} caret detect 坐标的选区
     * @returns {{start: number, end: number}} clipboard 坐标的选区
     */
    function clipboardRangeOf(input, caret) {
      const spans = clipboardSpansOf(input)
      return {
        start: detectToClipboardOffset(spans, caret.start),
        end: detectToClipboardOffset(spans, caret.end),
      }
    }

    /**
     * 一条会话记录里的正文文本。`content` 可能是字符串，也可能是 `[{ type, text }]` 数组；
     * 数组里只收 `type === 'text'` 的块（reasoning / tool-call 不是输入框里的内容）。
     */
    function contentText(content) {
      if (typeof content === 'string') return content
      if (Array.isArray(content)) {
        return content.map((part) => {
          if (typeof part === 'string') return part
          if (part?.type !== undefined && part.type !== 'text') return ''
          return typeof part?.text === 'string' ? part.text : ''
        }).join('')
      }
      return typeof content?.text === 'string' ? content.text : ''
    }

    /**
     * 一条历史记录是不是「我发的消息」；是就返回它的文本。
     * 判据沿用 1.2.3 的重发实现：`type === 'user/message'` 且 `data.source.kind === 'user'`
     * （注入、引用、技能调用、压缩检查点都不是）。
     */
    function userMessageText(entry) {
      const event = entry?.event ?? entry
      if (event === null || typeof event !== 'object') return ''
      if (event.type !== 'user/message') return ''
      const data = event.data ?? {}
      if (data.source?.kind !== 'user') return ''
      const message = data.message ?? {}
      return contentText(message.content ?? data.content ?? message.text)
    }

    /** 当前会话里最后一条「我发的」消息；读不到就返回 ''。 */
    function lastUserMessage(ctx, sessionId = currentSessionId(ctx)) {
      if (sessionId === undefined) return ''
      try {
        const entries = sessionsOf(ctx)?.binding?.(sessionId)?.eventSource?.getSnapshot?.()?.entries
        if (!Array.isArray(entries)) return ''
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const text = userMessageText(entries[i])
          if (text.trim() !== '') return text
        }
      } catch { /* 试探式读取：读不到就当作没有上一条消息 */ }
      return ''
    }

    /** 取第一个非空字符串；都取不到返回 ''。 */
    function pickString(...values) {
      for (const value of values) {
        if (typeof value === 'string' && value.trim() !== '') return value.trim()
      }
      return ''
    }

    /**
     * 一条历史记录是不是 AI 的回答；是就返回它的正文。
     * 正文在 `data.message.content`（数组里只收 `type === 'text'` 的块，reasoning / tool-call 不进来）；
     * role 不是 assistant 的（比如 user）跳过。
     */
    function assistantMessageText(entry) {
      const event = entry?.event ?? entry
      if (event === null || typeof event !== 'object') return ''
      if (String(event.type ?? '') !== 'assistant/message') return ''
      const data = event.data ?? {}
      const message = data.message ?? {}
      const role = String(message.role ?? data.role ?? '')
      if (role !== '' && role !== 'assistant') return ''
      return contentText(message.content ?? data.content ?? message.text)
    }

    /** 当前会话里最后一条 AI 回答的正文；读不到就返回 ''。 */
    function lastAssistantMessage(ctx, sessionId = currentSessionId(ctx)) {
      if (sessionId === undefined) return ''
      try {
        const entries = sessionsOf(ctx)?.binding?.(sessionId)?.eventSource?.getSnapshot?.()?.entries
        if (!Array.isArray(entries)) return ''
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const text = assistantMessageText(entries[i])
          if (text.trim() !== '') return text
        }
      } catch { /* 试探式读取：读不到就当作没有回答 */ }
      return ''
    }

    /** 当前会话标题；宿主没暴露就读不到（返回 ''）。 */
    function sessionTitleOf(ctx, sessionId = currentSessionId(ctx)) {
      if (sessionId === undefined) return ''
      try {
        const sessions = sessionsOf(ctx)
        const state = sessions?.list?.getSnapshot?.()
        const row = state?.byId?.[sessionId]
        const snap = sessions?.binding?.(sessionId)?.session?.getSnapshot?.()
        return pickString(row?.title, row?.name, row?.label, snap?.title, snap?.name)
      } catch { /* 试探式读取：宿主形状不认识就当没有 */ }
      return ''
    }

    /**
     * 当前会话的模型名。
     * 正常路径读宿主的 `modelSelection` 投影（客户端公开面：`{ next, lastUsed }`，每项
     * `{ provider, model, reasoningEffort }`）；旧宿主没有这个投影时，退回会话列表 / 会话快照上的
     * model 字段（字符串或 `{ name, id }`）。
     */
    function modelNameOf(ctx, sessionId = currentSessionId(ctx)) {
      if (sessionId === undefined) return ''
      try {
        const sessions = sessionsOf(ctx)
        const binding = sessions?.binding?.(sessionId)
        const selection = binding?.session?.projections?.faceOf?.('modelSelection')?.getSnapshot?.()
        const chosen = selection?.next ?? selection?.lastUsed
        const fromSelection = pickString(chosen?.model, chosen?.name, chosen?.id)
        if (fromSelection !== '') return fromSelection
        const state = sessions?.list?.getSnapshot?.()
        const row = state?.byId?.[sessionId]
        const snap = binding?.session?.getSnapshot?.()
        const model = row?.model ?? snap?.model
        if (typeof model === 'string') return pickString(model)
        return pickString(model?.name, model?.id, row?.modelName, snap?.modelName)
      } catch { /* 试探式读取：宿主形状不认识就当没有 */ }
      return ''
    }

    /** 本地时间（`YYYY-MM-DD HH:mm`）。会写死时间戳、破坏可复现，所以来源里标了「慎用」。 */
    function nowText() {
      const d = new Date()
      const pad = (n) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    /** 输入框里当前选中的文字；没有选区（或宿主太旧）就返回 ''。 */
    function selectionText(input) {
      try {
        const caret = typeof input?.caretSpan === 'function' ? input.caretSpan() : null
        if (caret === null || typeof caret !== 'object') return ''
        if (!Number.isInteger(caret.start) || !Number.isInteger(caret.end) || caret.start >= caret.end) return ''
        // caretSpan 是 detect 坐标（结构节点折成 1 格），草稿文本是 clipboard 投影：先折算再切。
        const range = clipboardRangeOf(input, caret)
        return currentDraftOf(input).slice(range.start, range.end)
      } catch { /* 试探式读取：取不到选区就当没有 */ }
      return ''
    }

    /**
     * 一次读取选区需要的三件东西：输入门面、`caretSpan()`、当前草稿。
     * 「选区来源」执行时用它——读内容和插入位置必须来自**同一次**读取，
     * 否则点击让输入框失去焦点（选区折叠）后，第二次读到的 span 就对不上了。
     * @returns {{input: object|undefined, caret: object|null, draft: string} | null} null = 没有会话
     */
    function locateSelection(ctx) {
      const sessionId = currentSessionId(ctx)
      if (sessionId === undefined) return null
      const input = inputOf(ctx, sessionId)
      if (input === undefined) return { input: undefined, caret: null, draft: '' }
      const read = () => (typeof input.caretSpan === 'function' ? input.caretSpan() : null)
      const valid = (span) => span !== null && typeof span === 'object'
        && Number.isInteger(span.start) && Number.isInteger(span.end)
      let caret = read()
      if (!valid(caret) || caret.start >= caret.end) {
        // 选区可能因点击失焦丢了：先把焦点还给输入框，Lexical 会恢复它记住的选区，再读一次。
        try { if (typeof input.focus === 'function') input.focus() } catch { /* 焦点还原失败就按当前状态读 */ }
        const retried = read()
        if (valid(retried)) caret = retried
      }
      return { input, caret, draft: currentDraftOf(input) }
    }

    /**
     * 模板占位符：文字里写 `{{文件名}}` 这种，点按钮时先弹一个小面板让你填，填完再按原来的发送 / 填入执行。
     * 名字 = 1–24 个字母 / 数字 / 下划线 / 连字符（中文也行）。
     * **带候选**：`{{名字|选项A|选项B}}` —— 面板里给一组可点芯片（点一下即选中），同时保留手填兜底。
     * 候选里不能出现 `|` 与花括号；同名占位符只认第一次出现的候选。
     * `value` 是保留名：`{{value}}` 归「来源」用（见 TEMPLATE_TOKEN），不算要你填的占位符。
     */
    const PLACEHOLDER_TOKEN = /\{\{\s*([\p{L}\p{N}_-]{1,24})(?:\s*\|\s*([^{}]*))?\s*\}\}/gu
    /** 保留名：由来源注入，不进「要你填」的列表，也不会被填参面板替换掉。 */
    const RESERVED_PLACEHOLDER = 'value'

    /**
     * 设置面板「预设按钮」板块的模板（2026-11-29 用户定）：只留「继续」。
     * 继续的下一步选项由 agent 每轮自动写入；这里只放一份可添加的模板，不改它的行为。
     * 不往继续里塞别的概念（2026-11-29 用户定：加太多会混淆用户）——它的卖点只有「agent 实时写入」这一条。
     */
    const PRESET_TEMPLATES = [
      {
        key: 'continue',
        hintKey: 'custom.presetContinueHint',
        button: {
          label: '继续',
          text: '',
          mode: 'send',
          kind: 'menu',
          items: [
            { label: '生成选项', text: '把这一轮可能的下一步选项写进「继续」按钮（用 dsh_button 的 set_options，会话 id 会自动填），不要新增按钮；写完告诉我一两句就好。', mode: 'send' },
          ],
        },
      },
      {
        key: 'clarify',
        hintKey: 'custom.presetClarifyHint',
        button: {
          label: '澄清',
          text: '先别执行，也不要输出分析：把下面这条需求里你会替我做的主，改写成一条具体的请求，其中每个决定都写成带候选的芯片（第一项就是你的默认），再用 dsh_button 的 propose 写回。\\n\\n{{value}}',
          mode: 'send',
          source: 'draft',
        },
      },
      {
        key: 'chips',
        hintKey: 'custom.presetChipsHint',
        button: {
          label: '选项按钮',
          text: '把 {{范围|今天|昨天|本周|本月}} 的 {{对象|消息|文件|会话}} 汇总一下，只给数字和差异，不要复述原文。',
          mode: 'send',
        },
      },
      {
        key: 'group',
        hintKey: 'custom.presetGroupHint',
        button: {
          label: '组按钮',
          // 主按钮 = 把这段**使用说明**填进输入框（不发送、不弹面板）；配置入口在下面的占位选项里。
          text: '',
          fill: '「组按钮」：\n  将相关或同类的复数按钮放在一个折叠按钮中，悬浮展开\n  主按钮直接在设置面板设置\n\n  点击任意一个子按钮开始设置子按钮',
          mode: 'insert',
          kind: 'menu',
          side: 'right',
          items: [
            { label: '选项一', text: '配置「组按钮」的选项（共享给所有会话）：在下面逐行写，一行为一个选项，格式「标签：点下去发什么」；也可以用「；」或「，」分隔多个选项——**写几条就配几条**（1–8 条，超出的丢掉）：\n\n{{选项清单}}\n\n然后用 dsh_button 的 set_options（带 shared: true）写进「组按钮」（它会做校验；不要直接改配置文件，也不要新增按钮）。', mode: 'send' },
            { label: '选项二', text: '配置「组按钮」的选项（共享给所有会话）：在下面逐行写，一行为一个选项，格式「标签：点下去发什么」；也可以用「；」或「，」分隔多个选项——**写几条就配几条**（1–8 条，超出的丢掉）：\n\n{{选项清单}}\n\n然后用 dsh_button 的 set_options（带 shared: true）写进「组按钮」（它会做校验；不要直接改配置文件，也不要新增按钮）。', mode: 'send' },
          ],
        },
      },
      {
        key: 'explain',
        hintKey: 'custom.presetExplainHint',
        button: {
          label: '解释',
          text: '解释：\\n{{value}}',
          mode: 'send',
          source: 'selection',
          side: 'left',
        },
      },
    ]

    /**
     * 内置变量（2026-11-10 起取代编辑器里的「来源」下拉）：`{{选中}}` 这种名字在点击时**自动读取**，不问你。
     * 存盘格式不变 —— 编辑器保存时把「主变量」折回 `source` + `{{value}}`（见 `storedRowOf`），
     * 所以宿主校验、`dsh_button` 工具、旧配置全都照旧；运行时也认这些名字（第二个内置变量、工具写的静态文字）。
     * 每个来源一个中文名（编辑器里插的就是它）+ 英文别名（英文界面 / 手写配置用）。
     */
    const BUILTIN_VARS = [
      { source: 'selection', zh: '选中', en: 'selection' },
      { source: 'last-user', zh: '上一条', en: 'last-user' },
      { source: 'last-assistant', zh: 'AI回答', en: 'last-answer' },
      { source: 'draft', zh: '草稿', en: 'draft' },
      { source: 'session-title', zh: '标题', en: 'title' },
      { source: 'model', zh: '模型', en: 'model' },
      { source: 'time', zh: '时间', en: 'time' },
    ]
    /** 名字 → 来源（中英文都认）。 */
    const BUILTIN_SOURCE_OF = new Map(BUILTIN_VARS.flatMap((v) => [[v.zh, v.source], [v.en, v.source]]))
    /**
     * 引用变量（2026-11-10 晚并入变量）：`{{引用选中}}` 这种名字读到的原文写成 Markdown 引用块
     * （逐行加 `> `，发出去就渲染成消息里的引用卡片），其余文字照常拼在后面。
     * 只保留三种有意义的来源：引用时间 / 模型 / 标题没有意义；引用**草稿**是自己抄自己，也去掉。
     */
    const QUOTE_VARS = [
      { source: 'selection', zh: '引用选中', en: 'quote-selection' },
      { source: 'last-user', zh: '引用上一条', en: 'quote-last-user' },
      { source: 'last-assistant', zh: '引用AI回答', en: 'quote-last-answer' },
    ]
    /** 引用变量名 → 来源（中英文都认）。 */
    const QUOTE_SOURCE_OF = new Map(QUOTE_VARS.flatMap((v) => [[v.zh, v.source], [v.en, v.source]]))
    /** 有专门执行路径的来源优先当「主变量」：选中（精确替换输入框选区）> 草稿（包住草稿）> 其余按出现顺序。 */
    const PRIMARY_PRIORITY = ['selection', 'draft']

    /** 某个来源在编辑器里显示的变量名（按界面语言）。 */
    function builtinNameOf(source, lang = 'zh') {
      const v = BUILTIN_VARS.find((item) => item.source === source)
      return v === undefined ? '' : (lang === 'en' ? v.en : v.zh)
    }

    /** 某个来源的引用变量名（按界面语言）；引用不支持的来源返回 ''。 */
    function quoteVarNameOf(source, lang = 'zh') {
      const v = QUOTE_VARS.find((item) => item.source === source)
      return v === undefined ? '' : (lang === 'en' ? v.en : v.zh)
    }

    /** 原文 → Markdown 引用块：逐行加 `> `（空行留 `>`），行尾空白去掉。 */
    function formatQuoted(raw) {
      return String(raw ?? '')
        .replace(/\r\n?/gu, '\n')
        .split('\n')
        .map((line) => line.replace(/[ \t]+$/u, ''))
        .map((line) => (line === '' ? '>' : `> ${line}`))
        .join('\n')
    }

    /**
     * 旧版引用按钮 → 普通按钮（2026-11-09 / 11-10 未发布版）：`quote: true` + `source` 折算成
     * 文字里的 `{{引用…}}`，原来的 `text`（引用后追加的提示）放在引用块后面。旧配置打开不丢东西。
     */
    function migrateLegacyQuote(item) {
      if (item === null || typeof item !== 'object' || !isLegacyQuote(item)) return item
      const source = QUOTE_VARS.some((v) => v.source === item.source) ? item.source : 'selection'
      const token = `{{${quoteVarNameOf(source, 'zh')}}}`
      const prompt = typeof item.text === 'string' ? item.text : ''
      const { quote: _legacy, ...rest } = item
      return {
        ...rest,
        mode: modeOfButton(item),
        source: 'static',
        text: prompt.trim() === '' ? token : `${token}\\n\\n${prompt}`,
      }
    }

    /** 文字里用到的内置变量的来源，按首次出现顺序去重（引用变量不算：它不折 `source`）。 */
    function builtinSourcesOf(text) {
      const seen = []
      for (const match of String(text ?? '').matchAll(PLACEHOLDER_TOKEN)) {
        if (QUOTE_SOURCE_OF.has(match[1])) continue
        const source = BUILTIN_SOURCE_OF.get(match[1])
        if (source !== undefined && !seen.includes(source)) seen.push(source)
      }
      return seen
    }

    /**
     * 存盘的按钮 → 编辑器行：把来源摊成文字里的变量（`{{value}}` → `{{选中}}`，空模板 → 只放变量），
     * 行上不再带来源。旧 `quote` 按钮先折算成 `{{引用…}}`。
     */
    function editorRowOf(button, lang = 'zh') {
      const stored = migrateLegacyQuote(button)
      const mode = modeOfButton(stored)
      const source = sourceOfButton(stored)
      // 菜单按钮（档 6）：选项与写入时间原样带进编辑器行，保存时再带回去（storedRowOf 的 `...rest`）。
      // 「按会话各一节」的那份也一起带 —— 编辑别的字段不能顺手把别人写的选项清掉。
      const menuModel = menuModelOf(stored)
      const menuSessionIds = Object.keys(menuModel.sessions)
      const menu = menuModel.items.length > 0 || menuSessionIds.length > 0
        ? {
            kind: 'menu',
            ...(menuModel.items.length > 0
              ? { items: menuModel.items, ...(menuModel.at === undefined ? null : { at: menuModel.at }) }
              : null),
            ...(menuSessionIds.length > 0 ? { sessions: menuModel.sessions } : null),
          }
        : null
      const fill = typeof stored?.fill === 'string' && stored.fill !== '' ? { fill: stored.fill } : null
      const workspaces = normalizeWorkspaceList(stored?.workspaces)
      const base = { label: stored?.label ?? '', mode, style: styleOfButton(stored), side: sideOfButton(stored), ...(fill ?? null), ...(menu ?? null), ...(workspaces.length > 0 ? { workspaces } : null) }
      const text = typeof stored?.text === 'string' ? stored.text : ''
      if (source === 'static') return { ...base, text, source: 'static' }
      const token = `{{${builtinNameOf(source, lang)}}}`
      const shown = text.includes(TEMPLATE_TOKEN) ? text.split(TEMPLATE_TOKEN).join(token)
        : (text.trim() === '' ? token : text)
      return { ...base, text: shown, source: 'static' }
    }

    /**
     * 编辑器行 → 存盘格式（`editorRowOf` 的反向）：挑一个「主变量」折回 `source` + `{{value}}`；
     * 文字只有这个变量 → 空模板（与旧配置 / 默认按钮「重发」一致）。其余内置变量留在文字里，运行时自动读。
     * 引用变量（`{{引用选中}}`）不参与折算，永远留在文字里。
     */
    function storedRowOf(row) {
      const { quote: _legacy, workspaces: rawWorkspaces, ...rest } = row ?? {}
      const workspaces = normalizeWorkspaceList(rawWorkspaces)
      const text = typeof rest?.text === 'string' ? rest.text : ''
      const used = builtinSourcesOf(text)
      const wsField = workspaces.length > 0 ? { workspaces } : null
      if (used.length === 0) return { ...rest, ...(wsField ?? null), mode: modeOfButton(rest), source: 'static' }
      const primary = PRIMARY_PRIORITY.find((s) => used.includes(s)) ?? used[0]
      const replaced = text.replace(PLACEHOLDER_TOKEN, (whole, name) => (BUILTIN_SOURCE_OF.get(name) === primary ? TEMPLATE_TOKEN : whole))
      const folded = replaced.trim() === TEMPLATE_TOKEN ? '' : replaced
      return { ...rest, ...(wsField ?? null), mode: modeOfButton(rest), source: primary, text: folded }
    }

    /**
     * 标签留空时的自动标签：取文字开头（变量显示成名字、`\n` 当空格），最多 8 个字。
     * 什么都没有 → 空串（交给校验报「标签不能为空」）。
     */
    function autoLabelOf(row) {
      const text = String(row?.text ?? '')
        .replace(PLACEHOLDER_TOKEN, (_, name) => name)
        .replace(/\\[nt]|\/[nt]|\s+/g, ' ')
        .trim()
      if (text !== '') return Array.from(text).slice(0, 8).join('').trim()
      return ''
    }

    /**
     * 运行时把文字里的变量换成读到的内容：
     *   内置变量（`{{选中}}` 这类）→ 原文（读不到 = 空串，和旧行为一致）；
     *   引用变量（`{{引用选中}}` 这类）→ 原文写成引用块（逐行 `> `）；**读不到就整次不执行**，
     *   和原来的引用路径一致（「没有可用的内容」比发一条空的 `>` 好）。
     * 主变量已经在 `{{value}}` 那一步处理过，这里管第二个及以后的、引用变量、或工具直接写进静态文字的。
     * @returns {{ok: true, text: string} | {ok: false, why: 'no-source' | 'no-session'}}
     */
    function resolveBuiltinVars(ctx, text) {
      const raw = String(text ?? '')
      const names = [...raw.matchAll(PLACEHOLDER_TOKEN)].map((match) => match[1])
      const hasQuote = names.some((name) => QUOTE_SOURCE_OF.has(name))
      if (builtinSourcesOf(raw).length === 0 && !hasQuote) return { ok: true, text: raw }
      const cache = new Map()
      const readOf = (source) => {
        if (!cache.has(source)) {
          const read = readSourceText(ctx, { source })
          cache.set(source, read.ok ? { ok: true, raw: read.raw } : { ok: false, why: read.why })
        }
        return cache.get(source)
      }
      let missing = null
      const replaced = raw.replace(PLACEHOLDER_TOKEN, (whole, name) => {
        const quoteSource = QUOTE_SOURCE_OF.get(name)
        if (quoteSource !== undefined) {
          const read = readOf(quoteSource)
          if (read.ok !== true) {
            if (missing === null) missing = read.why
            return whole
          }
          return formatQuoted(read.raw)
        }
        const source = BUILTIN_SOURCE_OF.get(name)
        if (source === undefined) return whole
        const read = readOf(source)
        return read.ok === true ? read.raw : ''
      })
      if (missing !== null) return { ok: false, why: missing === 'no-source' ? 'no-source' : 'no-session' }
      return { ok: true, text: replaced }
    }

    /**
     * 文字里要你填的占位符（内置变量、引用变量与 `{{value}}` 除外），按首次出现顺序去重。
     * `{{名字|A|B}}` 的候选只算在 `options` 里，名字仍是 `名字`；同名占位符只取第一次出现的候选。
     * @returns {Array<{name: string, options: string[]}>}
     */
    function placeholderSpecsOf(text) {
      const specs = new Map()
      for (const match of String(text ?? '').matchAll(PLACEHOLDER_TOKEN)) {
        const name = match[1]
        if (name === RESERVED_PLACEHOLDER || BUILTIN_SOURCE_OF.has(name) || QUOTE_SOURCE_OF.has(name)) continue
        if (!specs.has(name)) specs.set(name, { name, options: [] })
        const spec = specs.get(name)
        if (spec.options.length > 0 || typeof match[2] !== 'string') continue
        const options = match[2].split('|').map((item) => item.trim()).filter((item) => item !== '')
        if (options.length > 0) spec.options = options
      }
      return [...specs.values()]
    }

    /** 只要名字（悬浮提示的变量数、编辑器校验、旧的调用点都还用它）。 */
    function placeholderNamesOf(text) {
      return placeholderSpecsOf(text).map((spec) => spec.name)
    }

    /** 用填好的值替换占位符：没给值的（或空串）= 空字符串；`{{value}}` / 内置变量 / 引用变量原样留着。 */
    function fillPlaceholders(text, values) {
      return String(text ?? '').replace(PLACEHOLDER_TOKEN, (whole, name) => {
        if (name === RESERVED_PLACEHOLDER || BUILTIN_SOURCE_OF.has(name) || QUOTE_SOURCE_OF.has(name)) return whole
        const value = values?.[name]
        return typeof value === 'string' ? value : ''
      })
    }

    /** 套模板：`{{value}}` 处插入读到的文字；模板留空 = 原样；模板里没有占位符 = 固定文字。 */
    function applyTemplate(templateText, raw) {
      const template = decodeActionText(templateText)
      return template.includes(TEMPLATE_TOKEN)
        ? template.split(TEMPLATE_TOKEN).join(raw)
        : (template.trim() === '' ? raw : template)
    }

    /**
     * 按来源读一次**原文**（`{{value}}` 的替换值），不套模板。`static` 也走这里，原文就是解码后的 `text`。
     * 「套模板」与「引用变量只取原文」两条路共用这一处取数逻辑。
     * @returns {{ok: true, raw: string} | {ok: false, why: 'no-source' | 'no-session'}}
     */
    function readSourceText(ctx, item) {
      const source = sourceOfButton(item)
      if (source === 'static') return { ok: true, raw: decodeActionText(item.text) }
      const sessionId = currentSessionId(ctx)
      let raw = ''
      if (source === 'time') {
        raw = nowText()
      } else if (source === 'last-user') {
        if (sessionId === undefined) return { ok: false, why: 'no-session' }
        raw = lastUserMessage(ctx, sessionId)
      } else if (source === 'last-assistant') {
        if (sessionId === undefined) return { ok: false, why: 'no-session' }
        raw = lastAssistantMessage(ctx, sessionId)
      } else if (source === 'session-title') {
        if (sessionId === undefined) return { ok: false, why: 'no-session' }
        raw = sessionTitleOf(ctx, sessionId)
      } else if (source === 'model') {
        if (sessionId === undefined) return { ok: false, why: 'no-session' }
        raw = modelNameOf(ctx, sessionId)
      } else {
        if (sessionId === undefined) return { ok: false, why: 'no-session' }
        const input = inputOf(ctx, sessionId)
        if (input === undefined) return { ok: false, why: 'no-session' }
        if (source === 'draft') {
          raw = currentDraftOf(input)
        } else {
          raw = selectionText(input)
          // 输入框里没有选区：用页面选区（历史对话里选中的文字）。
          if (raw.trim() === '') {
            raw = pageSelectionSnapshot.trim() !== '' ? pageSelectionSnapshot : pageSelectionText()
            pageSelectionSnapshot = ''
          }
        }
      }
      if (raw.trim() === '') return { ok: false, why: 'no-source' }
      return { ok: true, raw }
    }

    /**
     * 一条动作真正要用的文字（档 2 来源选择器）：
     *   - `static`：配置里的 `text`（解码转义）；
     *   - 其余来源：先读运行时数据，再套 `text` 模板（`{{value}}` = 读到的文字；空模板 = 原样；
     *     模板里没有占位符 = 固定文字）。
     * @returns {{ok: true, text: string} | {ok: false, why: 'no-source' | 'no-session'}}
     */
    function resolveActionText(ctx, item) {
      if (sourceOfButton(item) === 'static') return { ok: true, text: decodeActionText(item.text) }
      const read = readSourceText(ctx, item)
      if (!read.ok) return read
      return { ok: true, text: applyTemplate(item.text, read.raw) }
    }

    /** 当前会话是否在跑；未知返回 undefined（提示只说“已提交”）。 */
    function runningOf(ctx, sessionId) {
      try {
        const sessions = sessionsOf(ctx)
        const running = sessions?.binding?.(sessionId)?.session?.getSnapshot?.()?.running
        return typeof running === 'boolean' ? running : undefined
      } catch { return undefined }
    }

    /**
     * 把一句话填进当前会话并提交（继续 / 自定义 / 重发共用这一半）。
     * 有草稿时直接返回 `draft-present`，不覆盖、不提交。
     * `running` 只是点击前的快照，供提示说“已发送/将排队/已提交”，不是事后观测。
     * @param {object} ctx cordis 上下文
     * @param {string} text 要发出去的字
     * @returns {{ok: boolean, submitted?: boolean, running?: boolean, why?: string}}
     */
    function sendText(ctx, text) {
      const sessionId = currentSessionId(ctx)
      if (sessionId === undefined) return { ok: false, why: 'no-session' }
      try {
        const input = inputOf(ctx, sessionId)
        if (input === undefined) return { ok: false, why: 'no-scope' }
        // 有草稿时绝不整段覆盖；按钮让位给用户先处理草稿（状态里会说“有草稿，未发送”）。
        if (currentDraftOf(input).trim() !== '') return { ok: false, why: 'draft-present' }
        // 只作提示用：宿主 submit() 不返回落点，忙态是点击前的快照，不是事后观测。
        const running = runningOf(ctx, sessionId)
        input.setDraft(text)
        // `submit()` 在有些版本上没有：那就只填草稿，用户按回车 —— 比"点了没反应"好。
        if (typeof input.submit === 'function') {
          input.submit()
          return { ok: true, submitted: true, running }
        }
        return { ok: true, submitted: false, running }
      } catch (e) {
        try { console.warn(`[${NAMESPACE}] 发送「${text}」失败：`, e) } catch { /* 控制台不可用就算了 */ }
        return { ok: false, why: 'threw' }
      }
    }

    /** 把发送结果折成提示状态；忙态未知时只说“已提交”，不猜去向。 */
    function sendStateOf(result) {
      if (result?.running === true) return 'queued'
      if (result?.running === false) return 'sent'
      return 'submitted'
    }

    /**
     * 「当前草稿」来源 + 直接发送：草稿本身就是内容，所以**不**走 `sendText`
     * （`sendText` 会因为有草稿而拒绝，那正是草稿保护；这里草稿就是要发的东西）。
     * 空草稿 = 没有可发的内容。
     */
    function sendDraftText(ctx, wrapped) {
      const sessionId = currentSessionId(ctx)
      if (sessionId === undefined) return { ok: false, why: 'no-session' }
      try {
        const input = inputOf(ctx, sessionId)
        if (input === undefined) return { ok: false, why: 'no-scope' }
        const draft = currentDraftOf(input)
        if (draft.trim() === '') return { ok: false, why: 'empty' }
        const running = runningOf(ctx, sessionId)
        // 模板包过草稿（`翻译：{{草稿}}`）：先换成包好的文字再提交；没包 = 原样提交（保住 chip）。
        if (typeof wrapped === 'string' && wrapped !== draft) input.setDraft(wrapped)
        if (typeof input.submit === 'function') {
          input.submit()
          return { ok: true, submitted: true, running }
        }
        return { ok: false, why: 'threw' }
      } catch (e) {
        try { console.warn(`[${NAMESPACE}] 发送草稿失败：`, e) } catch { /* 控制台不可用就算了 */ }
        return { ok: false, why: 'threw' }
      }
    }

    /**
     * 内容框里的转义写法（执行时才解码，编辑框里保持可读的 `\n`）：
     *   \n（或 /n）→ 真换行；\t（或 /t）→ 制表；\\ → 一个反斜杠。
     * 其它反斜杠组合原样保留。
     */
    function decodeActionText(text) {
      return String(typeof text === 'string' ? text : '')
        .replace(/\\(n|t|\\)/g, (_, ch) => {
          if (ch === 'n') return '\n'
          if (ch === 't') return '\t'
          return '\\'
        })
        .replace(/\/(n|t)/g, (_, ch) => (ch === 'n' ? '\n' : '\t'))
    }

    /**
     * 在 clipboard 坐标 `[start, end)` 上拼一段文字，并同步搬移结构节点，返回宿主 `setDraft`
     * 认的**结构化草稿**。纯字符串会让宿主重建整个文档、把 chip 摊平成普通文本（`/命令` 的
     * 认领也会一起放掉），所以只要草稿里有结构节点就走这条。
     *
     * 与被替换区间相交的节点丢掉（宿主只能整体替换节点、不拆）；后面的节点按
     * `text.length - 被替换长度` 平移。老宿主没有 occurrences/quotes 数据 → 退回纯字符串，
     * 行为与 1.3.3 一致。
     * @param {object} input 输入门面
     * @param {{start: number, end: number}} range clipboard 坐标的选区
     * @param {string} text 要插入的文字
     * @returns {string | {text: string, references: object[], quotes?: object[], command?: {token: string}}}
     */
    function draftAfterSplice(input, range, text) {
      const draft = currentDraftOf(input)
      const next = `${draft.slice(0, range.start)}${text}${draft.slice(range.end)}`
      const snapshot = input?.snapshot
      const draftSnapshot = input?.draftSnapshot
      const references = Array.isArray(draftSnapshot?.references)
        ? draftSnapshot.references
        : (Array.isArray(snapshot?.occurrences) ? snapshot.occurrences : null)
      const quotes = Array.isArray(draftSnapshot?.quotes) ? draftSnapshot.quotes : null
      if (references === null && quotes === null) return next
      const delta = text.length - (range.end - range.start)
      /** 拼后仍有效的节点：区间前原样、区间后平移、与区间相交丢掉。 */
      const moved = (span) => {
        if (!Number.isInteger(span?.offset) || !Number.isInteger(span?.length) || span.length < 1) return null
        if (span.offset >= range.end) return { ...span, offset: span.offset + delta }
        return span.offset + span.length <= range.start ? { ...span } : null
      }
      const movedReferences = (references ?? []).map(moved).filter((span) => span !== null)
      const movedQuotes = (quotes ?? []).map(moved).filter((span) => span !== null)
      // 命令 chip：token 在草稿最前面，整段 token 没被碰才保留（宿主会把 token 还原成 chip）。
      const token = snapshot?.phase === 'claimed' && typeof snapshot?.claim?.token === 'string'
        ? snapshot.claim.token
        : ''
      const spelling = token.trimEnd()
      const keepsCommand = spelling !== '' && draft.startsWith(spelling) && range.start >= spelling.length
      // 一个节点都不剩（纯文本草稿 / 结构节点全被替换）：写纯字符串，不依赖宿主的结构化支持。
      if (movedReferences.length === 0 && movedQuotes.length === 0 && !keepsCommand) return next
      const result = { text: next, references: movedReferences }
      if (movedQuotes.length > 0) result.quotes = movedQuotes
      if (keepsCommand) result.command = { token }
      return result
    }

    /**
     * 在给定的光标 / 选区 span 上插入文字（`insertAtCaret` 与「选区来源」共用）。
     *
     * 多行文本走 `setDraft`：宿主会把 \n 拆成段落，插入后能真正换行；
     * `insertText` 只往 TextNode 里塞原始 \n，排版不一定生效。
     * `caret` 是 detect 坐标，内部先折成 clipboard 再拼；草稿里有结构节点时 `setDraft` 收
     * **结构化草稿**（见 `draftAfterSplice`），避免把 chip 摊平。
     * @param {object} input 输入门面
     * @param {string} text 要插入的文字
     * @param {{start: number, end: number}} caret 目标 span（detect 坐标）
     * @param {number} draftRev 输入框内容版本号（`insertText` 的 CAS）
     * @returns {{ok: true, fallback?: boolean} | {ok: false, why: string}}
     */
    function insertTextAtSpan(input, text, caret, draftRev) {
      const draft = currentDraftOf(input)
      if (text.includes('\n') && typeof input.setDraft === 'function') {
        const range = clipboardRangeOf(input, caret)
        const plan = draftAfterSplice(input, range, text)
        const revBefore = input.snapshot?.draftRev
        try {
          input.setDraft(plan)
        } catch (e) {
          // 结构化草稿被老宿主拒收：退回摊平写入（chip 会变纯文本，但位置和文字是对的）。
          if (typeof plan === 'string') throw e
          // 宿主可能已经应用了这次写入、只是在监听器里抛了：版本变了就别重复写。
          if (revBefore === undefined || input.snapshot?.draftRev === revBefore) input.setDraft(plan.text)
        }
        if (typeof input.focus === 'function') {
          try { input.focus() } catch { /* 焦点还原失败不影响已插入的文字 */ }
        }
        const atEnd = range.end >= draft.length
        return atEnd ? { ok: true } : { ok: true, fallback: true }
      }
      const applied = input.insertText(text, { start: caret.start, end: caret.end, draftRev })
      if (applied === true) {
        // 焦点交回输入框：光标由宿主恢复在插入的文字之后，接着打字就行。
        // 给不回焦点不算插入失败（文字已经进去了）。
        if (typeof input.focus === 'function') {
          try { input.focus() } catch { /* 焦点还原失败不影响已插入的文字 */ }
        }
        return { ok: true }
      }
      return { ok: false, why: 'rejected' }
    }

    /**
     * 把一段文字插入当前会话输入框的**光标处**，不提交。
     *
     * 用宿主公开的输入门面（`conversation.input.for(scope)`，与 `setDraft` 同一个对象）：
     *   - `caretSpan()`：当前选区（detect 坐标 `{ start, end }`；没有选区就是文档末尾）；
     *   - `snapshot.draftRev`：输入框内容版本号，`insertText` 拿它做 CAS；
     *   - `insertText(text, span)`：宿主自己的插入实现（`/` 斜杠菜单插入走同一条路径）。
     * 这样不用碰 DOM、不需要输入框有焦点也能知道光标在哪，撤销栈也留在宿主手里。
     *
     * 宿主太旧、没有这套 API 时退回「追加到草稿末尾」，并返回 `fallback: true`
     * （状态里会说「已填入末尾」，不假装插在光标处）。
     * @param {object} ctx cordis 上下文
     * @param {string} text 要填入的文字
     * @returns {{ok: true, fallback?: boolean} | {ok: false, why: string}}
     */
    function insertAtCaret(ctx, text) {
      const sessionId = currentSessionId(ctx)
      if (sessionId === undefined) return { ok: false, why: 'no-session' }
      try {
        const input = inputOf(ctx, sessionId)
        if (input === undefined) return { ok: false, why: 'no-scope' }
        const phase = input.snapshot?.phase
        if (phase === 'adjudicating' || phase === 'submitting') return { ok: false, why: 'busy' }
        const caret = typeof input.caretSpan === 'function' ? input.caretSpan() : null
        const draftRev = input.snapshot?.draftRev
        if (
          caret !== null && typeof caret === 'object'
          && Number.isInteger(caret.start) && Number.isInteger(caret.end)
          && Number.isInteger(draftRev) && typeof input.insertText === 'function'
        ) {
          return insertTextAtSpan(input, text, caret, draftRev)
        }
        // 旧宿主：没有光标级插入 API —— 追加到草稿末尾（状态里会说明是末尾）。
        const draft = currentDraftOf(input)
        input.setDraft(draft === '' ? text : `${draft}\n${text}`)
        return { ok: true, fallback: true }
      } catch (e) {
        try { console.warn(`[${NAMESPACE}] 填入「${text}」失败：`, e) } catch { /* 控制台不可用就算了 */ }
        return { ok: false, why: 'threw' }
      }
    }

    /**
     * 「直接发送 / 填入」两种结果的统一提示后缀。
     * 发送的结果按前缀取各自文案（重新发送说“已重发”）；填入的结果大家共用。
     */
    function statusSuffix(t, prefix, state) {
      switch (state) {
        case 'queued': return t(`${prefix}.queued`)
        case 'sent': return t(`${prefix}.sent`)
        case 'submitted': return t(`${prefix}.submitted`)
        case 'draft': return t(`${prefix}.draft`)
        case 'drafted': return t(`${prefix}.drafted`)
        case 'none': return t(`${prefix}.none`)
        case 'nosession': return t(`${prefix}.nosession`)
        case 'inserted': return t('insert.inserted')
        case 'insertedEnd': return t('insert.insertedEnd')
        case 'failed': return t('insert.failed')
        default: return ''
      }
    }

    /** 填入结果 → 状态词；失败按原因归成「没会话 / 没填进去」。 */
    function insertStateOf(result) {
      if (result?.ok !== true) return result?.why === 'no-session' ? 'nosession' : 'failed'
      return result?.fallback === true ? 'insertedEnd' : 'inserted'
    }

    /** 设置浮层拖过之后的位置（localStorage）：`{ left, top }`；没拖过就是 null（仍用右下角默认位）。 */
    const EDITOR_POS_KEY = 'dsh-button:editor-pos'
    /** 拖动时四周至少留这么多像素，保证标题栏始终抓得到。 */
    const EDITOR_MARGIN = 8

    function readEditorPos() {
      try {
        const raw = globalThis.localStorage?.getItem(EDITOR_POS_KEY)
        if (typeof raw !== 'string' || raw === '') return null
        const value = JSON.parse(raw)
        if (value === null || typeof value !== 'object') return null
        const left = Number(value.left)
        const top = Number(value.top)
        if (!Number.isFinite(left) || !Number.isFinite(top)) return null
        return { left, top }
      } catch { return null }
    }

    function writeEditorPos(pos) {
      try {
        if (pos === null) {
          globalThis.localStorage?.removeItem?.(EDITOR_POS_KEY)
          return
        }
        globalThis.localStorage?.setItem(EDITOR_POS_KEY, JSON.stringify({ left: Math.round(pos.left), top: Math.round(pos.top) }))
      } catch { /* 存不下就不存 */ }
    }

    /** 视口尺寸；取不到（离线单测）按 1024×768 估。 */
    function viewportSize() {
      const width = Number(globalThis.window?.innerWidth)
      const height = Number(globalThis.window?.innerHeight)
      return {
        width: Number.isFinite(width) && width > 0 ? width : 1024,
        height: Number.isFinite(height) && height > 0 ? height : 768,
      }
    }

    /** 把位置夹回视口：面板整块尽量可见，至少露出标题栏。 */
    function clampEditorPos(pos, size, viewport) {
      const maxLeft = Math.max(EDITOR_MARGIN, viewport.width - Math.min(size.width, viewport.width) - EDITOR_MARGIN)
      const maxTop = Math.max(EDITOR_MARGIN, viewport.height - Math.min(size.height, viewport.height) - EDITOR_MARGIN)
      return {
        left: Math.min(Math.max(pos.left, EDITOR_MARGIN), maxLeft),
        top: Math.min(Math.max(pos.top, EDITOR_MARGIN), maxTop),
      }
    }

    /** 当前拖动（模块级：同一时刻只有一个设置浮层，不需要 ref 也能跨渲染保持）。 */
    let editorDrag = null
    /** 正在拖的编辑器行下标（拖动排序用；null = 没在拖）。 */
    let editorDragRow = null
    /**
     * 行对象的稳定身份 → React key。
     * **必须稳定**：用下标当 key 时，松手重排会让 React 把行 DOM 节点销毁重建，
     * 而重建发生在原生 `dragend` 之前 —— 拖拽源节点消失 = `dragend` 可能不触发，
     * Chrome 的拖影会留在屏幕上（用户实测的「残影」），opacity 也没人复位。
     */
    const rowKeys = new WeakMap()
    let rowKeySeq = 0
    function rowKeyOf(row) {
      if (row === null || typeof row !== 'object') return 'row-invalid'
      if (!rowKeys.has(row)) {
        rowKeySeq += 1
        rowKeys.set(row, `row-${rowKeySeq}`)
      }
      return rowKeys.get(row)
    }
    /**
     * 复制出一条新行时**沿用旧行的 key**。
     * 编辑器每次编辑（`updateRow`）都会造新对象，换 key 会让 React 重建这一行的 DOM ——
     * 输入框会掉焦点，拖拽中的行被重建还会丢掉原生 `dragend`（拖影残留）。
     */
    function adoptRowKey(nextRow, sourceRow) {
      if (nextRow !== null && typeof nextRow === 'object' && sourceRow !== null && typeof sourceRow === 'object') {
        rowKeys.set(nextRow, rowKeyOf(sourceRow))
      }
      return nextRow
    }

    /** 浮层外观（自定义按钮编辑器用）：CSS 系统色，跟着宿主主题变。传了位置就用 left/top，否则仍是右下角。 */
    function editorStyle(pos) {
      if (pos !== null && pos !== undefined) {
        return { ...editorStyleBase(), left: `${Math.round(pos.left)}px`, top: `${Math.round(pos.top)}px`, right: 'auto', bottom: 'auto' }
      }
      return editorStyleBase()
    }

    function editorStyleBase() {
      return {
        position: 'fixed',
        right: '18px',
        bottom: '92px',
        width: 'min(640px, calc(100vw - 36px))',
        maxHeight: 'min(78vh, 720px)',
        display: 'flex',
        flexDirection: 'column',
        // 可见：标题栏上方的浮窗提示要"浮在面板上方"，不能被面板裁掉；正文自己管滚动。
        overflow: 'visible',
        boxSizing: 'border-box',
        borderRadius: '12px',
        padding: 0,
        background: 'Canvas',
        color: 'CanvasText',
        border: '1px solid color-mix(in srgb, CanvasText 22%, transparent)',
        boxShadow: '0 16px 48px rgba(0,0,0,.35)',
        // 根层叠上下文里的最大值：portal 到 body 之后用这个数才压得住宿主的浮动控件。
        zIndex: 2147483647,
        fontSize: '12px',
        lineHeight: '1.6',
        wordBreak: 'break-word',
      }
    }

    /**
     * A 风格「像 DSH 自带设置」的样式覆盖（贴宿主：白底、紧凑行、无预览、填充式控件、操作按钮常显但很淡）。
     * 做成**注入样式表**而不是改各处 inline 样式：整体回退只需删掉这一段 + 取消调用，便于来回改风格。
     */
    /**
     * 当前是不是深色主题（2026-11-30：用户报「下拉菜单没有和主题一起变成深色」）。
     * 原生 <select> 的弹出列表由浏览器自己画，不吃我们的 CSS 背景；只能靠 `color-scheme` 告诉它。
     * 依次看：根元素 color-scheme → body 背景亮度 → 系统偏好。探测失败按浅色处理。
     */
    function detectDarkTheme() {
      try {
        if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return false
        const root = document.documentElement
        // 先看宿主挂主题的常见写法：<html class="dark"> / data-theme="dark"
        try {
          const rootClasses = String(root?.className ?? '')
          const rootDataset = String(root?.dataset?.theme ?? root?.getAttribute?.('data-theme') ?? '')
          if (rootClasses.split(/\s+/).includes('dark') || rootDataset === 'dark') return true
          const bodyEl = document.body
          if (bodyEl) {
            const bodyClasses = String(bodyEl.className ?? '')
            const bodyDataset = String(bodyEl.dataset?.theme ?? bodyEl.getAttribute?.('data-theme') ?? '')
            if (bodyClasses.split(/\s+/).includes('dark') || bodyDataset === 'dark') return true
          }
        } catch { /* 没有 class/dataset 就继续看 color-scheme */ }
        const scheme = root ? String(getComputedStyle(root).colorScheme ?? '') : ''
        if (scheme.includes('dark') && !scheme.includes('light')) return true
        if (scheme.includes('light') && !scheme.includes('dark')) return false
        const bodyBg = document.body ? String(getComputedStyle(document.body).backgroundColor ?? '') : ''
        const match = /rgba?\(([^)]+)\)/.exec(bodyBg)
        if (match) {
          const parts = match[1].split(',').map((value) => Number.parseFloat(value))
          if (parts.length >= 3 && parts.slice(0, 3).every((value) => Number.isFinite(value))) {
            const [r, g, b] = parts
            return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 128
          }
        }
        if (typeof matchMedia === 'function') return matchMedia('(prefers-color-scheme: dark)').matches
      } catch { /* 探测失败按浅色 */ }
      return false
    }

    let panelSkinStyle = false
    function injectPanelSkin() {
      if (panelSkinStyle) return
      if (typeof document === 'undefined' || document.head === undefined || document.head === null) return
      if (typeof document.createElement !== 'function') return
      const style = attachStyle('panel-skin', [
        '.dsh-custom-editor-panel{width:min(660px,calc(100vw - 36px))!important;border:1px solid color-mix(in srgb,CanvasText 8%,transparent)!important;box-shadow:0 10px 30px rgba(0,0,0,.12)!important;font-size:13px!important;line-height:1.5!important}',
        '.dsh-custom-editor-header{height:48px!important;padding:0 16px!important;border-bottom:1px solid color-mix(in srgb,CanvasText 6%,transparent)!important}',
        '.dsh-custom-editor-header + div{padding:8px 16px!important;overflow-x:hidden!important}',
        '.dsh-section-left,.dsh-section-right{margin-top:16px!important}',
        '.dsh-section-head{padding:0 0 6px!important;border-bottom:1px solid color-mix(in srgb,CanvasText 6%,transparent)!important;align-items:baseline!important}',
        '.dsh-section-title{font-size:12px!important;letter-spacing:.02em!important;opacity:.9!important}',
        // 空态引导（2026-11-30）：一条按钮都没有时，示例在这里显眼地摆出来
        '.dsh-empty-presets{background:color-mix(in srgb,CanvasText 3%,transparent)!important;border:1px dashed color-mix(in srgb,CanvasText 14%,transparent)!important;border-radius:10px!important;padding:12px 14px!important;margin-top:14px!important}',
        '.dsh-empty-title{font-size:12px!important;font-weight:600!important;opacity:.85!important}',
        '.dsh-empty-preset:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 10%,transparent)!important}',
        '.dsh-add-row{margin-top:2px!important}',
        '.dsh-preset-select{cursor:pointer!important}',
        '.dsh-section-hint{font-size:12px!important;opacity:.7!important}',
        // 行 = 独立小卡片（浅底 + 圆角 + 行间 6px）；设置收进抽屉，展开时换到下一行（整行宽）
        '.dsh-custom-row{display:flex!important;flex-direction:row!important;flex-wrap:wrap!important;align-items:center!important;gap:6px!important;background:color-mix(in srgb,CanvasText 3%,transparent)!important;border:1px solid color-mix(in srgb,CanvasText 7%,transparent)!important;border-radius:8px!important;padding:8px 10px!important;margin-top:6px!important}',
        '.dsh-custom-row:hover{background:color-mix(in srgb,CanvasText 4.5%,transparent)!important}',
        // 变量菜单（点 `{}` 才出现）：占满整行宽度、换到主行下面，和标签左缘对齐
        '.dsh-var-menu{flex:0 0 100%!important;width:100%!important}',
        // 主行占用剩余宽度（文字框可伸缩），保证后半段三个控件不被挤出视野
        '.dsh-row-main{flex:1 1 auto!important;min-width:180px!important}',
        '.dsh-row-main select{font-size:11px!important}',
        // 顶部「显示」设置组：三控件装进一张浅底卡片，和下方动作列表分开
        '.dsh-editor-settings{background:color-mix(in srgb,CanvasText 3%,transparent)!important;border:1px solid color-mix(in srgb,CanvasText 6%,transparent)!important;border-radius:8px!important;padding:10px 12px!important}',
        // 所有输入/下拉统一 28px 高度，行内控件才对得齐
        '.dsh-custom-editor-panel input:not([type="checkbox"]),.dsh-custom-editor-panel select{height:28px!important}',
        // 输入框：常态用 1px inset 描边（看得出「这里能改」），hover / focus 逐级加深（2026-11-30 UI 评审 P2）
        '.dsh-custom-label-input,.dsh-custom-text-input{background:transparent!important;border:0!important;border-radius:6px!important;box-shadow:inset 0 0 0 1px color-mix(in srgb,CanvasText 12%,transparent)!important}',
        '.dsh-custom-label-input:hover,.dsh-custom-text-input:hover{box-shadow:inset 0 0 0 1px color-mix(in srgb,CanvasText 22%,transparent)!important}',
        '.dsh-custom-label-input:focus,.dsh-custom-text-input:focus{box-shadow:inset 0 0 0 1px color-mix(in srgb,CanvasText 30%,transparent)!important}',
        // 标签框按内容自适应（Chromium 支持 field-sizing；不支持的退回 96px）
        '.dsh-custom-label-input{field-sizing:content!important;width:auto!important;min-width:96px!important;max-width:34%!important}',
        '.dsh-custom-editor-panel select{background:color-mix(in srgb,CanvasText 6%,transparent)!important;border:0!important;border-radius:6px!important}',
        // 原生下拉的弹出列表由浏览器单独绘制：用 data-dsh-theme + color-scheme 让它跟着主题变色（2026-11-30 用户报）
        '.dsh-custom-editor-panel[data-dsh-theme="dark"] select,.dsh-action-panel[data-dsh-theme="dark"] select{color-scheme:dark!important}',
        '.dsh-custom-editor-panel select option,.dsh-action-panel select option{background:Canvas!important;color:CanvasText!important}',
        '.dsh-custom-remove{opacity:.4!important}',
        // 「＋ 新按钮」＝左对齐文字按钮（不是整宽虚线框）；hover 才出浅底，和 ⋮ 图标按钮同一套交互语言
        '.dsh-custom-add-left,.dsh-custom-add-right{display:inline-block!important;width:auto!important;height:30px!important;background:transparent!important;border:0!important;border-radius:6px!important;color:var(--dsw-alias-state-business-primary,#4d6bfe)!important;text-align:left!important;padding:0 8px!important;font-size:13px!important;font-weight:500!important;margin-top:4px!important;transition:background 120ms ease!important}',
        '.dsh-custom-add-left:hover,.dsh-custom-add-right:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 8%,transparent)!important}',
        '.dsh-custom-add-left:focus-visible,.dsh-custom-add-right:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4d6bfe)!important;outline-offset:1px!important}',
        '.dsh-custom-editor-panel > div:last-child{background:color-mix(in srgb,CanvasText 2%,transparent)!important;border-top:1px solid color-mix(in srgb,CanvasText 6%,transparent)!important}',
        '.dsh-custom-cancel,.dsh-custom-save{height:30px!important;font-size:13px!important}',
        // —— 其余 UI 的规范状态（焦点环 / hover / active / 过渡 / ⋯ 面板）——
        '.dsh-custom-editor-panel button:focus-visible,.dsh-action-panel button:focus-visible,.dsh-custom-action:focus-visible,.dsh-more-actions:focus-visible,.dsh-custom-manage:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4d6bfe)!important;outline-offset:2px!important}',
        '.dsh-custom-editor-panel input:focus-visible,.dsh-custom-editor-panel select:focus-visible,.dsh-action-panel input:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4d6bfe)!important;outline-offset:0!important}',
        '.dsh-custom-action,.dsh-more-actions,.dsh-custom-manage,.dsh-panel-action,.dsh-custom-editor-panel button,.dsh-custom-editor-panel input,.dsh-custom-editor-panel select{transition:background 120ms ease,border-color 120ms ease,opacity 120ms ease,transform 120ms ease}',
        '.dsh-style-secondary:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 18%,transparent)!important;border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 50%,transparent)!important}',
        '.dsh-style-primary:hover{filter:brightness(1.07)}',
        '.dsh-style-ghost:hover{background:color-mix(in srgb,CanvasText 7%,transparent)!important}',
        '.dsh-style-danger:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary, #e5484d) 18%,transparent)!important}',
        '.dsh-more-actions:hover,.dsh-custom-manage:hover{background:color-mix(in srgb,CanvasText 7%,transparent)!important}',
        // active：桌面端按 Primer 的克制做法只压一点亮度，不做缩放（缩放是移动端的触感语言）
        '.dsh-custom-action:active,.dsh-more-actions:active,.dsh-custom-manage:active{filter:brightness(.96)}',
        '.dsh-action-panel{border-radius:12px!important;border:1px solid color-mix(in srgb,CanvasText 8%,transparent)!important;box-shadow:0 12px 40px rgba(0,0,0,.18)!important}',
        '.dsh-action-panel-search{background:color-mix(in srgb,CanvasText 6%,transparent)!important;border:0!important;border-radius:6px!important;height:30px!important;font-size:13px!important}',
        '.dsh-panel-action:hover{background:color-mix(in srgb,CanvasText 6%,transparent)!important}',
        // —— 档 6 上拉菜单：不是面板，是一叠和动作条同款式的按钮（外观复用 dsh-style-*，这里只补动效与焦点）——
        '.dsh-menu-stack{animation:dsh-menu-fade 90ms ease-out!important}',
        '@keyframes dsh-menu-fade{from{opacity:.55}to{opacity:1}}',
        '.dsh-menu-stack .dsh-menu-item:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4d6bfe)!important;outline-offset:2px!important}',
        // hover 也保持不透明（通用 .dsh-style-secondary:hover 混的是 transparent，会把背景字透出来）
        '.dsh-menu-stack .dsh-menu-item:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 28%,Canvas)!important}',
        '.dsh-menu-item{max-width:100%!important}',
        '.dsh-custom-save:hover{opacity:.92!important}',
        '.dsh-custom-cancel:hover{background:color-mix(in srgb,CanvasText 5%,transparent)!important}',
        '.dsh-custom-close:hover,.dsh-editor-reset:hover{background:color-mix(in srgb,CanvasText 8%,transparent)!important}',
        '.dsh-custom-remove:hover{color:var(--dsw-alias-state-error-primary, #e5484d)!important;opacity:.9!important}',
        // 行 = 外层（拖动把手在卡片外面）+ 卡片（2026-11-30 用户定）
        '.dsh-row-wrap{display:flex!important;align-items:center!important;gap:2px!important;margin-top:6px!important}',
        '.dsh-row-wrap .dsh-custom-row{margin-top:0!important;flex:1 1 auto!important;min-width:0!important}',
        '.dsh-row-actions{display:flex!important;align-items:center!important;gap:4px!important;flex:0 0 auto!important}',
        // 示例加进来的那一行闪一下，告诉用户落点
        '.dsh-row-wrap-flash .dsh-custom-row{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 14%,transparent)!important;border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4d6bfe) 35%,transparent)!important}',
        '.dsh-custom-label-input{text-align:center!important}',
        '.dsh-custom-row{transition:background 120ms ease!important}',
        '.dsh-custom-row:hover{background:color-mix(in srgb,CanvasText 4.5%,transparent)!important}',
        '.dsh-row-wrap:hover .dsh-custom-drag-handle{opacity:.9!important}',
        '.dsh-custom-drag-handle:hover{opacity:1!important;color:var(--dsw-alias-state-business-primary,#4d6bfe)!important}',
        // —— 行内渐进披露（2026-11-30 用户定：面板太臃肿）——
        // 静态时一行只露「标签 + 文字」；拖动把手、{}、方式、删除在鼠标进这一行 / 键盘聚焦 / 变量菜单打开时才出现。
        // 用 opacity 而不是 display：位置照旧占着，显隐不会让行内容左右跳。
        '.dsh-row-wrap:not(:hover):not(:focus-within) .dsh-custom-drag-handle{opacity:var(--dsh-handle-rest,0)!important;pointer-events:none!important}',
        // 发 / 填 和变量、删除一起只在悬停 / 聚焦时出现（2026-11-30 用户：变量图标都藏了，发填也一起藏）
        '.dsh-row-wrap:not(:hover):not(:focus-within) .dsh-add-var,'
        + '.dsh-row-wrap:not(:hover):not(:focus-within) .dsh-custom-mode,'
        + '.dsh-row-wrap:not(:hover):not(:focus-within) .dsh-custom-remove{opacity:0!important;pointer-events:none!important}',
        // 触屏没有 hover：控件常驻，否则根本点不到
        '@media (hover:none){.dsh-row-wrap .dsh-custom-drag-handle{opacity:.55!important;pointer-events:auto!important}'
        + '.dsh-row-wrap .dsh-add-var,.dsh-row-wrap .dsh-custom-mode,.dsh-row-wrap .dsh-custom-remove{opacity:.55!important;pointer-events:auto!important}}',
      ].join('\n'))
      panelSkinStyle = style !== null
    }

    /**
     * 把浮层送到 `document.body`（React portal）。
     * 没有 react-dom、或不在浏览器里（离线单测）时原样返回，功能不受影响。
     */
    function editorLayer(node) {
      if (node === null || node === undefined) return null
      if (
        typeof ReactDOM?.createPortal === 'function'
        && typeof document !== 'undefined' && document.body !== undefined && document.body !== null
      ) {
        return ReactDOM.createPortal(node, document.body)
      }
      return node
    }

    /** 组件炸了就安静地不渲染，别把整条输入框带崩。 */
    class Boundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }
      static getDerivedStateFromError() {
        return { failed: true }
      }
      componentDidCatch(error) {
        try { console.warn(`[${NAMESPACE}] 组件出错：`, error) } catch { /* 控制台不可用就算了 */ }
      }
      render() {
        return this.state.failed ? null : this.props.children
      }
    }

    /** 两个按钮共用的外观（与宿主输入区的控件同高、透明底）。 */
    function actionStyle(canUse) {
      return {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '6px',
        height: '26px',
        padding: '0 8px',
        marginRight: '6px',
        borderRadius: '6px',
        border: '1px solid var(--dsh-border, rgba(127,127,127,.35))',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        // 控件感：500 比 400 在 12–13px 下更像按钮（Primer / Fluent 的按钮都用 medium）
        fontWeight: 500,
        fontSize: '12px',
        lineHeight: '1',
        cursor: canUse ? 'pointer' : 'not-allowed',
        opacity: canUse ? 1 : 0.5,
        whiteSpace: 'nowrap',
      }
    }

    /** 动作条按钮：高度/内边距/字号/圆角/间距跟随「按钮大小」设置，面板控件保持标准。 */
    function barActionStyle(canUse) {
      return {
        ...actionStyle(canUse),
        height: 'var(--dsh-btn-h, 28px)',
        padding: '0 var(--dsh-btn-px, 10px)',
        fontSize: 'var(--dsh-btn-fs, 12px)',
        borderRadius: 'var(--dsh-btn-radius, 6px)',
        marginRight: 'var(--dsh-btn-gap, 6px)',
      }
    }

    /**
     * 语义外观 → 按钮样式。四种都只取宿主主题变量，深浅色和示例皮肤下自动跟着变：
     *   secondary（默认）浅色实底 —— 1.3 的发送按钮
     *   primary         主色实底白字
     *   ghost           透明 + 中性描边（略淡的字）—— 填入按钮的默认外观
     *   danger          红色系（「别点错」的动作）
     */
    function appearanceStyle(style, canUse) {
      // position:relative 是给「已填入 / 已发送」的悬浮标签定位用的（绝对定位，不改变按钮宽度）
      const base = { ...barActionStyle(canUse), borderStyle: 'solid', position: 'relative' }
      if (style === 'primary') {
        return { ...base, background: 'var(--dsw-alias-state-business-primary, #4d6bfe)', color: '#fff', borderColor: 'transparent' }
      }
      // 描边（原「虚线」）：中性细边 + 略淡的字，透明底。虚线边框在大厂规范里多用于「占位/未完成」，
      // 放在动作按钮上容易被读成"这按钮没做完"；靠「有底 vs 无底」区分发送/填入已经够。
      if (style === 'ghost') {
        return {
          ...base,
          borderStyle: 'solid',
          borderColor: 'color-mix(in srgb, CanvasText 20%, transparent)',
          background: 'transparent',
          color: 'color-mix(in srgb, CanvasText 74%, transparent)',
        }
      }
      if (style === 'danger') {
        return {
          ...base,
          background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5484d) 12%, transparent)',
          borderColor: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5484d) 55%, transparent)',
          color: 'var(--dsw-alias-state-error-primary, #e5484d)',
        }
      }
      // 浅底：底色是主色 10%，边框也用主色（30%），不用全局 border 色 ——
      // 浅色主题下那圈深边看起来像黑框；10% 比 12% 更接近「淡底 chip」的克制感。
      return {
        ...base,
        background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 10%, transparent)',
        borderColor: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 30%, transparent)',
      }
    }

    return {
      name: NAMESPACE,
      // 只注入 slots（注册按钮必需）；locale 是可选的，代码里有中文回落 ——
      // 放进 inject 会让缺 locale 的 profile 整个插件 pending，三个按钮都消失。
      // sessions / conversation 在点击时按需取，同样不放进 inject。
      inject: ['slots'],
      apply(ctx) {
        // 两套文案：拿不到 locale 服务时回落中文（不影响功能）。
        let t = (key) => zh[key] ?? key
        try {
          if (typeof ctx.locale?.register === 'function') {
            ctx.effect(() => ctx.locale.register(NAMESPACE, { zh, en }), `${NAMESPACE}: dictionaries`)
          }
          if (typeof ctx.locale?.bind === 'function') t = ctx.locale.bind(NAMESPACE)
        } catch { /* 回落中文 */ }
        /** 内置变量用哪套名字插进文字（`{{选中}}` / `{{selection}}`）；两套运行时都认。 */
        const varLang = t('custom.varLang') === 'en' ? 'en' : 'zh'
        // A 风格：注入一次样式表（浏览器里才执行；离线单测没有 document 时静默跳过）。
        injectPanelSkin()
        // 注入的全局样式属于本插件：卸载时整批移除，别把皮肤/尺寸样式留在宿主里。
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => () => {
            removeInjectedStyles()
            modelCompactStyle = false
            actionSizeStyle = false
            panelSkinStyle = false
          }, `${NAMESPACE}: injected styles`)
        }

        /**
         * 条上自定义动作的悬浮提示：只给文字预览（长文字截断），不再加「直接发送 / 填入输入框」前缀。
         * 点法看按钮有没有底色（填入=无底描边）和编辑器里的方式下拉，悬停只回答“会发什么字”。
         * 以后加第三类动作（脚本）时，如果要区分提示，在这里按 mode 加一行短后缀即可。
         */
        function customActionTitle(text) {
          return previewText(text)
        }

        /**
         * 输入框上方的动作行：左边放「插入文字」类，右边放「直接发送」类，
         * 末尾「＋」打开编辑器。整行是一个插槽格，所以配几条都不占额外 order。
         * 配置读写走宿主路由；读失败时仍然只显示「＋」（入口不能丢）。
         */
        function makeActionPanel(ctx, kind, layout, setLayout, onSaved) {
          function ActionPanel() {
            const [darkTheme, setDarkTheme] = React.useState(detectDarkTheme)
            const initialButtons = () => (customCache?.buttons ?? normalizeConfig({ buttons: [] }).buttons)
            const [buttons, setButtons] = React.useState(initialButtons)
            const [open, setOpen] = React.useState(false)
            const [rows, setRows] = React.useState(() => initialButtons().map((b) => editorRowOf(b, varLang)))
            /** 按工作区配置（issue #3）：呈现偏好 + 编辑器当前选中的工作区 + 行内「适用工作区」展开状态。 */
            const [workspacePrefs, setWorkspacePrefs] = React.useState(() => (customCache?.workspaces ?? {}))
            const [editorWs, setEditorWs] = React.useState('')
            const [wsMenuRow, setWsMenuRow] = React.useState(null)
            const [initialPrefsSig, setInitialPrefsSig] = React.useState('')
            const [error, setError] = React.useState('')
            const [statuses, setStatuses] = React.useState({})
            /** 「⋯ 全部动作」面板：打开状态 + 搜索词（按标签/文字过滤）。 */
            const [panelOpen, setPanelOpen] = React.useState(false)
            // 档 6：菜单按钮展开的是哪一条（null = 没展开），以及被点的那颗按钮的位置（上拉菜单靠它定位）。
            const [menuOpen, setMenuOpen] = React.useState(null)
            const [menuAnchor, setMenuAnchor] = React.useState(null)
            const [panelQuery, setPanelQuery] = React.useState('')
            /**
             * 主题校准（2026-11-30）：原生 <select> 的弹出列表由浏览器画，必须显式给它 color-scheme。
             * 启发式（class / data-theme / color-scheme / 系统偏好）都可能对不上宿主主题，
             * 所以面板一打开就量一次它**自己的**背景色（Canvas = 宿主主题色），按亮度改 data-dsh-theme。
             */
            React.useEffect(() => {
              if (!open && !panelOpen) return
              try {
                const el = document.querySelector?.('[data-dsh-editor-panel], [data-dsh-action-panel]')
                if (!el || typeof getComputedStyle !== 'function') return
                const match = /rgba?\(([^)]+)\)/.exec(String(getComputedStyle(el).backgroundColor ?? ''))
                if (!match) return
                const [r, g, b] = match[1].split(',').map((value) => Number.parseFloat(value))
                if (![r, g, b].every((value) => Number.isFinite(value))) return
                const dark = (0.2126 * r + 0.7152 * g + 0.0722 * b) < 128
                setDarkTheme((prev) => (prev === dark ? prev : dark))
              } catch { /* 量不到就沿用启发式 */ }
            }, [open, panelOpen])
            /** 模板占位符填参面板：`{ id, text, specs, run }`（specs 见 placeholderSpecsOf）；null = 关着。 */
            const [fill, setFill] = React.useState(null)
            const [fillValues, setFillValues] = React.useState({})
            /** 编辑器里「＋ 变量」展开的是哪一行；null = 收起。 */
            const [varMenuRow, setVarMenuRow] = React.useState(null)
            /** 拖动时的目标行下标：让「被挤的行」提前滑动让位，松手前就能看到结果。 */
            const [dropSlot, setDropSlot] = React.useState(null)
            /** 正在拖的行下标：原位虚影（拖动中的那一行淡下去）。用状态而非直接改 DOM。 */
            const [dragFrom, setDragFrom] = React.useState(null)
            /** 页脚「显示选项」折叠（位置 / 大小 / 模型图标）；默认收起。 */
            const [displayOpen, setDisplayOpen] = React.useState(false)
            /** 保存中：按钮置灰 + 文案切换，避免点了没反馈。 */
            const [saving, setSaving] = React.useState(false)
            /** 打开面板时的行签名：用来判断「有没有未保存的修改」（2026-11-30 UI 评审 P1）。 */
            const [initialSig, setInitialSig] = React.useState('')
            /** 有未保存改动时，第一次按 Esc 只提示、不关（再按一次才放弃）。 */
            const [escWarn, setEscWarn] = React.useState(false)
            /** 保存成功后的「已保存」闪现（约 0.9s 再关面板）。 */
            const [savedFlash, setSavedFlash] = React.useState(false)
            /** 从示例加进来时提示落点（「已加到输入框右侧」），空态点击后不掉进视口外没人发现。 */
            const [presetToast, setPresetToast] = React.useState('')
            /** 刚加进来的那一行短暂高亮。 */
            const [flashKey, setFlashKey] = React.useState(null)
            const [modelCompact, setModelCompact] = React.useState(readModelCompact)
            /** 菜单按钮的悬停提示是否显示（默认开，设置里可关）。 */
            const [menuTip, setMenuTip] = React.useState(readMenuTip)
            /** 跨会话菜单是否只显示「生成本轮选项」（默认开，设置里可关）。 */
            const [foreignMenuHint, setForeignMenuHint] = React.useState(readForeignMenuHint)
            const [actionSize, setActionSize] = React.useState(readActionSize)
            const [editorPos, setEditorPos] = React.useState(readEditorPos)
            /** 每次打开面板后、第一次真的拖动结束时：浮一条独立提示 + 露出复位按钮（只做一次）。 */
            const [toastVisible, setToastVisible] = React.useState(false)
            const [toastShown, setToastShown] = React.useState(false)
            const [resetVisible, setResetVisible] = React.useState(false)
            const canUse = currentSessionId(ctx) !== undefined
            /** 有没有「真悬停」：有 hover 时点击可以直接发「继续」，触屏只能靠点击展开。 */
            const canHover = (() => {
              try {
                if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
                return window.matchMedia('(hover: hover) and (pointer: fine)').matches
              } catch { return true }
            })()

            /**
             * 菜单按钮的**悬停展开**：鼠标移上去就出叠，移开 180ms 后收起（移进叠里会取消）。
             * 点击仍然可以展开 —— 触屏 / 键盘没有 hover，点击是唯一入口。
             */
            const cancelMenuClose = () => {
              if (menuCloseTimer !== null) {
                try { clearTimeout(menuCloseTimer) } catch { /* 定时器不可用就算了 */ }
                menuCloseTimer = null
              }
            }
            const cancelMenuOpen = () => {
              if (menuOpenTimer !== null) {
                try { clearTimeout(menuOpenTimer) } catch { /* 定时器不可用就算了 */ }
                menuOpenTimer = null
              }
            }
            /** 悬停进入：**等 MENU_OPEN_DELAY 再展开**，保证「点一下继续」不会先把选项弹出来。 */
            const scheduleMenuOpen = (index, event) => {
              cancelMenuOpen()
              // 事件对象在定时器里可能已失效：矩形当场取好再传下去。
              const rect = event?.currentTarget?.getBoundingClientRect?.() ?? null
              const anchorRect = rect === null || rect === undefined
                ? null
                : { left: Number(rect.left) || 0, top: Number(rect.top) || 0, width: Number(rect.width) || 0, height: Number(rect.height) || 0 }
              try {
                menuOpenTimer = setTimeout(() => {
                  menuOpenTimer = null
                  cancelMenuClose()
                  setMenuAnchor(anchorRect)
                  setMenuOpen(index)
                }, MENU_OPEN_DELAY)
              } catch { menuOpenTimer = null }
            }
            const scheduleMenuClose = () => {
              cancelMenuClose()
              try {
                menuCloseTimer = setTimeout(() => {
                  menuCloseTimer = null
                  setMenuOpen(null)
                }, 120)
              } catch { menuCloseTimer = null }
            }
            /** 展开指定那一条，并记下按钮位置（叠要贴着它弹）。 */
            const openMenuAt = (index, event) => {
              cancelMenuClose()
              const rect = event?.currentTarget?.getBoundingClientRect?.() ?? null
              setMenuAnchor(rect === null || rect === undefined
                ? null
                : { left: Number(rect.left) || 0, top: Number(rect.top) || 0, width: Number(rect.width) || 0, height: Number(rect.height) || 0 })
              setMenuOpen(index)
            }

            /**
             * 配置自动跟上（2026-11-22）：宿主文件被改（agent 的 `dsh_button` / 另一个窗口的 ⋮ 设置 /
             * 手改 JSON）时，把新的一份塞进本格状态。轮询由模块级 `subscribeCustomButtons` 统一调度，
             * 三格共用一次请求 —— 否则左格新、右格旧。
             */
            React.useEffect(() => subscribeCustomButtons(ctx, (next) => {
              setButtons((prev) => (configKeyOf(prev) === configKeyOf(next) ? prev : next))
            }), [])
            React.useEffect(() => subscribeWorkspacePrefs((next) => {
              setWorkspacePrefs((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next))
            }), [])

            /**
             * 「预判」：agent 用 `propose` 写回一条把当前请求改写成带芯片的版本，这里收到就直接
             * 打开填参面板、默认值选每组第一项 —— 用户点芯片、按执行，不用打字。
             * 只在**非右侧**那格处理：bar 布局左右两格都会订阅，让左格（或 dock 单格）负责，避免弹两个面板。
             */
            React.useEffect(() => subscribeProposals((proposals) => {
              if (kind === 'right') return
              const sid = currentSessionId(ctx)
              if (sid === undefined) return
              const proposal = proposals?.[sid]
              if (proposal === null || typeof proposal !== 'object' || typeof proposal.text !== 'string') return
              if (proposal.at === proposalHandledAt) return
              proposalHandledAt = proposal.at
              const specs = placeholderSpecsOf(proposal.text)
              if (specs.length === 0) return
              setFillValues(Object.fromEntries(specs.map((spec) => [spec.name, spec.options[0] ?? ''])))
              setFill({ id: 'propose', text: proposal.text, specs, run: (text) => sendStateOf(sendText(ctx, text)) })
            }), [])

            /**
             * 窗口重新获得焦点时**重拉一次配置**（轮询之外的手动兜底）：
             * 空闲时轮询间隔是 8s，回到窗口时不必等那一拍。
             * 只在「之前有缓存」时才重拉 —— 首次挂载本来就拉过一次，白拉一次没意义。
             */
            React.useEffect(() => {
              if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
              const onWake = () => {
                if (customCache === undefined) return
                void refreshCustomButtons()
              }
              const onVisible = () => {
                if (document.visibilityState === 'visible') onWake()
              }
              window.addEventListener('focus', onWake)
              if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', onVisible)
              return () => {
                window.removeEventListener('focus', onWake)
                if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', onVisible)
              }
            }, [])

            /** 从标题栏拖动面板：按下记起点与矩形，移动时夹回视口并立即记住。 */
            const onHeaderPointerDown = (event) => {
              if (event?.button !== undefined && event.button !== 0) return
              const tag = event?.target?.tagName
              if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT') return
              const header = event?.currentTarget
              const panel = header?.parentElement
              if (panel === null || panel === undefined || typeof panel.getBoundingClientRect !== 'function') return
              const rect = panel.getBoundingClientRect()
              editorDrag = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height,
              }
              try { header.setPointerCapture?.(event.pointerId) } catch { /* 不支持指针捕获时，指针离开标题栏就停止拖动 */ }
              event.preventDefault?.()
            }
            const onHeaderPointerMove = (event) => {
              if (editorDrag === null) return
              if (editorDrag.pointerId !== undefined && event?.pointerId !== undefined && event.pointerId !== editorDrag.pointerId) return
              editorDrag.moved = true
              const next = clampEditorPos(
                {
                  left: editorDrag.left + (event.clientX - editorDrag.startX),
                  top: editorDrag.top + (event.clientY - editorDrag.startY),
                },
                { width: editorDrag.width, height: editorDrag.height },
                viewportSize(),
              )
              setEditorPos(next)
              writeEditorPos(next)
            }
            const endHeaderDrag = () => {
              const moved = editorDrag?.moved === true
              editorDrag = null
              // 这次打开后的第一次「真的拖动」：浮一条独立提示 + 露出复位按钮（只做一次）。
              if (!moved || toastShown) return
              setToastShown(true)
              setToastVisible(true)
              setResetVisible(true)
              try { setTimeout(() => setToastVisible(false), 2600) } catch { /* 定时器不可用就让提示一直显示 */ }
            }
            const resetEditorPos = () => {
              setEditorPos(null)
              writeEditorPos(null)
              setResetVisible(false)
              setToastVisible(false)
              editorDrag = null
            }

            // 首次渲染时拉一次配置；每个面板各自同步，bar 的左右两格才不会一快一慢。
            ensureCustomButtons().then((cfg) => {
              if (open) return
              if (JSON.stringify(cfg.buttons) !== JSON.stringify(buttons)) setButtons(cfg.buttons)
              if (JSON.stringify(cfg.workspaces ?? {}) !== JSON.stringify(workspacePrefs ?? {})) setWorkspacePrefs(cfg.workspaces ?? {})
            })

            /** 点完某个动作后的短提示：只在本按钮上停留 2.4s。 */
            const flashStatus = (id, state) => {
              setStatuses((prev) => ({ ...prev, [id]: state }))
              try {
                setTimeout(() => setStatuses((prev) => {
                  if (prev[id] !== state) return prev
                  const next = { ...prev }
                  delete next[id]
                  return next
                }), 2400)
              } catch { /* 定时器不可用就算了 */ }
            }
            /**
             * 文字里带 `{{名字}}` → 先弹填参面板，填完再执行；没有就照原样执行。
             * 返回状态名：面板打开时是 'fill'（静默 —— 面板本身就是反馈）。
             */
            const withPlaceholders = (id, rawText, run) => {
              // 先把变量（{{时间}}、{{引用选中}} 这类）自动读掉，再看还有没有要问你的。
              const resolved = resolveBuiltinVars(ctx, rawText)
              if (resolved.ok !== true) return resolved.why === 'no-source' ? 'none' : 'nosession'
              const text = resolved.text
              const specs = placeholderSpecsOf(text)
              if (specs.length === 0) return run(text)
              setFillValues({})
              setFill({ id, text, specs, run })
              return 'fill'
            }
            const cancelFill = () => setFill(null)
            const submitFill = () => {
              const current = fill
              if (current === null) return
              setFill(null)
              flashStatus(current.id, current.run(fillPlaceholders(current.text, fillValues)))
            }
            /** 面板里的键盘语义：Enter = 执行，Esc = 取消。 */
            const onFillKeyDown = (event) => {
              // 中文输入法组字时按 Enter = 选词，不能当成执行。
              if (event?.isComposing === true) return
              if (event?.key === 'Enter') {
                // 多行输入里 Shift+Enter = 换行（不拦默认行为），Enter = 执行。
                if (event?.shiftKey === true) return
                event?.preventDefault?.()
                submitFill()
              } else if (event?.key === 'Escape') {
                cancelFill()
              }
            }

            /**
             * 按钮的「已填入 / 已发送」临时状态。
             * **不能拼进按钮文字**：拼进去按钮就变宽，动作条是 flex-wrap，会当场换行把输入区顶一下（用户实测「跳行」）。
             * 改成绝对定位的悬浮小标签：不占布局，按钮宽度恒定。
             */
            const statusPillStyle = {
              position: 'absolute',
              left: '50%',
              bottom: 'calc(100% + 6px)',
              transform: 'translateX(-50%)',
              padding: '2px 6px',
              borderRadius: '6px',
              background: 'color-mix(in srgb, CanvasText 88%, transparent)',
              color: 'Canvas',
              fontSize: '11px',
              lineHeight: '1.4',
              whiteSpace: 'nowrap',
              pointerEvents: 'none',
              zIndex: 2,
              boxShadow: '0 2px 8px rgba(0,0,0,.18)',
            }
            /**
             * 成功路径**一律不提示**（2026-10-26 用户定）：
             * - 填入：文字已经在输入框里看得见，再弹一句是噪音；
             * - 发送 / 提交：点了界面就开始干活，本身就是反馈。
             * 只有「点了却没按预期发生」才出声：排队（没真发）、有草稿（没发）、没会话、插入失败。
             */
            const SILENT_STATES = new Set(['inserted', 'insertedEnd', 'quoted', 'sent', 'submitted', 'fill'])
            const statusFor = (prefix, id) => {
              const state = statuses[id] ?? 'idle'
              if (SILENT_STATES.has(state)) return ''
              return statusSuffix(t, prefix, state)
            }


            /** 来源的人话名字（编辑器、标题、面板共用）。 */
            const sourceNameOf = (source) => ({
              'last-user': t('custom.sourceLastUser'),
              'last-assistant': t('custom.sourceLastAssistant'),
              draft: t('custom.sourceDraft'),
              selection: t('custom.sourceSelection'),
              'session-title': t('custom.sourceSessionTitle'),
              model: t('custom.sourceModel'),
              time: t('custom.sourceTime'),
            }[source] ?? t('custom.sourceStatic'))

            /**
             * 执行一条自定义动作（按钮与「⋯」面板共用同一套逻辑）：
             * 先按 `source` 解析出文字（档 2：last-user / draft / selection 在点击时才读），
             * 再照旧：填入类默认插到光标处；Ctrl / Cmd + 点击改成直接发送（草稿保护仍在）。
             * 例外：`draft` 来源 + 直接发送 = 提交当前草稿本身（草稿就是内容，不经过 setDraft）。
             * @returns {string} 状态后缀用的状态名
             */
            const executeCustom = (item, event, id) => {
              const source = sourceOfButton(item)
              const mode = modeOfButton(item)
              const insertItem = mode === MODE_INSERT
              const forceSend = insertItem && (event?.ctrlKey === true || event?.metaKey === true)
              // 「草稿」：内容就是输入框里那段，所以模板是**包住草稿**（`翻译：{{草稿}}`）——
              // 发送 = 包好后提交；填入 = 把草稿整段换成包好的样子（不是在光标处再插一份草稿）。
              if (source === 'draft') {
                const read = readSourceText(ctx, item)
                if (!read.ok) return read.why === 'no-source' ? 'none' : 'nosession'
                return withPlaceholders(id, applyTemplate(item.text, read.raw), (text) => {
                  if (forceSend || mode === MODE_SEND) {
                    const r = sendDraftText(ctx, text)
                    if (r.ok) return r.submitted ? sendStateOf(r) : 'drafted'
                    return r.why === 'empty' ? 'none' : 'nosession'
                  }
                  const sessionId = currentSessionId(ctx)
                  const input = sessionId === undefined ? undefined : inputOf(ctx, sessionId)
                  if (input === undefined) return 'nosession'
                  try {
                    if (text !== read.raw) input.setDraft(text)
                    return 'inserted'
                  } catch { return 'failed' }
                })
              }
              // 「当前选区」+ 填入：
              //   1) 输入框里有选区 → 用宿主 `caretSpan()` 精确替换选区（读内容和插入位置必须同一次读取；
              //      caret 是 detect 坐标、草稿是 clipboard 投影，先折算再切，见「草稿的两套坐标」）；
              //   2) 输入框里没有选区、但页面里有选中文字（历史对话）→ 只取文本，插到光标处。
              // 点击按钮会让输入框失去焦点（选区折叠），所以 `mousedown` 里先存了一份页面选区。
              // 发送类（含填入类 Ctrl 点击）不走这里，交给下面的 `resolveActionText` + `sendText`。
              if (source === 'selection' && insertItem && !forceSend) {
                try {
                  const located = locateSelection(ctx)
                  if (located === null || located.input === undefined) return 'nosession'
                  const { input, caret, draft } = located
                  const hasComposerSelection = caret !== null && typeof caret === 'object'
                    && Number.isInteger(caret.start) && Number.isInteger(caret.end) && caret.start < caret.end
                  if (hasComposerSelection) {
                    // caret 是 detect 坐标、draft 是 clipboard 投影：先折算再切（草稿里有 chip 时尤其必须）。
                    const range = clipboardRangeOf(input, caret)
                    const raw = draft.slice(range.start, range.end)
                    if (raw.trim() === '') return 'none'
                    const draftRev = input.snapshot?.draftRev
                    const insertNow = (text) => {
                      if (Number.isInteger(draftRev) && typeof input.insertText === 'function') {
                        return insertStateOf(insertTextAtSpan(input, text, caret, draftRev))
                      }
                      // 旧宿主没有光标插入：追加到草稿末尾（状态里会说「已填入末尾」）
                      const next = draft === '' ? text : `${draft}\n${text}`
                      input.setDraft(next)
                      return 'insertedEnd'
                    }
                    return withPlaceholders(id, applyTemplate(item.text, raw), insertNow)
                  }
                  // 输入框里没有选区：看页面选区（选中历史对话的那种），只取文本。
                  const pageText = pageSelectionSnapshot.trim() !== '' ? pageSelectionSnapshot : pageSelectionText()
                  pageSelectionSnapshot = ''
                  if (pageText.trim() === '') return 'none'
                  return withPlaceholders(id, applyTemplate(item.text, pageText), (text) => insertStateOf(insertAtCaret(ctx, text)))
                } catch (e) {
                  try { console.warn(`[${NAMESPACE}] 选区来源执行失败：`, e) } catch { /* 控制台不可用就算了 */ }
                  return 'failed'
                }
              }
              // 引用不单走一条执行路径：它就是文字里的 `{{引用选中}}`（见 resolveBuiltinVars），
              // 和普通变量一样解析成文本后按 发 / 填 执行 —— 发出去是 Markdown 引用块。
              const resolved = resolveActionText(ctx, item)
              if (!resolved.ok) return resolved.why === 'no-source' ? 'none' : 'nosession'
              return withPlaceholders(id, resolved.text, (text) => {
                if (forceSend || mode === MODE_SEND) {
                  const r = sendText(ctx, text)
                  return r.ok ? (r.submitted ? sendStateOf(r) : 'drafted') : (r.why === 'draft-present' ? 'draft' : 'nosession')
                }
                return insertStateOf(insertAtCaret(ctx, text))
              })
            }

            /** 自定义动作：标签文本，按自己的 mode 发 / 填。 */
            const buildCustom = (item, i) => {
              const mode = modeOfButton(item)
              const fillItem = isFillMode(mode)
              const source = sourceOfButton(item)
              const styleKey = styleOfButton(item)
              const id = `custom-${i}`
              // 档 6：是菜单按钮就展开选项、不直接执行。只取**当前会话自己**那批
              // （没有就用共享项；别的会话写的看不见 —— 由上层 isForeignMenu 决定兜底或隐藏）。
              const menuSelection = menuOptionsOf(item, currentSessionId(ctx))
              const options = menuSelection.items
              const menu = isMenuButton(item)
              const stale = menu && menuStaleOf(menuSelection)
              const shownCount = options.length > 0 ? options.length : 1
              const title = menu
                ? `${item.label} · ${shownCount} ${t('custom.menuCount')}`
                  + (stale ? ` · ${t('custom.menuStale')}` : '')
                  + ` · ${t('custom.menuHint')}`
                : (source === 'static'
                  ? customActionTitle(decodeActionText(item.text))
                  : `${t('custom.sourceTitle')}：${sourceNameOf(source)}`)
                  + (mode === MODE_INSERT ? ` · ${t('custom.ctrlSendHint')}` : '')
                  + (() => {
                    const vars = placeholderNamesOf(decodeActionText(item.text))
                    return vars.length > 0 ? `${t('custom.varBadge')}${vars.length}` : ''
                  })()
              const status = statusFor('custom', id)
              const labelNode = menu
                ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '3px' } },
                    item.label,
                    h('span', { className: 'dsh-menu-caret', 'aria-hidden': true, style: { opacity: 0.6 } }, '▴'))
                : item.label
              return h(
                'button',
                {
                  key: id,
                  type: 'button',
                  className: `dsh-custom-action dsh-style-${styleKey}${fillItem ? ' dsh-custom-action-insert' : ''}${menu ? ' dsh-custom-menu' : ''}`,
                  title,
                  'aria-label': title,
                  ...(menu ? { 'aria-haspopup': 'menu', 'aria-expanded': menuOpen === i ? 'true' : 'false' } : null),
                  disabled: !canUse,
                  // 点击不要夺走输入框焦点：焦点一移走，输入框里的选区就折叠，
                  // 「选区来源」就什么都读不到（用户点「选中」没反应就是这么来的）。
                  // 同时把页面选区（历史对话里选中的文字）存一份——点击可能把它清掉。
                  onMouseDown: (event) => {
                    pageSelectionSnapshot = pageSelectionText()
                    event?.preventDefault?.()
                  },
                  // 悬停进入：延时展开（点击不会误触）；移出：取消待展开 + 安排关闭。
                  ...(menu ? {
                    onMouseEnter: (event) => scheduleMenuOpen(i, event),
                    onMouseLeave: () => { cancelMenuOpen(); scheduleMenuClose() },
                  } : null),
                  onClick: menu
                    ? (event) => {
                        if (canHover) {
                          // 有悬停：点击 = 直接发「继续」；顺手取消还没到点的「延迟展开」，
                          // 否则点完 450ms 后选项又会自己弹出来。
                          cancelMenuOpen()
                          cancelMenuClose()
                          setMenuOpen(null)
                          // 带 fill 的菜单按钮（如「组按钮」）：主按钮点一下把 fill 的文字**填进输入框**（不发送），
                          // 既不发菜单默认的「继续」，也不弹面板（2026-12-01 用户定：组按钮的功能是「填入使用说明」）。
                          if (typeof item.fill === 'string' && item.fill.trim() !== '') {
                            flashStatus(id, executeCustom({ label: item.label, text: item.fill, mode: MODE_INSERT, source: 'static' }, event, id))
                            return
                          }
                          // 点击文案用**这条按钮自己的文字**，空才回落「继续」；方式（发 / 填）与来源也跟它自己的配置走。
                          // 之前一律 text=DEFAULT_CONTINUE_TEXT、mode=SEND，于是任何菜单（例如被旧版 set_options 改造成菜单的
                          // 「收尾」）点下去都发「继续」，连在设置里改成「填入」也不生效（2026-12-01 用户两次报）。
                          const menuClickText = typeof item.text === 'string' && item.text.trim() !== '' ? item.text : DEFAULT_CONTINUE_TEXT
                          flashStatus(id, executeCustom({ label: item.label, text: menuClickText, mode: modeOfButton(item), source: sourceOfButton(item) }, event, id))
                          return
                        }
                        // 触屏：没有 hover，点击只能用来开合
                        if (menuOpen === i) {
                          cancelMenuClose()
                          setMenuOpen(null)
                        } else {
                          openMenuAt(i, event)
                        }
                      }
                    : (event) => flashStatus(id, executeCustom(item, event, id)),
                  style: appearanceStyle(styleKey, canUse),
                },
                ...(status === ''
                  ? [labelNode]
                  : [labelNode, h('span', {
                      className: 'dsh-action-status',
                      'aria-live': 'polite',
                      style: statusPillStyle,
                    }, status)]),
              )
            }

            /** 行的可比较签名（存盘形状）。 */
            const rowsSigOf = (list) => {
              try { return JSON.stringify(list.map((row) => storedRowOf(row))) } catch { return '' }
            }

            const openEditor = () => {
              // 行序 = 配置数组顺序；两区各自「添加一条」，所以空配置就真的空着。
              // 来源摊成文字里的变量（`{{选中}}`）；保存时再折回 source + {{value}}（存盘格式不变）。
              const nextRows = buttons.map((b) => editorRowOf(b, varLang))
              setRows(nextRows)
              setInitialSig(rowsSigOf(nextRows))
              const nextPrefs = { ...(customCache?.workspaces ?? workspacePrefs ?? {}) }
              setWorkspacePrefs(nextPrefs)
              setInitialPrefsSig(JSON.stringify(nextPrefs))
              setEditorWs('')
              setWsMenuRow(null)
              setEscWarn(false)
              setSavedFlash(false)
              setError(customLoadError !== '' && buttons.length === 0
                ? `${t('custom.loadFailed')}：${customLoadError}`
                : '')
              // 每次打开都重新给一次「第一次拖动后提示 + 复位按钮」的机会。
              setToastVisible(false)
              setToastShown(false)
              setResetVisible(false)
              setOpen(true)
            }

            const updateRow = (index, patch) => {
              setRows((current) => current.map((row, i) => (i === index ? adoptRowKey({ ...row, ...patch }, row) : row)))
            }

            /** 发 / 填：只换点法，内容不动。 */
            const changeMode = (index, row, next) => {
              if (next !== modeOfButton(row)) updateRow(index, { mode: next })
            }

            /**
             * 提交一次拖动落点：**推迟到下一个任务**。
             * `drop` 和 `dragend` 在同一个任务里派发；如果在这里立刻重排，React 会在 `dragend` 之前
             * 重建/跨区搬走被拖行，源节点消失 → Chrome 的拖影可能留在屏幕上（用户实测的「残影」）。
             */
            const commitRowMove = (update) => {
              try { setTimeout(() => setRows(update), 0) } catch { setRows(update) }
            }

            const addRow = (side) => {
              if (rows.length >= MAX_CUSTOM) return
              const place = side === 'left' ? 'left' : 'right'
              const row = blankCustomRow(place === 'left' ? MODE_INSERT : MODE_SEND, place)
              if (editorWs !== '') row.workspaces = [editorWs]
              setRows([...rows, row])
            }

            /**
             * 预设按钮：把模板按 `editorRowOf` 转成一行追加到列表。
             * 同名已存在就不加（按钮显示「已添加」）；加完就是普通行，跟手建的没区别。
             */
            const addPreset = (preset, side) => {
              const label = String(preset?.button?.label ?? '')
              if (label === '' || rows.length >= MAX_CUSTOM) return
              if (rows.some((row) => String(row.label ?? '') === label)) return
              const next = editorRowOf(preset.button, varLang)
              // 从某个分区的「示例 ▾」点进来时，落到那个分区（位置是明确意图，盖过示例自带的 side）。
              if (side === 'left' || side === 'right') next.side = side
              if (editorWs !== '') next.workspaces = [editorWs]
              const landed = sideOfButton(next)
              setRows((current) => (current.some((row) => String(row.label ?? '') === label)
                ? current
                : [...current, next]))
              // 空态点胶囊时，行可能落到视口外/另一区：给一句话提示 + 高亮那行（2026-11-30 UI 评审 P5）。
              setPresetToast(t(landed === 'left' ? 'custom.addedLeft' : 'custom.addedRight'))
              setFlashKey(rowKeyOf(next))
              try {
                setTimeout(() => setPresetToast(''), 1600)
                setTimeout(() => setFlashKey(null), 1200)
              } catch { /* 定时器不可用就不自动收 */ }
            }

            const removeRow = (index) => {
              setRows(rows.filter((_, i) => i !== index))
            }

            /** ↑ / ↓：在本区里跟同区的邻居换位。函数式更新，连点几次也不会读到旧快照。 */
            const moveRowTo = (index, offset) => {
              setRows((current) => moveInSection(current, index, offset))
            }

            const dirty = open && (rowsSigOf(rows) !== initialSig || JSON.stringify(workspacePrefs) !== initialPrefsSig)

            /**
             * Esc 关面板（2026-11-30 UI 评审 P1）：有未保存改动时第一次只提示，再按一次才放弃。
             * 挂在 document 上：面板打开时焦点可能还在 ⋮ 按钮上，挂面板节点收不到。
             */
            React.useEffect(() => {
              if (!open) return undefined
              if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
              const onKeyDown = (event) => {
                if (event?.key !== 'Escape') return
                if (dirty && !escWarn) {
                  setEscWarn(true)
                  return
                }
                setOpen(false)
              }
              document.addEventListener('keydown', onKeyDown)
              return () => {
                try { document.removeEventListener('keydown', onKeyDown) } catch { /* 忽略 */ }
              }
            }, [open, dirty, escWarn])

            const save = () => {
              if (saving) return
              // 标签留空 = 用文字开头当标签（只在真有内容的行上补，空行照旧跳过）。
              const labelled = rows.map((row) => (String(row.label ?? '').trim() === '' && String(row.text ?? '').trim() !== ''
                ? { ...row, label: autoLabelOf(row) }
                : row))
              const parsed = validateCustomRows(labelled.map(storedRowOf))
              if (!parsed.ok) {
                setError(parsed.message)
                return
              }
              setError('')
              setSaving(true)
              saveCustomButtons(parsed.buttons, workspacePrefs)
                .then((cfg) => {
                  setButtons(cfg.buttons)
                  setWorkspacePrefs(cfg.workspaces ?? {})
                  setSavedFlash(true)
                  try {
                    setTimeout(() => { setSavedFlash(false); setOpen(false) }, 900)
                  } catch { setOpen(false) }
                  // 控制行是左右两个独立组件：保存后另一侧必须重挂才能看到新配置。
                  // 编辑器入口 ⋮ 在左组，所以这里实际刷新的是右组（refreshRightSeat）。
                  if (typeof onSaved === 'function') onSaved()
                })
                .catch((e) => setError(String((e && e.message) || e)))
                .finally(() => setSaving(false))
            }

            /**
             * 跨会话菜单（2026-11-22；2026-11-23 改成按会话各存一份）：
             * 菜单里**没有本会话那一节、也没有共享项** = 这格按钮现在只有别的会话在写。
             * 设置开（默认）→ 只显示一行「生成本轮选项」兜底；设置关 → **整格隐藏**（不显示也不发送）。
             */
            const currentSid = currentSessionId(ctx)
            const currentWs = currentWorkspaceOf(ctx, currentSid)
            const currentWsKey = currentWs?.key ?? ''
            const wsPref = currentWsKey === '' ? null : (workspacePrefs[currentWsKey] ?? null)
            const wsPresentation = wsPref?.presentation === 'menu' ? 'menu' : 'flat'
            const wsMenuLabel = typeof wsPref?.menuLabel === 'string' && wsPref.menuLabel.trim() !== ''
              ? wsPref.menuLabel.trim()
              : t('custom.workspaceMenuLabelDefault')
            const workspaceMenuIndices = wsPresentation === 'menu' && currentWsKey !== ''
              ? buttons.map((item, i) => (buttonAppliesToWorkspace(item, currentWsKey) && !isMenuButton(item) ? i : -1)).filter((i) => i >= 0)
              : []
            const workspaceMenuSet = new Set(workspaceMenuIndices)
            const isForeignMenu = (item) => isMenuButton(item)
              && currentSid !== undefined
              && menuOptionsOf(item, currentSid).items.length === 0
            const hideForeignMenu = (item) => !foreignMenuHint && isForeignMenu(item)

            const customButtons = buttons.map((item, i) => ((!buttonAppliesToWorkspace(item, currentWsKey) || workspaceMenuSet.has(i) || hideForeignMenu(item)) ? null : buildCustom(item, i)))

            /** 工作区呈现 = menu：把该工作区的普通按钮收成一颗上拉菜单（菜单按钮如「继续」仍单独显示，不嵌套）。 */
            const buildWorkspaceMenuTrigger = () => {
              if (workspaceMenuIndices.length === 0) return null
              const id = 'workspace-menu'
              const title = `${wsMenuLabel} · ${workspaceMenuIndices.length} ${t('custom.menuCount')} · ${t('custom.menuHint')}`
              const status = statusFor('custom', id)
              const labelNode = h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '3px' } },
                wsMenuLabel,
                h('span', { className: 'dsh-menu-caret', 'aria-hidden': true, style: { opacity: 0.6 } }, '▴'))
              return h(
                'button',
                {
                  key: 'workspace-menu',
                  type: 'button',
                  className: 'dsh-custom-action dsh-style-secondary dsh-custom-menu dsh-workspace-menu-trigger',
                  title,
                  'aria-label': title,
                  'aria-haspopup': 'menu',
                  'aria-expanded': menuOpen === WS_MENU_OPEN ? 'true' : 'false',
                  disabled: !canUse,
                  onMouseDown: (event) => {
                    pageSelectionSnapshot = pageSelectionText()
                    event?.preventDefault?.()
                  },
                  onMouseEnter: (event) => scheduleMenuOpen(WS_MENU_OPEN, event),
                  onMouseLeave: () => { cancelMenuOpen(); scheduleMenuClose() },
                  onClick: (event) => {
                    cancelMenuOpen()
                    if (menuOpen === WS_MENU_OPEN) {
                      cancelMenuClose()
                      setMenuOpen(null)
                    } else {
                      cancelMenuClose()
                      openMenuAt(WS_MENU_OPEN, event)
                    }
                  },
                  style: appearanceStyle('secondary', canUse),
                },
                ...(status === ''
                  ? [labelNode]
                  : [labelNode, h('span', { className: 'dsh-action-status', 'aria-live': 'polite', style: statusPillStyle }, status)]),
              )
            }

            const manage = h(
              'button',
              {
                type: 'button',
                className: 'dsh-custom-manage',
                title: t('custom.manageTitle'),
                'aria-label': t('custom.manageTitle'),
                onClick: openEditor,
                style: {
                  ...barActionStyle(true),
                  // 图标按钮按大厂惯例：正方形（宽 = 高）、**无边框**，只有 hover 才出浅底
                  width: 'var(--dsh-btn-h, 28px)',
                  padding: 0,
                  border: '1px solid transparent',
                },
              },
              t('custom.manage'),
            )

            const closeStyle = { border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: '14px' }
            const inputStyle = {
              font: 'inherit',
              fontSize: '12px',
              background: 'Canvas',
              color: 'CanvasText',
              border: '1px solid color-mix(in srgb, CanvasText 22%, transparent)',
              borderRadius: '6px',
              padding: '5px 7px',
              boxSizing: 'border-box',
              minWidth: 0,
            }
            /** ↑↓ 的小按钮：比 actionStyle 窄，不挤压两个输入框。 */
            const moveStyle = (disabled) => ({
              border: 0,
              background: 'transparent',
              color: 'inherit',
              cursor: disabled ? 'default' : 'pointer',
              opacity: disabled ? 0.3 : 0.85,
              font: 'inherit',
              fontSize: '13px',
              lineHeight: '1',
              padding: '2px 3px',
              width: '20px',
              flex: '0 0 auto',
            })
            /** 二选一的分段控件：发送 / 填入。比下拉少一次点击，所有选项都可见。 */
            const modeSelect = (value, onChange, className) => {
              // 行内紧凑版：单字（发 / 填 / 引），悬停给全名与说明。
              const current = modeOfButton({ mode: value })
              const segment = (mode, label, token) => {
                const active = current === mode
                const title = mode === MODE_INSERT
                  ? `${t('custom.modeInsert')} · ${t('custom.ctrlSendHint')}`
                  : `${t('custom.modeSend')} · ${t('custom.modeTitle')}`
                return h(
                  'button',
                  {
                    type: 'button',
                    className: `dsh-mode-option ${token}`,
                    role: 'radio',
                    'aria-checked': active,
                    title,
                    onClick: () => onChange(mode),
                    style: {
                      minWidth: '22px',
                      height: '20px',
                      padding: '0 6px',
                      border: 0,
                      borderRadius: '999px',
                      background: active ? 'var(--dsw-alias-state-business-primary, #4d6bfe)' : 'transparent',
                      color: active ? '#fff' : 'inherit',
                      opacity: active ? 1 : 0.65,
                      font: 'inherit',
                      fontSize: '11px',
                      fontWeight: active ? 600 : 500,
                      cursor: 'pointer',
                      lineHeight: '1',
                    },
                  },
                  label,
                )
              }
              return h(
                'div',
                {
                  className,
                  role: 'radiogroup',
                  'aria-label': t('custom.modeTitle'),
                  title: t('custom.modeTitle'),
                  style: {
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '2px',
                    padding: '2px',
                    flex: '0 0 auto',
                    borderRadius: '999px',
                    border: '1px solid color-mix(in srgb, CanvasText 14%, transparent)',
                    background: 'color-mix(in srgb, CanvasText 5%, transparent)',
                  },
                },
                segment(MODE_SEND, t('custom.modeSendShort'), 'dsh-mode-send'),
                segment(MODE_INSERT, t('custom.modeInsertShort'), 'dsh-mode-insert'),
              )
            }
            /** 文字框的占位提示：写什么发什么；变量在点击时解析。 */
            const textPlaceholderOf = () => t('custom.textPlaceholder')
            const rowStyle = (extra) => ({ display: 'flex', gap: '6px', alignItems: 'center', marginTop: '6px', ...extra })
            /** 编辑器工作区下拉 / 行内 scope 面板的选项：宿主注册的工作区 + 配置里出现过但已不在列表的旧键。 */
            const workspaceOptions = (() => {
              const map = new Map()
              for (const item of workspaceRowsOf(ctx)) map.set(item.key, item.title || item.path || item.key)
              for (const row of rows) for (const key of normalizeWorkspaceList(row?.workspaces)) { if (!map.has(key)) map.set(key, key) }
              for (const key of Object.keys(workspacePrefs ?? {})) { if (!map.has(key)) map.set(key, key) }
              return [...map.entries()].map(([key, label]) => ({ key, label }))
            })()
            const rowWorkspacesOf = (row) => normalizeWorkspaceList(row?.workspaces)

            /**
             * 插入位置的指示线（目标行上沿；落在区末尾时画在本区最后一行下沿）。
             * **必须零回流**：早先用「与被拖行等高的插槽 div」插进文档流，插槽一出现就把下面的行整体下推，
             * 光标下方换成别的行 → 又触发 dragover → 插槽再换位置 → 再推回来：界面会一直来回跳。
             * 用 box-shadow 画线不改变布局，dragover 的命中目标就稳定了。
             */
            const dropLineStyle = (targeted, edge = 'top') => (targeted
              ? { boxShadow: `inset 0 ${edge === 'bottom' ? '-2px' : '2px'} 0 0 color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 80%, transparent)` }
              : null)

            /** 一条自定义行：拖动排序（拖到别的行上 = 插到该行位置并跟随该行所在区），× 删除。 */
            const customRowOf = (row, i) => {
              /** 把正在拖的行插到第 target 行之前；目标行在另一区时同时换侧。 */
              const dropAt = (target) => {
                const from = editorDragRow
                editorDragRow = null
                setDropSlot(null)
                setDragFrom(null)
                if (from === null || from === target) return
                commitRowMove((current) => {
                  if (from < 0 || from >= current.length || target < 0 || target >= current.length) return current
                  const next = current.slice()
                  const [moved] = next.splice(from, 1)
                  const at = from < target ? target - 1 : target
                  next.splice(at, 0, adoptRowKey({ ...moved, side: sideOfButton(current[target]) }, moved))
                  return next
                })
              }
              // 本区最后一行：落在「区末尾」时把线画在它的下沿（比画在圆角按钮上清楚）
              const rowSide = sideOfButton(row)
              const isLastOfSide = !rows.slice(i + 1).some((other) => sideOfButton(other) === rowSide)
              const dragHandle = h(
                'span',
                {
                  className: 'dsh-custom-drag-handle',
                  draggable: true,
                  title: t('custom.dragRow'),
                  'aria-label': t('custom.dragRow'),
                  onDragStart: (event) => {
                    editorDragRow = i
                    setDropSlot(null)
                    const rowEl = event?.currentTarget?.parentElement?.querySelector?.('.dsh-custom-row') ?? event?.currentTarget?.parentElement
                    // 拖拽影像用**离屏快照**，不用活元素：
                    // 直接拿行元素会让 Chrome 在拖动期间持续跟踪源的样式/结构变化，收尾时留下清不掉的
                    // 半透明残影（2026-10-26 用户录屏实测：整段 5.7s 都挂着一行「收尾」副本）。
                    try {
                      if (rowEl && event?.dataTransfer && typeof document !== 'undefined' && document.body) {
                        event.dataTransfer.effectAllowed = 'move'
                        event.dataTransfer.setData('text/plain', String(i))
                        const ghost = rowEl.cloneNode(true)
                        try {
                          ghost.setAttribute('data-dsh-button', 'drag-ghost')
                          ghost.style.cssText = `position:fixed;left:-10000px;top:0;width:${rowEl.offsetWidth || 320}px;height:${rowEl.offsetHeight || 44}px;pointer-events:none`
                          document.body.appendChild(ghost)
                          event.dataTransfer.setDragImage(ghost, 20, 14)
                          setTimeout(() => { try { ghost.remove() } catch { /* 已经没了 */ } }, 0)
                        } catch { /* 快照失败：退回活元素当拖影 */ }
                      }
                    } catch { /* 不支持 setDragImage 的老浏览器：退回浏览器默认影像 */ }
                    // 原位虚影延到下一帧再上：在 dragstart 里同步改会让浏览器丢掉刚设好的拖拽影像。
                    try {
                      setTimeout(() => { if (editorDragRow === i) setDragFrom(i) }, 0)
                    } catch { /* 定时器不可用就不做原位虚影 */ }
                  },
                  onDragEnd: () => {
                    editorDragRow = null
                    setDropSlot(null)
                    setDragFrom(null)
                  },
                  style: {
                    cursor: 'grab',
                    opacity: 0.55,
                    fontSize: '15px',
                    lineHeight: 1,
                    userSelect: 'none',
                    flex: '0 0 auto',
                    padding: '0 2px',
                  },
                },
                '⠿',
              )
              const rowNode = h(
                'div',
                { key: `custom-row-${rowKeyOf(row)}`, className: `dsh-row-wrap${flashKey === rowKeyOf(row) ? ' dsh-row-wrap-flash' : ''}`, style: { '--dsh-handle-rest': rows.length > 1 ? '0.25' : '0' } },
                dragHandle,
                h(
                'div',
                {
                  className: `dsh-custom-row${varMenuRow === i ? ' dsh-tools-open' : ''}`,

                  className: `dsh-custom-row${varMenuRow === i ? ' dsh-tools-open' : ''}`,
                  onDragOver: (event) => {
                    if (editorDragRow === null) return
                    event?.preventDefault?.()
                    // 别让分区拿到这次 dragover：否则会把「插到本行前」改成「移到本区末尾」。
                    event?.stopPropagation?.()
                    // 拖到自己那一行 = 位置不变，不画插槽（也避免落成「区末尾」的假提示）。
                    if (editorDragRow === i) {
                      setDropSlot(null)
                      return
                    }
                    // 让位预览：在目标位置渲染占位块、后面的行整体下移（标准 sortable 交互）。
                    setDropSlot(i)
                  },
                  onDrop: (event) => {
                    event?.preventDefault?.()
                    event?.stopPropagation?.()
                    dropAt(i)
                  },
                  style: {
                    ...rowStyle(),
                    padding: '6px',
                    borderRadius: '8px',
                    background: 'color-mix(in srgb, CanvasText 4%, transparent)',
                    border: '1px solid color-mix(in srgb, CanvasText 8%, transparent)',
                    // 原位虚影：用 React 状态改，不直接改 DOM —— 直接改的 opacity 在节点重建后会留在 DOM 上。
                    opacity: dragFrom === i ? 0.35 : 1,
                    // 插入指示线：零回流，避免 dragover 命中目标来回横跳
                    ...dropLineStyle(dropSlot === i),
                    // 落在「本区末尾」：线画在本区最后一行的下沿
                    ...dropLineStyle(dropSlot === `end:${rowSide}` && isLastOfSide, 'bottom'),
                  },
                },
                h(
                  'div',
                  { className: 'dsh-row-main', style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 } },

                  h('input', {
                    className: 'dsh-custom-label-input',
                    value: row.label,
                    // 留空 = 自动用文字开头；占位里直接显示会用哪个标签。
                    placeholder: autoLabelOf(row, sourceNameOf) || t('custom.labelPlaceholder'),
                    'aria-label': t('custom.labelPlaceholder'),
                    title: row.label === '' ? t('custom.labelAutoHint') : row.label,
                    maxLength: MAX_CUSTOM_LABEL,
                    onChange: (e) => updateRow(i, { label: e?.target?.value ?? '' }),
                    style: { ...inputStyle, width: '96px', flex: '0 0 auto' },
                  }),
                  h('input', {
                    className: 'dsh-custom-text-input',
                    value: row.text,
                    placeholder: textPlaceholderOf(row),
                    'aria-label': t('custom.textLabel'),
                    title: row.text === '' ? textPlaceholderOf(row) : row.text,
                    maxLength: MAX_CUSTOM_TEXT,
                    onChange: (e) => updateRow(i, { text: e?.target?.value ?? '' }),
                    style: { ...inputStyle, flex: '1 1 auto' },
                  }),

                ),
                // 变量菜单：只在点了 `{}` 时出现，换到主行下面（整行宽）；平时每行就一行。
                varMenuRow === i
                  ? (() => {
                      const chip = (name, dataVar, dashed, title) => h('button', {
                        key: `var-${dataVar}`,
                        type: 'button',
                        className: 'dsh-var-chip',
                        'data-var': dataVar,
                        title,
                        onClick: () => {
                          const token = `{{${name}}}`
                          // 引用变量放开头（引用块在前、提示在后）；其余变量追加到末尾。
                          const isQuoteVar = String(dataVar).startsWith('quote:')
                          updateRow(i, {
                            text: isQuoteVar
                              ? (row.text.trim() === '' ? token : `${token}\\n\\n${row.text}`)
                              : `${row.text}${token}`,
                          })
                          setVarMenuRow(null)
                        },
                        style: { border: `1px ${dashed ? 'dashed' : 'solid'} color-mix(in srgb, CanvasText ${dashed ? 24 : 20}%, transparent)`, background: 'transparent', color: 'inherit', borderRadius: '8px', height: '22px', padding: '0 8px', fontSize: '11px', lineHeight: '20px', cursor: 'pointer', whiteSpace: 'nowrap' },
                      }, name)
                      /** 一组 = 组标签独占一行 + 组内 chip 换行；避免组标签被折行甩到上一行末尾（UI 评审 P4）。 */
                      const groupOf = (label, nodes) => h(
                        'div',
                        { className: 'dsh-var-group', style: { display: 'flex', flexDirection: 'column', gap: '4px', width: '100%' } },
                        h('span', { className: 'dsh-var-group-label', style: { fontSize: '11px', opacity: 0.65, letterSpacing: '.04em' } }, label),
                        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px' } }, ...nodes),
                      )
                      return h(
                        'div',
                        {
                          className: 'dsh-var-menu',
                          style: { display: 'flex', flexDirection: 'column', gap: '8px', flexBasis: '100%', marginTop: '6px', padding: '8px 10px', borderRadius: '8px', background: 'color-mix(in srgb, CanvasText 3%, transparent)', maxHeight: '220px', overflowY: 'auto' },
                        },
                        groupOf(t('custom.varGroupAuto'), BUILTIN_VARS.map((v) => chip(builtinNameOf(v.source, varLang), v.source, false))),
                        groupOf(t('custom.varGroupQuote'), QUOTE_VARS.map((v) => chip(quoteVarNameOf(v.source, varLang), `quote:${v.source}`, false, t('custom.addVarHint')))),
                        groupOf(t('custom.varGroupAsk'), [chip(t('custom.addVarCustomName'), 'custom', true)]),
                      )
                    })()
                  : null,
                wsMenuRow === i
                  ? (() => {
                      const selected = rowWorkspacesOf(row)
                      const chipStyle = (active) => ({
                        border: `1px ${active ? 'solid' : 'dashed'} color-mix(in srgb, CanvasText ${active ? 45 : 22}%, transparent)`,
                        background: active ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 16%, transparent)' : 'transparent',
                        color: 'inherit',
                        borderRadius: '8px',
                        height: '24px',
                        padding: '0 9px',
                        fontSize: '11px',
                        lineHeight: '22px',
                        cursor: 'pointer',
                        whiteSpace: 'nowrap',
                      })
                      return h(
                        'div',
                        {
                          className: 'dsh-ws-menu',
                          style: { display: 'flex', flexDirection: 'column', gap: '6px', flexBasis: '100%', marginTop: '6px', padding: '8px 10px', borderRadius: '8px', background: 'color-mix(in srgb, CanvasText 3%, transparent)', maxHeight: '180px', overflowY: 'auto' },
                        },
                        h('span', { style: { fontSize: '11px', opacity: 0.65 } }, t('custom.workspaceHint')),
                        h(
                          'div',
                          { style: { display: 'flex', flexWrap: 'wrap', gap: '4px' } },
                          h('button', {
                            type: 'button',
                            className: `dsh-ws-chip${selected.length === 0 ? ' dsh-ws-chip-active' : ''}`,
                            'aria-pressed': selected.length === 0 ? 'true' : 'false',
                            onClick: () => updateRow(i, { workspaces: [] }),
                            style: chipStyle(selected.length === 0),
                          }, t('custom.workspaceAll')),
                          ...workspaceOptions.map((option) => {
                            const active = selected.includes(option.key)
                            return h('button', {
                              key: `ws-${option.key}`,
                              type: 'button',
                              className: `dsh-ws-chip${active ? ' dsh-ws-chip-active' : ''}`,
                              'aria-pressed': active ? 'true' : 'false',
                              title: option.key,
                              onClick: () => {
                                const next = active ? selected.filter((key) => key !== option.key) : [...selected, option.key]
                                updateRow(i, { workspaces: next })
                              },
                              style: chipStyle(active),
                            }, option.label)
                          }),
                        ),
                      )
                    })()
                  : null,
              ),
              h(
                'div',
                { className: 'dsh-row-actions', style: { display: 'flex', alignItems: 'center', gap: '4px', flex: '0 0 auto' } },
                  workspaceOptions.length > 0
                    ? (() => {
                        const selected = rowWorkspacesOf(row)
                        const title = `${t('custom.workspaceMenuTitle')}：${selected.length === 0 ? t('custom.workspaceAll') : selected.join(' / ')}`
                        return h('button', {
                          type: 'button',
                          className: `dsh-row-workspaces${selected.length > 0 ? ' dsh-row-workspaces-bound' : ''}`,
                          title,
                          'aria-label': title,
                          'aria-expanded': wsMenuRow === i ? 'true' : 'false',
                          onClick: () => {
                            setVarMenuRow(null)
                            setWsMenuRow(wsMenuRow === i ? null : i)
                          },
                          style: {
                            border: 0,
                            background: wsMenuRow === i ? 'color-mix(in srgb, CanvasText 8%, transparent)' : 'transparent',
                            color: selected.length > 0 ? 'var(--dsw-alias-state-business-primary, #4d6bfe)' : 'inherit',
                            opacity: selected.length > 0 || wsMenuRow === i ? 0.95 : 0.6,
                            cursor: 'pointer',
                            fontSize: '11px',
                            padding: '4px 5px',
                            borderRadius: '6px',
                            whiteSpace: 'nowrap',
                            flex: '0 0 auto',
                          },
                        }, selected.length === 0 ? t('custom.workspaceAllShort') : `${t('custom.workspaces')}·${selected.length}`)
                      })()
                    : null,
                  /**
                   * `{}`：插变量（两组：自动读取 / 问我）。有「问我」变量时显示个数 `{2}`，悬停列出名字。
                   * 没有光标控件可依赖（不能用 ref/useEffect），所以固定追加到末尾。
                   */
                  (() => {
                    const asks = placeholderNamesOf(row.text)
                    const title = asks.length > 0
                      ? `${t('custom.addVarHint')}\n${t('custom.varsInUse')}${asks.join(' / ')}`
                      : t('custom.addVarHint')
                    return h('button', {
                      type: 'button',
                      className: `dsh-add-var${asks.length > 0 ? ' dsh-var-hint' : ''}`,
                      'data-asks': asks.join('/'),
                      'aria-expanded': varMenuRow === i ? 'true' : 'false',
                      title,
                      'aria-label': title,
                      onClick: () => {
                        setWsMenuRow(null)
                        setVarMenuRow(varMenuRow === i ? null : i)
                      },
                      style: {
                        border: 0,
                        background: varMenuRow === i ? 'color-mix(in srgb, CanvasText 8%, transparent)' : 'transparent',
                        color: asks.length > 0 ? 'var(--dsw-alias-state-business-primary, #4d6bfe)' : 'inherit',
                        opacity: asks.length > 0 || varMenuRow === i ? 0.95 : 0.55,
                        cursor: 'pointer',
                        fontSize: '12px',
                        fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
                        padding: '4px 5px',
                        borderRadius: '6px',
                        whiteSpace: 'nowrap',
                        flex: '0 0 auto',
                      },
                    }, asks.length > 0 ? `{${asks.length}}` : '{}')
                  })(),
                  modeSelect(row.mode, (next) => changeMode(i, row, next), 'dsh-custom-mode'),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-custom-remove',
                      title: t('custom.removeRow'),
                      'aria-label': t('custom.removeRow'),
                      onClick: () => removeRow(i),
                      style: { border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: '14px', padding: '0 4px', flex: '0 0 auto' },
                    },
                    '×',
                  ),
              ),
              )
              return rowNode
            }

            /**
             * 每侧一个「＋ 新按钮」：行列表下方、**左对齐的文字按钮**（Linear / Notion / Fluent 的做法）。
             * 不用整宽虚线框（Ant 的 `block dashed` 是"企业表单加一行"的套路）：它占一整行、视觉最重，
             * 而且虚线在本产品里已经统一表示「占位 / 未完成」，放在这里自相矛盾。
             */
            /**
             * 每侧一个「＋ 新按钮」（2026-11-30 用户定 B+C 合并）：
             * 点一下 = 加一条空白（最常用，保持一次点击）；旁边一个「示例 ▾」下拉，把四个能力示例加进**本区**。
             * 面板里不再有独立的「预设按钮」板块。
             */
            const presetPickIn = (side) => (event) => {
              const key = event?.target?.value
              if (typeof event?.target?.value === 'string') event.target.value = ''
              const preset = PRESET_TEMPLATES.find((item) => item.key === key)
              if (preset) addPreset(preset, side)
            }
            const presetOptionsOf = () => PRESET_TEMPLATES.map((preset) => {
              const exists = rows.some((row) => String(row.label ?? '') === preset.button.label)
              const canAdd = !exists && rows.length < MAX_CUSTOM
              return h(
                'option',
                { key: `preset-${preset.key}`, value: preset.key, disabled: !canAdd },
                `${preset.button.label} — ${exists ? t('custom.presetsAdded') : t(preset.hintKey)}`,
              )
            })
            const addButtonOf = (side, className, dropTargeted) => {
              const title = t(side === 'left' ? 'custom.addLeft' : 'custom.addRight')
              const canAdd = rows.length < MAX_CUSTOM
              return h(
                'div',
                { className: `dsh-add-row dsh-add-row-${side}`, style: { display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' } },
                h(
                  'button',
                  {
                    type: 'button',
                    className,
                    title,
                    'aria-label': title,
                    disabled: !canAdd,
                    onClick: () => addRow(side),
                    style: {
                      ...actionStyle(canAdd),
                      alignSelf: 'flex-start',
                      width: 'auto',
                      height: '30px',
                      marginTop: '4px',
                      marginRight: 0,
                      padding: '0 8px',
                      border: '1px solid transparent',
                      background: 'transparent',
                      color: canAdd ? 'var(--dsw-alias-state-business-primary, #4d6bfe)' : 'inherit',
                      // 空分区且拖到「区末尾」：线画不到行上，用虚线外框标在按钮上（outline 不回流）
                      ...(dropTargeted
                        ? { outline: '2px dashed color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 80%, transparent)', outlineOffset: '-2px' }
                        : null),
                    },
                  },
                  canAdd ? t('custom.add') : t('custom.atLimit'),
                ),
                // 空列表时，示例由顶部的「从示例开始」负责；有按钮后才收成这条下拉（同一件事不摆两个入口）。
                rows.length > 0 && canAdd
                  ? h(
                      'select',
                      {
                        className: 'dsh-preset-select',
                        value: '',
                        title: t('custom.presetsAddHint'),
                        'aria-label': t('custom.presetsAdd'),
                        onChange: presetPickIn(side),
                        style: { ...inputStyle, height: '26px', marginTop: '4px', fontSize: '11px', maxWidth: '150px' },
                      },
                      h('option', { value: '' }, t('custom.presetsAdd')),
                      ...presetOptionsOf(),
                    )
                  : null,
              )
            }

            /** 一个分区：标题 + 说明，然后是行列表；拖到分区标题/空白 = 移到本区末尾，「＋ 新按钮」固定在列表下方。 */
            const sectionOf = (className, title, hint, children, addButton) => {
              const side = className === 'dsh-section-left' ? 'left' : 'right'
              /** 「拖到本区末尾」的插槽标识：和行下标区分开，渲染在行列表之后。 */
              const endSlot = `end:${side}`
              const dropToSection = (event) => {
                event?.preventDefault?.()
                const from = editorDragRow
                editorDragRow = null
                setDropSlot(null)
                setDragFrom(null)
                if (from === null) return
                commitRowMove((current) => {
                  if (from < 0 || from >= current.length) return current
                  const next = current.slice()
                  const [moved] = next.splice(from, 1)
                  next.push(adoptRowKey({ ...moved, side }, moved))
                  return next
                })
              }
              return h(
                'div',
                {
                  className,
                  style: { marginTop: '14px' },
                  // 拖到分区标题、行间空隙、「＋ 新按钮」上都算「落在本区末尾」——和松手后的结果一致，所以这里也画插槽。
                  onDragOver: (event) => {
                    if (editorDragRow === null) return
                    event?.preventDefault?.()
                    setDropSlot(endSlot)
                  },
                  onDrop: dropToSection,
                },
                h(
                  'div',
                  { className: 'dsh-section-head', style: { display: 'flex', alignItems: 'baseline', gap: '8px', minWidth: 0 } },
                  h('span', { className: 'dsh-section-title', style: { fontWeight: 600, whiteSpace: 'nowrap' } }, title),
                  h('span', { className: 'dsh-section-hint', style: { opacity: 0.55, fontSize: '11px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, hint),
                ),
                ...children,
                children.length === 0 && rows.length > 0 ? h('div', { style: { opacity: 0.55, marginTop: '8px' } }, t('custom.empty')) : null,
                typeof addButton === 'function' ? addButton(dropSlot === endSlot && children.length === 0) : addButton,
              )
            }

            const leftRows = []
            const rightRows = []
            rows.forEach((row, i) => {
              const target = sideOfButton(row) === 'left' ? leftRows : rightRows
              target.push(customRowOf(row, i))
            })

            /**
             * 「预设按钮」板块（2026-11-29 用户定，2026-11-30 用户改位置）：四个能力示例。
             * 放在左/右两个分区**之后**（2026-11-30 用户：「把设置里的预设按钮放在左侧和右侧的下面」）：
             * 先看/改自己的按钮列表，往下才是「照着改」的示例。已加过的显示「已添加」且不可点。
             */
            /**
             * 空态引导（2026-11-30 用户定，B+C 合并）：
             * 一条按钮都没有时，四个能力示例在这里直接摆出来（B）；有按钮之后面板里**不再有独立板块**，
             * 示例收进每区「＋ 新按钮」旁边的「示例 ▾」下拉（C）。
             */
            const emptyState = rows.length === 0
              ? h(
                  'div',
                  { className: 'dsh-empty-presets' },
                  h('div', { className: 'dsh-empty-title' }, t('custom.emptyStart')),
                  h(
                    'div',
                    { className: 'dsh-empty-chips', style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '8px' } },
                    ...PRESET_TEMPLATES.map((preset) => h(
                      'button',
                      {
                        key: `empty-${preset.key}`,
                        type: 'button',
                        className: 'dsh-empty-preset',
                        title: t(preset.hintKey),
                        onClick: () => addPreset(preset),
                        style: { ...inputStyle, width: 'auto', height: '28px', padding: '0 10px', borderRadius: '999px', cursor: 'pointer', fontSize: '12px' },
                      },
                      preset.button.label,
                    )),
                  ),
                  h('div', { className: 'dsh-empty-hint', style: { marginTop: '8px', fontSize: '11px', opacity: 0.5 } }, t('custom.emptyHint')),
                )
              : null

            const editor = open
              ? editorLayer(h(
                  React.Fragment,
                  null,
                  h('div', {
                    className: 'dsh-custom-editor-backdrop',
                    'aria-hidden': true,
                    // 2026-11-30 UI 评审 P1：可拖动、非模态的浮层不该「点空白就关」——改坏一行全丢太容易。
                    // 关闭只留 × / 取消 / Esc；节点保留（层级与测试依赖），但不再接收点击。
                    style: {
                      position: 'fixed',
                      top: 0,
                      right: 0,
                      bottom: 0,
                      left: 0,
                      background: 'transparent',
                      pointerEvents: 'none',
                      zIndex: 2147483646,
                    },
                  }),
                  h(
                  'div',
                  { className: 'dsh-custom-editor-panel', style: editorStyle(editorPos), 'data-dsh-editor-panel': '1', 'data-dsh-theme': darkTheme ? 'dark' : 'light' },
                  (toastVisible || presetToast !== '')
                    ? h('div', {
                        className: 'dsh-editor-toast',
                        role: 'status',
                        style: {
                          position: 'absolute',
                          left: '50%',
                          transform: 'translateX(-50%)',
                          top: '-34px',
                          padding: '7px 14px',
                          borderRadius: '999px',
                          background: 'CanvasText',
                          color: 'Canvas',
                          fontSize: '12px',
                          lineHeight: '1.4',
                          whiteSpace: 'nowrap',
                          boxShadow: '0 8px 24px rgba(0,0,0,.35)',
                          pointerEvents: 'none',
                        },
                      }, presetToast !== '' ? presetToast : t('custom.dragToast'))
                    : null,
                  h(
                    'div',
                    {
                      className: 'dsh-custom-editor-header',
                      title: `${t('custom.dragHint')}\n\n${t('custom.hintFull')}`,
                      onPointerDown: onHeaderPointerDown,
                      onPointerMove: onHeaderPointerMove,
                      onPointerUp: endHeaderDrag,
                      onPointerCancel: endHeaderDrag,
                      onDoubleClick: resetEditorPos,
                      style: {
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '14px 16px 10px',
                        borderBottom: '1px solid color-mix(in srgb, CanvasText 12%, transparent)',
                        flex: '0 0 auto',
                        cursor: 'grab',
                        userSelect: 'none',
                        touchAction: 'none',
                      },
                    },
                    h('strong', { style: { fontSize: '13px' } }, t('custom.editorTitle')),
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: '2px' } },
                      resetVisible
                        ? h('button', {
                            type: 'button',
                            className: 'dsh-editor-reset',
                            title: t('custom.resetPos'),
                            'aria-label': t('custom.resetPos'),
                            onClick: resetEditorPos,
                            style: { ...closeStyle, fontSize: '13px' },
                          }, '⟲')
                        : null,
                      h('button', {
                        type: 'button',
                        className: 'dsh-custom-close',
                        title: t('custom.closeTitle'),
                        'aria-label': t('custom.closeTitle'),
                        onClick: () => setOpen(false),
                        style: closeStyle,
                      }, '×'),
                    ),
                  ),
                  h(
                    'div',
                    { style: { padding: '12px 16px', overflowY: 'auto', overflowX: 'hidden', flex: '1 1 auto', minHeight: 0 } },
                    (() => {
                      const pref = editorWs === '' ? null : (workspacePrefs[editorWs] ?? {})
                      const presentation = pref?.presentation === 'menu' ? 'menu' : 'flat'
                      const setPresentation = (next) => setWorkspacePrefs((prev) => ({
                        ...prev,
                        [editorWs]: { ...(prev[editorWs] ?? {}), presentation: next === 'menu' ? 'menu' : 'flat' },
                      }))
                      const setMenuLabel = (value) => setWorkspacePrefs((prev) => {
                        const next = { ...(prev[editorWs] ?? {}), presentation: 'menu' }
                        if (value === '') delete next.menuLabel
                        else next.menuLabel = value
                        return { ...prev, [editorWs]: next }
                      })
                      return h(
                        'div',
                        {
                          className: 'dsh-workspace-bar',
                          style: {
                            display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px',
                            fontSize: '12px', marginBottom: '10px', paddingBottom: '10px',
                            borderBottom: '1px solid color-mix(in srgb, CanvasText 8%, transparent)',
                          },
                        },
                        h('span', { style: { opacity: 0.7, whiteSpace: 'nowrap' } }, t('custom.workspaceScope')),
                        h(
                          'select',
                          {
                            className: 'dsh-workspace-select',
                            value: editorWs,
                            title: t('custom.workspaceEditHint'),
                            'aria-label': t('custom.workspaceScope'),
                            onChange: (event) => {
                              setEditorWs(event?.target?.value ?? '')
                              setWsMenuRow(null)
                            },
                            style: { ...inputStyle, width: 'auto', maxWidth: '200px', padding: '4px 6px', fontSize: '11px' },
                          },
                          h('option', { value: '' }, t('custom.workspaceGlobal')),
                          ...workspaceOptions.map((option) => h('option', { key: `ws-editor-${option.key}`, value: option.key }, option.label)),
                        ),
                        editorWs === '' ? null : h(
                          React.Fragment,
                          null,
                          h('span', { style: { opacity: 0.7, whiteSpace: 'nowrap' } }, t('custom.workspacePresentation')),
                          h(
                            'select',
                            {
                              className: 'dsh-workspace-presentation',
                              value: presentation,
                              'aria-label': t('custom.workspacePresentation'),
                              onChange: (event) => setPresentation(event?.target?.value),
                              style: { ...inputStyle, width: 'auto', padding: '4px 6px', fontSize: '11px' },
                            },
                            h('option', { value: 'flat' }, t('custom.workspaceFlat')),
                            h('option', { value: 'menu' }, t('custom.workspaceMenu')),
                          ),
                          presentation === 'menu'
                            ? h('input', {
                                className: 'dsh-workspace-menu-label',
                                value: pref?.menuLabel ?? '',
                                placeholder: t('custom.workspaceMenuLabelPlaceholder'),
                                'aria-label': t('custom.workspaceMenuLabelPlaceholder'),
                                maxLength: MAX_CUSTOM_LABEL,
                                onChange: (event) => setMenuLabel(event?.target?.value ?? ''),
                                style: { ...inputStyle, width: '150px', padding: '4px 6px', fontSize: '11px' },
                              })
                            : null,
                          h('span', { className: 'dsh-workspace-hint', style: { fontSize: '11px', opacity: 0.55 } },
                            presentation === 'menu' ? t('custom.workspaceMenuHint') : t('custom.workspaceEditHint')),
                        ),
                      )
                    })(),
                    emptyState,
                    sectionOf('dsh-section-left', t('custom.sectionLeft'), t('custom.sectionLeftHint'), leftRows, (targeted) => addButtonOf('left', 'dsh-custom-add-left', targeted)),
                    sectionOf('dsh-section-right', t('custom.sectionRight'), t('custom.sectionRightHint'), rightRows, (targeted) => addButtonOf('right', 'dsh-custom-add-right', targeted)),
                  ),
                  // 「显示选项」（位置 / 按钮大小 / 模型图标）：低频，默认收起在页脚上方，打开面板直接就是按钮列表。
                  displayOpen
                    ? h(
                        'div',
                        { className: 'dsh-display-options', style: { padding: '10px 16px', borderTop: '1px solid color-mix(in srgb, CanvasText 8%, transparent)', flex: '0 0 auto' } },
                    h(
                      'div',
                      { className: 'dsh-editor-settings', style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px 14px', fontSize: '11px' } },
                      h(
                        'div',
                        { className: 'dsh-layout-row', style: { display: 'flex', alignItems: 'center', gap: '6px' } },
                        h('span', { style: { opacity: 0.75, whiteSpace: 'nowrap' } }, t('custom.layoutTitle')),
                        h(
                          'select',
                          {
                            className: 'dsh-layout-select',
                            value: layout,
                            title: t('custom.layoutHint'),
                            onChange: (event) => setLayout(event.target.value),
                            style: { ...inputStyle, padding: '4px 6px' },
                          },
                          h('option', { value: 'below' }, t('custom.layoutBelow')),
                          h('option', { value: 'card' }, t('custom.layoutCard')),
                          h('option', { value: 'bar' }, t('custom.layoutBar')),
                        ),
                      ),
                      h(
                        'div',
                        { className: 'dsh-size-row', style: { display: 'flex', alignItems: 'center', gap: '6px' } },
                        h('span', { style: { opacity: 0.75, whiteSpace: 'nowrap' } }, t('custom.sizeTitle')),
                        h(
                          'select',
                          {
                            className: 'dsh-size-select',
                            value: actionSize,
                            title: t('custom.sizeHint'),
                            onChange: (event) => {
                              const next = SIZES.includes(event.target.value) ? event.target.value : 'standard'
                              setActionSize(next)
                              writeActionSize(next)
                              applyActionSize(next)
                            },
                            style: { ...inputStyle, padding: '4px 6px' },
                          },
                          h('option', { value: 'compact' }, t('custom.sizeCompact')),
                          h('option', { value: 'standard' }, t('custom.sizeStandard')),
                          h('option', { value: 'large' }, t('custom.sizeLarge')),
                        ),
                      ),
                      h(
                        'label',
                        {
                          className: 'dsh-model-compact-row',
                          title: t('custom.modelCompactTitle'),
                          style: { display: 'flex', alignItems: 'center', gap: '6px', opacity: 0.85, cursor: 'pointer', fontSize: '11px', whiteSpace: 'nowrap' },
                        },
                        h('input', {
                          type: 'checkbox',
                          className: 'dsh-model-compact',
                          checked: modelCompact,
                          onChange: (event) => {
                            const next = Boolean(event?.target?.checked)
                            setModelCompact(next)
                            writeModelCompact(next)
                            applyModelCompact(next)
                          },
                        }),
                        h('span', null, t('custom.modelCompact')),
                      ),
                      // 菜单悬停提示开关（默认开）：关掉后不再在展开时显示那段说明。
                      h(
                        'label',
                        {
                          className: 'dsh-menu-tip-row',
                          title: t('custom.menuTipSettingHint'),
                          style: { display: 'flex', alignItems: 'center', gap: '6px', opacity: 0.85, cursor: 'pointer', fontSize: '11px', whiteSpace: 'nowrap' },
                        },
                        h('input', {
                          type: 'checkbox',
                          className: 'dsh-menu-tip-toggle',
                          checked: menuTip,
                          onChange: (event) => {
                            const next = Boolean(event?.target?.checked)
                            setMenuTip(next)
                            writeMenuTip(next)
                          },
                        }),
                        h('span', null, t('custom.menuTipSetting')),
                      ),
                      // 跨会话菜单兜底开关（默认开）：关掉后别的会话写的菜单直接显示选项，不再只给「生成本轮选项」。
                      h(
                        'label',
                        {
                          className: 'dsh-foreign-menu-row',
                          title: t('custom.foreignMenuSettingHint'),
                          style: { display: 'flex', alignItems: 'center', gap: '6px', opacity: 0.85, cursor: 'pointer', fontSize: '11px', whiteSpace: 'nowrap' },
                        },
                        h('input', {
                          type: 'checkbox',
                          className: 'dsh-foreign-menu-toggle',
                          checked: foreignMenuHint,
                          onChange: (event) => {
                            const next = Boolean(event?.target?.checked)
                            setForeignMenuHint(next)
                            writeForeignMenuHint(next)
                          },
                        }),
                        h('span', null, t('custom.foreignMenuSetting')),
                      ),
                    ),
                      )
                    : null,
                  h(
                    'div',
                    {
                      style: {
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        padding: '10px 16px',
                        borderTop: '1px solid color-mix(in srgb, CanvasText 12%, transparent)',
                        flex: '0 0 auto',
                      },
                    },
                    h('button', {
                      type: 'button',
                      className: 'dsh-display-toggle',
                      'aria-expanded': displayOpen ? 'true' : 'false',
                      title: t('custom.displayOptionsHint'),
                      onClick: () => setDisplayOpen(!displayOpen),
                      style: { border: 0, background: 'transparent', color: 'inherit', opacity: displayOpen ? 0.9 : 0.6, cursor: 'pointer', font: 'inherit', fontSize: '12px', padding: '4px 6px', borderRadius: '6px', whiteSpace: 'nowrap', flex: '0 0 auto' },
                    }, `${t('custom.displayOptions')} ${displayOpen ? '▴' : '▾'}`),
                    // 失败原因放页脚（常驻可见）：正文会滚动，报错放正文末尾会被滚出视野。
                    h('div', {
                      className: 'dsh-custom-error',
                      role: 'alert',
                      style: { flex: '1 1 auto', minWidth: 0, color: error === '' ? 'inherit' : 'crimson', opacity: error === '' ? 0.55 : 1, fontSize: '12px', lineHeight: 1.4, wordBreak: 'break-word' },
                    }, error !== ''
                      ? error
                      : (escWarn ? t('custom.unsavedEsc') : (dirty ? t('custom.unsaved') : ''))),
                    h('span', { className: 'dsh-saved-flash', style: { display: savedFlash ? 'inline' : 'none', color: 'var(--dsw-alias-state-business-primary, #4d6bfe)', fontSize: '12px', whiteSpace: 'nowrap' } }, t('custom.saved')),
                    h('button', {
                      type: 'button',
                      className: 'dsh-custom-cancel',
                      title: t('custom.cancelTitle'),
                      'aria-label': t('custom.cancelTitle'),
                      onClick: () => setOpen(false),
                      style: actionStyle(true),
                    }, t('custom.cancel')),
                    h('button', {
                      type: 'button',
                      className: 'dsh-custom-save',
                      title: t('custom.saveTitle'),
                      'aria-label': t('custom.saveTitle'),
                      disabled: saving,
                      onClick: save,
                      style: {
                        ...actionStyle(!saving),
                        background: 'var(--dsw-alias-state-business-primary, #4d6bfe)',
                        color: '#fff',
                        borderColor: 'transparent',
                        opacity: saving ? 0.7 : 1,
                        cursor: saving ? 'progress' : 'pointer',
                      },
                    }, saving ? t('custom.saving') : t('custom.save')),
                  ),
                )))
              : null

            // 按钮按「左侧 / 右侧」分组（位置与动作解耦：左侧也可以放发送按钮）。
            // 「⋮」固定在左侧最前，不参与排序。
            const leftNodes = []
            const rightNodes = []
            for (let i = 0; i < customButtons.length; i++) {
              if (customButtons[i] === null) continue
              if (sideOfButton(buttons[i]) === 'left') leftNodes.push(customButtons[i])
              else rightNodes.push(customButtons[i])
            }
            if (workspaceMenuIndices.length > 0) {
              const trigger = buildWorkspaceMenuTrigger()
              if (trigger !== null) rightNodes.unshift(trigger)
            }

            // 容量：每侧最多显示 MAX_VISIBLE_PER_SIDE 条，其余收进「⋯」面板（面板里可搜索全部动作）。
            const leftVisible = leftNodes.slice(0, MAX_VISIBLE_PER_SIDE)
            const rightVisible = rightNodes.slice(0, MAX_VISIBLE_PER_SIDE)
            const hiddenCount = (leftNodes.length - leftVisible.length) + (rightNodes.length - rightVisible.length)
            const moreButton = hiddenCount > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-more-actions',
                    title: t('custom.allActions'),
                    'aria-label': t('custom.allActions'),
                    onClick: () => {
                      setPanelQuery('')
                      setPanelOpen(true)
                    },
                    style: barActionStyle(true),
                  },
                  `⋯ ${hiddenCount}`,
                )
              : null

            /** 「⋯」面板：搜索框 + 全部动作；点一条 = 执行它（Esc / 点遮罩关闭）。 */
            const panelQueryText = panelQuery.trim().toLowerCase()
            const panelItems = []
            buttons.forEach((item, index) => {
              if (!buttonAppliesToWorkspace(item, currentWsKey)) return
              if (hideForeignMenu(item)) return
              const hay = `${item.label}\n${item.text}`.toLowerCase()
              if (panelQueryText !== '' && !hay.includes(panelQueryText)) return
              panelItems.push({ item, index })
            })
            const actionPanel = panelOpen
              ? editorLayer(h(
                  React.Fragment,
                  null,
                  h('div', {
                    className: 'dsh-action-panel-backdrop',
                    'aria-hidden': true,
                    onClick: () => setPanelOpen(false),
                    style: { position: 'fixed', top: 0, right: 0, bottom: 0, left: 0, background: 'transparent', zIndex: 2147483646 },
                  }),
                  h(
                    'div',
                    {
                      className: 'dsh-action-panel',
                      'data-dsh-action-panel': '1',
                      'data-dsh-theme': darkTheme ? 'dark' : 'light',
                      style: {
                        position: 'fixed',
                        left: '50%',
                        top: '18vh',
                        transform: 'translateX(-50%)',
                        width: 'min(420px, 92vw)',
                        maxHeight: '60vh',
                        display: 'flex',
                        flexDirection: 'column',
                        background: 'Canvas',
                        color: 'CanvasText',
                        border: '1px solid color-mix(in srgb, CanvasText 16%, transparent)',
                        borderRadius: '10px',
                        boxShadow: '0 16px 48px rgba(0,0,0,.35)',
                        zIndex: 2147483647,
                        overflow: 'hidden',
                      },
                    },
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 12px', borderBottom: '1px solid color-mix(in srgb, CanvasText 12%, transparent)' } },
                      h('input', {
                        className: 'dsh-action-panel-search',
                        value: panelQuery,
                        placeholder: t('custom.searchActions'),
                        'aria-label': t('custom.searchActions'),
                        onChange: (e) => setPanelQuery(e?.target?.value ?? ''),
                        onKeyDown: (e) => { if (e?.key === 'Escape') setPanelOpen(false) },
                        style: { ...inputStyle, flex: '1 1 auto' },
                      }),
                      h('button', {
                        type: 'button',
                        className: 'dsh-action-panel-close',
                        title: t('custom.closePanel'),
                        'aria-label': t('custom.closePanel'),
                        onClick: () => setPanelOpen(false),
                        style: closeStyle,
                      }, '×'),
                    ),
                    h(
                      'div',
                      { className: 'dsh-action-panel-list', style: { overflowY: 'auto', padding: '6px' } },
                      ...panelItems.map(({ item, index }) => h(
                        'button',
                        {
                          key: `panel-${index}`,
                          type: 'button',
                          className: 'dsh-panel-action',
                          title: customActionTitle(decodeActionText(item.text)),
                          'aria-label': item.label,
                          // 与动作条按钮一致：点击不夺输入框焦点，保住选区（选区来源要用）。
                          onMouseDown: (event) => {
                            pageSelectionSnapshot = pageSelectionText()
                            event?.preventDefault?.()
                          },
                          onClick: (event) => {
                            flashStatus(`custom-${index}`, executeCustom(item, event, `custom-${index}`))
                            setPanelOpen(false)
                          },
                          style: {
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '8px',
                            width: '100%',
                            padding: '7px 9px',
                            border: 0,
                            borderRadius: '6px',
                            background: 'transparent',
                            color: 'inherit',
                            cursor: 'pointer',
                            font: 'inherit',
                            textAlign: 'left',
                          },
                        },
                        h('span', { className: 'dsh-panel-action-label', style: { fontWeight: 500 } }, item.label),
                        h('span', { className: 'dsh-panel-action-mode', style: { opacity: 0.55, fontSize: '11px', whiteSpace: 'nowrap' } },
                          (modeOfButton(item) === MODE_INSERT ? t('custom.modeInsert') : t('custom.modeSend'))
                          + (sourceOfButton(item) === 'static' ? '' : ` · ${sourceNameOf(sourceOfButton(item))}`)),
                      )),
                      panelItems.length === 0 ? h('div', { style: { opacity: 0.55, padding: '10px 9px' } }, t('custom.noMatchActions')) : null,
                    ),
                  ),
                ))
              : null

            /**
             * 档 6：菜单按钮展开的选项 —— 选项做成和触发按钮同样式的按钮往上叠放。
             * 外框保持**透明**（不要浮层面板）；为了不让背后的聊天文字从按钮里透出来，
             * 展开的按钮自己换成**不透明底色**（primary 混 Canvas，而不是混 transparent）。
             * 位置按按钮的 getBoundingClientRect 算：整叠底边贴按钮上边 6px，
             * 左右边与按钮严格重合；读不到 rect（无 DOM / 老宿主）就退化成居中偏下。
             * 仍是浮层写法：固定定位 + 全屏透明背板 + portal 到 body，点背板关闭。
             */
            const workspaceMenuOpen = menuOpen === WS_MENU_OPEN
            const workspaceMenuOwner = { label: wsMenuLabel, text: '', mode: MODE_SEND, side: 'right', source: 'static' }
            const menuOwnerIndex = typeof menuOpen === 'number' ? menuOpen : -1
            const menuOwner = workspaceMenuOpen
              ? workspaceMenuOwner
              : (menuOwnerIndex >= 0 && menuOwnerIndex < buttons.length ? buttons[menuOwnerIndex] : null)
            /**
             * 会话隔离（2026-11-16 用户定）：方案是**谁写的就归谁**。
             * 打开时若记录的 `session` 不是当前会话，只显示一行「继续」——点它等于说「接着干」，
             * 当前会话的 agent 收到后自然会写新一轮方案，于是自己恢复。
             * 2026-11-22 起这层兜底可在设置里关掉：关掉后不隔离，直接显示那批选项。
             */
            const menuForeign = !workspaceMenuOpen && menuOwner !== null && isForeignMenu(menuOwner)
            const menuIsolated = menuForeign && foreignMenuHint
            // 只展开**当前会话自己**那批选项（按会话各存一节；没有才回退到共享项）。
            const menuSelection = workspaceMenuOpen || menuOwner === null ? { items: [], at: undefined } : menuOptionsOf(menuOwner, currentSid)
            const menuOptions = workspaceMenuOpen
              ? workspaceMenuIndices.map((index) => {
                  const item = buttons[index]
                  return {
                    label: item.label,
                    text: item.text,
                    mode: modeOfButton(item),
                    source: sourceOfButton(item),
                    __item: item,
                  }
                })
              : menuOwner === null
              ? []
              : (menuIsolated
                // 别的会话的选项不给你看；但这一项不是光秃秃一句「继续」——
                // 它同时让当前会话把本轮选项写进这个按钮，点一次就自我恢复（2026-11-16 用户定）。
                ? [{
                    // 标签不能叫「继续」——挡在触发器「继续」下面会读成同一个动作。
                    // 它真正多出来的是「写选项」，标签就写这个；发出去的内容仍是「继续 + 写入指令」。
                    label: t('custom.menuWriteOptions'),
                    text: `${DEFAULT_CONTINUE_TEXT}\\n\\n把这一轮可能的下一步选项写进「${menuOwner.label}」按钮（用 dsh_button 的 set_options，会话 id 会自动填），不要新增按钮。`,
                    mode: MODE_SEND,
                  }]
                : menuSelection.items)
            const menuIsStale = !workspaceMenuOpen && menuOwner !== null && !menuIsolated && menuStaleOf(menuSelection)
            const menuStyleKey = workspaceMenuOpen || menuOwner === null ? 'secondary' : styleOfButton(menuOwner)
            const MENU_MAX_W = 280
            const viewportW = typeof window !== 'undefined' && Number(window.innerWidth) > 0 ? Number(window.innerWidth) : 1024
            const viewportH = typeof window !== 'undefined' && Number(window.innerHeight) > 0 ? Number(window.innerHeight) : 768
            const anchor = menuAnchor
            const menuBoxStyle = anchor === null
              ? {
                  left: '50%',
                  bottom: '18vh',
                  transform: 'translateX(-50%)',
                  width: 'max-content',
                  maxWidth: `min(${MENU_MAX_W}px, calc(100vw - 16px))`,
                  maxHeight: '60vh',
                }
              : (() => {
                  // 宽度 = max(触发按钮宽, 最长标签需要的宽)：等宽在 4 字标签上必然截断（实测「复判漏报」→「复判…」）。
                  // 左边缘仍与按钮对齐，只向右长；超出视口才整体左移。
                  const widestLabel = menuOptions.reduce((max, option) => Math.max(max, Array.from(String(option.label ?? '')).length), 0)
                  const contentW = Math.min(240, Math.max(72, widestLabel * 12 + 28))
                  const boxW = Math.max(1, Math.round(anchor.width), contentW)
                  const left = Math.round(anchor.left)
                  const clampedLeft = Math.max(8, Math.min(left, viewportW - boxW - 8))
                  // 估一下整叠要占多高（每颗按钮约 30px + 2px 间距）：上方放不下、下方更宽裕时**改成向下展开**。
                  const estimatedH = menuOptions.length * 30 + Math.max(0, menuOptions.length - 1) * 2 + (menuIsStale ? 16 : 0) + 2
                  const spaceAbove = Math.max(0, anchor.top - 16)
                  const spaceBelow = Math.max(0, viewportH - (anchor.top + anchor.height) - 16)
                  const flipDown = estimatedH > spaceAbove && spaceBelow > spaceAbove
                  const base = {
                    left: `${clampedLeft}px`,
                    width: `${boxW}px`,
                    minWidth: `${boxW}px`,
                    maxWidth: `${boxW}px`,
                    boxSizing: 'border-box',
                  }
                  if (flipDown) {
                    return {
                      ...base,
                      top: `${Math.round(anchor.top + anchor.height + 6)}px`,
                      maxHeight: `${Math.round(Math.max(140, Math.min(viewportH * 0.6, spaceBelow)))}px`,
                    }
                  }
                  return {
                    ...base,
                    bottom: `${Math.round(Math.max(8, viewportH - anchor.top + 6))}px`,
                    // 往上叠：最远到视口顶部留 16px，别把整叠顶出屏幕
                    maxHeight: `${Math.round(Math.max(140, Math.min(viewportH * 0.6, spaceAbove)))}px`,
                  }
                })()
            const menuPanel = menuOwner === null || menuOptions.length === 0 || (!workspaceMenuOpen && hideForeignMenu(menuOwner))
              ? null
              : editorLayer(h(
                  React.Fragment,
                  null,
                  // **没有全屏背板**：背板的 z-index 盖住了触发按钮，指针一停在按钮上就被判成「移出」
                  // → 180ms 后收起 → 收起后又算「移入」→ 再展开，于是按钮一直跳（2026-11-16 用户实测）。
                  // 收起改由「移出叠 / 选中一项 / 再点一次触发按钮」负责。
                  h(
                    'div',
                    {
                      className: 'dsh-menu-panel dsh-menu-stack',
                      role: 'menu',
                      'aria-label': menuOwner.label,
                      // 移到叠上 → 取消关闭；移出叠 → 安排关闭（悬停展开的配套）。
                      onMouseEnter: () => cancelMenuClose(),
                      onMouseLeave: () => scheduleMenuClose(),
                      style: {
                        position: 'fixed',
                        ...menuBoxStyle,
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'flex-end',
                        gap: '2px',
                        padding: '0',
                        // 外框透明：不要浮层面板，分隔全靠按钮自己的不透明底色。
                        background: 'transparent',
                        zIndex: 2147483647,
                        overflowY: 'auto',
                        overflowX: 'hidden',
                      },
                    },
                    // 只在选项过期时说一句；不铺标题、不画分隔线 —— 主体的那叠按钮才是内容。
                    menuIsStale
                      ? h('div', { className: 'dsh-menu-meta', style: { fontSize: '11px', opacity: 0.6, padding: '0 2px 1px', whiteSpace: 'nowrap' } },
                          `· ${t('custom.menuStaleHint')}`)
                      : null,
                    ...menuOptions.map((option, k) => h(
                      'button',
                      {
                        key: `menu-${k}`,
                        type: 'button',
                        // 和动作条上的按钮同一套类名与外观：看起来就是「同一个按钮的兄弟」。
                        className: `dsh-custom-action dsh-style-${menuStyleKey} dsh-menu-item`,
                        role: 'menuitem',
                        title: customActionTitle(decodeActionText(option.text)),
                        'aria-label': option.label,
                        disabled: !canUse,
                        onMouseDown: (event) => {
                          pageSelectionSnapshot = pageSelectionText()
                          event?.preventDefault?.()
                        },
                        onClick: (event) => {
                          const ownerId = workspaceMenuOpen ? 'workspace-menu' : `custom-${menuOwnerIndex}`
                          setMenuOpen(null)
                          // 执行走与普通按钮同一条路径：选项文字可以带变量、可以走填参面板。
                          const executed = workspaceMenuOpen && option.__item !== undefined
                            ? option.__item
                            : { ...menuOwner, text: option.text, mode: option.mode, source: sourceOfButton(option) }
                          flashStatus(ownerId, executeCustom(executed, event, ownerId))
                        },
                        style: {
                          ...appearanceStyle(menuStyleKey, canUse),
                          width: '100%',
                          minWidth: '0',
                          // 动作条按钮自带 marginRight（横向间隔），竖排里必须去掉；再上 border-box，
                          // 否则 padding + 边框会把宽度顶出容器，右边缘被裁、看起来就「左凸右缺」。
                          marginRight: 0,
                          boxSizing: 'border-box',
                          // 横向内边距收到 6px：叠与触发按钮等宽，按钮标签通常 3 字、选项常 4 字，
                          // 10px 内边距会把「过期策略」压成「过期…」（用户录屏实测）。收到 6px 后 4 字放得下。
                          padding: '0 6px',
                          justifyContent: 'center',
                          // 关键：底色是混 **Canvas** 而不是混 transparent —— 不透明，
                          // 背后的聊天文字不会从按钮里透出来，也就不需要外框垫底。
                          background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 16%, Canvas)',
                          // 与触发按钮区分：触发按钮是半透明淡底，展开的这几颗加一圈内描边（不占布局）。
                          outline: '1px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, #4d6bfe) 38%, transparent)',
                          outlineOffset: '-1px',
                          boxShadow: '0 4px 12px rgba(0,0,0,.22)',
                          opacity: menuIsStale ? 0.8 : 1,
                        },
                      },
                      h('span', { className: 'dsh-menu-item-label', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, option.label),
                      // 不再画「填入」角标：叠本来就只有 60~80px 宽，一个角标 28px 会把标签挤成 1~2 个字
                      // （2026-11-16 用户截图实测：真实样本 →「填」）。发/填的区别放在 title 里。
                    )),
                    // 悬停提示（设置里可关）：说明「点一下发继续、会话结束会把方案放进这一栏」。
                    // 放在叠的左边而不是叠里 —— 叠与按钮等宽，塞进去会被折成窄条。
                    menuTip && anchor !== null && !menuForeign && !workspaceMenuOpen
                      ? h(
                          'div',
                          {
                            className: 'dsh-menu-tip',
                            style: {
                              position: 'fixed',
                              right: `${Math.round(viewportW - Math.round(anchor.left) + 12)}px`,
                              bottom: `${Math.round(Math.max(8, viewportH - anchor.top + 6))}px`,
                              maxWidth: '230px',
                              display: 'flex',
                              alignItems: 'flex-start',
                              gap: '6px',
                              padding: '7px 8px',
                              borderRadius: '8px',
                              background: 'color-mix(in srgb, Canvas 88%, transparent)',
                              color: 'CanvasText',
                              border: '1px solid color-mix(in srgb, CanvasText 10%, transparent)',
                              boxShadow: '0 8px 24px rgba(0,0,0,.22)',
                              fontSize: '11px',
                              lineHeight: 1.55,
                              zIndex: 2147483647,
                            },
                          },
                          h('span', { style: { flex: '1 1 auto', minWidth: 0 } }, t('custom.menuTipText')),
                          h('button', {
                            type: 'button',
                            className: 'dsh-menu-tip-close',
                            title: t('custom.menuTipClose'),
                            'aria-label': t('custom.menuTipClose'),
                            onClick: () => { setMenuTip(false); writeMenuTip(false) },
                            style: { border: 0, background: 'transparent', color: 'inherit', opacity: 0.5, cursor: 'pointer', font: 'inherit', lineHeight: 1, padding: '0 2px' },
                          }, '×'),
                        )
                      : null,
                  )))

            const groupStyle = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '4px', minWidth: 0 }
            /**
             * 模板占位符填参：按钮文字里有 `{{名字}}` 就先进这里，填完才执行。
             * 和「⋯」面板同一套浮层写法（固定定位 + 点背景关闭 + portal 到 body）。
             */
            const fillPanel = fill === null
              ? null
              : editorLayer(h(
                  React.Fragment,
                  null,
                  h('div', {
                    className: 'dsh-fill-backdrop',
                    'aria-hidden': true,
                    onClick: cancelFill,
                    style: { position: 'fixed', top: 0, right: 0, bottom: 0, left: 0, background: 'transparent', zIndex: 2147483646 },
                  }),
                  h(
                    'div',
                    {
                      className: 'dsh-fill-panel',
                      role: 'dialog',
                      'aria-label': t('fill.title'),
                      style: {
                        position: 'fixed',
                        left: '50%',
                        top: '22vh',
                        transform: 'translateX(-50%)',
                        width: 'min(360px, 92vw)',
                        maxHeight: '56vh',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '8px',
                        padding: '12px',
                        background: 'Canvas',
                        color: 'CanvasText',
                        border: '1px solid color-mix(in srgb, CanvasText 16%, transparent)',
                        borderRadius: '10px',
                        boxShadow: '0 16px 48px rgba(0,0,0,.35)',
                        zIndex: 2147483647,
                        overflowY: 'auto',
                      },
                    },
                    h('div', { className: 'dsh-fill-title', style: { fontWeight: 600 } }, t('fill.title')),
                    h('div', { className: 'dsh-fill-hint', style: { fontSize: '12px', opacity: 0.7, lineHeight: 1.5 } }, t('fill.hint')),
                    ...fill.specs.map((spec, index) => h(
                      'label',
                      { key: `fill-${spec.name}`, style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' } },
                      h('span', { style: { opacity: 0.75 } }, spec.name),
                      // `{{名字|A|B}}`：候选做成可点芯片 —— 点一下即选中，输入框跟着回填；仍可手改。
                      spec.options.length === 0 ? null : h(
                        'div',
                        { className: 'dsh-fill-chips', style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
                        ...spec.options.map((option) => {
                          const active = (fillValues[spec.name] ?? '') === option
                          return h('button', {
                            key: `fill-chip-${spec.name}-${option}`,
                            type: 'button',
                            className: `dsh-fill-chip${active ? ' dsh-fill-chip-active' : ''}`,
                            'data-chip-name': spec.name,
                            'aria-pressed': active ? 'true' : 'false',
                            onClick: () => setFillValues((prev) => ({ ...prev, [spec.name]: option })),
                            style: {
                              padding: '4px 10px',
                              borderRadius: '999px',
                              border: active
                                ? '1px solid color-mix(in srgb, CanvasText 88%, transparent)'
                                : '1px solid color-mix(in srgb, CanvasText 22%, transparent)',
                              background: active ? 'color-mix(in srgb, CanvasText 16%, transparent)' : 'transparent',
                              color: 'inherit',
                              font: 'inherit',
                              fontSize: '12px',
                              lineHeight: 1.4,
                              cursor: 'pointer',
                            },
                          }, option)
                        }),
                      ),
                      // 没有候选 = 自由文本：用多行输入（清单类要能一行一条；Shift+Enter 换行，Enter 执行）
                      spec.options.length === 0
                        ? h('textarea', {
                            className: 'dsh-fill-input dsh-fill-textarea',
                            value: fillValues[spec.name] ?? '',
                            rows: 4,
                            autoFocus: index === 0,
                            'data-placeholder-name': spec.name,
                            placeholder: t('fill.multilineHint'),
                            onChange: (event) => {
                              const value = event?.target?.value ?? ''
                              setFillValues((prev) => ({ ...prev, [spec.name]: value }))
                            },
                            onKeyDown: onFillKeyDown,
                            style: { ...inputStyle, width: '100%', minHeight: '72px', resize: 'vertical', font: 'inherit', lineHeight: 1.5 },
                          })
                        : h('input', {
                            className: 'dsh-fill-input',
                            value: fillValues[spec.name] ?? '',
                            autoFocus: index === 0,
                            'data-placeholder-name': spec.name,
                            onChange: (event) => {
                              const value = event?.target?.value ?? ''
                              setFillValues((prev) => ({ ...prev, [spec.name]: value }))
                            },
                            onKeyDown: onFillKeyDown,
                            style: { ...inputStyle, width: '100%' },
                          }),
                    )),
                    h(
                      'div',
                      { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '2px' } },
                      h('button', {
                        type: 'button',
                        className: 'dsh-fill-cancel',
                        onClick: cancelFill,
                        style: {
                          padding: '6px 12px',
                          border: '1px solid color-mix(in srgb, CanvasText 20%, transparent)',
                          borderRadius: '6px',
                          background: 'transparent',
                          color: 'inherit',
                          font: 'inherit',
                          cursor: 'pointer',
                        },
                      }, t('fill.cancel')),
                      h('button', {
                        type: 'button',
                        className: 'dsh-fill-ok',
                        onClick: submitFill,
                        style: {
                          padding: '6px 12px',
                          border: 0,
                          borderRadius: '6px',
                          background: 'color-mix(in srgb, CanvasText 88%, transparent)',
                          color: 'Canvas',
                          font: 'inherit',
                          cursor: 'pointer',
                        },
                      }, t('fill.ok')),
                    ),
                  ),
                ))
            if (kind === 'left') {
              return h(React.Fragment, null, h('div', { className: 'dsh-action-bar-insert', style: groupStyle }, manage, ...leftVisible, moreButton), editor, actionPanel, fillPanel, menuPanel)
            }
            if (kind === 'right') {
              // 控制行的发送类在**另一格组件**里：填参面板 / 菜单面板也要挂一份，否则右侧按钮点了没反应。
              return h(
                React.Fragment,
                null,
                h('div', { className: 'dsh-action-bar-send', style: { ...groupStyle, justifyContent: 'flex-end' } }, ...rightVisible),
                fillPanel,
                menuPanel,
              )
            }

            const host = actionRowHost(layout)
            const row = h(
              'div',
              {
                className: 'dsh-action-row',
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '12px',
                  width: host !== null ? '100%' : 'calc(100% - 2 * var(--dsh-composer-side-clearance, 0px))',
                  maxWidth: 'var(--dsh-composer-card-max-width, 100%)',
                  margin: '0 auto',
                  marginTop: host !== null && layout !== 'card' ? '6px' : 0,
                },
              },
              h('div', { className: 'dsh-action-row-insert', style: groupStyle }, manage, ...leftVisible, moreButton),
              h('div', { className: 'dsh-action-row-send', style: { ...groupStyle, justifyContent: 'flex-end', marginLeft: 'auto' } }, ...rightVisible),
            )
            const rowLayer = host !== null && typeof ReactDOM?.createPortal === 'function'
              ? ReactDOM.createPortal(row, host)
              : row

            return h(React.Fragment, null, rowLayer, editor, actionPanel, fillPanel, menuPanel)
          }
          return ActionPanel
        }

        /** 注册一个组件到指定插槽；返回 disposer。`id` 是这个格子的键（同插槽两格必须不同）。 */
        function seat(slot, id, order, Component) {
          const dispose = ctx.slots.inject(slot, () =>
            ctx.slots.register(
              { name: slot, id, order },
              function Seat() {
                return h(Boundary, null, h(Component, null))
              },
            ),
          )
          if (typeof ctx.effect === 'function') {
            ctx.effect(() => dispose, `${NAMESPACE}: ${id}`)
          }
          return dispose
        }

        let currentLayout = readActionLayout()
        let seats = []

        function clearSeats() {
          for (const item of seats) {
            try { item.dispose() } catch { /* 已经卸掉就算了 */ }
          }
          seats = []
          removeActionHosts()
        }

        /** 注册当前布局的格子：below/card 一格 dock；bar 两格（input.left + input.right）。 */
        function applyLayout(mode, persist = true) {
          currentLayout = mode
          if (persist) writeActionLayout(mode)
          clearSeats()
          if (mode === 'bar') {
            seats.push({ id: ID_INSERT, dispose: seat(SLOT_INSERT, ID_INSERT, ORDER_INSERT, makeActionPanel(ctx, 'left', mode, setActionLayout, () => refreshRightSeat())) })
            seats.push({ id: ID_SEND, dispose: seat(SLOT_SEND, ID_SEND, ORDER_SEND, makeActionPanel(ctx, 'right', mode, setActionLayout)) })
          } else {
            seats.push({ id: ID_ACTIONS, dispose: seat(SLOT_DOCK, ID_ACTIONS, ORDER_DOCK, makeActionPanel(ctx, 'dock', mode, setActionLayout)) })
          }
        }

        /** 编辑器里的位置下拉：切换即生效（localStorage 记住）。 */
        function setActionLayout(mode) {
          if (!LAYOUTS.includes(mode) || mode === currentLayout) return
          applyLayout(mode)
        }

        /** 控制行模式保存后，另一侧那格是独立组件；重挂一次让它读新配置。 */
        function refreshRightSeat() {
          if (currentLayout !== 'bar') return
          const entry = seats.find((item) => item.id === ID_SEND)
          if (entry) {
            try { entry.dispose() } catch { /* 已经卸掉就算了 */ }
          }
          const dispose = seat(SLOT_SEND, ID_SEND, ORDER_SEND, makeActionPanel(ctx, 'right', 'bar', setActionLayout))
          if (entry) entry.dispose = dispose
          else seats.push({ id: ID_SEND, dispose })
        }

        applyLayout(currentLayout, false)
        applyModelCompact(readModelCompact())
        applyActionSize(readActionSize())

        // 预热配置：动作行首帧就能拿到自己的按钮；失败由 ensure 内部降级为空配置。
        ensureCustomButtons()
      },
      /** 仅供单测的纯函数（不是公开 API，宿主不读）。 */
      __internals: { blankCustomRow, moveRow, moveInSection, sectionNeighbor, validateCustomRows, sendText, sendDraftText, insertAtCaret, formatQuoted, migrateLegacyQuote, quoteVarNameOf, decodeActionText, resolveActionText, readSourceText, lastUserMessage, lastAssistantMessage, sessionTitleOf, modelNameOf, nowText, pickString, assistantMessageText, selectionText, userMessageText, contentText, sourceOfButton, modeOfButton, isFillMode, PRESET_TEMPLATES, placeholderSpecsOf, placeholderNamesOf, editorRowOf, storedRowOf, resolveBuiltinVars, fillPlaceholders, clipboardSpansOf, detectToClipboardOffset, clipboardRangeOf, draftAfterSplice, MAX_CUSTOM, MAX_MENU_ITEMS, MAX_MENU_SESSIONS, menuItemsOf, menuSessionsOf, menuModelOf, menuOptionsOf, isMenuButton, menuStaleOf, invalidateCustomButtons, refreshCustomButtons, subscribeCustomButtons, subscribeProposals, broadcastCustomButtons, saveCustomButtons, configKeyOf, clampEditorPos, readEditorPos, writeEditorPos, detectDarkTheme, normalizeConfig, normalizeWorkspacePath, normalizeWorkspaceList, normalizeWorkspacePrefs, buttonAppliesToWorkspace, workspaceRowsOf, currentWorkspaceOf, subscribeWorkspacePrefs },
    }
  },
})
