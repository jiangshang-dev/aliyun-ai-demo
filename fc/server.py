#!/usr/bin/env python3
"""函数计算 Web 函数。监听 9000，把百炼流式结果转成和本机 demo 相同的 SSE。"""

import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOOL_LABEL = {
    "semantic_search": "检索知识库",
    "obtain_file": "读取文档",
    "execute_sql": "查询数据",
    "section_browse": "浏览章节",
    "section_peruse": "精读章节",
}


def load_local_env():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    for name in (".env.development", ".env"):
        path = os.path.join(root, name)
        if not os.path.exists(path):
            continue
        with open(path, encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                os.environ.setdefault(key.strip(), value.strip())


def config():
    workspace = os.environ.get("WORKSPACE_ID", "").strip()
    maas = os.environ.get("MAAS_BASE_URL", "").strip().rstrip("/")
    if not maas and workspace:
        maas = f"https://{workspace}.cn-beijing.maas.aliyuncs.com"
    return {
        "api_key": os.environ.get("BAILIAN_API_KEY", "").strip(),
        "workspace_id": workspace,
        "maas": maas,
        "llm_base": os.environ.get("LLM_BASE_URL", "https://dashscope.aliyuncs.com/compatible-mode/v1").strip().rstrip("/"),
        "model": os.environ.get("LLM_MODEL", "qwen-plus").strip(),
        "system": os.environ.get("LLM_SYSTEM_PROMPT", "你是一个有帮助的助手。"),
        "thinking": os.environ.get("LLM_ENABLE_THINKING", "").strip().lower(),
        "knowledge_id": os.environ.get("KNOWLEDGE_AGENT_ID", "").strip(),
        "agent_id": os.environ.get("AGENT_ID", "").strip(),
        "environment_id": os.environ.get("ENVIRONMENT_ID", "").strip(),
        "auto_approve": os.environ.get("AGENT_AUTO_APPROVE", "true").strip().lower() not in ("0", "false", "no"),
        "llm_timeout": number(os.environ.get("LLM_TIMEOUT_MS"), 120),
        "knowledge_timeout": number(os.environ.get("KNOWLEDGE_TIMEOUT_MS"), 120),
        "knowledge_empty": os.environ.get("KNOWLEDGE_EMPTY_REPLY", "知识库中没有检索到相关内容。").strip()
        or "知识库中没有检索到相关内容。",
        "agent_timeout": number(os.environ.get("AGENT_TIMEOUT_MS"), 180),
    }


def number(value, fallback):
    try:
        parsed = float(value) / 1000
    except (TypeError, ValueError):
        return fallback
    return parsed if parsed > 0 else fallback


def public_meta(cfg):
    key = cfg["api_key"]
    knowledge_missing = []
    if not key:
        knowledge_missing.append("BAILIAN_API_KEY")
    if not cfg["maas"]:
        knowledge_missing.append("WORKSPACE_ID")
    if not cfg["knowledge_id"]:
        knowledge_missing.append("KNOWLEDGE_AGENT_ID")
    agent_missing = [item for item in knowledge_missing if item != "KNOWLEDGE_AGENT_ID"]
    if not cfg["agent_id"]:
        agent_missing.append("AGENT_ID")
    if not cfg["environment_id"]:
        agent_missing.append("ENVIRONMENT_ID")
    return {
        "model": cfg["model"],
        "llmBaseUrl": cfg["llm_base"],
        "maasBaseUrl": cfg["maas"],
        "workspaceId": cfg["workspace_id"],
        "knowledgeAgentId": cfg["knowledge_id"],
        "agentId": cfg["agent_id"],
        "environmentId": cfg["environment_id"],
        "keyHint": f"{key[:7]}…{key[-4:]}" if key else "",
        "llmReady": bool(key and cfg["model"] and cfg["llm_base"]),
        "knowledgeReady": not knowledge_missing,
        "agentReady": not agent_missing,
        "knowledgeMissing": knowledge_missing,
        "agentMissing": agent_missing,
        "autoApprove": cfg["auto_approve"],
    }


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path in ("/api/meta", "/meta"):
            body = json.dumps(public_meta(config()), ensure_ascii=False).encode()
            self.send_response(200)
            self._cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self._json(404, {"message": "not found"})

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        if path not in ("/api/chat", "/chat"):
            self._json(404, {"message": "not found"})
            return
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw.decode() or "{}")
        except json.JSONDecodeError:
            self._json(400, {"message": "请求体不是 JSON"})
            return
        cfg = config()
        mode = payload.get("mode")
        self._begin_sse()
        try:
            if mode == "llm":
                chat_llm(cfg, payload.get("messages") or [], self.write_event)
            elif mode == "knowledge":
                chat_knowledge(cfg, payload.get("messages") or [], self.write_event)
            elif mode == "agent":
                chat_agent(cfg, payload.get("sessionId") or "", payload.get("messages") or [], self.write_event)
            else:
                raise RuntimeError("未知的对话模式")
            self.write_event({"type": "done"})
        except Exception as error:
            self.write_event({"type": "error", "message": str(error) or "请求失败"})
        finally:
            self._end_sse()

    def write_event(self, payload):
        if getattr(self, "_closed", False):
            return
        data = f"data: {json.dumps(payload, ensure_ascii=False)}\n\n".encode()
        try:
            self.wfile.write(f"{len(data):x}\r\n".encode() + data + b"\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            self._closed = True

    def _begin_sse(self):
        self.send_response(200)
        self._cors()
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache, no-transform")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

    def _end_sse(self):
        try:
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except BrokenPipeError:
            pass

    def _cors(self):
        origin = os.environ.get("CORS_ORIGIN", "*").strip() or "*"
        self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Accept")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def _json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self._cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        print(fmt % args)


def chat_llm(cfg, messages, emit):
    require_key(cfg)
    history = normalize_history(messages)
    if not history:
        raise RuntimeError("请输入内容")
    body = {
        "model": cfg["model"],
        "messages": [{"role": "system", "content": cfg["system"]}, *history],
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    if cfg["thinking"] in ("true", "false"):
        body["enable_thinking"] = cfg["thinking"] == "true"
    url = cfg["llm_base"] if cfg["llm_base"].endswith("/chat/completions") else f"{cfg['llm_base']}/chat/completions"
    emit({"type": "status", "text": "正在生成"})
    reasoning = ""
    answer = ""
    for frame in open_sse(url, cfg, body, cfg["llm_timeout"]):
        if frame.get("done"):
            break
        delta = (((frame.get("data") or {}).get("choices") or [{}])[0].get("delta") or {})
        if delta.get("reasoning_content"):
            reasoning += delta["reasoning_content"]
            emit({"type": "reasoning", "text": reasoning})
        if delta.get("content"):
            answer += delta["content"]
            emit({"type": "answer", "text": answer})


def chat_knowledge(cfg, messages, emit):
    require_key(cfg)
    if not cfg["maas"]:
        raise RuntimeError("未配置 WORKSPACE_ID")
    if not cfg["knowledge_id"]:
        raise RuntimeError("未配置 KNOWLEDGE_AGENT_ID")
    history = normalize_history(messages)[-20:]
    if not history:
        raise RuntimeError("请输入内容")
    emit({"type": "status", "text": "正在连接知识库"})
    reasoning = ""
    answer = ""
    sources = []
    streamed = False
    last_status = ""
    url = f"{cfg['maas']}/api/v2/apps/knowledge/chat"
    body = {
        "input": {"messages": history},
        "parameters": {"agent_options": {"agent_id": cfg["knowledge_id"]}},
        "stream": True,
    }
    for frame in open_sse(url, cfg, body, cfg["knowledge_timeout"]):
        if frame.get("done"):
            break
        data = frame.get("data") or {}
        if data.get("code") and str(data.get("code")) != "200" and not data.get("output"):
            raise RuntimeError(explain(data.get("message") or f"知识库返回 {data.get('code')}"))
        message = (((data.get("output") or {}).get("choices") or [{}])[0].get("message") or None)
        if not message:
            continue
        extra = message.get("extra") or {}
        step = extra.get("step") or ""
        step_change = extra.get("step_change") or ""
        status = knowledge_status(step, step_change)
        if status and status != last_status:
            last_status = status
            emit({"type": "status", "text": status})
        if step_change == "tool_calling":
            for call in message.get("tool_calls") or []:
                function = call.get("function") or {}
                name = function.get("name") or call.get("name") or "工具"
                args = parse_json(function.get("arguments", call.get("arguments")))
                query = args.get("query") or args.get("section_path") or ""
                label = TOOL_LABEL.get(name, name)
                emit({"type": "activity", "text": f"{label}：{query}" if query else label})
        if message.get("role") == "tool" or step_change == "tool_return":
            for doc in find_docs(message):
                item = normalize_doc(doc)
                if not item:
                    continue
                key = f"{item['title']}|{item['snippet']}"
                if any(f"{source['title']}|{source['snippet']}" == key for source in sources):
                    continue
                sources.append(item)
            if sources:
                emit({"type": "sources", "items": sources})
        piece = as_text(message.get("content"))
        if not piece or step == "tool_calling" or message.get("role") == "tool":
            continue
        if step == "planning" or (extra.get("group") == "planning" and step != "generating"):
            reasoning += piece
            emit({"type": "reasoning", "text": reasoning})
            continue
        answer += piece
        if sources:
            streamed = True
            emit({"type": "answer", "text": answer})
    if not sources:
        if reasoning:
            emit({"type": "reasoning", "text": ""})
        emit({"type": "answer", "text": cfg["knowledge_empty"]})
    elif answer and not streamed:
        emit({"type": "answer", "text": answer})


def chat_agent(cfg, session_id, messages, emit):
    require_key(cfg)
    if not cfg["maas"]:
        raise RuntimeError("未配置 WORKSPACE_ID")
    if not cfg["agent_id"] or not cfg["environment_id"]:
        raise RuntimeError("未配置 AGENT_ID 或 ENVIRONMENT_ID")
    history = normalize_history(messages)
    text = next((item["content"] for item in reversed(history) if item["role"] == "user"), "")
    if not text:
        raise RuntimeError("请输入内容")
    if session_id and not re.fullmatch(r"sesn_[A-Za-z0-9_-]+", session_id):
        raise RuntimeError("会话 ID 无效")
    sid = session_id or create_session(cfg)
    emit({"type": "session", "sessionId": sid})
    emit({"type": "status", "text": "正在连接会话"})
    query = urllib.parse.urlencode([("event_deltas[]", "message"), ("event_deltas[]", "reasoning")])
    url = f"{cfg['maas']}/api/v1/agentstudio/sessions/{urllib.parse.quote(sid)}/events/stream?{query}"
    request = urllib.request.Request(url, headers={"Authorization": f"Bearer {cfg['api_key']}", "Accept": "text/event-stream"})
    try:
        response = urllib.request.urlopen(request, timeout=cfg["agent_timeout"])
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"订阅事件流失败：{read_error(error)}") from error
    blocks = {}
    order = []
    approved = set()
    posted = False

    def snapshot(kind):
        parts = []
        for event_id in order:
            block = blocks.get(event_id)
            if block and block["kind"] == kind:
                text_value = join_parts(block)
                if text_value:
                    parts.append(text_value)
        return "\n\n".join(parts)

    try:
        for frame in read_response_sse(response):
            if not posted:
                posted = True
                emit({"type": "status", "text": "已提交，等待智能体"})
                post_json(cfg, f"/sessions/{urllib.parse.quote(sid)}/events", {
                    "input": [{"role": "user", "type": "message", "content": [{"type": "text", "text": text}]}]
                })
            data = frame.get("data")
            if not data:
                continue
            if handle_agent_frame(cfg, sid, data, emit, blocks, order, approved, snapshot):
                return
    finally:
        response.close()


def handle_agent_frame(cfg, sid, frame, emit, blocks, order, approved, snapshot):
    frame_type = frame.get("type")
    if frame_type == "event_start":
        remember(blocks, order, (frame.get("event") or {}).get("id"), (frame.get("event") or {}).get("type"))
        return False
    if frame_type == "event_delta":
        piece = delta_piece(frame.get("delta") or {})
        if not piece or not piece["text"]:
            return False
        remember(blocks, order, frame.get("event_id"), piece["kind"])
        block = blocks[frame["event_id"]]
        index = (frame.get("delta") or {}).get("index") or 0
        block["parts"][index] = block["parts"].get(index, "") + piece["text"]
        kind = piece["kind"]
        emit({"type": "reasoning" if kind == "reasoning" else "answer", "text": snapshot(kind)})
        return False
    if frame_type in ("message", "reasoning") and frame.get("role") != "user" and frame.get("id"):
        remember(blocks, order, frame["id"], frame_type)
        text_value = as_text(frame.get("content"))
        if frame.get("status") == "completed" or text_value:
            blocks[frame["id"]]["parts"] = {0: text_value}
            emit({"type": "reasoning" if frame_type == "reasoning" else "answer", "text": snapshot(frame_type)})
        return False
    if frame_type in ("tool_call", "mcp_call", "function_call"):
        data = data_block(frame)
        name = data.get("name") or data.get("tool_name") or frame_type
        emit({"type": "activity", "text": f"调用 {name}"})
        emit({"type": "status", "text": f"正在调用 {name}"})
        return False
    if frame_type == "tool_approval_request":
        data = data_block(frame)
        call_id = data.get("call_id")
        if not call_id or call_id in approved:
            return False
        approved.add(call_id)
        if not cfg["auto_approve"]:
            raise RuntimeError("工具调用需要审批。把 AGENT_AUTO_APPROVE 设为 true。")
        emit({"type": "activity", "text": f"自动允许 {data.get('name') or '工具'}"})
        post_json(cfg, f"/sessions/{urllib.parse.quote(sid)}/events", {
            "input": [{
                "role": "user",
                "type": "tool_approval_response",
                "content": [{"type": "data", "data": {"batch_id": data.get("batch_id"), "call_id": call_id, "result": "allow"}}],
            }]
        })
        return False
    if frame_type == "error":
        error = frame.get("error") or {}
        raise RuntimeError(error.get("message") or error.get("code") or "智能体返回错误")
    if frame_type == "session_status":
        data = data_block(frame)
        status = data.get("session_status")
        reason = (data.get("stop_reason") or {}).get("type")
        if status == "running":
            emit({"type": "status", "text": "智能体运行中"})
        if status == "idle" and reason == "retries_exhausted":
            raise RuntimeError("智能体本轮失败，已保留已生成的内容")
        if status == "idle" and reason == "end_turn":
            return True
        if status == "terminated":
            return True
        if status == "error":
            raise RuntimeError((data.get("stop_reason") or {}).get("message") or "会话进入错误状态")
    return False


def create_session(cfg):
    response = post_json(cfg, "/sessions", {
        "agent": {"type": "agent", "id": cfg["agent_id"]},
        "environment_id": cfg["environment_id"],
        "title": "网页对话",
    })
    session_id = response.get("id") or (response.get("data") or {}).get("id")
    if not session_id:
        raise RuntimeError("创建会话成功，但响应里没有会话 ID")
    return session_id


def post_json(cfg, path, body):
    url = f"{cfg['maas']}/api/v1/agentstudio{path}"
    request = urllib.request.Request(
        url,
        data=json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {cfg['api_key']}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            raw = response.read().decode()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as error:
        raise RuntimeError(explain(read_error(error))) from error


def open_sse(url, cfg, body, timeout):
    request = urllib.request.Request(
        url,
        data=json.dumps(body).encode(),
        headers={
            "Authorization": f"Bearer {cfg['api_key']}",
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
        },
        method="POST",
    )
    try:
        response = urllib.request.urlopen(request, timeout=timeout)
    except urllib.error.HTTPError as error:
        raise RuntimeError(explain(read_error(error))) from error
    except urllib.error.URLError as error:
        raise RuntimeError("连接百炼失败，请检查 WORKSPACE_ID 和网络") from error
    try:
        yield from read_response_sse(response)
    finally:
        response.close()


def read_response_sse(response):
    buffer = b""
    while True:
        chunk = response.read(2048)
        if not chunk:
            break
        buffer += chunk
        while b"\n\n" in buffer:
            raw, buffer = buffer.split(b"\n\n", 1)
            frame = parse_sse(raw.decode("utf-8", "replace"))
            if frame:
                yield frame
    if buffer.strip():
        frame = parse_sse(buffer.decode("utf-8", "replace"))
        if frame:
            yield frame


def parse_sse(raw):
    data = []
    saw = False
    for line in raw.splitlines():
        if not line or line.startswith(":"):
            continue
        if line.startswith("data:"):
            saw = True
            data.append(line[5:].lstrip())
    if not saw:
        return None
    payload = "\n".join(data)
    if payload == "[DONE]":
        return {"done": True}
    try:
        return {"data": json.loads(payload)}
    except json.JSONDecodeError:
        return None


def normalize_history(messages):
    result = []
    for item in messages if isinstance(messages, list) else []:
        if not isinstance(item, dict) or item.get("role") not in ("user", "assistant"):
            continue
        content = str(item.get("content") or "").strip()
        if content:
            result.append({"role": item["role"], "content": content})
    return result[-20:]


def as_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(part if isinstance(part, str) else (part or {}).get("text") or "" for part in content)
    if isinstance(content, dict):
        return content.get("text") or ""
    return ""


def parse_json(value):
    if isinstance(value, dict):
        return value
    if not value:
        return {}
    try:
        parsed = json.loads(value)
    except (TypeError, json.JSONDecodeError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def knowledge_status(step, step_change):
    if step_change == "plan_start" or step == "planning":
        return "正在规划检索"
    if step_change == "tool_calling" or step == "tool_calling":
        return "正在检索知识库"
    if step_change == "generation_start" or step == "generating":
        return "正在生成回答"
    return ""


def find_docs(message):
    pools = [
        ((message.get("additional_kwargs") or {}).get("extra_json") or {}).get("docs"),
        ((message.get("extra") or {}).get("extra_json") or {}).get("docs"),
        (message.get("extra") or {}).get("docs"),
        (message.get("additional_kwargs") or {}).get("docs"),
    ]
    for docs in pools:
        if isinstance(docs, list):
            return docs
    return []


def normalize_doc(doc):
    if not isinstance(doc, dict):
        return None
    meta = doc.get("metadata") or doc.get("meta") or {}
    title = meta.get("doc_name") or meta.get("title") or meta.get("hier_title") or doc.get("title") or doc.get("doc_name") or "知识切片"
    snippet = re.sub(r"\s+", " ", str(doc.get("text") or doc.get("content") or meta.get("content") or doc.get("snippet") or "")).strip()
    score = doc.get("score", doc.get("_score"))
    item = {"title": str(title), "snippet": snippet[:180]}
    if isinstance(score, (int, float)):
        item["score"] = round(score, 2)
    return item


def remember(blocks, order, event_id, kind):
    if not event_id or kind not in ("message", "reasoning"):
        return
    if event_id not in blocks:
        blocks[event_id] = {"kind": kind, "parts": {}}
        order.append(event_id)


def join_parts(block):
    return "".join(text for _, text in sorted(block["parts"].items(), key=lambda item: item[0]))


def delta_piece(delta):
    if delta.get("type") == "reasoning_delta" or isinstance(delta.get("reasoning"), str):
        return {"kind": "reasoning", "text": delta.get("reasoning") or ""}
    return {"kind": "message", "text": as_text(delta.get("content"))}


def data_block(frame):
    for item in frame.get("content") or []:
        if isinstance(item, dict) and item.get("type") == "data" and item.get("data"):
            return item["data"]
    return frame.get("data") or {}


def require_key(cfg):
    if not cfg["api_key"]:
        raise RuntimeError("函数未配置 BAILIAN_API_KEY")


def read_error(error):
    text = error.read().decode("utf-8", "replace")
    try:
        payload = json.loads(text)
    except json.JSONDecodeError:
        return text[:400] or f"HTTP {error.code}"
    message = payload.get("message") or (payload.get("error") or {}).get("message") or payload.get("code") or text
    request_id = payload.get("request_id") or payload.get("requestId")
    return f"{message}（request_id: {request_id}）" if request_id else str(message)


def explain(message):
    if message and "workspace endpoint access denied" in message.lower():
        return f"业务空间拒绝访问。请核对函数环境变量 WORKSPACE_ID，并确认 API Key 属于这个空间。{message}"
    return message


def main():
    load_local_env()
    port = int(os.environ.get("FC_SERVER_PORT") or os.environ.get("PORT") or "9000")
    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    print(f"bailian fc proxy  http://0.0.0.0:{port}")
    server.serve_forever()


if __name__ == "__main__":
    main()
