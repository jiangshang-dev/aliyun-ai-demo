const apiBase = String(import.meta.env.VITE_API_BASE || '').replace(/\/$/, '')

function apiUrl(path) {
  return `${apiBase}${path}`
}

export async function fetchMeta() {
  const response = await fetch(apiUrl('/api/meta'))
  if (!response.ok) throw new Error('无法读取服务配置')
  return response.json()
}

export async function streamChat(body, { onEvent, signal }) {
  const response = await fetch(apiUrl('/api/chat'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify(body),
    signal,
  })
  const type = response.headers.get('content-type') || ''
  if (!response.ok || !type.includes('text/event-stream') || !response.body) {
    throw new Error((await response.text()) || `请求失败 ${response.status}`)
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
    let splitAt = buffer.indexOf('\n\n')
    while (splitAt !== -1) {
      const raw = buffer.slice(0, splitAt)
      buffer = buffer.slice(splitAt + 2)
      const line = raw.split('\n').find((item) => item.startsWith('data:'))
      if (line) {
        const payload = line.slice(5).trim()
        if (payload) onEvent(JSON.parse(payload))
      }
      splitAt = buffer.indexOf('\n\n')
    }
  }
}
