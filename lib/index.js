/**
 * dsh-button —— 宿主半部。
 *
 * v1.2.3：只保留「自定义按钮」的配置读写（`GET/POST /api/dsh-button/buttons`）。
 * **「收口」已删除**：它 spawn 外部 `closeout` CLI，对没装该 CLI 的用户是坏格子；
 * 需要类似能力时，自己配一条自定义按钮把文字发给会话即可。
 *
 * 为什么配置要放在宿主：renderer 没有文件系统权限，配置又要能**手改、备份、跨端共用**，
 * 所以唯一事实源是一个 JSON 文件（见 `lib/buttons.js`），客户端只经这条路由读写它。
 *
 * 路由的准入走宿主自己的 `ctx.connection.requestRejection`：Host/Origin 栅栏 + 浏览器登录 cookie，
 * 是这个进程里「谁在调」的权威判断。再叠 loopback + 同源两道纵深防御；不碰凭据、不出外网。
 */
import { ROUTE as BUTTONS_ROUTE, loadConfig, saveConfig, validateConfig } from './buttons.js'

/** 稳定插件名（必须与 `cordis.patch.yml` 的 insert id 一致）。 */
export const name = 'dsh-button'

/** 宿主侧需要 webServer 注册路由，connection 做访问检查。 */
export const inject = ['webServer', 'connection']

const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/

function writeJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/**
 * 只接受**通过 DSH 访问检查 + 本机 + 同源**的请求。`methods` 是允许的方法（默认只 POST）。
 *
 * 第一道是 `ctx.connection.requestRejection`：宿主自己的 Host/Origin 栅栏 + 浏览器登录凭证。
 * 少了它，浏览器里**任意一个网页**都能向 127.0.0.1 的这条路由发请求（打击面是「读配置」和「写配置」）——
 * 2026-11-24 市场维护者 fkysly 在 PR #18241 上指出的正是这一条。
 * 后两道是纵深防御：loopback 挡经由网卡暴露进来的调用，同源挡 Origin 头对不上的页面请求。
 */
function guard(ctx, req, res, methods = ['POST']) {
  const rejection = ctx.connection.requestRejection(req)
  if (rejection !== undefined) {
    const unauthorized = rejection === 401
    writeJson(res, rejection, {
      ok: false,
      code: unauthorized ? 'unauthorized' : 'forbidden',
      message: unauthorized ? 'request needs an authenticated DSH session' : 'request rejected by the DSH access check',
    })
    return false
  }
  const addr = req.socket?.remoteAddress ?? ''
  if (!LOOPBACK.test(addr)) {
    writeJson(res, 403, { ok: false, code: 'forbidden', message: 'dsh-button routes are loopback-only' })
    return false
  }
  if (!methods.includes(req.method)) {
    writeJson(res, 405, { ok: false, code: 'method-not-allowed', message: `method not allowed: ${req.method ?? ''}` })
    return false
  }
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin !== '') {
    let host = null
    try {
      host = new URL(origin).host
    } catch {
      host = null
    }
    if (host === null || host !== req.headers.host) {
      writeJson(res, 403, { ok: false, code: 'cross-origin', message: 'cross-origin request rejected' })
      return false
    }
  }
  return true
}

/**
 * 读一个**有上限**的 JSON body；空体返回 null，超限返回 `{ tooLarge: true }`。
 *
 * 上限为什么是 1 MB（2026-12-02 安全审计 F-5）：原来的 16 KB 小于**合法配置的上界** ——
 * 40 条按钮 × 500 字（中文 3 字节）+ 每条 8 个菜单项 × 500 字 ≈ 180 KB。
 * 也就是说配置涨到三十来条满长按钮后，设置面板的每一次保存都会被这里截断丢弃，
 * 报错还落成「配置必须是数组」这种误导文案，用户会以为插件坏了。
 * 现在按「工具能写出来的，UI 一定也能存回去」取 1 MB（远大于上界，不是拍脑袋的 16 KB）。
 */
const MAX_BODY_BYTES = 1024 * 1024

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) {
      req.destroy()
      return { tooLarge: true }
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export function apply(ctx) {
  /** 自定义按钮配置：读（GET）/ 写（POST）。 */
  const buttonsHandler = async (req, res) => {
    if (!guard(ctx, req, res, ['GET', 'POST'])) return
    if (req.method === 'GET') {
      const loaded = loadConfig()
      if (!loaded.ok) {
        writeJson(res, 500, { ok: false, code: 'bad-config', message: loaded.message })
        return
      }
      writeJson(res, 200, { ok: true, buttons: loaded.buttons, hidden: loaded.hidden, presets: loaded.presets, proposals: loaded.proposals ?? {}, defaults: loaded.exists === false, path: loaded.path })
      return
    }
    const body = await readJsonBody(req)
    // 超限要报**自己的**错误码，别掉进 validateConfig 的「配置必须是数组」（那是误导，见 MAX_BODY_BYTES 注释）。
    if (body !== null && typeof body === 'object' && body.tooLarge === true) {
      writeJson(res, 413, {
        ok: false,
        code: 'payload-too-large',
        message: `配置超过 ${Math.round(MAX_BODY_BYTES / 1024)} KB 上限，已被拒绝；请减少按钮数量或缩短文字`,
      })
      return
    }
    const checked = validateConfig(body)
    if (!checked.ok) {
      writeJson(res, 400, { ok: false, code: 'bad-buttons', message: checked.message })
      return
    }
    const saved = saveConfig(checked.buttons, checked.hidden, checked.presets)
    if (!saved.ok) {
      writeJson(res, 500, { ok: false, code: 'write-failed', message: saved.message })
      return
    }
    writeJson(res, 200, { ok: true, buttons: checked.buttons, hidden: checked.hidden, presets: checked.presets, proposals: checked.proposals ?? {}, defaults: false, path: saved.path })
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: BUTTONS_ROUTE, handler: buttonsHandler }),
    'dsh-button: buttons route',
  )
}

export default { name, inject, apply }
