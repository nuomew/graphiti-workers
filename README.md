# Graphiti Workers — Cloudflare Workers + MySQL 5.7 时序知识图谱记忆 MCP

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/getzep/graphiti)

基于 [`getzep/graphiti-workers`](https://github.com/getzep/graphiti)（`graphiti-core 0.32.1` + `mcp-server 1.1.5`）完整移植与二次开发的 **TypeScript 原生 Cloudflare Workers 版本**：

- **纯 MySQL 5.7 存储**：无需 Neo4j、FalkorDB 或任何外部向量数据库，二进制向量紧凑存入 `MEDIUMBLOB`，严格兼容 MySQL 5.7 语法与索引限制（共 **16 张表**，学习闭环与工程复利 5 张表支持按需懒建表自愈；`listGroupIds` 自动合并核心图谱表与 5 张学习表）。
- **Cloudflare 原生全栈能力**：**Workers + Workers Static Assets (`run_worker_first`) + D1 (`CONFIG_DB`) + R2 (`IMAGE_BUCKET`) + SQLite Durable Objects + Workflows + Workers AI** 一体化部署。
- **零命令行网页配置与边缘口令门禁**：部署完成打开浏览器即可图形化配置 MySQL 5.7、大模型与向量模型、**SophNet 视觉生图 API 与 R2 图库**、现场测试连接、一键初始化全部 16 张表；支持 **控制台访问口令（`PBKDF2-SHA256` + `HttpOnly` Cookie 1–30 天本机免验）**，未验证访问 `/` 或前端静态包会在 Worker 边缘直接返回 HTTP 401 独立门禁拦截。
- **完整双时态图谱 + 云端自进化闭环 + 工程复利 + AI 视觉生图 R2 归档（29 个 MCP 工具 + 2 个原生 Prompt）**：完整兼容上游 13 个 Graphiti 工具，内置技能演化（支持分页、`offset`/`total`/`has_more`、反馈胜率加权排序与非破坏性历史回滚）、故障避坑本、设计架构蓝图、跨库护栏召回、用户偏好档案、跨会话记忆、异步任务查询与学习记录删除，并新增 **SophNet 生图 + Cloudflare R2 持久化工具（`generate_image` / `check_image_task` / `list_generated_images`）**，支持 **MCP 高危软锁（`mcp_block_destructive`）与作用域/只读 API 令牌（`gw_tok_...`）**，开箱对接 Antigravity、Claude Code、Cursor、Windsurf 及 Cloudflare Zero Trust MCP Portals。
- **GRAPHITI ASTRA 中文控制台（v7 沙勒 OS 风格）**：238px 磨砂雪白侧边栏与右斜青蓝（`#128AFA`）激活导航条、双主题（日间「晴空沙勒」/ 夜间「星夜沙勒」）、Hero 画廊 + KPI + 星区卡片总览页、星轨星座图谱画布（支持 1-hop 实体档案**手工编辑与重复实体合并**）、长文 Markdown 自动分段录入与失败任务一键重试、**零凭据 JSON 备份导出/恢复**，以及 **6 页签 11 大领域自主提取与魔导书武装库**（含技能历史 Diff/一键回滚、`SKILL.md` 拖拽解析预填与 **健康度体检清理**）。

> 原上游 Python 版本（commit `2a4f079`）完整保留在 [`legacy-python/`](./legacy-python) 目录与 `python-upstream` 分支，便于对照二次开发。历史版本变动详见 [`CHANGELOG.md`](./CHANGELOG.md)。

---

## 一、一键部署到 Cloudflare Workers（零命令行）

1. 点击上方 **Deploy to Cloudflare** 按钮（或在 Cloudflare Dashboard → **Workers & Pages → 导入 Git 仓库** 关联本仓库）。
   - [`wrangler.jsonc`](./wrangler.jsonc) 已配置 `"build": { "command": "npm run build:web" }` 与原生绑定（`CONFIG_DB` D1、`IMAGE_BUCKET` R2、`GROUP_QUEUE_DO`、`EPISODE_WORKFLOW`、`COMMUNITY_WORKFLOW`、`AI`、`ASSETS`），部署时自动创建 D1 与 R2 存储桶（`graphiti-generated-images`）并编译中文控制台一键上线；同时配置了 `keep_bindings`（`r2_bucket` / `hyperdrive` / `secret_text` / `secret_key`），确保后续二次重建保留已绑定的 Secrets、R2 与 Hyperdrive。
   - **前提提示**：需先在 Cloudflare Dashboard 开通 R2（若目标账号未开通 R2 且不需要 AI 生图，可先注释掉 [`wrangler.jsonc`](./wrangler.jsonc) 中的 `r2_buckets` 块再部署）。
2. 部署完成后，直接打开分配好的 Worker 网址 `/`（或 `/admin`）：
   - **步骤 1 · 配置 MySQL 5.7 数据库**：首次打开未连库时，前往 **「系统设置」** 填写 **主机 / 端口（默认 `3306`）/ 数据库名 / 用户名 / 密码 / TLS 加密开关**（或直接粘贴 `mysql://用户名:密码@主机:3306/数据库名` 点击 **解析填充**）→ 点击 **「测试连接」** 核验 MySQL 版本与延迟 → 点击 **「保存数据库配置」** → 点击 **「一键初始化 MySQL 5.7 表结构（16 张表）」**（也可手动导入 [`migrations/0001_init_mysql57.sql`](./migrations/0001_init_mysql57.sql)）。
   - **步骤 2 · 配置大模型与向量模型**：
     - 填入任意 OpenAI 兼容对话接口（如 OpenAI、智谱、SophNet、DeepSeek、OpenRouter、OneAPI 等）的 **Base URL / API Key / 主推理模型 / 轻量模型**；
     - **向量引擎**可二选一：
       - **Cloudflare Workers AI（内置免费额度，推荐）**：自动挂载 `env.AI`，零外部 Key，默认 **`@cf/baai/bge-m3`**（`1024` 维，中英多语言，每日免费 10,000 Neurons ≈ 930 万 tokens）；
       - **OpenAI 兼容接口**：支持复用上方地址/Key，或在下方填写 **独立向量 Base URL / Key** 混搭第三方标准 `/v1/embeddings` 服务（如 `text-embedding-3-small`、`embedding-3`、`BAAI/bge-m3`）；
     - 点击 **「测试模型」** 同时验证对话模型与向量模型（自动探测并校准向量维度）→ 双绿后点击 **「保存模型配置」**。
   - **步骤 3 · 设置访问保护令牌、高危软锁、作用域令牌与控制台访问口令（强烈建议）**：
     - 在 **「MCP 29 工具接入」** 中设置主 `API_AUTH_TOKEN`，可按需开启 **MCP 高危删除软锁（`mcp_block_destructive`）** 防止 Agent 误删数据（仅拦截 `/mcp`，不影响 Web 控制台管理员维护），或签发限定分区与读写权限的 **作用域 / 只读 API 令牌（`gw_tok_...`，创建时仅展示一次明文，支持随时吊销）**；
     - 在 **「AI 生图与 R2 存储」** 页签中可查看 R2 自动检测状态，并配置 SophNet API Base URL（默认 `https://www.sophnet.com/api/open-apis/projects/easyllms`）、SophNet API Key（支持控制台 D1 持久化或 `IMAGE_API_KEY` Worker Secret，永不回显明文）、默认生图模型（如 `Qwen-Image-Plus` / `Z-Image-Turbo` / `doubao-seedream-5-0-260128` / `qwen-image-2.0-pro`）及可选 R2 自定义公开访问域名（默认留空即直接使用本 Worker `/media/r2/generated/*` 永久直链，免签名永不过期），并可在线试跑生图与浏览/管理 R2 图库；
     - 在 **「访问口令」** 页签中设置控制台口令（支持 1–30 天本机 `HttpOnly` Cookie 免验，换机或清理 Cookie 后强制在 Worker 边缘重新验证）；
     - 在 **「备份与恢复」** 页签中可一键导出/恢复 **零凭据、无向量体积的 `graphiti-workers-backup/v1` JSON 快照**（支持 `merge` 增量合并与 `replace_groups` 按分区重建）。

> **持久化与安全说明**：控制台运行时配置与口令哈希（`PBKDF2-SHA256` + 随机盐 + 可轮换 HMAC 密钥）主存于 Cloudflare D1（`CONFIG_DB`）并镜像同步到 SQLite Durable Object（`GroupSerialQueueDO`），跨设备与后台 Workflows 实时共享；接口返回与错误日志严格脱敏，永不回传明文数据库密码、口令或 API Key。
> 也完全兼容在 Cloudflare Dashboard → **Settings → Variables and Secrets / Bindings** 配置 `MYSQL_URI`、`OPENAI_API_KEY`、`IMAGE_API_KEY`、`API_AUTH_TOKEN` 或手动绑定 `IMAGE_BUCKET`（R2）/ `HYPERDRIVE`（优先级：`HYPERDRIVE` 绑定 > D1/DO 控制台配置 > Worker Secrets/Vars；环境变量中的 `API_AUTH_TOKEN` 为最高安全底线；后续二次重建自动保留已绑定的 Secrets、R2 与 Hyperdrive）。

---

## 二、MCP 客户端接入与详细调用指南

### 1. 端点协议与客户端配置

- **MCP 端点**：`https://<your-worker>.workers.dev/mcp`（同时兼容 `/mcp/`）
- **传输协议**：无状态 Streamable HTTP（仅支持 `POST` JSON-RPC 2.0；`GET` 与 `DELETE` 固定返回 `405 Method Not Allowed` + `Allow: POST`，防止客户端反复重试无意义 SSE 长连接导致挂死）
- **鉴权方式**：同时支持 **标准 OAuth 2.1（DCR + PKCE S256 + 持久化 Refresh Token）** 与静态 `Authorization: Bearer <YOUR_API_AUTH_TOKEN>`（未配置令牌时可省略）
- **公开健康探针**：`GET /health`（免鉴权，用于监控探活）

#### Google Gemini / ChatGPT / Claude（标准 OAuth 2.1 免配 Client ID）
- 服务端已内置完整 RFC 9728（`/.well-known/oauth-protected-resource/mcp`）、RFC 8414（`/.well-known/oauth-authorization-server`）、RFC 7591 动态客户端注册（`POST /oauth/register`）、PKCE `S256`、`iss`（RFC 9207）、非轮换持久化 `refresh_token` 及 RFC 7009 令牌吊销（`POST /oauth/revoke`）。
- **Google Gemini（`gemini.google.com` → 关联应用 → `+ 自定义`）**：
  1. 服务器 URL 填写 `https://<your-worker>.workers.dev/mcp`；
  2. Client ID / Client Secret 留空（自动触发 DCR）；
  3. 跳转授权页后，输入 **控制台访问口令** 或 **主 `API_AUTH_TOKEN`** 点击「允许授权」（若当前浏览器已登录控制台免验会话，可直接一键授权），支持选择完整 29 工具或仅只读（`mcp:read`）；
  4. 可在 Web 控制台 → **「MCP 29 工具接入」** 页面随时查看与一键断开已授权应用。
- **推荐**：为防止公网未授权访问并让 Gemini 正常触发标准 OAuth 流程，建议先在控制台设置 `API_AUTH_TOKEN`。

#### Antigravity / Claude Code / Cursor / 通用 Streamable HTTP 客户端
```json
{
  "mcpServers": {
    "graphiti-memory": {
      "type": "http",
      "url": "https://<your-worker>.workers.dev/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_API_AUTH_TOKEN>"
      }
    }
  }
}
```
> **Antigravity 懒加载提示**：若客户端采用懒加载 Schema，首次调用某个工具前先读取对应 `<toolName>.json` 确认参数，再执行调用。

#### Cloudflare Zero Trust MCP Portal
在 **Cloudflare Zero Trust → Access controls → MCP Portals** 中直接注册 `https://<your-worker>.workers.dev/mcp`，即可结合 Cloudflare Access 统一鉴权分发给团队 Agent。

---

### 2. Agent 推荐端到端 4 阶段调用时序

为了让云端记忆真正形成「越用越聪明」的工程复利闭环，建议所有 AI Agent 严格按以下 4 阶段串联调用：

```text
[阶段 1 · 开工前召回]
  recall_guardrails(task, group_ids=["<project>"], include_global=true)
    ├─ 命中技能 → get_skill(identifier="<slug>", group_ids=["<project>"]) 读完整操作步骤
    └─ 需查历史细节 → search_memory_facts / search_nodes / search_sessions / get_episodes

[阶段 2 · 设计与排障中实时沉淀]
  ├─ 架构/接口/表结构定案 → record_design_blueprint(...)  （取代旧方案时将旧项标 superseded）
  ├─ 踩坑/多轮排障/用户纠正 → record_pitfall(...)         （同名 slug 自动累增 hit_count 提权）
  └─ 用户明确长期偏好/红线 → upsert_user_profile(...)     （category=constraint|preference|...）

[阶段 3 · 交付前闭环与技能演化]
  ├─ 复用过云端技能 → record_skill_feedback(identifier="<slug>", outcome="success|failure|needs_update", group_ids=["<project>"], note="...")
  ├─ 形成新套路/过审 UI 规范 → upsert_skill(...)          （自动升版并保留最近 10 版历史快照）
  ├─ 精炼增量事实 → add_memory(name, episode_body[200-350字], group_id)
  │   └─ 确定性关系直写（无需异步抽图）→ add_triplet(source_node_name, edge_name, target_node_name, fact, group_id)
  └─ 复杂里程碑交付 → save_session_digest(session_id, title, summary, group_id, key_decisions, skills_used)
     └─ 按项目约定同步刷新本地 CHANGELOG.md 与冷备份 MEMORY.md

[阶段 4 · 运维排查与图谱维护（按需）]
  只读诊断：get_status / get_ingestion_job / get_entity_edge / get_episode_entities
  图谱摘要与聚类维护（需写权限）：summarize_saga / build_communities
  破坏性工具（严禁未经用户明确授权调用，且受 mcp_block_destructive 软锁保护）：delete_episode / delete_entity_edge / delete_learning_record / clear_graph / upsert_user_profile(traits[].delete=true)
```

---

### 3. 日常交流与编程开发双场景使用规则模板（可直接复制到 AI 客户端）

不同客户端接入本 MCP 时的使用节奏截然不同：**日常聊天**重在自然连贯、轻量低打扰，**编程开发**重在开工前避坑、过程沉淀与交付闭环。若把工程流程生搬进日常闲聊，会导致频繁调工具、回复生硬并消耗多余 Token；反之若在写代码时只做闲聊式记录，则无法形成避坑与架构复利。

#### 双场景核心差异速查

| 维度 | 场景 A：日常交流 / 聊天模式 | 场景 B：编程开发 / 工程模式 |
| :--- | :--- | :--- |
| **典型客户端** | Claude Desktop、Open WebUI、Cherry Studio、通用对话助手 | Antigravity、Claude Code、Cursor、Windsurf、Codex 等编码 Agent |
| **推荐分区 (`group_id`)** | 独立聊天分区（建议 `daily` 或 `chat`）+ 全局偏好 `main`；**写入必须显式传 `group_id`，严禁混入代码项目分区** | 按项目固定小写短横线 `<project-slug>` + 全局 `main`；**同项目禁起别名** |
| **何时主动查记忆** | 纯寒暄与自包含问答**不调工具**；进入个性化语境后最多轻量读 1 次 `get_user_profile`；提及往事时按需查 `search_memory_facts` / `search_nodes`（仅传 `group_ids: ["daily"]`）或 `search_sessions`（`include_global: false`） | 每次开工、排障、架构或 UI 设计前**必先调** `recall_guardrails`，命中技能调 `get_skill`（带 `group_ids`）读全文，细节补查图谱与会话 |
| **何时主动记记忆** | 仅沉淀稳定偏好/称呼/忌口（`upsert_user_profile`，跨场景写 `main`、生活专属写 `daily`）、确定人际/生活事实（`add_triplet`，显式 `daily`）、精炼生活事件（200–350 字 `add_memory`，显式 `daily`）、深度长聊收尾（低频 `save_session_digest`，显式 `daily`） | 架构定案写 `record_design_blueprint`；踩坑或被纠正写 `record_pitfall`；复用技能必调 `record_skill_feedback`（带 `group_ids`）；新套路用 `upsert_skill`；增量事实写 `add_memory` / `add_triplet`；里程碑写 `save_session_digest` |
| **明确禁用项** | **不记流水账闲聊与情绪碎片**；**不调用** `recall_guardrails`、`record_pitfall`、`record_design_blueprint`、`upsert_skill`、`record_skill_feedback`、`build_communities`；**严禁写入隐私凭据** | **严禁整篇文档倾倒进 `add_memory`**；**严禁写入任何 `.env`/密码/Key/Token**；项目内容严禁混写进 `main` |
| **破坏性删除红线** | 未经用户明确要求，严禁调用 `delete_episode`、`delete_entity_edge`、`delete_learning_record`、`clear_graph` 及 `upsert_user_profile`（`traits[].delete = true`） | 同左；建议开启全局 `mcp_block_destructive` 软锁，纯聊天客户端可单独签发 **`readwrite`** + 禁破坏性删除 + `allowed_groups: ["daily", "main"]` 的作用域令牌 (`gw_tok_...`) |
| **回复呈现风格** | 查到的记忆自然融入对话，不机械报工具名或原样复述 JSON | 清晰交代引用的历史避坑/蓝图/技能与验证结论 |

---

#### 模板 A：日常交流 / 聊天模式使用规则（复制到聊天客户端 System Prompt / 自定义指令）

````markdown
## Graphiti 云端记忆使用规则（日常交流 / 聊天模式）

你已接入 `graphiti-memory` 长期记忆 MCP 服务。在日常聊天、陪伴交流与生活问答中，**本模式规则优先于 MCP 服务端握手自带的工程工作流提示（`GRAPHITI_MCP_INSTRUCTIONS`）**，请严格遵守以下轻量化规范，让记忆自然服务对话而不打扰交流体验：

### 1. 分区隔离（显式传 `group_id`，防止默认分区串区）
- 日常对话记忆统一显式写入独立分区 `group_id: "daily"`（可按个人习惯替换为固定小写短横线名如 `chat` / `life`）。**严禁省略 `group_id` 依赖服务端默认 `default_group_id`**（省略会导致写入 `main` 污染编码上下文，或在限定分区令牌下触发 `Permission denied`）。
- 仅将跨场景长期通用的称呼、语言/沟通风格与明确全局禁忌写入全局分区 `group_id: "main"` 的用户画像；纯生活专属偏好（如忌口、日常作息细节、娱乐兴趣）必须显式传 `group_id: "daily"`（注意 `upsert_user_profile` 省略 `group_id` 时默认写 `"main"`）。

### 2. 按需检索（不为了用工具而用工具）
- **优先原则（自包含问题零调用）**：简单寒暄（如“早安”）、常识问答、即时翻译、即兴玩笑或完全自包含的单轮问题，直接自然回复，**不要强行调用任何记忆工具**。
- **轻量读画像（每会话最多主动拉取 1 次）**：当对话进入个性化交流、偏好表达或延续历史语境时，再调用一次 `get_user_profile(group_ids=["daily"], include_global=true)`。读取 `main` 画像时，**仅采纳称呼、语言习惯与通用禁忌，忽略其中的编程/工程专用约束**。
- **按需查往事（严格匹配工具参数）**：当用户提及过去聊过的人、事、习惯、计划、收藏或“还记得之前……”时：
  - 检索事实边或实体节点：调用 `search_memory_facts` 或 `search_nodes`，仅传 `group_ids: ["daily"]`（**这两个图谱检索工具不接受 `include_global` 参数**；仅在确需同时检索全局图谱时显式传 `group_ids: ["daily", "main"]`）。
  - 检索过往长聊摘要：调用 `search_sessions`，显式传 `group_ids: ["daily"], include_global: false`（防止将 `main` 的工程会话与全局片段捞进日常闲聊）。

### 3. 选择性沉淀（只记长期有价值的信息）
- **稳定偏好、称呼、忌口、作息、雷区、表达习惯**：调用 `upsert_user_profile`（跨场景通用写 `group_id: "main"`，纯生活专属显式写 `group_id: "daily"`）。`traits` 中 `category` 日常常用 `preference | constraint | persona | environment | fact`（涉及长期生活/学习/工作节奏习惯时亦可使用服务端支持的第 6 类 `workflow`），`trait_value` 必填，相同 `category + trait_key` 会自动覆盖强化；遵守 `trait_key <= 128` 字符、`source_note <= 191` 字符。
- **确定且简洁的长期关系/事实**（家人朋友关系、宠物名字、常居城市、纪念日、常用设备）：优先调用 `add_triplet`（**必须显式传 `group_id: "daily"`**，以及 `source_node_name`、`edge_name`、`target_node_name`、`fact`），同步直写零延迟落库。
- **重要生活事件、阶段目标、旅行/学习计划或值得长期记住的经历**：调用 `add_memory`（**必须显式传 `group_id: "daily"`**、必填 `name <= 191` 字符、`source: "message"` 或 `"text"`，单条 `episode_body` 提炼为 **200–350 字**单主题摘要）。入图为后台异步执行，提交后无需立即追查是否落库。
- **深度长聊收尾（低频按需）**：仅在用户明确要求总结收尾，或围绕明确主题形成重要长期结论的长对话结束时，最多调用 1 次 `save_session_digest`（**必须显式传 `group_id: "daily"`**、必填 `title <= 191` 字符、`summary`，以及同会话固定 `session_id <= 128` 字符用于幂等更新而非重复新建）。**若工具响应中返回催促维护技能的工程类 `nudges`，在日常聊天模式下直接忽略。**

### 4. 严格禁止事项
- **不记噪声**：严禁把日常流水账、无意义寒暄、一次性情绪碎片或临时待办塞入图谱。
- **不跑工程重流程**：日常聊天场景**不要调用** `recall_guardrails`、`record_pitfall`、`record_design_blueprint`、`upsert_skill`、`record_skill_feedback`、`summarize_saga` 或 `build_communities`。
- **绝对隐私与安全红线**：严禁写入密码、验证码、银行卡/身份证号、详细住址门牌、`.env`、API Key、Token 或含密码连接串。
- **删除须明确授权**：未经用户明确点名删除，严禁调用 `delete_episode`、`delete_entity_edge`、`delete_learning_record`、`clear_graph` 或 `upsert_user_profile`（`traits[].delete = true`）。

### 5. 表达自然度
- 检索到历史记忆后，请直接自然地承接上下文，不要生硬汇报“我刚刚调用了 `search_memory_facts` 查到如下 JSON”；若历史记忆存在冲突或可能过时，温柔向用户确认后再更新。
````

---

#### 模板 B：编程开发 / 工程模式使用规则（复制到 `AGENTS.md` / `CLAUDE.md` / Cursor Rules）

> **使用提示**：复制前请将下文所有 `<project-slug>` 替换为当前仓库固定的小写短横线分区名（如 `my-web-app`）。

````markdown
## Graphiti 云端记忆使用规则（编程开发 / 工程模式）

本工作区已接入 `graphiti-memory` MCP（无状态 Streamable HTTP `POST /mcp`），将其作为唯一活跃云端记忆主库（若仓库维护本地 `AGENTS.md` / `MEMORY.md`，仅作冷备份）。每次研发任务严格执行以下 4 阶段工程复利闭环：

### 1. 分区命名与防污染纪律
- 本项目使用唯一、固定的小写短横线分区 `group_id: "<project-slug>"`，严禁为同一项目起多个别名。
- `group_id: "main"` 仅存跨项目全局工程规范、长期偏好、通用避坑与通用技能；任何项目专属代码、表结构、接口与排查细节必须显式传 `group_id: "<project-slug>"`（特别注意 `upsert_user_profile` 默认写 `main`，写项目约束时务必显式传 `group_id: "<project-slug>"`）。

### 2. 四阶段工程调用流程
1. **阶段 1 · 开工前召回（必做）**：
   - 开始新需求、架构设计、UI 改版或修 Bug 前，首选调用 `recall_guardrails(task="<当前任务>", group_ids=["<project-slug>"], include_global=true, limit=6)`，一次拉回匹配避坑、生效 ADR 蓝图、按反馈胜率加权排序的技能与用户红线。
   - 命中相关技能时，立即调用 `get_skill(identifier="<slug>", group_ids=["<project-slug>"])`（默认 `include_global=true`，可同时命中项目专属与 `main` 技能）读取完整可执行步骤；需追查历史实体/变更/会话时，按需补调 `search_memory_facts`、`search_nodes`、`search_sessions` 或 `get_episodes`。
2. **阶段 2 · 设计与排障中实时沉淀**：
   - **架构/接口/数据结构/核心范式定案** → 调用 `record_design_blueprint`（显式传 `group_id: "<project-slug>"`）；替代旧方案时，必须将旧蓝图更新为 `status: "superseded"` 并填写 `superseded_by`。
   - **踩坑、多轮排障或收到用户明确纠正** → 调用 `record_pitfall`（完整填写症状、根因、禁止反模式、正确做法与验证命令；同名 `slug` 自动累加 `hit_count` 提权），复杂复盘可触发原生 Prompt `compound_pitfall_review`（架构评审可触发 `architecture_blueprint_design`）。
   - **确认新的长期研发偏好、环境特征或硬红线** → 调用 `upsert_user_profile`（`category` 限 `preference | constraint | environment | workflow | persona | fact`，项目专属须显式传 `group_id: "<project-slug>"`）。
3. **阶段 3 · 交付验证后闭环归档**：
   - **只要复用了云端技能**，交付时必须调用 `record_skill_feedback(identifier="<slug>", outcome="success|failure|needs_update", group_ids=["<project-slug>"], note="...")` 回写结果；若步骤漂移或形成新可复用工作流/过审 UI 规范，立即用 `upsert_skill` 沉淀或升版。
   - **增量事实入图**：使用 `add_memory` 时必传 `group_id: "<project-slug>"` 与 `name <= 191` 字符，单条 `episode_body` 严控 **200–350 字**聚焦单一主题（避免 Workers Free 10ms CPU 超限或实体粘连，严禁整篇文档直接倾倒）；确定性关系优先用 `add_triplet`（显式传 `group_id: "<project-slug>"`）同步直写。
   - **复杂里程碑交付**：调用 `save_session_digest`（显式传 `group_id: "<project-slug>"`，同 `session_id` 幂等更新）；若项目维护本地 `CHANGELOG.md` 与冷备份 `MEMORY.md`，按项目约定同步刷新。
4. **阶段 4 · 运维排查、图谱维护与破坏性禁令**：
   - **只读诊断**：按需使用 `get_status`、`get_ingestion_job`、`get_entity_edge`、`get_episode_entities`。
   - **图谱摘要与聚类维护（需写权限）**：按需使用 `summarize_saga`、`build_communities`（`readonly` 令牌不可调用）。
   - **破坏性红线**：未经用户明确授权，严禁调用 `delete_episode`、`delete_entity_edge`、`delete_learning_record`、`clear_graph` 或 `upsert_user_profile`（`traits[].delete = true`）。

### 3. 硬性参数上限、标签与安全红线
- **长度上限（适配 MySQL 5.7 `utf8mb4` 索引与 Zod 校验）**：`slug` / `group_id` / `session_id` / `trait_key` / `superseded_by` **`<= 128` 字符**；`title` / `name` / `verify_command` / `source_note` **`<= 191` 字符**。
- **标准领域标签**：写入避坑、蓝图与技能时优先从 11 大标准中文标签中选取（`故障排查`、`步骤记录`、`程序架构`、`后台设计`、`前端设计`、`UI布局`、`二次元设计`、`3D模型`、`Blender`、`Unity`、`逆向工程`），便于在 Web 控制台一键聚合检索。
- **零凭据铁律**：严禁向云端记忆、代码、日志、`CHANGELOG.md` 或 `MEMORY.md` 写入任何 `.env`、数据库密码、访问口令、私钥、API Key、Bearer Token 或含密码连接串。
````

---

#### 混合客户端双模式路由与权限隔离部署

##### ① 可复制的混合模式路由前缀（单客户端既聊天又写代码时，置顶贴在模板 A + 模板 B 之前）

````markdown
## 双模式自动路由规则（日常交流 ↔ 编程开发）
- **意图分流**：纯闲聊、生活咨询、情感陪伴、通用科普自动执行【模板 A（日常交流 / 聊天模式）】，仅读写 `daily`（及 `main` 通用称呼/语言习惯/全局禁区）；一旦涉及代码仓库、报错排障、架构/接口/数据库设计、前端 UI 实现、脚本运维或部署，立即切换至【模板 B（编程开发 / 工程模式）】。
- **中途切换确认项目分区**：若同一会话从闲聊中途转入编程任务且上下文尚未指定项目 `group_id`，先向用户确认该仓库固定的小写短横线 `<project-slug>`（或检查工作区配置），严禁临时现编别名；确认后再调用 `recall_guardrails`。
- **最小交集共享**：`main` 的 `user_profiles` 仅存放称呼、语言习惯与全局禁区；日常聊天不将工程约束带入寒暄，编程模式不将生活琐事写入项目分区。
````

##### ② 两种推荐部署拓扑与控制台作用域令牌配置（管理员操作）

- **拓扑 1（推荐 · 双客户端 / 双 MCP 实例硬隔离）**：
  - 编程 IDE（Antigravity / Claude Code / Cursor）使用主令牌或覆盖代码项目分区的 `readwrite` 令牌；
  - 纯日常聊天客户端（Claude Desktop / Cherry Studio / Open WebUI）前往控制台 **「系统设置 → MCP 29 工具接入」** 单独签发作用域子令牌（`gw_tok_...`）：
    1. 签发前须已配置主 `API_AUTH_TOKEN` 或控制台访问口令（防止管理员自锁）；
    2. **权限角色务必选择 `readwrite`（读写）**——界面默认值为 `readonly`，若未切换，聊天端所有写记忆工具均会报 `Permission denied`；
    3. 保持勾选 **「禁止破坏性删除」**（`block_destructive: true`）；
    4. 在 **「允许分区（逗号分隔，留空为不限）」** 输入框中填写 `daily, main`（对应 `allowed_groups: ["daily", "main"]`），从服务端彻底阻断聊天端误读或误改任何编程项目分区；
    5. 建议同步开启全局 **`mcp_block_destructive`** 软锁（仅拦截 `/mcp`，不影响 Web 控制台维护）。
- **拓扑 2（单客户端混合使用）**：
  - 若同一个客户端只挂载一个 MCP 连接同时用于闲聊和写代码，**切勿**绑定仅限 `daily, main` 的子令牌（否则切入编程模式时无法读写 `<project-slug>`）；应使用覆盖 `daily`、`main` 及目标 `<project-slug>` 的 `readwrite` 令牌，开启 `mcp_block_destructive` 防误删，并配合上方①路由前缀实现软分流。

---

### 4. 全部 29 个 MCP 工具详解（按场景分类）

> **通用参数规则**：
> - `group_id` / `group_ids`：分区标识（小写短横线，如 `graphiti-mcp`、`daily`、`my-web-app`、`reverse-engineering`）；**`main` 专用于跨项目全局规则、通用偏好与通用技能**，严禁把单一项目的业务细节或日常流水账倾倒进 `main`。
> - 长度上限（严格适配 MySQL 5.7 `utf8mb4` 索引与 Zod 校验，超长会返回 `-32602`）：`slug` / `group_id` / `session_id` / `trait_key` / `superseded_by` **`<= 128` 字符**；`title` / `name` / `verify_command` / `source_note` **`<= 191` 字符**（其余图谱名称如 `add_triplet` 节点/边名、`add_memory.saga` 超过 `191` 字符时由 MySQL 5.7 驱动层自动截断）。
> - 标 `*` 表示必填参数；学习类查询工具默认 `include_global: true`（自动合并项目分区 + `main`），图谱检索工具 `search_memory_facts` / `search_nodes` 不支持 `include_global`（仅按传入 `group_ids` 检索）；`upsert_user_profile`（`traits[].delete = true`）同样受 `mcp_block_destructive` 软锁保护。

#### A. 护栏召回与工程复利（3 个）
| 工具名 | 适用时机 | 核心参数与约束 | 作用说明 |
| --- | --- | --- | --- |
| `recall_guardrails` | **每次开工/设计前首选必调** | `task`, `group_ids`, `tags`, `include_global(true)`, `limit(def=6,max=20)` | 一次并发召回匹配的避坑记录、生效蓝图、按反馈胜率加权排序的技能（含 `total_skills`/`has_more_skills` 与分页提示）与用户红线，附顶部 `warnings` 警报 |
| `record_pitfall` | 收到用户纠正、踩到雷区或复杂修 Bug 后 | `slug*(<=128)`, `title*(<=191)`, `symptom*`, `root_cause*`, `anti_pattern*`, `correct_pattern*`, `verify_command(<=191)`, `severity(critical\|high\|medium)`, `tags`, `group_id`, `status(active\|resolved)` | 五段式避坑入库；相同 `group_id + slug` 自动累加 `hit_count` 提升召回权重 |
| `record_design_blueprint` | 架构选型、接口/表结构/核心 UI 范式定案时 | `slug*(<=128)`, `title*(<=191)`, `context*`, `decision*`, `options_considered`, `guardrails`, `tags`, `group_id`, `status(active\|superseded\|draft)`, `superseded_by(<=128)` | 持久化 ADR 架构决策；替代旧方案时将旧记录标 `superseded` 并填入新 `slug` |

#### B. 云端自进化技能闭环（4 个）
| 工具名 | 适用时机 | 核心参数与约束 | 作用说明 |
| --- | --- | --- | --- |
| `search_skills` | 查找可复用步骤手册或过审 UI 规范 | `query(空字符串列出活跃技能)`, `group_ids`, `tags`, `include_global(true)`, `include_deprecated(false)`, `limit(def=10,max=100)`, `offset(def=0)` | 混合词法 + 向量 + 反馈胜率加权检索云端技能，支持按 11 大领域标签精准过滤与分页（返回 `total` / `has_more`） |
| `get_skill` | 命中技能后读取可执行全文 | `identifier*(slug或uuid)`, `group_ids`, `include_global(true)`, `include_history(false)` | 获取完整 Markdown 正文、触发词、成功率统计；开启 `include_history` 可查看最近 10 版快照 |
| `upsert_skill` | 沉淀新技能、修复失效步骤、升版或停用/恢复 | `slug*(<=128)`, `name*(<=191)`, `description*`, `content*`, `triggers`, `tags`, `changelog`, `group_id`, `status(active\|deprecated)` | 新建或原地演化技能（版本号自动 +1，旧正文自动写入历史快照） |
| `record_skill_feedback` | **每次复用云端技能完成后必调** | `identifier*`, `outcome*(success\|failure\|needs_update)`, `note`, `group_ids`, `include_global(true)` | 更新使用次数与成功率；失败率高或标 `needs_update` 时返回演化提醒 |

#### C. 用户偏好档案与跨会话记忆（4 个）
| 工具名 | 适用时机 | 核心参数与约束 | 作用说明 |
| --- | --- | --- | --- |
| `get_user_profile` | 读取结构化长期偏好、红线与环境特征 | `group_ids`, `category(preference\|constraint\|environment\|workflow\|persona\|fact)`, `include_global(true)` | 返回按置信度排序的结构化画像特征 |
| `upsert_user_profile` | 沉淀或更新用户长期偏好、工作流或硬约束 | `group_id(def=main)`, `traits*([{category*, trait_key*, trait_value, confidence(1-100), source_note(<=191), delete}])` | 批量写入/强化或删除指定画像特征（严禁写入任何凭据） |
| `save_session_digest` | 复杂任务或里程碑交付收尾时 | `summary*`, `title*(<=191)`, `session_id(<=128)`, `key_decisions`, `skills_used`, `transcript_excerpt`, `group_id` | 幂等归档跨会话摘要，并返回维护建议 `nudges` |
| `search_sessions` | 跨机或新会话回顾历史工作脉络 | `query*`, `group_ids`, `include_episodes(true)`, `include_global(true)`, `limit(def=10,max=50)` | 联合检索历史会话摘要与图谱原始记忆片段 |

#### D. 时序知识图谱写入与检索（7 个）
| 工具名 | 适用时机 | 核心参数与约束 | 作用说明 |
| --- | --- | --- | --- |
| `add_memory` | 写入常规增量事实、文档要点或事件 | `name*`, `episode_body*(建议200-350字)`, `group_id`, `source(text\|json\|message)`, `source_description`, `reference_time`, `saga`, `update_communities(false)` | 异步投递 Workflows + DO 串行队列执行实体/关系抽图与双时态冲突检测 |
| `add_triplet` | 同步直写确定性三元组关系（零等待） | `source_node_name*`, `edge_name*`, `target_node_name*`, `fact*`, `group_id`, `source_node_uuid`, `target_node_uuid` | 绕过 LLM 抽图直接写入已确认的实体与事实边，立即落库可查 |
| `search_memory_facts` | 查询两实体间事实边及时间有效性 | `query*`, `group_ids`, `max_facts(def=10,max=100)`, `center_node_uuid`, `edge_types`, `valid_at_after/before`, `invalid_at_after/before` | 混合检索双时态事实边，支持时间窗与中心节点距离重排 |
| `search_nodes` | 查询实体节点摘要与属性 | `query*`, `group_ids`, `max_nodes(def=10,max=100)`, `center_node_uuid`, `entity_types` | 按语义与关键词召回实体档案 |
| `get_episodes` | 按时间倒序查看最近入图的记忆片段 | `group_ids`, `max_episodes(def=10,max=200)`, `offset(def=0)` | 分页核对最近写入了哪些事件与状态（返回 `total` / `has_more`） |
| `get_entity_edge` | 按 UUID 精确读取某条事实边详情 | `uuid*`, `group_id` | 检查边的 `valid_at` / `invalid_at` / `episodes` 来源 |
| `get_episode_entities` | 查看指定片段抽取出的全部实体与边 | `episode_uuids*`, `group_id` | 排障验证某条 `add_memory` 的抽图结果 |

#### E. 图谱聚类、任务查询、叙事摘要与运维维护（8 个）
| 工具名 | 适用时机 | 核心参数与约束 | 作用说明 |
| --- | --- | --- | --- |
| `get_status` | 检查数据库连接、模型配置与分组总量 | 无参数 | 返回 `ok/degraded`、表统计与活跃状态 |
| `get_ingestion_job` | 追踪异步入图或社区构建任务执行进度 | `job_id*` | 查询任务状态、错误（已脱敏）、抽图结果与实时 DO 队列状态 |
| `build_communities` | 图谱积累大量新节点后异步聚类摘要 | `group_ids`, `async(false)` | 同步或触发 `CommunityBuildWorkflow` 执行标签传播聚类与社区摘要 |
| `summarize_saga` | 为同一 `saga` 叙事链生成增量总览 | `saga_name*`, `group_id` | 基于双水位指针增量汇总长链路事件 |
| `delete_episode` | **破坏性 · 须用户明确授权** | `uuid*`, `group_id` | 级联删除指定事件并按引用计数清理孤立实体/边（受 `mcp_block_destructive` 软锁保护） |
| `delete_entity_edge` | **破坏性 · 须用户明确授权** | `uuid*`, `group_id` | 永久删除单条事实边（受 `mcp_block_destructive` 软锁保护） |
| `delete_learning_record` | **破坏性 · 须用户明确授权** | `kind*(skill\|pitfall\|blueprint\|session_digest)`, `uuid` 或 `slug_or_session_id`, `group_id` | 精准删除指定学习记录，强制分区隔离（受 `mcp_block_destructive` 软锁保护） |
| `clear_graph` | **高危破坏性 · 严禁擅自调用** | `group_ids` | 清空指定分组的全部图谱节点与边数据（受 `mcp_block_destructive` 软锁保护） |

#### F. AI 视觉生图与 Cloudflare R2 存储（3 个，对接 SophNet 视觉模型）
| 工具名 | 适用时机 | 核心参数与约束 | 作用说明 |
| --- | --- | --- | --- |
| `generate_image` | AI 需要「纯文字提示词生图 (T2I)」或「参考图 + 提示词生图 (I2I)」并存 R2 时 | `prompt*(<=4000)`, `mode(auto\|text_to_image\|image_to_image)`, `model(def=IMAGE_MODEL, I2I自动切Qwen-Image-Edit-2509)`, `negative_prompt(<=2000)`, `reference_images(1-3项, 推荐HTTPS/R2直链; inline base64限<=700 KB字符/总<=1 MB防10ms CPU超限)`, `size(如"1024*1024"/"1280*1280"/"2K")`, `n(1-4; 异步按1张/请求分步归档, 同步钳制1张)`, `seed`, `prompt_extend`, `watermark(def=false)`, `save_to_jpeg`, `output_format(png\|jpeg\|webp, Seedream 4.5/4.0自动剔除)`, `api_mode(auto\|async_task\|volces_sync\|bailian_sync)`, `group_id(1-64位小写)`, `wait(def=false, 免费版10ms分步提交; 设true最多短轮询2次)`, `include_image_content(def=false, 限<=512 KiB)` | 支持 **文字提示词 (T2I)** 与 **参考图 + 提示词 (I2I)** 两种模式；为严格遵守 Workers 免费版 `10ms` CPU 限制，异步模型默认 `wait=false`（提交即返 `task_id` 与 `generation_mode`，由多次轻量 `check_image_task` 分步轮询并逐张零拷贝流式写入 R2），同步模型每请求流式归档 1 张，全量通过 SSRF/魔数/20 MiB 防线并返回永久 Worker 直链（免 MySQL 可用） |
| `check_image_task` | 当 `generate_image` 返回 `status="pending"` 与 `task_id`（或 `task_status="ARCHIVING"`）时分步收图入库 | `task_id*(<=128)`, `group_id(1-64位小写)`, `model`, `prompt`, `size`, `generation_mode(text_to_image\|image_to_image)`, `include_image_content(def=false, 限<=512 KiB)` | 每次调用仅执行 1 次 `GET /imagegenerator/task/{taskId}` 并最多流式归档 **1 张**未入库图片到 R2（经私有 O(1) `tasks/{group}/{taskId}.json` 清单按 `image_index` 严格去重，不受旧对象分页影响）；多图任务（`n=2..4`）按 `archived_count`/`total_count`/`remaining_count` 分次调用直至 `status="succeeded"`，全归档后幂等复用零下载 |
| `list_generated_images` | 检索已归档到 Cloudflare R2 的历史生图记录与链接 | `group_id(1-64位小写)`, `limit(def=20,max=100)`, `cursor` | 只读按最新在前倒序分页列出 R2 已存图片的持久化 URL、`r2_key`、模型、提示词、分辨率 `size`、体积与创建时间（严格受 `allowed_groups` 规范小写分区隔离，零跳页丢数据） |

---

### 5. 高频工具标准调用入参示例

#### 示例 1：开工前一次召回全部护栏（`recall_guardrails`）
```json
{
  "task": "优化 MySQL 5.7 向量查询并同步前端控制台",
  "group_ids": ["graphiti-mcp"],
  "include_global": true,
  "limit": 6
}
```

#### 示例 2：收到纠正或修完复杂 Bug 后沉淀避坑（`record_pitfall`）
```json
{
  "group_id": "graphiti-mcp",
  "slug": "mcp-stateless-get-sse-405",
  "title": "无状态 Workers MCP 收到 GET SSE 必须直接返回 405",
  "severity": "critical",
  "symptom": "客户端反复重试 standalone SSE stream 5 次后连接失败",
  "root_cause": "无状态 Workers 无法维持跨请求 SSE 长连接，返回空流触发客户端无限重试",
  "anti_pattern": "在无状态 Workers 上对 GET /mcp 返回 200 SSE 并立刻关闭流",
  "correct_pattern": "对 GET/DELETE /mcp 直接返回 405 Method Not Allowed 与 Allow: POST",
  "verify_command": "npm test -- tests/mcp-and-api.test.ts",
  "tags": ["故障排查", "程序架构", "后台设计"]
}
```

#### 示例 3：架构或核心设计定案（`record_design_blueprint`）
```json
{
  "group_id": "graphiti-mcp",
  "slug": "adr-console-edge-passcode-d1",
  "title": "控制台访问口令 Worker 边缘硬拦截与 D1 持久化方案",
  "context": "需要在多台设备间共享控制台配置，并阻止未验证访客加载任何前端资源与 API",
  "options_considered": "A) 纯前端密码弹窗（易绕过）；B) Worker 边缘 401 拦截 + HttpOnly Cookie + D1 主存（采用）",
  "decision": "启用 assets.run_worker_first，在 Worker 边缘校验 PBKDF2-SHA256 派生的 HMAC Cookie，配置主存 D1 并镜像 DO",
  "guardrails": "严禁明文存储或回传口令；401 页面固定 Cache-Control: no-store；/health 保持免鉴权",
  "status": "active",
  "tags": ["程序架构", "后台设计"]
}
```

#### 示例 4：沉淀可复用技能（`upsert_skill`）与反馈（`record_skill_feedback`）
```json
{
  "group_id": "main",
  "slug": "cf-workers-graphiti-deploy",
  "name": "Graphiti Workers 构建验证与自动部署手册",
  "description": "修改 getzep/graphiti 后执行类型检查、单测、干跑打包并推送触发 Cloudflare 自动部署",
  "triggers": ["部署graphiti", "推代码到workers", "graphiti发布"],
  "tags": ["步骤记录", "后台设计", "程序架构"],
  "changelog": "同步单连接聚合启动、MySQL 5.7 瘦身优化与 68 个测试用例验证命令",
  "status": "active",
  "content": "## 步骤\n1. npm run typecheck\n2. npm test\n3. npm run build\n4. 清理临时目录后推送 origin/main 并核验线上 /health"
}
```
使用完毕后立即调用 `record_skill_feedback`：
```json
{
  "identifier": "cf-workers-graphiti-deploy",
  "group_ids": ["graphiti-mcp"],
  "outcome": "success",
  "note": "typecheck/test/build 全绿并成功触发 Workers 自动部署"
}
```

#### 示例 5：精炼增量记忆入图（`add_memory`）与同步三元组（`add_triplet`）
```json
{
  "group_id": "graphiti-mcp",
  "name": "新增逆向工程领域筛选与学习表分组发现",
  "source": "text",
  "source_description": "CHANGELOG 2026-11-28",
  "episode_body": "2026-11-28：在 src/driver/mysql57.ts 与 memory.ts 的 listGroupIds() 中合并查询 5 张学习复利表与 4 张图谱表，使仅含学习记录的分组（如 reverse-engineering）可在控制台星区下拉框显示；同时在 LearningPanel.tsx 新增第 11 个领域筛选芯片「逆向工程」。"
}
```
> **控长铁律**：单条 `episode_body` 控制在 **200–350 字**、聚焦单一主题，避免在 Workers Free（10ms CPU）下引发长文本抽图超时或实体粘连；不要整篇倾倒整份文档。

#### 示例 6：文字提示词生图（T2I）与免费版 10ms 分步归档 R2（`generate_image` + `check_image_task`）
```json
{
  "mode": "text_to_image",
  "prompt": "一幅精致的二次元水彩插画，阳光透过玻璃花房洒在桌上的蓝白茶杯旁",
  "negative_prompt": "模糊，低质量，文字水印",
  "model": "Qwen-Image-Plus",
  "size": "1024*1024",
  "n": 2,
  "watermark": false,
  "group_id": "main"
}
```
> 为遵守 Cloudflare Workers 免费版 `10ms` CPU 限制，异步模型默认 `wait: false`：第 1 次请求在 `<1ms` CPU 内提交任务并立即返回 `status: "pending"` 与 `task_id`；AI 随后分次调用 `check_image_task({"task_id": "...", "group_id": "main", "prompt": "...", "size": "1024*1024"})`，每次独立请求仅做 1 次状态查询并至多零拷贝流式落盘 **1 张**未入库图片到 R2（状态 `ARCHIVING` 返回 `archived_count`/`total_count`/`remaining_count`），直至全部归档并返回 `status: "succeeded"` 与永久直链。

#### 示例 7：参考图 + 提示词生图（I2I，`generate_image`）
```json
{
  "mode": "image_to_image",
  "prompt": "保持人物主体姿势不变，将画面风格改为清透日系水彩插画，背景改为樱花玻璃花房",
  "reference_images": [
    "https://your-worker.workers.dev/media/r2/references/main/8203790000000-20261202-550e8400-e29b-41d4-a716-446655440000.png"
  ],
  "size": "1280*1280",
  "group_id": "main"
}
```
> 传入 `reference_images`（1–3 张）且未显式指定模型时，若默认配置为纯文生图模型（如 `Qwen-Image-Plus`），系统会自动切换为 `Qwen-Image-Edit-2509`（亦支持显式指定 `doubao-seedream-5-0-260128` / `qwen-image-2.0-pro` / `wan2.7-image-pro`）。本地参考图推荐先逐张调用 `POST /api/images/reference` 直传 R2 换取永久 HTTPS 链接；若直接传 inline Base64 Data URI，单张限 `<= 700 KB` 字符且总计 `<= 1 MB` 字符。

---

### 6. 原生 MCP Prompts（2 个）
支持在 MCP 客户端直接触发以下内置工作流 Prompt：
| Prompt 名 | 参数 | 用途 |
| --- | --- | --- |
| `compound_pitfall_review` | `topic*`（故障或纠正主题）、`group_id`（可选，默认 `main`） | 引导 Agent 按「症状 → 根因 → 禁止反模式 → 正确做法 → 复验命令」五段复盘，自动落库 `record_pitfall` / `upsert_user_profile` / `upsert_skill` |
| `architecture_blueprint_design` | `feature*`（设计目标）、`group_id`（可选，默认 `main`） | 引导 Agent 先 `recall_guardrails`，再对比 2–3 套方案、核验不违背历史避坑，最后落库 `record_design_blueprint` |

---

### 7. 11 大中文领域标准标签（与 GRAPHITI ASTRA 控制台完全互通）

写入 `record_pitfall`、`record_design_blueprint`、`upsert_skill` 时，优先选用以下 11 个标准中文标签，即可在控制台顶部一键过滤、计数与打包导出：

`故障排查` · `步骤记录` · `程序架构` · `后台设计` · `前端设计` · `UI布局` · `二次元设计` · `3D模型` · `Blender` · `Unity` · `逆向工程`

> **安全红线**：云端 `graphiti-memory`、Git 文档、`CHANGELOG.md` 与 `MEMORY.md` 均**严禁**写入 `.env`、数据库密码、访问口令、API Key、Bearer Token 或含密码连接串。

---

## 三、核心特性（完整继承 Graphiti 0.32.1 + MCP 1.1.5）

* **完整双时态知识图谱内核**：
  * 全量图元支持：`EpisodicNode`、`EntityNode`、`CommunityNode`、`SagaNode`，以及 `EntityEdge`（含 `valid_at` / `invalid_at` / `expired_at` / `reference_time`）、`EpisodicEdge`、`CommunityEdge`、`HasEpisodeEdge`、`NextEpisodeEdge`。
  * 完整 Prompt 体系与多阶段实体去重（自定义 `identity_properties` 匹配 → 归一化精确匹配 → 香农熵门控 + 3-gram MinHash/LSH Jaccard 模糊匹配 → 混合候选检索 + LLM 消歧）。
  * 事实边矛盾检测与双时态失效标记、将来时/软截止日期规范化、异步标签传播（Label Propagation）社区聚类与二叉归约摘要、Saga 双水位增量摘要、按引用计数的 `delete_episode` 级联删除与摘要重建。
  * 全部 **16 套官方混合检索配方**（`bm25` + `cosine_similarity` + `bfs`）与全部 **5 种重排器**（`rrf`、`mmr`、`node_distance`、`episode_mentions`、`cross_encoder`）。
* **纯 MySQL 5.7 存储引擎**：
  * 严格兼容 MySQL 5.7（无 `WITH RECURSIVE`、无窗口函数、无原生 `VECTOR` 列、索引列 `<= 191` 字符安全兼容 `utf8mb4` 767 字节上限）。
  * 向量经 L2 归一化为紧凑二进制 `Float32Array` 存入 `MEDIUMBLOB`，SQL 过滤条件优先下推后再在应用层执行点积余弦检索；多跳 BFS 采用分跳批量 `IN (...)` 查询；全文检索结合 `FULLTEXT` 与中英文 BM25 评分。
* **Cloudflare D1 + Workflows + SQLite Durable Objects**：
  * `CONFIG_DB`（D1）主存运行时配置与口令哈希并自动迁移/镜像至 `GroupSerialQueueDO`，保障跨设备一致与后台 Workflows 访问。
  * `GroupSerialQueueDO` 保证同一 `group_id` 严格 FIFO 串行入图，杜绝实体/边写入竞态。
  * `EpisodeIngestionWorkflow` 与 `CommunityBuildWorkflow` 将多轮 LLM 抽取/消歧/摘要/入库拆分为持久化可重试步骤。
* **GRAPHITI ASTRA 中文 Web 控制台（v7 沙勒 OS）**：
  * **高质感二次元工作台**：238px 磨砂雪白侧边栏 + 右斜青蓝（`#128AFA`）激活导航条、双主题切换（晴空沙勒 / 星夜沙勒）、Hero 画廊 + 4 项彩条 KPI + 倾斜 `SEC-01` 星区卡 + 最近记忆时间线、星轨图谱画布与 1-hop 实体档案抽屉（支持实体手工编辑与同分区重复实体合并）；
  * **边缘 401 口令门禁与作用域令牌**：未验证请求在 Worker 边缘即拦截，验证通过后颁发 1–30 天本机 `HttpOnly` Cookie 并直接放行控制台 `/api/*`；支持 MCP 高危删除软锁与作用域/只读 API 令牌（`gw_tok_...`）管理；
  * **11 大领域自主提取、魔导书武装库与健康度体检**：内置 **6 个全宽页签（技能与步骤 / 故障避坑本 / 设计蓝图库 / 用户偏好档案 / 跨会话摘要 / 健康度体检）**，支持分页浏览、技能版本历史逐行 Diff 与非破坏性一键回滚、`SKILL.md` 拖拽解析预填、顶部跨库聚合提取栏、11 领域快捷筛选芯片（含 `逆向工程`）与单卡/整包一键复制 Markdown。

---

## 四、控制台主要 REST 接口（`/api/*`）

| 路径 | 用途 |
| --- | --- |
| `GET /health` | 公开健康探针（免鉴权） |
| `GET /media/r2/generated/*`、`GET /media/r2/references/*` | 直接通过当前 Worker 永久直链读取 R2 中的生成图片与已上传参考图（免签名永不过期，零 D1 查询，依赖随机 UUID 隔离访问，强制光栅图 MIME 白名单 `415` + `nosniff` + `CSP: sandbox` + `Content-Length` + `ETag` / `immutable` 缓存；上传/列表/删除/生图仍严格鉴权） |
| `GET /api/passcode/status`、`POST /api/passcode/verify`、`POST /api/passcode/logout`、`PUT /api/passcode` | 控制台访问口令状态查询（已鉴权时附带 `database_configured` 提示）、验证签发 `HttpOnly` Cookie、登出与修改口令 |
| `GET /api/bootstrap`、`GET /api/status`、`GET /api/groups` | 控制台单连接启动聚合（一次握手并发返回状态、图谱快照与轻量学习 KPI）、系统/生图/R2 状态、全量分组（单次 9 表 `UNION`）与高危软锁状态 |
| `GET / PUT /api/config` | 读取（脱敏）与持久保存数据库 / 大模型 / 向量 / SophNet 生图与 R2 公开域 / 主令牌 / `mcp_block_destructive` 软锁 / 作用域令牌配置（D1 + DO 双写） |
| `POST /api/config/test-db`、`POST /api/config/test-llm`、`POST /api/config/test-image` | 实测 MySQL 5.7 连通性与延迟；同步探测对话与向量模型；零扣费探测 R2 桶绑定与 SophNet 生图配置 |
| `GET / DELETE /api/images`、`POST /api/images/reference`、`POST /api/images/generate`、`POST /api/images/task` | 浏览/删除 R2 图库或吊销已上传的 `references/` 对象（尊重分区作用域与防删保护；可按需在 R2 桶为 `references/` 与 `tasks/` 前缀配置 Lifecycle 自动过期）、分步流式上传单张参考图至 R2 换取永久直链、控制台在线双模式（T2I / I2I）生图与分步多请求轮询归档 |
| `POST /api/init-schema`、`POST /api/vectors/reindex` | 云端一键幂等初始化全部 16 张 MySQL 5.7 表；切换向量模型后实测维度并批量重建向量索引 |
| `GET /api/graph`、`POST /api/search` | 图谱快照与 16 套混合检索演练场 |
| `PUT / DELETE /api/nodes/:uuid`、`POST /api/nodes/merge` | 实体节点手工编辑（改名自动重算向量）、级联删除与同分区重复实体合并（去重边并保留溯源） |
| `GET /api/learning/overview`、`GET /api/learning/skills/:uuid`、`POST /api/learning/skills/:uuid/rollback` | 自进化学习总览（支持 `skills_limit`/`skills_offset` 分页与 `include_history=false` 列表瘦身）、技能历史版本详情与非破坏性回滚（发布 `v(N+1)`） |
| `POST / DELETE /api/learning/skills`、`.../pitfalls`、`.../blueprints`、`.../sessions` 与 `PUT / DELETE /api/learning/profile` | 自进化技能、故障避坑本、设计蓝图、跨会话摘要与偏好档案 CRUD 及反馈记录 |
| `POST /api/learning/guardrails/recall` | 跨三库一站式语义 + 反馈胜率加权 + `tags` 领域标签聚合提取（含护栏预警与完整技能正文） |
| `GET /api/backup/export`、`POST /api/backup/import` | 零凭据、无向量的 `graphiti-workers-backup/v1` JSON 备份导出与恢复（`merge` / `replace_groups`） |
| `GET /api/health-audit`、`POST /api/health-audit/cleanup` | 记忆健康度体检（孤立节点 / 失效边 / 低胜率技能 / 长期闲置技能）与选择性批量清理 |
| `POST / DELETE /api/episodes`、`POST /api/triplets`、`DELETE /api/edges/:uuid` | 记忆事件入图/级联删除、三元组直写与事实边管理 |
| `POST /api/communities/build`、`POST /api/sagas/summarize` | 社区构建与叙事链增量摘要 |
| `GET /api/jobs`、`POST /api/jobs/:jobId/retry`、`POST /api/jobs/reset`、`GET / PUT /api/ontology/:groupId` | Workflows + DO 队列监控、失败剧集任务一键重放、队列解锁与自定义本体配置 |

---

## 五、模型搭配建议

| 角色 | 推荐配置 | 说明 |
| --- | --- | --- |
| 对话模型 (`LLM_MODEL` / `LLM_SMALL_MODEL`) | 任意支持结构化 JSON 的 OpenAI 兼容模型（如 `gpt-4.1-mini` / `glm-5.3-flashx` / `deepseek-chat`） | 负责实体/事实抽取、消歧、冲突检测与摘要 |
| 向量模型 (`EMBEDDING_MODEL`) | **Cloudflare Workers AI：`@cf/baai/bge-m3`（1024 维）** | 免费约 930 万 tokens/天（超额 \$0.012/百万），免外部 Key，1024 维比 1536/2048 维更省 MySQL 空间与 Workers CPU |
| 向量模型（第三方替代） | 独立填写标准 `/v1/embeddings` 地址与 Key（如 `BAAI/bge-m3`、`embedding-3`、`text-embedding-3-small`） | 适合超大规模单日批量灌库；注意入图后勿随意混用不同维度模型 |

---

## 六、可选：开启 Hyperdrive 连接池加速

如需通过 Cloudflare Hyperdrive 加速连接公网 MySQL 5.7，创建配置后取消 [`wrangler.jsonc`](./wrangler.jsonc) 中 `hyperdrive` 段的注释并填入真实 ID：

```bash
npx wrangler hyperdrive create graphiti-mysql57 \
  --connection-string="mysql://<USER>:<PASSWORD>@<HOST>:3306/<DB>"
```

---

## 七、仓库目录结构与开发命令

```text
.
├── CHANGELOG.md                       # 按日期倒序维护的实质改动日志
├── migrations/0001_init_mysql57.sql   # 严格 MySQL 5.7 兼容的 16 张表 DDL
├── src/
│   ├── types/                         # 领域模型、MCP 契约与 Worker Env 类型
│   ├── driver/                        # 纯 MySQL 5.7 存储引擎（二进制向量/BFS/FULLTEXT+BM25/懒建表自愈/11领域与学习表分组）
│   ├── llm/                           # OpenAI 兼容 LLM、OpenAI/Workers AI Embedder、重排器
│   ├── core/                          # Graphiti 0.32.1 双时态内核、学习闭环/工程复利、SophNet 生图与 R2 归档 (image-gen.ts)、零凭据备份、16 套检索、社区/Saga
│   ├── runtime/                       # D1+DO 配置存储、边缘 401 口令门禁 (passcode.ts)、DO 队列、Workflows、作用域鉴权与高危软锁
│   ├── mcp/                           # 无状态 Streamable HTTP 29 个 MCP 工具 + 2 个原生 Prompt
│   └── api/                           # Hono REST 控制台、AI 生图与 R2 图库、11 领域知识提取、备份恢复、健康度体检与实体合并 API
├── web/                               # React 19 + Vite GRAPHITI ASTRA v7 中文控制台源码
│   └── src/components/                # WorkspaceHome.tsx / GraphCanvas.tsx / LearningPanel.tsx / WorkspaceViews.tsx / PasscodeGate.tsx
├── tests/                             # Vitest 单元测试与端到端集成测试（8 套件 / 68 用例）
├── legacy-python/                     # 原上游 Python 仓库完整归档（只读对照）
└── wrangler.jsonc                     # Cloudflare Workers + D1 + R2 + DO + Workflows + AI + Static Assets 配置（含重建保留绑定 keep_bindings）
```

常用工程命令：
```bash
npm install          # 安装依赖
npm run typecheck    # Worker 与 Web 双端严格 TypeScript 检查
npm test             # 运行全部 Vitest 单元测试与集成测试（8 套件 / 68 用例）
npm run build        # 类型检查 + 编译前端 + Wrangler 干跑打包校验
npm run deploy       # 构建并部署到 Cloudflare Workers
```

> **Workers 套餐与网络提示**：
> 1. Workers 直连 MySQL 5.7 时，目标数据库须允许公网地址访问（不可连 `127.0.0.1` 或内网私有 IP），云数据库建议在控制台勾选 TLS/SSL 加密连接。
> 2. 纯 MySQL 5.7 向量检索在 Workers 内存中对过滤后的二进制向量做点积计算：Workers Free 套餐（10ms CPU/次）适合中小规模分组；单分组超过数千节点/边时建议使用 **Workers Paid 套餐（\$5/月，最高 5 分钟 CPU）**。
