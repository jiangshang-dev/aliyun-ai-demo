# 百炼流式对话 Demo

Vue 3 页面，服务端转发阿里云百炼的三路流式接口。API Key 只放在服务端环境文件里，浏览器拿不到。

## 启动

```bash
npm install
npm run dev
```

项目里的 `.npmrc` 关闭了安装脚本，避免 `fsevents` 源码编译卡住。

打开 http://127.0.0.1:8787

生产构建：

```bash
npm run build
npm run start
```

`npm run dev` 读 `.env.development`，`npm run start` 读 `.env.production`。改完配置要重启进程。字段说明见 `.env.example`。

## 三种对话

| 页面 | 百炼接口 | 必填配置 |
| --- | --- | --- |
| 大模型 | `LLM_BASE_URL/chat/completions` | `BAILIAN_API_KEY`、`LLM_MODEL` |
| 知识库 | `POST /api/v2/apps/knowledge/chat` | 再加 `WORKSPACE_ID`、`KNOWLEDGE_AGENT_ID` |
| 智能体 | Managed Agent Session + SSE | 再加 `AGENT_ID`、`ENVIRONMENT_ID` |

业务空间 ID 在百炼控制台右上角的业务空间里复制。知识问答 ID 在「知识库 → 知识问答」已发布应用上。托管智能体的智能体 ID、运行环境 ID 在 Managed Agent 对应页面。

托管智能体的「部署」是手动或定时触发，不是可分享的对话页。这个 Demo 用 Session API 在本地页面里对话：先订阅事件流，再提交消息，按增量拼接回答。工具若要求审批，默认按 `AGENT_AUTO_APPROVE=true` 自动允许。
