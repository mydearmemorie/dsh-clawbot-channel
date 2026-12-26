/**
 * LLM-backed intent analysis for WeChat replies that do not explicitly name a session.
 *
 * Two API sources are supported:
 * - `dsh`: the DSH signed-in DeepSeek account route (`deepseek-account` / `deepseek-chat`, non-thinking).
 * - `custom`: any OpenAI-compatible `/chat/completions` endpoint with a user-supplied key;
 *   thinking is explicitly disabled in the request body.
 */

const SYSTEM_PROMPT = `你是微信消息路由助手，负责判断用户在微信里的一句话要回复哪个 DSH 会话。
你只输出一行 JSON，不输出其他文字、解释或 Markdown 代码块。

JSON 格式：
{"confidence":"certain|guess|none","matches":[{"sessionId":"<会话完整ID或短ID>","reply":"<应送给该会话的回复内容>"}],"note":"<可选，给用户的简短说明>"}

判定标准：
- certain：能从内容、语义或明确写出的会话 ID 确定目标；如果用户一句话分别回答了多个会话（例如「sess 收到，f370 不可以，3349 可以」），请拆成多个 matches，reply 只保留发给该会话的内容，去掉会话 ID 标签。
- guess：不能 100% 确定，但回复里存在任何语义线索、语气倾向或与某个会话内容相关的词，可以猜出一个最可能的会话，需要用户确认。多个会话都是是非题而用户只回「可以/可以吧/好/行」这类无指向答复时，也优先给出 guess（选一个最可能的），不要轻易判 none。
- none：回复与所有候选会话都没有任何关联、完全没有任何线索（例如「收到」「嗯」「?」「哈哈」或与所有问题都无关的内容），此时必须让用户自己选择。
- sessionId 必须从给定候选列表中选择，不得编造。
- 若 confidence 为 guess，matches 只放一个最可能的对象；若 confidence 为 none，matches 为空数组；若 confidence 为 certain，matches 至少一项。`

function summarize(text, limit = 100) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean
}

function buildPrompt({ text, quoted, pending, labels, sentMessages }) {
  const lines = []
  for (const [sessionId, entry] of pending) {
    const short = labels.get(sessionId) ?? sessionId
    lines.push(`- 短ID ${short}（完整ID ${sessionId}）：${summarize(entry.message, 120)}`)
  }
  const quoteText = quoted?.length ? `\n用户引用的内容：\n${quoted.map(q => summarize(q.value, 120)).join('\n')}` : ''
  return `当前等待微信回复的会话：\n${lines.join('\n')}${quoteText}\n\n用户这次发的消息：\n${text}\n\n请按系统要求只输出一行 JSON。`
}

function extractJson(raw) {
  const cleaned = String(raw ?? '').replace(/```[a-z]*\s*/gi, '').replace(/```/g, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(cleaned.slice(start, end + 1))
  } catch {
    return undefined
  }
}

async function callDshLlm(ctx, prompt, signal) {
  const llm = ctx.get('llm')
  if (!llm) throw new Error('DSH 模型服务不可用')
  const stream = llm.stream({
    provider: 'deepseek-account',
    model: 'deepseek-chat',
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    temperature: 0,
    maxTokens: 300,
    signal,
  })
  let output = ''
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') output += chunk.text ?? ''
    else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
      throw new Error(chunk.reason.failure?.message ?? 'DSH 模型调用失败')
    }
  }
  return output
}

async function callCustomApi(config, prompt, signal) {
  const base = String(config.intentApiBase?.get?.() ?? config.intentApiBase ?? '').trim().replace(/\/?$/, '')
  const key = String(config.intentApiKey?.get?.() ?? config.intentApiKey ?? '').trim()
  const model = String(config.intentModel?.get?.() ?? config.intentModel ?? '').trim()
  if (!base || !key || !model) throw new Error('自定义意图 API 未配置完整（地址、密钥、模型）')
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: 300,
      thinking: { type: 'disabled' },
      reasoning_effort: 'none',
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
    }),
    signal,
  })
  const body = await response.json()
  if (!response.ok) throw new Error(body?.error?.message ?? `API HTTP ${response.status}`)
  return body?.choices?.[0]?.message?.content ?? ''
}

/** Return `{ confidence: 'certain'|'guess'|'none', matches: [{sessionId, reply}], note? }`, or undefined when LLM is off/failed. */
export async function analyzeIntent({ ctx, config, text, quoted, pending, labels, sentMessages, signal }) {
  const mode = String(config.intentMode?.get?.() ?? config.intentMode ?? 'dsh')
  if (mode === 'off' || pending.size === 0) return undefined
  const prompt = buildPrompt({ text, quoted, pending, labels, sentMessages })
  try {
    const raw = mode === 'custom'
      ? await callCustomApi(config, prompt, signal)
      : await callDshLlm(ctx, prompt, signal)
    ctx.logger.info('[wechat-relay] 意图理解原始结果: %s', String(raw).slice(0, 500))
    const parsed = extractJson(raw)
    if (!parsed || !['certain', 'guess', 'none'].includes(parsed.confidence)) return undefined
    ctx.logger.info('[wechat-relay] 意图理解判定: %s', JSON.stringify(parsed))
    return parsed
  } catch (error) {
    ctx.logger.warn('[wechat-relay] 意图理解失败，回退到规则匹配: %s', error instanceof Error ? error.message : String(error))
    return undefined
  }
}
