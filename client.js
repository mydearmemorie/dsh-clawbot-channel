/**
 * Settings page for the WeChat ClawBot relay: enable switch, reminder settings,
 * and a guided QR-pairing flow so the user can configure WeChat without using tools.
 */
window.__ModuleLoader__.load({
  id: 'dsh-clawbot-channel',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useState } = React
    const h = React.createElement
    const ROUTE = '/api/wechat-relay'

    let t = key => key

    const DICTIONARY = {
      zh: {
        nav: '微信 ClawBot 传话',
        title: '微信 ClawBot 传话',
        description: '让 DSH 会话通过微信向你提问，并把你的回复按会话 ID 送回原会话。插件本身不执行任务。',
        step1: '第一步：开启桥接',
        step2: '第二步：绑定微信 ClawBot',
        step3: '第三步：在会话中使用',
        stepIntent: '意图理解（大模型）',
        intentHint: '当回复没有明确写出会话 ID 或引用时，用大模型判断属于哪个会话。完全无法确定时主动询问；只能猜测时先把猜测发给你确认。请求均关闭思考模式。',
        intentMode: 'API 来源',
        intentDsh: 'DSH 登录账号（DeepSeek，推荐）',
        intentCustom: '自定义 API（OpenAI 兼容）',
        intentOff: '关闭（仅按 ID / 引用匹配）',
        intentBase: 'API Base URL',
        intentKey: 'API Key',
        intentKeyPlaceholder: '已保存，留空则不修改',
        intentModel: '模型名称',
        intentNote: '自定义 API 会发送 thinking: disabled 与 reasoning_effort: none；DSH 账号使用 deepseek-chat（非思考模型）。',
        enable: '开启微信传话桥接',
        enableDesc: '开启后，每个新会话都会收到使用说明，并注册 wechat_relay_send / wechat_relay_pair / wechat_relay_status 工具；关闭后立即撤下。',
        reminder: '未回复重发提醒间隔（分钟）',
        reminderDesc: '发送后超过该时间未收到微信回复，会自动重发一次提醒。',
        maxReminders: '最多重发提醒次数',
        maxRemindersDesc: '默认 1 次；设为 0 则不重发。',
        pairHint: '点击下方按钮获取二维码，用手机微信扫码并确认授权。绑定信息保存在 DSH 凭据库中。',
        pairStart: '获取绑定二维码',
        pairAgain: '重新获取二维码',
        pairCancel: '取消扫码',
        unbind: '解除绑定',
        paired: '已绑定微信',
        unpaired: '尚未绑定',
        pairing: '等待扫码…',
        scanning: '已扫码，等待手机确认…',
        qrExpired: '二维码过期，请重新获取',
        qrError: '配对遇到问题',
        qrAlt: '微信扫码配对二维码',
        qrLink: '打不开二维码？点此打开链接',
        botId: 'ClawBot 账号',
        pending: '当前等待微信回复的会话数',
        usage: '在任意会话中，遇到难题、需要你确认或授权时，模型会调用 wechat_relay_send 把问题发到微信，消息里会自动附上会话 ID 与简短回复码。多个会话可以同时提问：直接引用某条微信消息，或在回复里写出会话 ID 的一部分即可指定目标；如果无法分辨，插件会先向你追问，再把原回复送进指定会话。',
        enableFirst: '请先开启上方的「微信传话桥接」再扫码绑定。',
        on: '已开启',
        off: '已关闭',
        saveFailed: '保存失败，请重试。',
        requestFailed: '请求失败，请重试。',
      },
      en: {
        nav: 'WeChat ClawBot relay',
        title: 'WeChat ClawBot relay',
        description: 'Let DSH sessions ask you questions on WeChat and route your reply back by session ID. The plugin never runs tasks itself.',
        step1: 'Step 1: Enable the relay',
        step2: 'Step 2: Pair WeChat ClawBot',
        step3: 'Step 3: Use it in a session',
        stepIntent: 'Intent understanding (LLM)',
        intentHint: 'When a reply does not explicitly name a session ID or quote a message, use an LLM to figure out which session it belongs to. If completely unclear, the plugin asks you; if it can only guess, it asks you to confirm the guess first. Thinking is disabled on every request.',
        intentMode: 'API source',
        intentDsh: 'DSH signed-in account (DeepSeek, recommended)',
        intentCustom: 'Custom API (OpenAI-compatible)',
        intentOff: 'Off (ID / quote matching only)',
        intentBase: 'API Base URL',
        intentKey: 'API Key',
        intentKeyPlaceholder: 'Saved; leave blank to keep unchanged',
        intentModel: 'Model name',
        intentNote: 'Custom API requests send thinking: disabled and reasoning_effort: none; the DSH account uses deepseek-chat (non-thinking).',
        enable: 'Enable WeChat relay',
        enableDesc: 'When on, every new session receives usage guidance and the wechat_relay_send / pair / status tools; turning it off withdraws them immediately.',
        reminder: 'Reminder interval when unanswered (minutes)',
        reminderDesc: 'Resend a reminder to WeChat after this long without a reply.',
        maxReminders: 'Maximum reminder resends',
        maxRemindersDesc: 'Defaults to 1; set 0 to disable reminders.',
        pairHint: 'Click below to get a QR code, then scan and confirm it in WeChat. Credentials are stored in the DSH credential store.',
        pairStart: 'Get pairing QR code',
        pairAgain: 'Get a new QR code',
        pairCancel: 'Cancel pairing',
        unbind: 'Unbind',
        paired: 'WeChat paired',
        unpaired: 'Not paired',
        pairing: 'Waiting for scan…',
        scanning: 'Scanned, waiting for confirmation…',
        qrExpired: 'QR code expired, please get a new one',
        qrError: 'Pairing ran into a problem',
        qrAlt: 'WeChat pairing QR code',
        qrLink: 'Cannot scan? Open the link',
        botId: 'ClawBot account',
        pending: 'Sessions waiting for a WeChat reply',
        usage: 'In any session, when the model hits a hard problem or needs your confirmation/authorization, it calls wechat_relay_send and the question goes to WeChat with its session ID and a short reply code. Several sessions can wait at once: quote a WeChat message or type part of a session ID to pick one. If unclear, the plugin asks you to clarify first, then forwards your original reply to the chosen session.',
        enableFirst: 'Enable the WeChat relay above before pairing.',
        on: 'Enabled',
        off: 'Disabled',
        saveFailed: 'Could not save. Please try again.',
        requestFailed: 'Request failed. Please try again.',
      },
    }

    async function callRelay(action) {
      const response = await fetch(ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'request failed')
      return data
    }

    async function getRelayStatus() {
      const response = await fetch(ROUTE, { credentials: 'same-origin' })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'request failed')
      return data
    }

    function Switch({ checked, disabled, label, onChange }) {
      return h('button', {
        type: 'button', role: 'switch', 'aria-checked': checked, 'aria-label': label,
        disabled, onClick: () => onChange(!checked),
        style: {
          width: 44, height: 24, borderRadius: 12, padding: 2,
          border: '1px solid currentColor',
          background: checked ? '#2f9e6b' : 'transparent',
          color: checked ? '#2f9e6b' : '#888',
          cursor: disabled ? 'not-allowed' : 'pointer',
          display: 'inline-flex', alignItems: 'center',
          justifyContent: checked ? 'flex-end' : 'flex-start', flexShrink: 0,
        },
      }, h('span', { style: { width: 18, height: 18, borderRadius: '50%', background: '#fff', display: 'block' } }))
    }

    function Row({ title, description, children }) {
      return h('div', {
        style: {
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 20,
          padding: '14px 0', borderBottom: '1px solid rgba(128,128,128,0.18)',
        },
      },
      h('div', { style: { flex: 1 } },
        h('div', { style: { fontSize: 14, fontWeight: 600 } }, title),
        h('div', { style: { fontSize: 12, opacity: 0.7, marginTop: 4, lineHeight: 1.5 } }, description),
      ),
      children)
    }

    function Button({ children, onClick, disabled, primary }) {
      return h('button', {
        type: 'button', onClick, disabled,
        style: {
          minHeight: 34, padding: '6px 14px', borderRadius: 7, fontSize: 13, cursor: disabled ? 'not-allowed' : 'pointer',
          opacity: disabled ? 0.5 : 1,
          border: primary ? '1px solid #2f9e6b' : '1px solid rgba(128,128,128,0.35)',
          background: primary ? '#2f9e6b' : 'transparent',
          color: primary ? '#fff' : 'inherit',
        },
      }, children)
    }

    function Card({ title, children }) {
      return h('section', {
        style: {
          marginTop: 18, padding: '16px 20px', borderRadius: 10,
          border: '1px solid rgba(128,128,128,0.22)',
        },
      }, h('h3', { style: { fontSize: 14, margin: '0 0 10px', fontWeight: 600 } }, title), children)
    }

    function RelaySection({ form }) {
      const snapshot = React.useSyncExternalStore(
        useCallback(cb => form.subscribe(cb), [form]),
        () => form.getSnapshot(),
        () => form.getSnapshot(),
      )
      const value = snapshot?.value ?? {}
      const enabled = Boolean(value.enabled)
      const reminderMinutes = Math.max(1, Math.round((value.reminderMs ?? 300000) / 60000))
      const maxReminders = Math.max(0, Number(value.maxReminders ?? 1))
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [pairing, setPairing] = useState({ paired: false, status: 'idle', pending: 0 })

      const refresh = useCallback(async () => {
        try { setPairing(await getRelayStatus()) } catch (err) { setError(err instanceof Error ? err.message : String(err)) }
      }, [])
      useEffect(() => {
        void refresh()
      }, [refresh])
      useEffect(() => {
        const waiting = ['wait', 'scaned', 'scaned_but_redirect', 'need_verifycode', 'confirmed'].includes(pairing.status)
        if (!waiting || !enabled) return
        const timer = setInterval(() => { void refresh() }, 2000)
        return () => clearInterval(timer)
      }, [pairing.status, enabled, refresh])

      const write = useCallback(async patch => {
        setBusy(true)
        setError('')
        try {
          for (const [field, next] of Object.entries(patch)) {
            const ok = await form.set(field, next)
            if (!ok) { setError(t('saveFailed')); break }
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        } finally {
          setBusy(false)
        }
      }, [form])

      const act = useCallback(async action => {
        setBusy(true)
        setError('')
        try { setPairing(await callRelay(action)) }
        catch (err) { setError(err instanceof Error ? err.message : t('requestFailed')) }
        finally { setBusy(false) }
      }, [])

      const statusLabel = pairing.paired ? t('paired')
        : pairing.status === 'scaned' ? t('scanning')
          : ['wait', 'scaned_but_redirect', 'confirmed'].includes(pairing.status) ? t('pairing')
            : pairing.status === 'expired' || pairing.status === 'error' ? (pairing.error || t('qrError'))
              : t('unpaired')

      return h('div', { style: { padding: '24px 28px', maxWidth: 740, lineHeight: 1.6 } },
        h('h2', { style: { fontSize: 18, margin: '0 0 8px' } }, t('title')),
        h('p', { style: { fontSize: 13, opacity: 0.75, margin: '0 0 16px' } }, t('description')),

        h(Card, { title: t('step1') },
          h('div', { style: { borderTop: '1px solid rgba(128,128,128,0.18)' } },
            h(Row, { title: t('enable'), description: t('enableDesc') },
              h(Switch, { checked: enabled, disabled: busy, label: t('enable'), onChange: next => write({ enabled: next }) })),
            h(Row, { title: t('reminder'), description: t('reminderDesc') },
              h('input', {
                type: 'number', min: 1, max: 1440, disabled: busy, value: reminderMinutes,
                onChange: event => {
                  const minutes = Number(event.target.value)
                  if (Number.isFinite(minutes) && minutes >= 1) write({ reminderMs: Math.round(minutes * 60000) })
                },
                style: { width: 72, padding: '6px 8px', borderRadius: 6, border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit' },
              })),
            h(Row, { title: t('maxReminders'), description: t('maxRemindersDesc') },
              h('input', {
                type: 'number', min: 0, max: 10, disabled: busy, value: maxReminders,
                onChange: event => {
                  const count = Number(event.target.value)
                  if (Number.isFinite(count) && count >= 0) write({ maxReminders: Math.round(count) })
                },
                style: { width: 72, padding: '6px 8px', borderRadius: 6, border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit' },
              })),
          ),
          h('div', { style: { marginTop: 8, fontSize: 12, opacity: 0.7 } }, enabled ? t('on') : t('off')),
        ),

        h(Card, { title: t('step2') },
          h('p', { style: { fontSize: 13, margin: '0 0 12px' } }, t('pairHint')),
          h('div', { style: { fontSize: 13, marginBottom: 12, fontWeight: 600 } },
            statusLabel,
            pairing.botId ? h('span', { style: { fontWeight: 400, opacity: 0.7, marginLeft: 10 } }, `${t('botId')}: ${pairing.botId}`) : null,
            h('span', { style: { fontWeight: 400, opacity: 0.7, marginLeft: 10 } }, `${t('pending')}: ${pairing.pending ?? 0}`),
          ),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap' } },
            !pairing.paired && !pairing.qrSvg
              ? h(Button, { primary: true, disabled: busy || !enabled, onClick: () => act('pair') }, t('pairStart'))
              : null,
            !pairing.paired && pairing.qrSvg
              ? [h(Button, { key: 'again', disabled: busy, onClick: () => act('pair') }, t('pairAgain')),
                h(Button, { key: 'cancel', disabled: busy, onClick: () => act('cancel') }, t('pairCancel'))]
              : null,
            pairing.paired
              ? h(Button, { disabled: busy, onClick: () => act('unbind') }, t('unbind'))
              : null,
          ),
          !enabled && !pairing.paired
            ? h('p', { style: { fontSize: 12, color: '#c47a00', marginTop: 10 } }, t('enableFirst'))
            : null,
          pairing.error && !pairing.paired
            ? h('p', { role: 'alert', style: { fontSize: 12, color: '#d44', marginTop: 10 } }, pairing.error)
            : null,
          pairing.qrSvg && !pairing.paired
            ? h('div', { style: { marginTop: 14 } },
              h('div', {
                role: 'img', 'aria-label': t('qrAlt'),
                style: { width: 220, height: 220, background: '#fff', padding: 4, borderRadius: 8, border: '1px solid rgba(128,128,128,0.25)' },
                dangerouslySetInnerHTML: { __html: pairing.qrSvg },
              }),
              pairing.url
                ? h('a', { href: pairing.url, target: '_blank', rel: 'noreferrer', style: { display: 'inline-block', marginTop: 8, fontSize: 12 } }, t('qrLink'))
                : null,
            )
            : null,
        ),

        h(Card, { title: t('stepIntent') },
          h('p', { style: { fontSize: 13, opacity: 0.75, margin: '0 0 12px' } }, t('intentHint')),
          h(Row, { title: t('intentMode'), description: t('intentNote') },
            h('select', {
              disabled: busy,
              value: value.intentMode ?? 'dsh',
              onChange: event => write({ intentMode: event.target.value }),
              style: { maxWidth: 280, padding: '6px 8px', borderRadius: 6, border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit' },
            },
              h('option', { value: 'dsh' }, t('intentDsh')),
              h('option', { value: 'custom' }, t('intentCustom')),
              h('option', { value: 'off' }, t('intentOff')),
            ),
          ),
          (value.intentMode ?? 'dsh') === 'custom'
            ? [
              h(Row, { key: 'base', title: t('intentBase'), description: '' },
                h('input', {
                  type: 'text', disabled: busy, defaultValue: value.intentApiBase ?? '',
                  onBlur: event => {
                    const next = event.target.value.trim()
                    if (next && next !== value.intentApiBase) write({ intentApiBase: next })
                  },
                  style: { width: 260, padding: '6px 8px', borderRadius: 6, border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit' },
                }),
              ),
              h(Row, { key: 'key', title: t('intentKey'), description: pairing.intentApiKeySet ? '••••••••' : '' },
                h('input', {
                  type: 'password', disabled: busy, placeholder: t('intentKeyPlaceholder'),
                  onBlur: event => {
                    const next = event.target.value.trim()
                    if (next) write({ intentApiKey: next })
                  },
                  style: { width: 260, padding: '6px 8px', borderRadius: 6, border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit' },
                }),
              ),
              h(Row, { key: 'model', title: t('intentModel'), description: '' },
                h('input', {
                  type: 'text', disabled: busy, defaultValue: value.intentModel ?? '',
                  onBlur: event => {
                    const next = event.target.value.trim()
                    if (next && next !== value.intentModel) write({ intentModel: next })
                  },
                  style: { width: 260, padding: '6px 8px', borderRadius: 6, border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit' },
                }),
              ),
            ]
            : null,
        ),

        h(Card, { title: t('step3') },
          h('p', { style: { fontSize: 13, opacity: 0.8, margin: 0 } }, t('usage')),
        ),

        error ? h('div', { role: 'alert', style: { marginTop: 12, color: '#d44', fontSize: 12 } }, error) : null,
      )
    }

    return {
      inject: ['slots', 'configForms', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register('wechat-relay', DICTIONARY), 'dsh-clawbot-channel: locale')
        t = ctx.locale.bind('wechat-relay')
        const form = ctx.configForms.get('clawbot-channel')
        return ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'wechat-relay',
          order: 40,
          label: () => t('nav'),
          inject: () => ({ form }),
        }, RelaySection))
      },
    }
  },
})
