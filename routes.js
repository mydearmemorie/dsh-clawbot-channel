/** Owner-only Web route backing the WeChat ClawBot pairing UI in Settings. */

import { WECHAT_RELAY_ROUTE } from './shared.js'

const MAX_BODY_BYTES = 16 * 1024

function sendJson(response, status, payload) {
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.setHeader('x-content-type-options', 'nosniff')
  response.end(JSON.stringify(payload))
}

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function registerRelayRoute(ctx, relay, config) {
  return ctx.inject(['webServer'], webCtx => webCtx.effect(() => webCtx.webServer.register({
    kind: 'exact',
    path: WECHAT_RELAY_ROUTE,
    auth: 'required',
    async handler(request, response, peer) {
      if (peer?.principal.kind !== 'owner') {
        sendJson(response, 403, { error: '仅本机所有者可管理微信绑定' })
        return
      }
      try {
        if (request.method === 'GET') {
          sendJson(response, 200, {
            ...await relay.pairingStatus(),
            enabled: Boolean(config.enabled.get()),
            intentMode: config.intentMode.get() ?? 'dsh',
            intentApiBase: config.intentApiBase.get() ?? '',
            intentModel: config.intentModel.get() ?? '',
            intentApiKeySet: Boolean(config.intentApiKey.get()),
          })
          return
        }
        if (request.method !== 'POST') {
          sendJson(response, 405, { error: '仅支持 GET 与 POST' })
          return
        }
        const body = await readBody(request)
        if (body.action === 'pair') {
          if (!config.enabled.get()) {
            sendJson(response, 409, { error: '请先在上方开启微信传话桥接' })
            return
          }
          await relay.startQrPairing()
        } else if (body.action === 'unbind') {
          await relay.unbind()
        } else if (body.action === 'cancel') {
          relay.qrSession?.controller.abort()
          relay.qrSession = undefined
        } else {
          sendJson(response, 400, { error: '未知操作' })
          return
        }
        sendJson(response, 200, {
          ...await relay.pairingStatus(),
          enabled: Boolean(config.enabled.get()),
        })
      } catch (error) {
        sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
      }
    },
  }), 'wechat-relay: settings pairing route'))
}
