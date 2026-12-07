export function createSseParser() {
  const decoder = new TextDecoder()
  let buffer = ''

  function drain(final = false) {
    const frames = []
    let match
    const separator = /\r?\n\r?\n/
    while ((match = separator.exec(buffer))) {
      const raw = buffer.slice(0, match.index)
      buffer = buffer.slice(match.index + match[0].length)
      const frame = parseSseBlock(raw)
      if (frame) frames.push(frame)
    }
    if (final && buffer.trim()) {
      const frame = parseSseBlock(buffer)
      buffer = ''
      if (frame) frames.push(frame)
    }
    return frames
  }

  return {
    push(chunk) {
      buffer += decoder.decode(chunk, { stream: true })
      return drain(false)
    },
    flush() {
      buffer += decoder.decode()
      return drain(true)
    },
  }
}

export function parseSseBlock(raw) {
  const data = []
  let event = 'message'
  let sawData = false
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) {
      sawData = true
      data.push(line.slice(5).replace(/^ /, ''))
    }
  }
  if (!sawData) return null
  const payload = data.join('\n')
  if (payload === '[DONE]') return { event, done: true }
  try {
    return { event, data: JSON.parse(payload) }
  } catch {
    return { event, raw: payload }
  }
}

export function writeEvent(res, payload) {
  if (res.writableEnded) return
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}

export function openSse(res) {
  res.status(200)
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  res.flushHeaders?.()
  res.socket?.setNoDelay?.(true)
}
