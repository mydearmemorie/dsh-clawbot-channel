/**
 * WeChat ↔ DSH session relay.
 *
 * This plugin never starts an agent session from WeChat. It only:
 * 1. lets an existing DSH session send a message to WeChat with its session id attached,
 * 2. routes the user's WeChat reply back into that exact session (by quote, id fragment, or disambiguation),
 * 3. resends a reminder when the user does not reply in time.
 */

import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_CHANNEL_VERSION,
  QR_API_BASE_URL,
  fetchQrCode,
  getUpdates,
  notifyStart,
  pollQrStatus,
  sendMessage,
} from './ilink.js'
import { analyzeIntent } from './intent.js'

/** Resolve the QR renderer from this bundle or from the running DSH installation. */
function qrcodeLib() {
  try {
    return createRequire(import.meta.url)('qrcode')
  } catch {}
  const candidates = [
    process.env.DSH_INSTALL_DIR && join(process.env.DSH_INSTALL_DIR, 'package.json'),
    process.resourcesPath && join(process.resourcesPath, 'app.asar', 'package.json'),
    join(dirname(process.execPath), 'resources', 'app.asar', 'package.json'),
  ].filter(Boolean)
  for (const manifest of candidates) {
    try {
      return createRequire(manifest)('qrcode')
    } catch {}
  }
  throw new Error('缺少二维码生成库 qrcode')
}

const ACCOUNT_KEY = 'wechat-relay/account'
const CURSOR_KEY = 'wechat-relay/cursor'
const SESSION_TAG = /\[会话\s+([^\]\s｜|]+)\]/
const SUMMARY_LIMIT = 60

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

function textOf(message) {
  return (message.item_list ?? [])
    .filter(item => item.type === 1 && item.text_item?.text)
    .map(item => item.text_item.text)
    .join('\n')
    .trim()
}

function quoteTexts(message) {
  const texts = []
  for (const item of message.item_list ?? []) {
    const ref = item.ref_msg
    if (!ref) continue
    if (ref.svr_id) texts.push({ kind: 'id', value: String(ref.svr_id) })
    if (ref.message_item?.text_item?.text) texts.push({ kind: 'text', value: String(ref.message_item.text_item.text) })
    if (ref.title) texts.push({ kind: 'text', value: String(ref.title) })
    if (ref.partial_text?.start) texts.push({ kind: 'text', value: String(ref.partial_text.start) })
  }
  return texts
}

function summarize(text) {
  const clean = String(text).replace(/\s+/g, ' ').trim()
  return clean.length > SUMMARY_LIMIT ? `${clean.slice(0, SUMMARY_LIMIT)}…` : clean
}

export class WechatRelay {
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.account = undefined
    this.updateBuf = ''
    this.controller = undefined
    this.qrSession = undefined
    this.pending = new Map()
    this.reminderTimers = new Map()
    this.sentMessages = new Map() // WeChat message_id -> { sessionId, message }
    this.clarification = undefined
    this.confirmation = undefined
    this.active = false
  }

  get apiOptions() {
    return {
      baseUrl: this.account?.baseUrl ?? DEFAULT_API_BASE_URL,
      token: this.account?.botToken,
      channelVersion: DEFAULT_CHANNEL_VERSION,
      botAgent: 'DSH/1.0.0',
      routeTag: this.config.routeTag?.get?.() ?? this.config.routeTag,
    }
  }

  async load() {
    const record = await this.ctx.credentials.readRecord(ACCOUNT_KEY)
    if (record?.kind === 'grant' && record.payload?.botToken) {
      this.account = { ...record.payload }
    }
    const cursor = await this.ctx.credentials.readRecord(CURSOR_KEY)
    if (cursor?.kind === 'grant' && typeof cursor.payload?.buf === 'string') {
      this.updateBuf = cursor.payload.buf
    }
  }

  async saveAccount(payload) {
    this.account = payload
    await this.ctx.credentials.modifyRecord(ACCOUNT_KEY, () => Promise.resolve({
      kind: 'grant',
      payload,
    }))
  }

  async saveCursor() {
    await this.ctx.credentials.modifyRecord(CURSOR_KEY, () => Promise.resolve({
      kind: 'grant',
      payload: { buf: this.updateBuf },
    }))
  }

  async startQrPairing() {
    if (this.qrSession && Date.now() - this.qrSession.startedAt < 120_000) {
      return { url: this.qrSession.url, status: this.qrSession.status, existing: true }
    }
    const qr = await fetchQrCode({
      channelVersion: DEFAULT_CHANNEL_VERSION,
      routeTag: this.apiOptions.routeTag,
      verifyPin: Boolean(this.config.verifyPin?.get?.() ?? this.config.verifyPin),
    })
    const session = {
      qrcode: qr.qrcode,
      url: qr.qrcode_img_content,
      status: 'wait',
      startedAt: Date.now(),
      controller: new AbortController(),
    }
    this.qrSession = session
    void this.pollQr(session)
    return { url: session.url, status: 'wait', existing: false }
  }

  async pollQr(session) {
    let baseUrl = QR_API_BASE_URL
    let refreshCount = 1
    let pendingVerifyCode
    while (this.active && this.qrSession === session && !session.controller.signal.aborted) {
      try {
        const response = await pollQrStatus({
          baseUrl,
          qrcode: session.qrcode,
          verifyCode: pendingVerifyCode,
          channelVersion: DEFAULT_CHANNEL_VERSION,
          routeTag: this.apiOptions.routeTag,
          signal: session.controller.signal,
        })
        session.status = response.status
        if (response.status === 'wait' || response.status === 'scaned') {
          if (response.status === 'scaned') pendingVerifyCode = undefined
          await delay(1000, session.controller.signal)
          continue
        }
        if (response.status === 'scaned_but_redirect' && response.redirect_host) {
          baseUrl = `https://${response.redirect_host}`
          continue
        }
        if (response.status === 'confirmed') {
          if (!response.ilink_bot_id || !response.bot_token) {
            session.status = 'error'
            session.error = '服务器未返回 bot_id 或 bot_token'
            return
          }
          await this.saveAccount({
            botToken: response.bot_token,
            baseUrl: response.baseurl || baseUrl,
            ilinkBotId: response.ilink_bot_id,
            ilinkUserId: response.ilink_user_id,
          })
          this.updateBuf = ''
          await this.startPolling()
          return
        }
        if (response.status === 'expired' || response.status === 'verify_code_blocked') {
          refreshCount++
          if (refreshCount > 3) {
            session.status = 'error'
            session.error = '二维码多次失效，请重新发起配对'
            return
          }
          pendingVerifyCode = undefined
          const qr = await fetchQrCode({
            channelVersion: DEFAULT_CHANNEL_VERSION,
            routeTag: this.apiOptions.routeTag,
          })
          session.qrcode = qr.qrcode
          session.url = qr.qrcode_img_content
          session.startedAt = Date.now()
          continue
        }
        if (typeof response.status === 'string' && response.status.includes('need_verifycode')) {
          session.status = 'need_verifycode'
          session.error = '微信要求输入手机配对码，当前界面无法输入，请重新发起配对'
          return
        }
        if (response.status === 'binded_redirect') {
          session.status = 'error'
          session.error = '已绑定到当前实例，无需重复配对'
          return
        }
        await delay(1000, session.controller.signal)
      } catch (error) {
        if (session.controller.signal.aborted || !this.active) return
        session.error = error instanceof Error ? error.message : String(error)
        await delay(2000, session.controller.signal)
      }
    }
  }

  async pairingStatus() {
    const base = {
      paired: Boolean(this.account),
      status: this.account ? 'ready' : this.qrSession?.status ?? 'idle',
      pending: this.pending.size,
      botId: this.account?.ilinkBotId,
      qrSvg: undefined,
      url: undefined,
      error: this.account ? undefined : this.qrSession?.error,
    }
    if (this.account || !this.qrSession?.url) return base
    try {
      base.qrSvg = await qrcodeLib().toString(this.qrSession.url, { type: 'svg', margin: 2, width: 220 })
      base.url = this.qrSession.url
    } catch (error) {
      base.error = `二维码渲染失败：${error instanceof Error ? error.message : String(error)}`
      this.ctx.logger.warn('[wechat-relay] %s', base.error)
    }
    return base
  }

  async unbind() {
    this.controller?.abort()
    this.controller = undefined
    this.qrSession?.controller.abort()
    this.qrSession = undefined
    for (const timer of this.reminderTimers.values()) clearTimeout(timer)
    this.reminderTimers.clear()
    this.pending.clear()
    this.sentMessages.clear()
    this.clarification = undefined
    this.confirmation = undefined
    this.account = undefined
    await this.ctx.credentials.deleteRecord(ACCOUNT_KEY)
  }

  async start() {
    if (this.active) return
    this.active = true
    await this.load()
    if (this.account) await this.startPolling()
  }

  stop() {
    this.active = false
    this.controller?.abort()
    this.controller = undefined
    this.qrSession?.controller.abort()
    this.qrSession = undefined
    for (const timer of this.reminderTimers.values()) clearTimeout(timer)
    this.reminderTimers.clear()
    this.pending.clear()
    this.sentMessages.clear()
    this.clarification = undefined
    this.confirmation = undefined
  }

  async startPolling() {
    if (this.controller || !this.account) return
    const controller = new AbortController()
    this.controller = controller
    void notifyStart(this.apiOptions).catch(() => {})
    void this.pollLoop(controller.signal)
  }

  /** Reset a stale iLink session cursor and re-establish the long-poll channel. */
  async resetSession() {
    this.controller?.abort()
    this.controller = undefined
    this.updateBuf = ''
    await this.ctx.credentials.deleteRecord(CURSOR_KEY).catch(() => {})
    await this.startPolling()
  }

  async pollLoop(signal) {
    let backoff = 1000
    while (this.active && !signal.aborted && this.account) {
      try {
        const response = await getUpdates({
          ...this.apiOptions,
          baseUrl: this.account.baseUrl,
          token: this.account.botToken,
          getUpdatesBuf: this.updateBuf,
          signal,
        })
        if (signal.aborted) break
        if (response.ret === -14 || response.errcode === -14) {
          this.ctx.logger.warn('[wechat-relay] 微信会话已过期，停止轮询，请重新扫码配对')
          return
        }
        if (response.ret && response.ret !== 0) {
          throw new Error(`getUpdates ret=${response.ret} errmsg=${response.errmsg ?? ''}`)
        }
        if (response.get_updates_buf) {
          this.updateBuf = response.get_updates_buf
          await this.saveCursor()
        }
        backoff = 1000
        for (const message of response.msgs ?? []) {
          await this.handleInbound(message)
        }
      } catch (error) {
        if (signal.aborted || !this.active) break
        this.ctx.logger.warn('[wechat-relay] getUpdates failed: %s', error?.message ?? String(error))
        await delay(backoff, signal)
        backoff = Math.min(backoff * 2, 30_000)
      }
    }
  }

  /** Strip the common `session-` prefix so short reply codes are short and easy to type. */
  shortSource(id) {
    return String(id).replace(/^session-/i, '')
  }

  /** Shortest unambiguous prefix of each pending session id's distinctive part (at least 4 characters). */
  shortIds() {
    const ids = [...this.pending.keys()]
    const labels = new Map()
    let length = 4
    while (length < 64) {
      const seen = new Map()
      let unique = true
      for (const id of ids) {
        const prefix = this.shortSource(id).slice(0, length)
        if (seen.has(prefix)) unique = false
        seen.set(prefix, id)
      }
      if (unique || ids.some(id => this.shortSource(id).length <= length)) {
        for (const [prefix, id] of seen) labels.set(id, prefix)
        break
      }
      length += 2
    }
    return labels
  }

  /** Deterministic candidates explicitly named by ID or quote. */
  explicitCandidates(text, message, labels) {
    const candidates = new Set()
    const add = id => {
      if (this.pending.has(id)) candidates.add(id)
    }
    const matchText = value => {
      const str = String(value ?? '')
      const tagged = str.match(SESSION_TAG)?.[1]
      if (tagged) {
        add(tagged)
        for (const [id, short] of labels) if (short === tagged || id === tagged) add(id)
      }
      for (const id of [...this.pending.keys()].sort((a, b) => b.length - a.length)) {
        if (str.includes(id)) add(id)
        const base = this.shortSource(id)
        if (base.length >= 4 && str.toLowerCase().includes(base.slice(0, 4).toLowerCase())) add(id)
      }
      for (const [id, short] of labels) {
        if (short.length < 4) continue
        const escaped = short.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, 'i')
        if (pattern.test(str)) add(id)
      }
      // Any distinctive 4+ character fragment of a pending session id typed by the user.
      const fragments = [...this.pending.keys()]
        .map(id => ({ id, base: this.shortSource(id).toLowerCase() }))
        .sort((a, b) => b.base.length - a.base.length)
      const seenFragments = new Set()
      const lower = str.toLowerCase()
      for (const { id, base } of fragments) {
        for (let len = Math.min(12, base.length); len >= 4; len--) {
          for (let start = 0; start + len <= base.length; start++) {
            const frag = base.slice(start, start + len)
            if (seenFragments.has(frag)) continue
            seenFragments.add(frag)
            if (lower.includes(frag)) add(id)
          }
        }
      }
      for (const [id, entry] of this.pending) {
        const snippet = entry.message.replace(/\s+/g, ' ').trim().slice(0, 20)
        if (snippet.length >= 8 && str.includes(snippet)) add(id)
      }
    }

    for (const quote of quoteTexts(message)) {
      if (quote.kind === 'id') {
        const known = this.sentMessages.get(quote.value)
        if (known) add(known.sessionId)
      } else {
        matchText(quote.value)
      }
    }
    matchText(text)
    return candidates
  }

  /** Resolve a full id, short code, or distinctive fragment returned by the model into a pending session id. */
  normalizeSessionRef(ref, labels) {
    const raw = String(ref ?? '').trim()
    const lower = raw.toLowerCase()
    if (this.pending.has(raw)) return raw
    if (this.pending.has(`session-${raw}`)) return `session-${raw}`
    for (const [id, short] of labels) {
      if (raw === short || lower.includes(id.toLowerCase()) || lower.includes(short.toLowerCase())) return id
    }
    for (const id of this.pending.keys()) {
      const base = this.shortSource(id).toLowerCase()
      if (base.length >= 4 && lower.includes(base.slice(0, 4))) return id
    }
    return undefined
  }

  async handleInbound(message) {
    if (!message || message.message_type !== 1 || message.message_state === 1) return
    const account = this.account
    if (!account) return
    const from = message.from_user_id
    if (from && account.ilinkUserId && from !== account.ilinkUserId) return
    const text = textOf(message)
    if (!text) return
    const contextToken = message.context_token
    if (contextToken) {
      for (const entry of this.pending.values()) entry.contextToken = contextToken
    }

    const labels = this.shortIds()
    const quoted = quoteTexts(message)

    // A guess is awaiting confirmation: yes/no resolves it, an explicit ID overrides it.
    if (this.confirmation) {
      const confirmation = this.confirmation
      const explicit = this.explicitCandidates(text, message, labels)
      if (/^(是|对|确认|没错|yes|ok|可以)$/i.test(text.replace(/[！!。.～~\s]/g, ''))) {
        this.confirmation = undefined
        if (this.pending.has(confirmation.sessionId)) {
          await this.deliverReply(confirmation.sessionId, confirmation.originalText, contextToken)
          return
        }
      } else if (explicit.size === 1) {
        this.confirmation = undefined
        await this.deliverReply([...explicit][0], confirmation.originalText, contextToken)
        return
      } else if (/^(不是|不对|否|错|no)$/i.test(text.replace(/[！!。.～~\s]/g, ''))) {
        this.confirmation = undefined
        this.clarification = { originalText: confirmation.originalText, createdAt: Date.now() }
        await this.sendClarification(labels, contextToken)
        return
      }
      // Otherwise treat the new text as a fresh reply below and re-analyze.
      this.confirmation = undefined
    }

    // A clarification is pending: resolve the target, then send the ORIGINAL reply to it.
    if (this.clarification) {
      const clarification = this.clarification
      const explicit = this.explicitCandidates(text, message, labels)
      if (explicit.size === 1) {
        this.clarification = undefined
        await this.deliverReply([...explicit][0], clarification.originalText, contextToken)
        return
      }
      // If the user added a new reply while clarifying, remember the latest text.
      const intent = await analyzeIntent({
        ctx: this.ctx, config: this.config, text, quoted,
        pending: this.pending, labels, sentMessages: this.sentMessages,
      })
      if (intent?.confidence === 'certain' && intent.matches?.length === 1) {
        const target = this.normalizeSessionRef(intent.matches[0].sessionId, labels)
        if (target) {
          this.clarification = undefined
          await this.deliverReply(target, intent.matches[0].reply || clarification.originalText, contextToken)
          return
        }
      }
      this.clarification = { originalText: text, createdAt: Date.now() }
      await this.sendClarification(labels, contextToken)
      return
    }

    if (this.pending.size === 0) {
      await this.sendRaw('当前没有等待回复的 DSH 会话。', contextToken)
      return
    }
    if (this.pending.size === 1) {
      await this.deliverReply([...this.pending.keys()][0], text, contextToken)
      return
    }

    const explicit = this.explicitCandidates(text, message, labels)
    if (explicit.size === 1) {
      await this.deliverReply([...explicit][0], text, contextToken)
      return
    }
    // Multiple explicit IDs or no explicit ID: let the model understand the intent.
    const intent = await analyzeIntent({
      ctx: this.ctx, config: this.config, text, quoted,
      pending: this.pending, labels, sentMessages: this.sentMessages,
    })

    if (intent?.confidence === 'certain' && Array.isArray(intent.matches) && intent.matches.length > 0) {
      const delivered = new Set()
      for (const match of intent.matches) {
        const target = this.normalizeSessionRef(match.sessionId, labels)
        if (!target || delivered.has(target)) continue
        delivered.add(target)
        await this.deliverReply(target, String(match.reply || text).trim() || text, contextToken)
      }
      if (delivered.size > 0) return
    }
    if (intent?.confidence === 'guess' && intent.matches?.[0]) {
      const target = this.normalizeSessionRef(intent.matches[0].sessionId, labels)
      if (target) {
        this.confirmation = { originalText: text, sessionId: target, createdAt: Date.now() }
        await this.sendGuessConfirmation(target, labels, contextToken)
        return
      }
    }

    // Completely unclear: ask the user to choose.
    this.clarification = { originalText: text, createdAt: Date.now() }
    await this.sendClarification(labels, contextToken)
  }

  async deliverReply(sessionId, text, contextToken) {
    const entry = this.pending.get(sessionId)
    const short = this.shortIds().get(sessionId) ?? sessionId
    this.clearPending(sessionId)
    try {
      await this.ctx.sessionController.prompt({
        requestId: crypto.randomUUID(),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: `来自微信的回复（会话 ${sessionId}）：\n${text}` }],
      }, new AbortController().signal)
      await this.sendRaw(`已转达给会话 ${short}（${summarize(entry?.message)}）：「${summarize(text)}」`, contextToken)
    } catch (error) {
      // Restore the pending record so the user can retry or pick another session.
      if (entry) this.pending.set(sessionId, entry)
      this.ctx.logger.warn('[wechat-relay] 回传到会话 %s 失败: %s', sessionId, error?.message ?? String(error))
      await this.sendRaw(`回复未能送达会话 ${short}（可能已结束或由子代理托管），请重新发起提问。`, contextToken)
    }
  }

  async sendClarification(labels, contextToken) {
    const lines = [...this.pending.entries()].map(([id, entry]) => {
      const short = labels.get(id) ?? id
      return `- ${short}（完整 ID：${id}）：${summarize(entry.message)}`
    })
    const original = this.clarification ? summarize(this.clarification.originalText) : ''
    const prompt = `无法判断「${original}」是回复哪个会话，请回复其中一个会话 ID（或它的前几位），或引用对应消息：\n${lines.join('\n')}`
    await this.sendRaw(prompt, contextToken)
  }

  async sendGuessConfirmation(sessionId, labels, contextToken) {
    const short = labels.get(sessionId) ?? sessionId
    const entry = this.pending.get(sessionId)
    const body = `我猜你「${summarize(this.confirmation?.originalText)}」是回复会话 ${short}（${summarize(entry?.message)}），对吗？\n回复「是」确认发送，回复「不是」重新选择，或直接写明会话 ID。`
    await this.sendRaw(body, contextToken)
  }

  async sendToWeChat(sessionId, message, contextToken, shortId) {
    if (!this.account) throw new Error('尚未绑定微信 ClawBot，请先调用 wechat_relay_pair 扫码配对')
    const header = shortId
      ? `[会话 ${sessionId}｜可回复 ${shortId}]`
      : `[会话 ${sessionId}]`
    const body = `${header}\n${message}`
    const payload = {
      ...this.apiOptions,
      baseUrl: this.account.baseUrl,
      token: this.account.botToken,
      body: {
        msg: {
          from_user_id: '',
          to_user_id: this.account.ilinkUserId ?? '',
          client_id: crypto.randomUUID(),
          message_type: 2,
          message_state: 2,
          ...contextToken ? { context_token: contextToken } : {},
          item_list: [{ type: 1, text_item: { text: body } }],
        },
      },
    }
    let response
    try {
      response = await sendMessage(payload)
    } catch (error) {
      if (!/ret=-2|prepare failed/i.test(error instanceof Error ? error.message : String(error))) throw error
      this.ctx.logger.warn('[wechat-relay] 微信会话需要重建，重置游标后重试发送')
      await this.resetSession()
      try {
        response = await sendMessage(payload)
      } catch (retryError) {
        if (/ret=-2|prepare failed/i.test(retryError instanceof Error ? retryError.message : String(retryError))) {
          throw new Error('微信 ClawBot 会话已失效，请在「设置 → 微信 ClawBot 传话」重新扫码绑定')
        }
        throw retryError
      }
    }
    if (response.message_id) {
      this.sentMessages.set(String(response.message_id), { sessionId, message })
      if (this.sentMessages.size > 200) {
        const oldest = this.sentMessages.keys().next().value
        this.sentMessages.delete(oldest)
      }
    }
    return response
  }

  async sendRaw(text, contextToken) {
    if (!this.account) return
    try {
      await sendMessage({
        ...this.apiOptions,
        baseUrl: this.account.baseUrl,
        token: this.account.botToken,
        body: {
          msg: {
            from_user_id: '',
            to_user_id: this.account.ilinkUserId ?? '',
            client_id: crypto.randomUUID(),
            message_type: 2,
            message_state: 2,
            ...contextToken ? { context_token: contextToken } : {},
            item_list: [{ type: 1, text_item: { text } }],
          },
        },
      })
    } catch (error) {
      this.ctx.logger.warn('[wechat-relay] 发送微信消息失败: %s', error?.message ?? String(error))
    }
  }

  async sendFromSession(sessionId, message) {
    const contextToken = this.pending.get(sessionId)?.contextToken
    const shortId = this.computeShortIdFor(sessionId)
    await this.sendToWeChat(sessionId, message, contextToken, shortId)
    const intervalMs = Math.max(10_000, Number(this.config.reminderMs?.get?.() ?? this.config.reminderMs ?? 300_000))
    const maxReminders = Math.max(0, Number(this.config.maxReminders?.get?.() ?? this.config.maxReminders ?? 1))
    const entry = {
      sentAt: Date.now(),
      reminded: 0,
      contextToken,
      message,
      intervalMs,
      maxReminders,
    }
    this.pending.set(sessionId, entry)
    this.scheduleReminder(sessionId)
    return {
      ok: true,
      sent: true,
      sessionId,
      note: `已将消息发送到微信（会话 ${sessionId}，可回复 ${shortId}）。用户回复后会自动发回本会话；若 ${Math.round(intervalMs / 60000)} 分钟未回复，将重发提醒。`,
    }
  }

  computeShortIdFor(sessionId) {
    this.pending.set(sessionId, this.pending.get(sessionId) ?? { message: '', sentAt: Date.now(), reminded: 0 })
    const shortId = this.shortIds().get(sessionId) ?? sessionId
    if (!this.pending.get(sessionId)?.message) this.pending.delete(sessionId)
    return shortId
  }

  scheduleReminder(sessionId) {
    const entry = this.pending.get(sessionId)
    if (!entry) return
    const existing = this.reminderTimers.get(sessionId)
    if (existing) clearTimeout(existing)
    if (entry.reminded >= entry.maxReminders) return
    const timer = setTimeout(() => {
      this.reminderTimers.delete(sessionId)
      const current = this.pending.get(sessionId)
      if (!current || current !== entry) return
      current.reminded += 1
      const short = this.shortIds().get(sessionId) ?? sessionId
      void this.sendRaw(`[会话 ${sessionId} · 提醒] 还没有收到你的回复，请回复 ${short} 加你的答复，或引用上面的消息回复。`, current.contextToken)
        .then(() => this.scheduleReminder(sessionId))
        .catch(error => this.ctx.logger.warn('[wechat-relay] 提醒发送失败: %s', error?.message ?? String(error)))
    }, entry.intervalMs)
    this.reminderTimers.set(sessionId, timer)
  }

  clearPending(sessionId) {
    this.pending.delete(sessionId)
    const timer = this.reminderTimers.get(sessionId)
    if (timer) clearTimeout(timer)
    this.reminderTimers.delete(sessionId)
  }
}
