import './env.js'
import path from 'node:path'
import express from 'express'
import { appEnv, root } from './env.js'
import { chatAgent, chatKnowledge, chatLlm, publicMeta, readConfig } from './bailian.js'
import { openSse, writeEvent } from './sse.js'

const isProd = process.env.NODE_ENV === 'production'
const cfg = readConfig()
const host = process.env.HOST || '127.0.0.1'
const port = Number(process.env.PORT || 8787)

const app = express()
const api = express.Router()
api.use(express.json({ limit: '1mb' }))

api.get('/meta', (_req, res) => {
  res.json(publicMeta(cfg))
})

api.post('/chat', async (req, res) => {
  const mode = req.body?.mode
  const messages = req.body?.messages
  const sessionId = req.body?.sessionId || ''
  const timeoutMs = mode === 'agent' ? cfg.agentTimeout : mode === 'knowledge' ? cfg.knowledgeTimeout : cfg.llmTimeout
  const ac = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ac.abort()
  }, timeoutMs)

  let settled = false
  openSse(res)
  res.on('close', () => {
    if (!settled) ac.abort()
  })

  const emit = (payload) => writeEvent(res, payload)
  try {
    if (mode === 'llm') await chatLlm(cfg, { messages, emit, signal: ac.signal })
    else if (mode === 'knowledge') await chatKnowledge(cfg, { messages, emit, signal: ac.signal })
    else if (mode === 'agent') await chatAgent(cfg, { sessionId, messages, emit, signal: ac.signal })
    else throw new Error('未知的对话模式')
    if (!ac.signal.aborted) emit({ type: 'done' })
  } catch (error) {
    if (error?.name === 'AbortError' && !timedOut) return
    if (ac.signal.aborted && !timedOut) return
    const message = timedOut ? '等待超时，这一轮已中断。可在 .env 里调大对应的 TIMEOUT_MS。' : error?.message || '请求失败'
    emit({ type: 'error', message })
  } finally {
    settled = true
    clearTimeout(timer)
    if (!res.writableEnded) res.end()
  }
})

app.use('/api', api)

if (isProd) {
  const dist = path.join(root, 'dist')
  app.use(express.static(dist))
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api')) return next()
    res.sendFile(path.join(dist, 'index.html'))
  })
  listen()
} else {
  const { createServer } = await import('vite')
  const vite = await createServer({
    root,
    appType: 'spa',
    server: { middlewareMode: true },
  })
  app.use(vite.middlewares)
  listen()
}

function listen() {
  const server = app.listen(port, host, () => {
    const meta = publicMeta(cfg)
    const apiBase = String(process.env.VITE_API_BASE || '').replace(/\/$/, '')
    console.log(`百炼流式对话  http://${host}:${port}`)
    console.log(`配置文件      .env.${appEnv}`)
    if (apiBase) {
      console.log(`对话接口      ${apiBase}`)
      console.log('本机不读取密钥。页面会直接请求上面的地址，下面的「缺少」不影响打开页面。')
    }
    console.log(`大模型        ${meta.llmReady ? meta.model : '未就绪'}  ${cfg.llmBaseUrl}`)
    console.log(`知识库        ${meta.knowledgeReady ? meta.knowledgeAgentId : `缺少 ${meta.knowledgeMissing.join(', ')}`}`)
    console.log(`托管智能体    ${meta.agentReady ? meta.agentId : `缺少 ${meta.agentMissing.join(', ')}`}`)
  })
  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') console.error(`端口 ${port} 已被占用，请修改 .env 里的 PORT`)
    else console.error(error.message)
    process.exit(1)
  })
}
