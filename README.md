# 百炼流式对话

[![Star](https://img.shields.io/github/stars/jiangshang-dev/aliyun-ai-demo?style=social)](https://github.com/jiangshang-dev/aliyun-ai-demo/stargazers)
[![Node](https://img.shields.io/badge/node-%3E%3D18-339933)](https://github.com/jiangshang-dev/aliyun-ai-demo)
[![Vue](https://img.shields.io/badge/vue-3-42b883)](https://github.com/jiangshang-dev/aliyun-ai-demo)

阿里云百炼的流式对话示例。一个页面里接通大模型、知识库问答和托管智能体，密钥只留在服务端，浏览器拿不到。

仓库：<https://github.com/jiangshang-dev/aliyun-ai-demo>
百炼控制台：https://bailian.console.aliyun.com/cn-beijing/rag/knowledge/detail/3hmxii6hdf?fromCreate=true

## 先 Star，再 Clone

这个仓库公开出来，是为了让用得到的人把它留下来。

1. 打开 <https://github.com/jiangshang-dev/aliyun-ai-demo> ，点右上角 **Star**。
2. Star 之后再 clone。

不准备 Star，就不要 clone，也不要 fork。下面的安装命令是给已经 Star 的人准备的。

```bash
git clone https://github.com/jiangshang-dev/aliyun-ai-demo.git
cd aliyun-ai-demo
```

## 它解决什么问题

百炼的三路能力入口不一样：大模型走 OpenAI 兼容接口，知识库走已发布的知识问答，托管智能体走 Session API。控制台没有一条可以直接嵌进自己页面的对话地址。

这个示例把三条流收成同一个页面协议：

- 浏览器只请求本机或函数计算上的 `/api/meta`、`/api/chat`。
- 服务端持有 `BAILIAN_API_KEY`，把百炼的 SSE 转成统一事件。
- 回答按全文快照推送，前端直接覆盖渲染，并支持 Markdown。
- 知识库没有检索到切片时，不把模型自由发挥的内容展示出来，只回复统一话术。

## 能力

| 页面 | 上游 | 页面上能看到的 |
| --- | --- | --- |
| 大模型 | `POST {LLM_BASE_URL}/chat/completions` | 逐段回答，可选思考过程 |
| 知识库 | `POST /api/v2/apps/knowledge/chat` | 回答、检索过程、折叠的引用来源 |
| 智能体 | Managed Agent Session + 事件流 | 工具调用过程、多轮会话 |

托管智能体控制台里的「部署」是定时或手动触发，不是可分享的对话页。这里用 Session API：先订阅事件流，再提交用户消息，按增量拼成全文。工具需要审批时，演示环境用 `AGENT_AUTO_APPROVE=true` 自动允许。

## 架构

```text
浏览器
  │  GET /api/meta
  │  POST /api/chat   （text/event-stream）
  ▼
Node 服务  或  函数计算 Web 函数
  │  Authorization: Bearer <只存在于服务端的 Key>
  ▼
百炼
  ├─ 大模型兼容接口
  ├─ 知识问答
  └─ 托管智能体
```

`VITE_API_BASE` 留空时，页面请求本机 Node。填上函数公网地址后，浏览器直接请求函数，本机不再读取密钥。

## 环境要求

- Node.js 18 或更高版本
- npm、pnpm 均可。Windows 推荐 pnpm，并保留 `package.json` 里的 `pnpm.onlyBuiltDependencies`，否则 esbuild 的安装脚本会被跳过，页面无法编译
- 一个百炼 API Key，以及对应的业务空间、知识问答或智能体 ID

Linux、macOS、Windows 使用同一组命令。环境变量由 Node 读取，不依赖 shell 的 `KEY=value` 写法。

## 快速开始

```bash
npm install
cp .env.example .env.development
```

编辑 `.env.development`，至少填入 `BAILIAN_API_KEY`。然后：

```bash
npm run dev
```

打开 <http://127.0.0.1:8787> 。

生产构建：

```bash
npm run build
npm run start
```

`npm run dev` 读取 `.env.development`，`npm run start` 读取 `.env.production`。改完配置必须重启进程。Vite 只在启动时注入 `VITE_` 变量。

## 配置

完整字段和注释见 [`.env.example`](.env.example)。不要把真实密钥提交到仓库。

| 变量 | 作用 | 谁需要 |
| --- | --- | --- |
| `BAILIAN_API_KEY` | 百炼密钥，只放服务端 | 全部 |
| `LLM_BASE_URL` / `LLM_MODEL` | 大模型兼容接口和模型名 | 大模型 |
| `WORKSPACE_ID` | 业务空间 ID，知识库和智能体的域名由它拼出 | 知识库、智能体 |
| `KNOWLEDGE_AGENT_ID` | 已发布知识问答的 `aid-` ID | 知识库 |
| `KNOWLEDGE_EMPTY_REPLY` | 本轮没有检索到切片时的固定回复 | 知识库，可选 |
| `AGENT_ID` / `ENVIRONMENT_ID` | 智能体 ID 和云端运行环境 ID | 智能体 |
| `AGENT_AUTO_APPROVE` | 工具审批是否自动允许 | 智能体 |
| `VITE_API_BASE` | 函数公网地址。留空则走本机 | 前端 |

ID 从百炼控制台复制：

- 业务空间 ID：控制台右上角业务空间
- 知识问答 ID：知识库 → 知识问答，已发布应用，`aid-` 开头
- 智能体 ID、运行环境 ID：Managed Agent 的智能体详情和运行环境，分别是 `agent_`、`env_` 开头

知识库文档只在「知识库」页签里被检索。大模型页签不会自动引用这些文档。智能体只有在控制台挂了检索工具时才会用到它们。

## 前端协议

`GET /api/meta` 返回各模式是否可调用。看 `llmReady`、`knowledgeReady`、`agentReady`。`keyHint` 只有密钥前后几位。

`POST /api/chat` 的请求体：

```json
{
  "mode": "knowledge",
  "sessionId": "",
  "messages": [
    { "role": "user", "content": "这些资料主要在讲什么？" }
  ]
}
```

`mode` 取 `llm`、`knowledge`、`agent`。大模型和知识库不保存会话，每一轮提交最近 20 条 `user` / `assistant` 消息。智能体只使用最后一条用户消息，用返回的 `sesn_` 会话 ID 续聊。

响应是 SSE。`answer` 和 `reasoning` 的 `text` 是截至目前的全文，前端覆盖显示，不要把增量拼到上一帧后面。`answer` 是 Markdown。

| type | 含义 |
| --- | --- |
| `status` | 临时状态，本轮结束即清除 |
| `reasoning` | 思考内容 |
| `answer` | 回答正文 |
| `activity` | 检索或工具过程，追加显示 |
| `sources` | 知识库引用，整表替换 |
| `session` | 智能体会话 ID |
| `error` | 本轮失败 |
| `done` | 本轮正常结束 |

知识库在本轮没有任何切片时，服务端丢弃模型原文，只推送 `KNOWLEDGE_EMPTY_REPLY`。默认是「知识库中没有检索到相关内容。」

## 函数计算

要把密钥放到云上时，使用 `fc/` 里的 Web 函数，不要用内置运行时。内置运行时会把整段响应缓冲完再返回，页面无法逐字显示。

| 项 | 值 |
| --- | --- |
| 类型 | Web 函数 |
| 运行环境 | 自定义运行时，Python 3.10 或 3.12 |
| 代码 | `bailian-fc.zip`（`bootstrap` 与 `server.py`） |
| 启动命令 | `python3 -u server.py` |
| 监听端口 | `9000` |
| 超时 | `180` 秒 |
| 认证 | 创建后在触发器里改为无需认证 |
| CORS | 关闭。函数代码自己返回跨域头 |

环境变量与 `.env.example` 中的服务端字段相同，不要写入 `HOST`、`PORT`。`LD_LIBRARY_PATH`、`PATH`、`PYTHONPATH` 是运行时自带的，保留。

部署后打开 `https://<函数域名>/api/meta`。三个 `Ready` 为 `true` 后，把域名写入 `VITE_API_BASE`，不要末尾斜杠，不要加 `/api/meta`，然后重启 `npm run dev`。

无需认证表示知道地址的人都能调用，会消耗函数和百炼额度。公开演示前请自行加上鉴权。

更细的控制台步骤见 [`docs/说明文档.md`](docs/说明文档.md)。只对接知识库的前端说明见 [`docs/前端调用说明 2.0.docx`](docs/前端调用说明%202.0.docx)。

## 目录

```text
src/            Vue 3 页面
server/         Node 转发，开发与生产构建都走这里
fc/             函数计算自定义运行时
docs/           部署说明与前端调用说明
.env.example    配置模板
```

## 安全

- 密钥、业务空间 ID、应用 ID 只出现在服务端环境变量或函数环境变量中。
- `.env.development` 和 `.env.production` 不要提交。
- 回答里的 Markdown 经 DOMPurify 清洗后再渲染。
- 函数公网地址等同于一把没有签名的调用入口。只适合自己试用。

## 参与贡献

先 Star，再提 Issue 或 Pull Request。Issue 请写清模式（大模型、知识库或智能体）、请求 ID 和去掉密钥后的报错原文。

如果这个示例帮你接上了百炼，回到仓库主页点一次 Star：<https://github.com/jiangshang-dev/aliyun-ai-demo>
