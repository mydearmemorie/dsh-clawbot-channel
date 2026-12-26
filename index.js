/**
 * 微信 ClawBot 传话桥接插件。
 *
 * 不创建由微信消息驱动的会话；只负责把某个 DSH 会话的问题发到微信，
 * 并把用户的微信回复按会话 ID 送回原会话。
 */

import z from '@deepseek-ai/schemastery'
import { WechatRelay } from './relay.js'
import { registerRelayRoute } from './routes.js'

export const inject = ['tools', 'systemPrompt', 'sessionController', 'credentials', 'webServer', 'llm']

/** Settings 表单：仅 volatile 字段出现在 DSH 设置页，可实时开关。 */
export const Config = z.object({
  enabled: z.boolean().default(false).volatile().description('开启微信传话桥接；开启后每个会话会收到使用说明并注册传话工具。'),
  reminderMs: z.natural().default(300_000).volatile().description('用户未回复时重发提醒的间隔（毫秒，默认 300000 = 5 分钟）。'),
  maxReminders: z.natural().default(1).volatile().description('最多重发提醒次数（默认 1 次）。'),
  intentMode: z.union(['dsh', 'custom', 'off']).default('dsh').volatile().description('意图理解 API 来源：dsh 使用 DSH 登录账号，custom 使用自定义 API，off 仅用规则匹配。'),
  intentApiBase: z.string().default('https://api.deepseek.com/v1').volatile().description('自定义意图 API 的 Base URL（OpenAI 兼容）。'),
  intentApiKey: z.string().role('secret').volatile().description('自定义意图 API 密钥。'),
  intentModel: z.string().default('deepseek-chat').volatile().description('自定义意图 API 的模型名。'),
  routeTag: z.string().description('可选 iLink 路由标签。'),
  verifyPin: z.boolean().default(false).description('扫码配对时要求手机输入数字配对码。'),
}).description('微信 ClawBot 传话桥接')

const GUIDANCE = `微信传话桥接已开启。你可以用 wechat_relay_send 把当前会话的问题发到微信，用户回复后会自动回到本会话。

使用规则：
- 遇到难以自行解决的问题、需要用户确认或授权、或需要用户做决定时，先调用 wechat_relay_send 发送简明问题（消息会自动附带本会话 ID 与一个简短回复码），然后停下等待，不要替用户编造答复或自行授权。
- 多个会话可能同时向微信发消息。用户可以直接引用某条微信消息、或在回复里写出会话 ID 的一部分来指定目标；如果没有明确指明，插件会用配置好的大模型理解意图：能确定就直接送达（一句话分别回复多个会话时也会拆分），只能猜测时先向用户确认猜测是否正确，完全无法确定时才询问要回复哪个会话，确认后把用户的原回复送进指定会话。
- 若发送后用户超过 5 分钟没有回复，插件会自动向微信重发一次提醒，你不需要反复调用 wechat_relay_send 刷屏；收到提醒后的任何回复仍会自动回到本会话。
- 首次使用若提示未绑定微信，优先让用户在「设置 → 微信 ClawBot 传话」页面扫码完成绑定；也可调用 wechat_relay_pair 获取二维码，用 wechat_relay_status 确认状态。
- 用户的微信回复会以普通用户消息进入本会话，收到后按回复内容继续任务。`

const outputOf = note => ({
  schema: {
    type: 'object',
    properties: {
      note: { type: 'string' },
      ok: { type: 'boolean' },
      sent: { type: 'boolean' },
      sessionId: { type: 'string' },
    },
    required: ['note', 'ok'],
    additionalProperties: false,
  },
  render(_args, value) { return [{ type: 'text', text: value.note ?? '' }] },
})

function makeTools(relay) {
  return [
    {
      name: 'wechat_relay_send',
      description: '把当前会话的问题或需要确认/授权的事项发到微信，等待用户回复；回复会自动送回本会话。',
      parameters: {
        type: 'object',
        properties: { message: { type: 'string', description: '要发送给用户的文字，简明说明问题与需要用户做什么。' } },
        required: ['message'],
        additionalProperties: false,
      },
      output: outputOf(),
      async execute(args, exec) {
        const sessionId = exec.agent?.id
        if (!sessionId) return { ok: false, note: '无法确定当前会话 ID，无法发送微信消息。' }
        const message = String(args.message ?? '').trim()
        if (!message) return { ok: false, note: 'message 不能为空。' }
        try {
          return await relay.sendFromSession(sessionId, message)
        } catch (error) {
          return { ok: false, note: `微信发送失败：${error instanceof Error ? error.message : String(error)}` }
        }
      },
    },
    {
      name: 'wechat_relay_pair',
      description: '获取微信 ClawBot 绑定二维码，让用户在微信扫码完成首次配对。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: outputOf(),
      async execute() {
        try {
          const result = await relay.startQrPairing()
          const note = result.existing && result.status === 'wait'
            ? `配对二维码仍在等待扫码：\n![微信扫码配对](${result.url})\n或打开链接：${result.url}`
            : `请用微信扫描下方二维码完成绑定（约 5 分钟内有效）：\n![微信扫码配对](${result.url})\n或打开链接：${result.url}\n扫码完成后可调用 wechat_relay_status 确认。`
          return { ok: true, note }
        } catch (error) {
          return { ok: false, note: `获取二维码失败：${error instanceof Error ? error.message : String(error)}` }
        }
      },
    },
    {
      name: 'wechat_relay_status',
      description: '查看微信传话桥接的配对状态与当前等待回复的会话数量。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: outputOf(),
      async execute() {
        const status = await relay.pairingStatus()
        const note = `配对状态：${status.paired ? '已绑定' : '未绑定'}（${status.status}）${status.error ? `；${status.error}` : ''}；当前等待微信回复的会话数：${relay.pending.size}。`
        return { ok: status.paired, note }
      },
    },
  ]
}

export function apply(ctx, config) {
  const relay = new WechatRelay(ctx, config)
  registerRelayRoute(ctx, relay, config)
  const disposers = []
  let active = false

  const teardown = () => {
    relay.stop()
    for (const dispose of disposers.splice(0)) dispose()
  }

  const sync = () => {
    const enabled = Boolean(config.enabled.get())
    if (enabled === active) return
    active = enabled
    if (!enabled) {
      teardown()
      return
    }
    for (const tool of makeTools(relay)) {
      disposers.push(ctx.tools.register(tool))
    }
    disposers.push(ctx.systemPrompt.context({
      name: 'wechat-relay-guidance',
      order: 230,
      text: GUIDANCE,
    }))
    void relay.start().catch(error => {
      ctx.logger.warn('[wechat-relay] 启动失败: %s', error?.message ?? String(error))
    })
  }

  ctx.effect(() => {
    sync()
    return teardown
  }, 'wechat-relay: enabled switch')

  ctx.effect(() => ctx.on('loader/volatile-update', sync), 'wechat-relay: settings updates')
}
