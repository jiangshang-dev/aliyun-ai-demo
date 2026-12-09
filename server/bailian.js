import { createSseParser } from './sse.js'

const TOOL_LABEL = {
  semantic_search: '检索知识库',
  obtain_file: '读取文档',
  execute_sql: '查询数据',
  section_browse: '浏览章节',
  section_peruse: '精读章节',
}

export function readConfig() {
  const workspaceId = text(process.env.WORKSPACE_ID)
  const maasOverride = text(process.env.MAAS_BASE_URL).replace(/\/$/, '')
  return {
    apiKey: text(process.env.BAILIAN_API_KEY),
    workspaceId,
    maasBaseUrl: maasOverride || (workspaceId ? `https://${workspaceId}.cn-beijing.maas.aliyuncs.com` : ''),
    llmBaseUrl: text(process.env.LLM_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/$/, ''),
    model: text(process.env.LLM_MODEL || 'qwen-plus'),
    systemPrompt: process.env.LLM_SYSTEM_PROMPT || '你是一个有帮助的助手。',
    enableThinking: thinkingFlag(process.env.LLM_ENABLE_THINKING),
    knowledgeAgentId: text(process.env.KNOWLEDGE_AGENT_ID),
    agentId: text(process.env.AGENT_ID),
    environmentId: text(process.env.ENVIRONMENT_ID),
    autoApprove: !/^(0|false|no)$/i.test(process.env.AGENT_AUTO_APPROVE || 'true'),
    llmTimeout: number(process.env.LLM_TIMEOUT_MS, 120000),
    knowledgeTimeout: number(process.env.KNOWLEDGE_TIMEOUT_MS, 120000),
    knowledgeEmptyReply: text(process.env.KNOWLEDGE_EMPTY_REPLY) || '知识库中没有检索到相关内容。',
    agentTimeout: number(process.env.AGENT_TIMEOUT_MS, 180000),
  }
}

export function publicMeta(cfg) {
  const knowledgeMissing = missing(cfg, ['apiKey', 'maasBaseUrl', 'knowledgeAgentId'], {
    apiKey: 'BAILIAN_API_KEY',
    maasBaseUrl: 'WORKSPACE_ID',
    knowledgeAgentId: 'KNOWLEDGE_AGENT_ID',
  })
  const agentMissing = missing(cfg, ['apiKey', 'maasBaseUrl', 'agentId', 'environmentId'], {
    apiKey: 'BAILIAN_API_KEY',
    maasBaseUrl: 'WORKSPACE_ID',
    agentId: 'AGENT_ID',
    environmentId: 'ENVIRONMENT_ID',
  })
  return {
    model: cfg.model,
    llmBaseUrl: cfg.llmBaseUrl,
    maasBaseUrl: cfg.maasBaseUrl,
    workspaceId: cfg.workspaceId,
    knowledgeAgentId: cfg.knowledgeAgentId,
    agentId: cfg.agentId,
    environmentId: cfg.environmentId,
    keyHint: cfg.apiKey ? `${cfg.apiKey.slice(0, 7)}…${cfg.apiKey.slice(-4)}` : '',
    llmReady: Boolean(cfg.apiKey && cfg.model && cfg.llmBaseUrl),
    knowledgeReady: knowledgeMissing.length === 0,
    agentReady: agentMissing.length === 0,
    knowledgeMissing,
    agentMissing,
    autoApprove: cfg.autoApprove,
  }
}

export async function chatLlm(cfg, { messages, emit, signal }) {
  assertKey(cfg)
  const history = normalizeHistory(messages)
  if (!history.length) throw new Error('请输入内容')
  const body = {
    model: cfg.model,
    messages: [{ role: 'system', content: cfg.systemPrompt }, ...history],
    stream: true,
    stream_options: { include_usage: true },
  }
  if (cfg.enableThinking !== null) body.enable_thinking = cfg.enableThinking

  const response = await upstream(chatCompletionsUrl(cfg.llmBaseUrl), {
    cfg,
    body,
    signal,
    accept: 'text/event-stream',
  })
  let reasoning = ''
  let answer = ''
  emit({ type: 'status', text: '正在生成' })
  await readUpstream(response, signal, (frame) => {
    if (frame.done) return
    const delta = frame.data?.choices?.[0]?.delta
    if (!delta) return
    if (delta.reasoning_content) {
      reasoning += delta.reasoning_content
      emit({ type: 'reasoning', text: reasoning })
    }
    if (delta.content) {
      answer += delta.content
      emit({ type: 'answer', text: answer })
    }
  })
}

export async function chatKnowledge(cfg, { messages, emit, signal }) {
  assertKey(cfg)
  if (!cfg.maasBaseUrl) {
    throw new Error('未配置 WORKSPACE_ID。在百炼控制台右上角的业务空间里复制，写入 .env.development 后重启。')
  }
  if (!cfg.knowledgeAgentId) {
    throw new Error('未配置 KNOWLEDGE_AGENT_ID。打开知识库 → 知识问答，复制已发布应用的 ID。')
  }
  const history = normalizeHistory(messages).slice(-20)
  if (!history.length) throw new Error('请输入内容')

  const response = await upstream(`${cfg.maasBaseUrl}/api/v2/apps/knowledge/chat`, {
    cfg,
    body: {
      input: { messages: history },
      parameters: { agent_options: { agent_id: cfg.knowledgeAgentId } },
      stream: true,
    },
    signal,
    accept: 'text/event-stream',
  })

  let reasoning = ''
  let answer = ''
  const sources = []
  let streamed = false
  let lastStatus = ''
  emit({ type: 'status', text: '正在连接知识库' })

  await readUpstream(response, signal, (frame) => {
    if (frame.done) return
    const data = frame.data
    if (!data) return
    if (data.code && String(data.code) !== '200' && !data.output) {
      throw new Error(data.message || `知识库返回 ${data.code}`)
    }
    const message = data.output?.choices?.[0]?.message
    if (!message) return
    const extra = message.extra || {}
    const step = extra.step || ''
    const stepChange = extra.step_change || ''
    const status = knowledgeStatus(step, stepChange)
    if (status && status !== lastStatus) {
      lastStatus = status
      emit({ type: 'status', text: status })
    }

    if (stepChange === 'tool_calling' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        const name = call.function?.name || call.name || '工具'
        const args = parseMaybeJson(call.function?.arguments ?? call.arguments)
        const query = args.query || args.section_path || ''
        const label = TOOL_LABEL[name] || name
        emit({ type: 'activity', text: query ? `${label}：${query}` : label })
      }
    }

    if (message.role === 'tool' || stepChange === 'tool_return') {
      const docs = findDocs(message)
      if (docs.length) {
        for (const doc of docs) {
          const item = normalizeDoc(doc)
          if (!item) continue
          const key = `${item.title}|${item.snippet}`
          if (sources.some((source) => `${source.title}|${source.snippet}` === key)) continue
          sources.push(item)
        }
        emit({ type: 'sources', items: sources })
      }
    }

    const piece = asText(message.content)
    if (!piece || step === 'tool_calling' || message.role === 'tool') return
    if (step === 'planning' || (extra.group === 'planning' && step !== 'generating')) {
      reasoning += piece
      emit({ type: 'reasoning', text: reasoning })
      return
    }
    answer += piece
    if (sources.length) {
      streamed = true
      emit({ type: 'answer', text: answer })
    }
  })

  if (!sources.length) {
    if (reasoning) emit({ type: 'reasoning', text: '' })
    emit({ type: 'answer', text: cfg.knowledgeEmptyReply })
  } else if (answer && !streamed) {
    emit({ type: 'answer', text: answer })
  }
}

export async function chatAgent(cfg, { sessionId, messages, emit, signal }) {
  assertKey(cfg)
  if (!cfg.maasBaseUrl) {
    throw new Error('未配置 WORKSPACE_ID。托管智能体和知识库都走业务空间域名。')
  }
  if (!cfg.agentId || !cfg.environmentId) {
    throw new Error('未配置 AGENT_ID 或 ENVIRONMENT_ID。在 Managed Agent 的智能体和运行环境页面复制。')
  }
  const text = [...normalizeHistory(messages)].reverse().find((item) => item.role === 'user')?.content
  if (!text) throw new Error('请输入内容')
  if (sessionId && !/^sesn_[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error('会话 ID 无效')

  const sid = sessionId || (await createSession(cfg, signal))
  emit({ type: 'session', sessionId: sid })
  emit({ type: 'status', text: '正在连接会话' })

  let finished = false
  const onAbort = () => {
    if (finished) return
    agentFetch(cfg, `/sessions/${encodeURIComponent(sid)}/events`, {
      method: 'POST',
      body: { input: [{ role: 'user', type: 'interrupt' }] },
    }).catch(() => {})
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  const streamUrl = new URL(`${cfg.maasBaseUrl}/api/v1/agentstudio/sessions/${encodeURIComponent(sid)}/events/stream`)
  streamUrl.searchParams.append('event_deltas[]', 'message')
  streamUrl.searchParams.append('event_deltas[]', 'reasoning')

  const upstreamRes = await fetch(streamUrl, {
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      Accept: 'text/event-stream',
    },
    signal,
  })
  if (!upstreamRes.ok || !upstreamRes.body) {
    throw new Error(`订阅事件流失败：${await readError(upstreamRes)}`)
  }

  const reader = upstreamRes.body.getReader()
  const parser = createSseParser()
  const blocks = new Map()
  const order = []
  const approved = new Set()
  let posted = false

  const snapshot = (kind) =>
    order
      .filter((id) => blocks.get(id)?.kind === kind)
      .map((id) => joinParts(blocks.get(id)))
      .filter(Boolean)
      .join('\n\n')

  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read()
      const frames = value ? parser.push(value) : parser.flush()
      if (!posted && (value || done)) {
        posted = true
        emit({ type: 'status', text: '已提交，等待智能体' })
        await postUserMessage(cfg, sid, text, signal)
      }
      for (const frame of frames) {
        if (!frame.data) continue
        const stop = await handleAgentFrame(cfg, sid, frame.data, {
          emit,
          blocks,
          order,
          approved,
          snapshot,
          signal,
        })
        if (stop) {
          finished = true
          await reader.cancel().catch(() => {})
          return
        }
      }
      if (done) break
    }
    if (signal?.aborted) return
    finished = true
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await reader.cancel().catch(() => {})
  }
}

async function handleAgentFrame(cfg, sid, frame, ctx) {
  if (frame.type === 'event_start') {
    remember(ctx, frame.event?.id, frame.event?.type)
    return false
  }
  if (frame.type === 'event_delta') {
    const piece = deltaPiece(frame.delta)
    if (!piece?.text) return false
    const id = frame.event_id
    const kind = piece.kind
    remember(ctx, id, kind)
    const block = ctx.blocks.get(id)
    const index = frame.delta?.index ?? 0
    block.parts.set(index, (block.parts.get(index) || '') + piece.text)
    ctx.emit(kind === 'reasoning' ? { type: 'reasoning', text: ctx.snapshot('reasoning') } : { type: 'answer', text: ctx.snapshot('message') })
    return false
  }
  if ((frame.type === 'message' || frame.type === 'reasoning') && frame.role !== 'user') {
    if (!frame.id) return false
    const text = messageText(frame)
    remember(ctx, frame.id, frame.type)
    const block = ctx.blocks.get(frame.id)
    if (frame.status === 'completed' || text) {
      block.parts = new Map([[0, text]])
      ctx.emit(frame.type === 'reasoning' ? { type: 'reasoning', text: ctx.snapshot('reasoning') } : { type: 'answer', text: ctx.snapshot('message') })
    }
    return false
  }
  if (frame.type === 'tool_call' || frame.type === 'mcp_call' || frame.type === 'function_call') {
    const data = dataBlock(frame)
    const name = data.name || data.tool_name || frame.type
    ctx.emit({ type: 'activity', text: `调用 ${name}` })
    ctx.emit({ type: 'status', text: `正在调用 ${name}` })
    return false
  }
  if (frame.type === 'tool_call_output' || frame.type === 'mcp_call_output' || frame.type === 'function_call_output') {
    const data = dataBlock(frame)
    ctx.emit({ type: 'activity', text: data.name ? `${data.name} 已返回` : '工具已返回' })
    return false
  }
  if (frame.type === 'tool_approval_request') {
    const data = dataBlock(frame)
    const callId = data.call_id
    if (!callId || ctx.approved.has(callId)) return false
    ctx.approved.add(callId)
    if (!cfg.autoApprove) {
      throw new Error('工具调用需要审批。把 AGENT_AUTO_APPROVE 设为 true，或在控制台关闭该工具的审批。')
    }
    ctx.emit({ type: 'activity', text: `自动允许 ${data.name || '工具'}` })
    await agentFetch(cfg, `/sessions/${encodeURIComponent(sid)}/events`, {
      method: 'POST',
      signal: ctx.signal,
      body: {
        input: [
          {
            role: 'user',
            type: 'tool_approval_response',
            content: [
              {
                type: 'data',
                data: { batch_id: data.batch_id, call_id: callId, result: 'allow' },
              },
            ],
          },
        ],
      },
    })
    return false
  }
  if (frame.type === 'error') {
    throw new Error(frame.error?.message || frame.error?.code || '智能体返回错误')
  }
  if (frame.type === 'session_status') {
    const data = dataBlock(frame)
    const status = data.session_status
    const reason = data.stop_reason?.type
    if (status === 'running') ctx.emit({ type: 'status', text: '智能体运行中' })
    if (status === 'idle' && reason === 'requires_action') {
      ctx.emit({ type: 'status', text: '等待工具审批' })
    }
    if (status === 'idle' && reason === 'retries_exhausted') throw new Error('智能体本轮失败，已保留已生成的内容')
    if (status === 'idle' && reason === 'end_turn') return true
    if (status === 'terminated') return true
    if (status === 'error') throw new Error(data.stop_reason?.message || '会话进入错误状态')
  }
  return false
}

async function createSession(cfg, signal) {
  const response = await agentFetch(cfg, '/sessions', {
    method: 'POST',
    signal,
    body: {
      agent: { type: 'agent', id: cfg.agentId },
      environment_id: cfg.environmentId,
      title: '网页对话',
    },
  })
  const id = response.id || response.data?.id
  if (!id) throw new Error('创建会话成功，但响应里没有会话 ID')
  return id
}

async function postUserMessage(cfg, sid, text, signal) {
  await agentFetch(cfg, `/sessions/${encodeURIComponent(sid)}/events`, {
    method: 'POST',
    signal,
    body: {
      input: [
        {
          role: 'user',
          type: 'message',
          content: [{ type: 'text', text }],
        },
      ],
    },
  })
}

async function agentFetch(cfg, path, { method = 'GET', body, signal } = {}) {
  const response = await fetch(`${cfg.maasBaseUrl}/api/v1/agentstudio${path}`, {
    method,
    signal,
    headers: {
      Authorization: `Bearer ${cfg.apiKey}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!response.ok) throw new Error(await readError(response))
  if (response.status === 204) return {}
  const type = response.headers.get('content-type') || ''
  if (!type.includes('json')) return {}
  return response.json()
}

async function upstream(url, { cfg, body, signal, accept }) {
  let response
  try {
    response = await fetch(url, {
      method: 'POST',
      signal,
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
        Accept: accept || 'application/json',
      },
      body: JSON.stringify(body),
    })
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    const code = error?.cause?.code
    if (code === 'ENOTFOUND') throw new Error('域名无法解析，请检查 WORKSPACE_ID、MAAS_BASE_URL 或 LLM_BASE_URL')
    throw new Error(error?.message || '连接百炼失败')
  }
  if (!response.ok) throw new Error(await readError(response))
  if (!response.body) throw new Error('百炼没有返回流式内容')
  return response
}

async function readUpstream(response, signal, onFrame) {
  const reader = response.body.getReader()
  const parser = createSseParser()
  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read()
      const frames = value ? parser.push(value) : parser.flush()
      for (const frame of frames) onFrame(frame)
      if (done) break
    }
  } finally {
    reader.releaseLock?.()
  }
}

function remember(ctx, id, kind) {
  if (!id || (kind !== 'message' && kind !== 'reasoning')) return
  if (!ctx.blocks.has(id)) {
    ctx.blocks.set(id, { kind, parts: new Map() })
    ctx.order.push(id)
  }
}

function joinParts(block) {
  return [...block.parts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, value]) => value)
    .join('')
}

function deltaPiece(delta) {
  if (!delta) return null
  if (delta.type === 'reasoning_delta' || typeof delta.reasoning === 'string') {
    return { kind: 'reasoning', text: delta.reasoning || '' }
  }
  return { kind: 'message', text: asText(delta.content) }
}

function messageText(frame) {
  return asText(frame.content)
}

function dataBlock(frame) {
  const block = (frame.content || []).find((item) => item && item.type === 'data' && item.data)
  return block?.data || frame.data || {}
}

function knowledgeStatus(step, stepChange) {
  if (stepChange === 'plan_start' || step === 'planning') return '正在规划检索'
  if (stepChange === 'tool_calling' || step === 'tool_calling') return '正在检索知识库'
  if (stepChange === 'generation_start' || step === 'generating') return '正在生成回答'
  return ''
}

function findDocs(message) {
  const pools = [
    message?.additional_kwargs?.extra_json?.docs,
    message?.extra?.extra_json?.docs,
    message?.extra?.docs,
    message?.additional_kwargs?.docs,
  ]
  for (const docs of pools) {
    if (Array.isArray(docs)) return docs
  }
  return []
}

function normalizeDoc(doc) {
  if (!doc || typeof doc !== 'object') return null
  const meta = doc.metadata || doc.meta || {}
  const title = meta.doc_name || meta.title || meta.hier_title || doc.title || doc.doc_name || '知识切片'
  const snippet = String(doc.text || doc.content || meta.content || doc.snippet || '')
    .replace(/\s+/g, ' ')
    .trim()
  const score = doc.score ?? doc._score
  return {
    title: String(title),
    snippet: snippet.slice(0, 180),
    score: typeof score === 'number' ? Math.round(score * 100) / 100 : undefined,
  }
}

function normalizeHistory(messages) {
  if (!Array.isArray(messages)) return []
  return messages
    .filter((item) => item && (item.role === 'user' || item.role === 'assistant'))
    .map((item) => ({ role: item.role, content: String(item.content || '').trim() }))
    .filter((item) => item.content)
    .slice(-20)
}

function asText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('')
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text
  return ''
}

function parseMaybeJson(value) {
  if (!value) return {}
  if (typeof value === 'object') return value
  try {
    return JSON.parse(value)
  } catch {
    return {}
  }
}

function chatCompletionsUrl(base) {
  if (base.endsWith('/chat/completions')) return base
  return `${base}/chat/completions`
}

async function readError(response) {
  const text = await response.text()
  try {
    const json = JSON.parse(text)
    const message = json.message || json.error?.message || json.msg || json.code || text
    const requestId = json.request_id || json.requestId
    return explainGatewayError(requestId ? `${message}（request_id: ${requestId}）` : String(message))
  } catch {
    return text.slice(0, 400) || `HTTP ${response.status}`
  }
}

function explainGatewayError(message) {
  if (/workspace endpoint access denied/i.test(message)) {
    return `业务空间拒绝访问，知识库还没开始检索。请在控制台右上角点业务空间 ID 旁的复制按钮，核对 .env.development 的 WORKSPACE_ID 是否逐字一致，并确认这把 API Key 创建在同一个空间，改完后重启。${message}`
  }
  return message
}

function assertKey(cfg) {
  if (!cfg.apiKey) throw new Error('未配置 BAILIAN_API_KEY，请写入 .env.development 后重启')
}

function missing(cfg, keys, labels) {
  return keys.filter((key) => !cfg[key]).map((key) => labels[key])
}

function text(value) {
  return String(value || '').trim()
}

function number(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function thinkingFlag(value) {
  const flag = text(value).toLowerCase()
  if (flag === 'true') return true
  if (flag === 'false') return false
  return null
}
