/**
 * WeChat ClawBot (iLink) HTTP protocol client.
 *
 * Protocol reference: Tencent/openclaw-weixin `docs/protocol_zh_CN.md` (MIT).
 * Only the endpoints needed for QR pairing, long-poll message intake and text/media send
 * are implemented here.
 */

import crypto from 'node:crypto'

export const DEFAULT_API_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const QR_API_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const DEFAULT_CHANNEL_VERSION = '2.4.10'
export const DEFAULT_BOT_AGENT = 'DSH/1.0.0'
export const ILINK_APP_ID = 'bot'
export const DEFAULT_BOT_TYPE = '3'
export const QR_LONG_POLL_TIMEOUT_MS = 35_000
export const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000
export const DEFAULT_API_TIMEOUT_MS = 15_000

const LOSSLESS_ID_FIELDS = new Set(['message_id', 'msg_id', 'svr_id'])

/** iLink-App-ClientVersion = 0x00MMNNPP encoded as decimal string. */
export function buildClientVersion(version) {
  const [major = 0, minor = 0, patch = 0] = String(version).split('.').map(part => parseInt(part, 10))
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff)
}

export function buildBaseInfo(channelVersion = DEFAULT_CHANNEL_VERSION, botAgent = DEFAULT_BOT_AGENT) {
  return { channel_version: channelVersion, bot_agent: botAgent }
}

function randomWechatUin() {
  return Buffer.from(String(crypto.randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64')
}

function baseHeaders(options = {}) {
  const headers = {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(buildClientVersion(options.channelVersion ?? DEFAULT_CHANNEL_VERSION)),
  }
  if (options.routeTag) headers.SKRouteTag = options.routeTag
  return headers
}

function authHeaders(options = {}) {
  return {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': randomWechatUin(),
    ...baseHeaders(options),
    ...options.token ? { Authorization: `Bearer ${options.token}` } : {},
  }
}

function withRouteTag(url, routeTag) {
  if (!routeTag) return url
  const target = new URL(url)
  target.searchParams.set('_cradle_hostname', routeTag.startsWith('g') ? routeTag : `g${routeTag}`)
  return target.toString()
}

function combineSignals(internal, external) {
  if (!external) return { signal: internal?.signal, cleanup: () => {} }
  if (!internal) return { signal: external, cleanup: () => {} }
  if (external.aborted) {
    internal.abort(external.reason)
    return { signal: internal.signal, cleanup: () => {} }
  }
  const forward = () => internal.abort(external.reason)
  external.addEventListener('abort', forward, { once: true })
  return { signal: internal.signal, cleanup: () => external.removeEventListener('abort', forward) }
}

/** JSON.parse that quotes uint64 id fields before precision loss. */
export function parseWeixinApiJson(rawText) {
  if (!rawText || !rawText.trim()) {
    throw new Error('Weixin API returned an empty response body')
  }
  let output = ''
  let index = 0
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++]
      continue
    }
    const stringStart = index
    index++
    let escaped = false
    while (index < rawText.length) {
      const char = rawText[index++]
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') break
    }
    const stringToken = rawText.slice(stringStart, index)
    output += stringToken
    let cursor = index
    while (/\s/.test(rawText[cursor] ?? '')) cursor++
    if (rawText[cursor] !== ':') continue
    let key
    try {
      key = JSON.parse(stringToken)
    } catch {
      continue
    }
    if (typeof key !== 'string' || !LOSSLESS_ID_FIELDS.has(key)) continue
    output += rawText.slice(index, cursor + 1)
    cursor++
    while (/\s/.test(rawText[cursor] ?? '')) output += rawText[cursor++]
    const numberStart = cursor
    if (rawText[cursor] === '-') cursor++
    while (/\d/.test(rawText[cursor] ?? '')) cursor++
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === '-')) {
      output += `"${rawText.slice(numberStart, cursor)}"`
      index = cursor
    } else {
      index = numberStart
    }
  }
  return JSON.parse(output)
}

export async function apiPostFetch(params) {
  const base = (params.baseUrl ?? DEFAULT_API_BASE_URL).replace(/\/?$/, '/')
  const url = withRouteTag(new URL(params.endpoint, base).toString(), params.routeTag)
  const controller = params.timeoutMs !== undefined ? new AbortController() : undefined
  const timer = controller !== undefined && params.timeoutMs > 0
    ? setTimeout(() => controller.abort(), params.timeoutMs)
    : undefined
  const { signal, cleanup } = combineSignals(controller, params.abortSignal)
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: authHeaders(params),
      body: params.body,
      ...signal ? { signal } : {},
    })
    const rawText = await response.text()
    if (!response.ok) throw new Error(`${params.label ?? 'POST'} ${response.status}: ${rawText.slice(0, 400)}`)
    return rawText
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    cleanup()
  }
}

export async function apiGetFetch(params) {
  const base = (params.baseUrl ?? DEFAULT_API_BASE_URL).replace(/\/?$/, '/')
  const url = withRouteTag(new URL(params.endpoint, base).toString(), params.routeTag)
  const controller = params.timeoutMs !== undefined ? new AbortController() : undefined
  const timer = controller !== undefined && params.timeoutMs > 0
    ? setTimeout(() => controller.abort(), params.timeoutMs)
    : undefined
  const { signal, cleanup } = combineSignals(controller, params.abortSignal)
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: baseHeaders(params),
      ...signal ? { signal } : {},
    })
    const rawText = await response.text()
    if (!response.ok) throw new Error(`${params.label ?? 'GET'} ${response.status}: ${rawText.slice(0, 400)}`)
    return rawText
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    cleanup()
  }
}

/** Step 1 of QR pairing: request a bot binding QR code. */
export async function fetchQrCode(params = {}) {
  const body = {
    local_token_list: params.localTokenList ?? [],
    ...params.verifyPin ? { bot_spam_business_data: Buffer.from('{"verify_pin":1}', 'utf8').toString('base64') } : {},
    ...params.botSpamTicket ? { bot_spam_ticket: params.botSpamTicket } : {},
  }
  const raw = await apiPostFetch({
    baseUrl: QR_API_BASE_URL,
    endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(params.botType ?? DEFAULT_BOT_TYPE)}`,
    body: JSON.stringify(body),
    channelVersion: params.channelVersion,
    routeTag: params.routeTag,
    label: 'fetchQrCode',
    abortSignal: params.signal,
  })
  const result = JSON.parse(raw)
  if (!result.qrcode || !result.qrcode_img_content) {
    throw new Error('Weixin did not return a binding QR code')
  }
  return result
}

/** Step 2 of QR pairing: long-poll QR status. Network errors count as `wait`. */
export async function pollQrStatus(params) {
  let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(params.qrcode)}`
  if (params.verifyCode) endpoint += `&verify_code=${encodeURIComponent(params.verifyCode)}`
  try {
    const raw = await apiGetFetch({
      baseUrl: params.baseUrl ?? QR_API_BASE_URL,
      endpoint,
      timeoutMs: QR_LONG_POLL_TIMEOUT_MS,
      channelVersion: params.channelVersion,
      routeTag: params.routeTag,
      label: 'pollQrStatus',
      abortSignal: params.signal,
    })
    return JSON.parse(raw)
  } catch (error) {
    if (params.signal?.aborted) throw error
    if (error instanceof Error && error.name === 'AbortError') return { status: 'wait' }
    return { status: 'wait' }
  }
}

/** Long-poll inbound messages. Client-side timeout returns an empty page. */
export async function getUpdates(params) {
  const timeout = params.timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS
  try {
    const raw = await apiPostFetch({
      baseUrl: params.baseUrl,
      endpoint: 'ilink/bot/getupdates',
      body: JSON.stringify({
        get_updates_buf: params.getUpdatesBuf ?? '',
        base_info: buildBaseInfo(params.channelVersion, params.botAgent),
      }),
      token: params.token,
      timeoutMs: timeout,
      channelVersion: params.channelVersion,
      routeTag: params.routeTag,
      abortSignal: params.signal,
      label: 'getUpdates',
    })
    return parseWeixinApiJson(raw)
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return { ret: 0, msgs: [], get_updates_buf: params.getUpdatesBuf }
    }
    throw error
  }
}

/** Send one outbound message to a WeChat user or group. */
export async function sendMessage(params) {
  const raw = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: 'ilink/bot/sendmessage',
    body: JSON.stringify({
      ...params.body,
      base_info: buildBaseInfo(params.channelVersion, params.botAgent),
    }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
    channelVersion: params.channelVersion,
    routeTag: params.routeTag,
    abortSignal: params.signal,
    label: 'sendMessage',
  })
  const response = parseWeixinApiJson(raw)
  if (response.ret && response.ret !== 0) {
    throw new Error(`sendMessage ret=${response.ret} errmsg=${response.errmsg ?? '(none)'}`)
  }
  return response
}

export async function getUploadUrl(params) {
  const raw = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: 'ilink/bot/getuploadurl',
    body: JSON.stringify({
      ...params.body,
      base_info: buildBaseInfo(params.channelVersion, params.botAgent),
    }),
    token: params.token,
    timeoutMs: params.timeoutMs ?? DEFAULT_API_TIMEOUT_MS,
    channelVersion: params.channelVersion,
    routeTag: params.routeTag,
    abortSignal: params.signal,
    label: 'getUploadUrl',
  })
  return JSON.parse(raw)
}

export async function getConfig(params) {
  const raw = await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: 'ilink/bot/getconfig',
    body: JSON.stringify({
      ilink_user_id: params.ilinkUserId,
      context_token: params.contextToken,
      base_info: buildBaseInfo(params.channelVersion, params.botAgent),
    }),
    token: params.token,
    timeoutMs: 10_000,
    channelVersion: params.channelVersion,
    routeTag: params.routeTag,
    abortSignal: params.signal,
    label: 'getConfig',
  })
  return JSON.parse(raw)
}

export async function sendTyping(params) {
  await apiPostFetch({
    baseUrl: params.baseUrl,
    endpoint: 'ilink/bot/sendtyping',
    body: JSON.stringify({
      ...params.body,
      base_info: buildBaseInfo(params.channelVersion, params.botAgent),
    }),
    token: params.token,
    timeoutMs: 10_000,
    channelVersion: params.channelVersion,
    routeTag: params.routeTag,
    abortSignal: params.signal,
    label: 'sendTyping',
  })
}

export async function notifyStart(params) {
  try {
    const raw = await apiPostFetch({
      baseUrl: params.baseUrl,
      endpoint: 'ilink/bot/msg/notifystart',
      body: JSON.stringify({ base_info: buildBaseInfo(params.channelVersion, params.botAgent) }),
      token: params.token,
      timeoutMs: 10_000,
      channelVersion: params.channelVersion,
      routeTag: params.routeTag,
      label: 'notifyStart',
    })
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

export async function notifyStop(params) {
  try {
    const raw = await apiPostFetch({
      baseUrl: params.baseUrl,
      endpoint: 'ilink/bot/msg/notifystop',
      body: JSON.stringify({ base_info: buildBaseInfo(params.channelVersion, params.botAgent) }),
      token: params.token,
      timeoutMs: 10_000,
      channelVersion: params.channelVersion,
      routeTag: params.routeTag,
      label: 'notifyStop',
    })
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

/**
 * Complete QR pairing: shows the QR through `notify`, polls until confirmed and returns
 * the fields the IM connector stores for the bot.
 */
export async function loginWithQr(params) {
  const signal = params.signal
  let baseUrl = QR_API_BASE_URL
  let qr = await fetchQrCode({
    localTokenList: params.localTokenList,
    verifyPin: params.verifyPin,
    channelVersion: params.channelVersion,
    routeTag: params.routeTag,
    signal,
  })
  let refreshCount = 1
  let pendingVerifyCode = undefined
  let scanned = false

  while (!signal?.aborted) {
    params.notify({
      message: scanned
        ? '已扫码，正在等待微信确认…'
        : '请用微信扫描下方二维码，把 ClawBot 绑定到 DSH（二维码有效期约 5 分钟）。',
      ...isOpenablePage(qr.qrcode_img_content) ? { url: qr.qrcode_img_content } : { code: qr.qrcode_img_content },
    })
    let statusResponse
    try {
      statusResponse = await pollQrStatus({
        baseUrl,
        qrcode: qr.qrcode,
        verifyCode: pendingVerifyCode,
        channelVersion: params.channelVersion,
        routeTag: params.routeTag,
        signal,
      })
    } catch (error) {
      if (signal?.aborted) throw error
      await delay(1000, signal)
      continue
    }
    signal?.throwIfAborted()
    const status = statusResponse.status
    if (status === 'wait') {
      await delay(1000, signal)
      continue
    }
    if (status === 'scaned') {
      scanned = true
      pendingVerifyCode = undefined
      continue
    }
    if (status === 'confirmed') {
      if (!statusResponse.ilink_bot_id || !statusResponse.bot_token) {
        throw new Error('微信登录已确认，但服务器未返回 bot_id 或 bot_token')
      }
      const effectiveBaseUrl = statusResponse.baseurl || baseUrl
      return {
        appId: statusResponse.ilink_bot_id,
        owner: statusResponse.ilink_user_id,
        secret: JSON.stringify({
          botToken: statusResponse.bot_token,
          baseUrl: effectiveBaseUrl,
          ilinkBotId: statusResponse.ilink_bot_id,
          ilinkUserId: statusResponse.ilink_user_id,
        }),
        options: { baseUrl: effectiveBaseUrl },
      }
    }
    if (status === 'scaned_but_redirect' && statusResponse.redirect_host) {
      baseUrl = `https://${statusResponse.redirect_host}`
      continue
    }
    if (status === 'binded_redirect') {
      throw new Error('这个微信 ClawBot 已绑定到当前实例，无需重复扫码；如需重新绑定请先在微信端解绑。')
    }
    if (status && status.includes('need_verifycode')) {
      let code
      if (params.promptCode) {
        try {
          code = await params.promptCode(scanned ? '配对码不正确，请重新输入手机上显示的数字：' : '请输入手机微信显示的数字以继续连接：')
        } catch {
          // This UI does not offer a text prompt: tell the user to rescan.
        }
      }
      if (!code) {
        throw new Error('微信要求输入手机配对码，但当前界面不支持输入；请稍后重试并留意手机提示。')
      }
      pendingVerifyCode = code.trim()
      continue
    }
    if (status === 'expired' || status === 'verify_code_blocked') {
      refreshCount++
      if (refreshCount > 3) {
        throw new Error('二维码多次失效或被拦截，请重新开始连接。')
      }
      pendingVerifyCode = undefined
      scanned = false
      qr = await fetchQrCode({
        localTokenList: params.localTokenList,
        verifyPin: params.verifyPin,
        channelVersion: params.channelVersion,
        routeTag: params.routeTag,
        signal,
      })
      continue
    }
    // Unknown status: wait briefly before polling again.
    await delay(1000, signal)
  }
  signal?.throwIfAborted()
  throw new Error('微信扫码配对已取消')
}

function isOpenablePage(url) {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:'
      || (parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname))
  } catch {
    return false
  }
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('Aborted'))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
