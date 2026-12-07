<script setup>
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { fetchMeta, streamChat } from './api.js'
import { renderMarkdown } from './markdown.js'

const modes = [
  // { id: 'llm', name: '大模型', desc: '通义千问，直接流式对话' },
  { id: 'knowledge', name: '知识库问答', desc: '已发布的知识问答服务' },
  // { id: 'agent', name: '智能体', desc: '托管智能体 Session API' },
]

const prompts = {
  // llm: ['用三句话介绍阿里云百炼', '帮我列一个学习 Vue 3 的一周计划'],
  knowledge: ['这些资料主要在讲什么？', '请根据知识库做一段简要概述'],
  // agent: ['请简要介绍你能做什么', '你现在可以调用哪些工具？'],
}

const mode = ref(modes[0].id)
const draft = ref('')
const meta = ref(null)
const metaError = ref('')
const pending = ref(false)
const scroller = ref(null)
let controller = null

const threads = reactive({
  // llm: { sessionId: '', messages: [] },
  knowledge: { sessionId: '', messages: [] },
  // agent: { sessionId: '', messages: [] },
})

const current = computed(() => threads[mode.value])
const modeInfo = computed(() => modes.find((item) => item.id === mode.value) || modes[0])
const ready = computed(() => {
  if (!meta.value) return false
  // if (mode.value === 'llm') return meta.value.llmReady
  if (mode.value === 'knowledge') return meta.value.knowledgeReady
  // return meta.value.agentReady
})
const blocked = computed(() => {
  if (!meta.value) return metaError.value || '正在读取配置'
  if (mode.value === 'knowledge' && !meta.value.knowledgeReady) {
    return `知识库还不能调用。在 .env.development 填写 ${meta.value.knowledgeMissing.join('、')}，保存后重启 npm run dev。`
  }
  // if (mode.value === 'agent' && !meta.value.agentReady) {
  //   return `托管智能体没有对外分享链接，这个页面通过 Session API 对话。请填写 ${meta.value.agentMissing.join('、')} 后重启。`
  // }
  // if (mode.value === 'llm' && !meta.value.llmReady) return '请在 .env.development 填写 BAILIAN_API_KEY 后重启。'
  return ''
})

onMounted(async () => {
  try {
    meta.value = await fetchMeta()
  } catch (error) {
    metaError.value = error.message || '配置读取失败'
  }
})

watch(
  () => current.value.messages.map((item) => item.content + item.reasoning + item.status + item.error).join('|'),
  () => nextTick(scrollDown),
)

function scrollDown(force = false) {
  const el = scroller.value
  if (!el) return
  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 180
  if (force || nearBottom) el.scrollTop = el.scrollHeight
}

function uid() {
  return Math.random().toString(36).slice(2, 10)
}

async function send(text) {
  const content = String(text ?? draft.value).trim()
  if (!content || pending.value || !ready.value) return
  draft.value = ''
  const thread = current.value
  const history = thread.messages
    .filter((item) => item.role === 'user' || (item.role === 'assistant' && item.content))
    .map((item) => ({ role: item.role, content: item.content }))
  thread.messages.push({ id: uid(), role: 'user', content })
  thread.messages.push({
    id: uid(),
    role: 'assistant',
    content: '',
    reasoning: '',
    activities: [],
    sources: [],
    status: '连接中',
    error: '',
    pending: true,
  })
  const assistant = thread.messages[thread.messages.length - 1]
  pending.value = true
  controller = new AbortController()
  await nextTick()
  scrollDown(true)
  try {
    await streamChat(
      {
        mode: mode.value,
        sessionId: thread.sessionId,
        messages: [...history, { role: 'user', content }],
      },
      {
        signal: controller.signal,
        onEvent(event) {
          if (event.type === 'answer') assistant.content = event.text || ''
          else if (event.type === 'reasoning') assistant.reasoning = event.text || ''
          else if (event.type === 'status') assistant.status = event.text || ''
          else if (event.type === 'activity' && event.text) assistant.activities.push(event.text)
          else if (event.type === 'sources') assistant.sources = event.items || []
          else if (event.type === 'session' && event.sessionId) thread.sessionId = event.sessionId
          else if (event.type === 'error') assistant.error = event.message || '请求失败'
        },
      },
    )
  } catch (error) {
    if (error?.name !== 'AbortError') assistant.error = error.message || '请求失败'
  } finally {
    assistant.pending = false
    assistant.status = ''
    pending.value = false
    controller = null
    await nextTick()
    scrollDown(true)
  }
}

function stop() {
  controller?.abort()
}

function newChat() {
  stop()
  current.value.messages = []
  current.value.sessionId = ''
  draft.value = ''
}

function onKeydown(event) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    send()
  }
}
</script>

<template>
  <div class="app">
    <aside class="side">
      <div class="brand">
<!--        <span class="seal">炼</span>-->
        <div>
          <strong>AI对话</strong>
<!--          <em>流式 Demo</em>-->
        </div>
      </div>

      <nav class="modes">
        <button
          v-for="item in modes"
          :key="item.id"
          type="button"
          :class="{ active: mode === item.id }"
          @click="mode = item.id"
        >
          <span>{{ item.name }}</span>
<!--          <small>{{ item.desc }}</small>-->
        </button>
      </nav>

<!--      <section class="config">-->
<!--        <h2>当前配置</h2>-->
<!--        <p v-if="metaError" class="warn">{{ metaError }}</p>-->
<!--        <dl v-else-if="meta">-->
<!--          <div>-->
<!--            <dt>密钥</dt>-->
<!--            <dd>{{ meta.keyHint || '未配置' }}</dd>-->
<!--          </div>-->
<!--          <div>-->
<!--            <dt>模型</dt>-->
<!--            <dd>{{ meta.model }}</dd>-->
<!--          </div>-->
<!--          <div>-->
<!--            <dt>业务空间</dt>-->
<!--            <dd>{{ meta.workspaceId || '未配置' }}</dd>-->
<!--          </div>-->
<!--          <div>-->
<!--            <dt>知识问答</dt>-->
<!--            <dd>{{ meta.knowledgeAgentId || '未配置' }}</dd>-->
<!--          </div>-->
<!--          <div>-->
<!--            <dt>智能体</dt>-->
<!--            <dd>{{ meta.agentId || '未配置' }}</dd>-->
<!--          </div>-->
<!--          <div>-->
<!--            <dt>运行环境</dt>-->
<!--            <dd>{{ meta.environmentId || '未配置' }}</dd>-->
<!--          </div>-->
<!--        </dl>-->
<!--        <p class="hint">改 <code>.env.development</code> 或 <code>.env.production</code> 后重启。密钥只留在服务端。</p>-->
<!--      </section>-->
    </aside>

    <main class="main">
<!--      <header class="top">-->
<!--        <div>-->
<!--          <h1>{{ modeInfo.name }}</h1>-->
<!--          <p>{{ modeInfo.desc }}</p>-->
<!--        </div>-->
<!--        <button type="button" class="ghost" @click="newChat">新对话</button>-->
<!--      </header>-->

      <div ref="scroller" class="scroll">
        <div class="thread">
          <section v-if="!current.messages.length" class="empty">
            <h2>直接问一句</h2>
            <p v-if="mode === 'agent'">
              托管智能体的「部署」是定时或手动触发，不是对话页。这里用 Session API 在本地页面里流式对话。
            </p>
            <p v-else-if="mode === 'knowledge'">调用已发布的知识问答，回答会边生成边出现，并带上检索到的切片。</p>
            <p v-else>走百炼的 OpenAI 兼容接口，按 token 往外推。</p>
            <div class="chips">
              <button v-for="prompt in prompts[mode]" :key="prompt" type="button" :disabled="!ready" @click="send(prompt)">
                {{ prompt }}
              </button>
            </div>
          </section>

          <article v-for="message in current.messages" :key="message.id" :class="['msg', message.role]">
            <div class="who">{{ message.role === 'user' ? '你' : modeInfo?.name }}</div>
            <p v-if="message.role === 'user'" class="text">{{ message.content }}</p>
            <template v-else>
              <div v-if="message.reasoning" class="reasoning md" v-html="renderMarkdown(message.reasoning)"></div>
              <ul v-if="message.activities.length" class="activities">
                <li v-for="(activity, index) in message.activities" :key="index">{{ activity }}</li>
              </ul>
              <div v-if="message.content" class="text md" v-html="renderMarkdown(message.content)"></div>
              <i v-if="message.pending && message.content" class="caret"></i>
              <p v-if="message.pending && !message.content" class="waiting">{{ message.status || '等待响应' }}<i class="caret"></i></p>
              <details v-if="message.sources.length" class="cites">
                <summary>引用来源 · {{ message.sources.length }}</summary>
                <ul class="sources">
                  <li v-for="(source, index) in message.sources" :key="index">
                    <strong>{{ source.title }}</strong>
                    <em v-if="source.score !== undefined">{{ source.score }}</em>
                    <span>{{ source.snippet }}</span>
                  </li>
                </ul>
              </details>
              <p v-if="message.error" class="error">{{ message.error }}</p>
            </template>
          </article>
        </div>
      </div>

      <footer class="composer">
        <p v-if="blocked" class="blocked">{{ blocked }}</p>
        <p v-else-if="mode === 'agent' && current.sessionId" class="session">会话 {{ current.sessionId }}</p>
        <div class="box">
          <textarea
            v-model="draft"
            rows="2"
            :placeholder="ready ? '输入问题，Enter 发送，Shift + Enter 换行' : '补全配置后才能发送'"
            :disabled="!ready || pending"
            @keydown="onKeydown"
          ></textarea>
          <button v-if="pending" type="button" class="stop" @click="stop">停止</button>
          <button v-else type="button" class="send" :disabled="!ready || !draft.trim()" @click="send()">发送</button>
        </div>
      </footer>
    </main>
  </div>
</template>
