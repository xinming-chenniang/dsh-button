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
 * 路由的准入走宿主自己的判断，两条路都留着（`guard()` 里说明）：
 *   - 新宿主（>= 0.2.2-rc.2）：路由声明 `auth: 'required'`，WebServer 在 handler 之前完成
 *     Host/Origin 栅栏与浏览器凭证检查，把通过的 Peer 作为第三个参数交进来；
 *   - 老宿主：`ctx.connection.requestRejection` 仍在，照旧问它。
 * 准入之后**只认 owner**（非 owner Peer 即使已登录也拒绝），再叠同源 / 方法两道纵深防御。
 * 不再要求来源地址是 loopback —— 远程访问服务器上的 DSH 时，浏览器请求的 remoteAddress
 * 是客户端的网卡地址，旧限制会把它们全部挡在 403，服务器上的按钮就用不了了。
 * 不碰凭据、不出外网。
 */
import { ROUTE as BUTTONS_ROUTE, MAX_BODY_BYTES, loadConfig, saveConfig, validateConfig } from './buttons.js'

/** 稳定插件名（必须与 `cordis.patch.yml` 的 insert id 一致）。 */
export const name = 'dsh-button'

/** 宿主侧需要 webServer 注册路由；connection 只在老宿主上还要用来做访问检查。 */
export const inject = ['webServer', 'connection']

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
 * 只接受**通过 DSH 访问检查 + owner + 同源**的请求。`methods` 是允许的方法（默认只 POST）。
 *
 * 第一道是 DSH 自己的准入，按宿主版本走两条路：
 *
 *   - 老宿主（< 0.2.2-rc.2）有 `ctx.connection.requestRejection`：它做 Host/Origin 栅栏 + 浏览器登录
 *     凭证检查，是「谁在调」的权威判断，照旧问它。
 *   - 新宿主删掉了这个方法（升级指引 v0.2.2-rc.2/connection-page-peer 第 5 条），准入搬到 WebServer：
 *     路由声明 `auth: 'required'` 后，没通过检查的请求在 handler 之前就被 401/403 挡掉，
 *     通过的会话以 `peer`（第三个参数）交进来。**再调用 `requestRejection` 会直接抛 TypeError，
 *     整条 handler 被宿主兜成 400 Bad Request** —— 这正是 0.2.3 上按钮配置读不出来的原因。
 *
 * 少了这一道，浏览器里**任意一个网页**都能向宿主路由发请求（打击面是「读配置」和「写配置」）——
 * 2026-11-24 市场维护者 fkysly 在 PR #18241 上指出的正是这一条。
 * `auth: 'required'` 只要求「有一个活着的 Peer」，不区分 owner 与远程只读等非 owner；
 * 按钮配置的读写只给 owner（见下面 `peer.principal` 检查）。
 *
 * **不再按来源地址卡 loopback**：远程访问服务器上的 DSH 时，`remoteAddress` 是客户端的网卡地址
 * （经反向代理时也可能是别的中间地址），旧限制会把远程 owner 一起挡成 403，按钮在服务器 DSH 上不可用。
 * 访问安全靠上面的宿主准入（Host/Origin 栅栏 + 登录凭证）+ owner 检查；同源 / 方法仍是纵深防御。
 */
function guard(ctx, req, res, peer, methods = ['POST']) {
  const legacyReject = ctx.connection?.requestRejection
  if (typeof legacyReject === 'function') {
    const rejection = legacyReject.call(ctx.connection, req)
    if (rejection !== undefined) {
      const unauthorized = rejection === 401
      writeJson(res, rejection, {
        ok: false,
        code: unauthorized ? 'unauthorized' : 'forbidden',
        message: unauthorized ? 'request needs an authenticated DSH session' : 'request rejected by the DSH access check',
      })
      return false
    }
  } else if (peer === undefined) {
    // `auth: 'required'` 保证走不到这里；留着是纵深防御，不把「没 Peer」当成放行。
    writeJson(res, 401, { ok: false, code: 'unauthorized', message: 'request needs an authenticated DSH session' })
    return false
  }
  // 新宿主把已认证的 Peer 交进来；非 owner（例如远程只读会话）不能读写按钮配置。
  // 老宿主不交 Peer，准入结论由它自己的 requestRejection 负全责（上面的第一道闸）。
  if (peer !== undefined && peer?.principal?.kind !== 'owner') {
    writeJson(res, 403, { ok: false, code: 'forbidden', message: 'dsh-button routes are owner-only' })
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
 * 读一个**有上限**的 JSON body。上限与 `saveConfig` 共用 `MAX_BODY_BYTES`（别在这里另写一个数）。
 *
 * 返回 `{ ok, value }` 或 `{ ok: false, code, message }` —— 超限与"不是 JSON"要分开报，
 * 否则用户看到的是「配置必须是数组」这种误导文案（2026-12-02 安全审计 F-5）。
 * 空体不算错：`value` 为 `null`，交给 `validateConfig` 按"配置无效"报。
 */
async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) {
      req.destroy()
      return {
        ok: false,
        code: 'payload-too-large',
        message: `请求体超过 ${maxBytes} 字节上限（配置合法上界约 550 KB，已留余量）`,
      }
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return { ok: true, value: null }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, code: 'bad-json', message: '请求体不是合法 JSON' }
  }
}

export function apply(ctx) {
  /** 自定义按钮配置：读（GET）/ 写（POST）。 */
  const buttonsHandler = async (req, res, peer) => {
    if (!guard(ctx, req, res, peer, ['GET', 'POST'])) return
    if (req.method === 'GET') {
      const loaded = loadConfig()
      if (!loaded.ok) {
        writeJson(res, 500, { ok: false, code: 'bad-config', message: loaded.message })
        return
      }
      writeJson(res, 200, { ok: true, buttons: loaded.buttons, hidden: loaded.hidden, presets: loaded.presets, proposals: loaded.proposals ?? {}, defaults: loaded.exists === false, path: loaded.path })
      return
    }
    const bodyRead = await readJsonBody(req)
    if (!bodyRead.ok) {
      writeJson(res, bodyRead.code === 'payload-too-large' ? 413 : 400, {
        ok: false,
        code: bodyRead.code,
        message: bodyRead.message,
      })
      return
    }
    const checked = validateConfig(bodyRead.value)
    if (!checked.ok) {
      writeJson(res, 400, { ok: false, code: 'bad-buttons', message: checked.message })
      return
    }
    const saved = saveConfig(checked.buttons, checked.hidden, checked.presets)
    if (!saved.ok) {
      writeJson(res, saved.code === 'payload-too-large' ? 413 : 500, {
        ok: false,
        code: saved.code ?? 'write-failed',
        message: saved.message,
      })
      return
    }
    writeJson(res, 200, { ok: true, buttons: checked.buttons, hidden: checked.hidden, presets: checked.presets, proposals: checked.proposals ?? {}, defaults: false, path: saved.path })
  }

  ctx.effect(
    // `auth: 'required'` 是新宿主的准入声明（默认值也是它，写出来是为了不依赖默认值）；
    // 老宿主不认识这个字段，会忽略它，走 `guard()` 里的 requestRejection。
    () => ctx.webServer.register({ kind: 'exact', path: BUTTONS_ROUTE, auth: 'required', handler: buttonsHandler }),
    'dsh-button: buttons route',
  )
}

export default { name, inject, apply }
