# Graphiti Workers — Cloudflare Workers + MySQL 5.7 时序知识图谱记忆 MCP

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/nuomew/graphiti-workers)

基于官方开源上游 [`getzep/graphiti`](https://github.com/getzep/graphiti)（`graphiti-core 0.32.1` + `mcp-server 1.1.5`，Apache-2.0 协议）完整移植与二次开发的 **TypeScript 原生 Cloudflare Workers 版本**：

- **纯 MySQL 5.7 存储**：无需 Neo4j、FalkorDB 或任何外部向量数据库，二进制向量紧凑存入 `MEDIUMBLOB`，严格兼容 MySQL 5.7 语法与索引限制（共 **16 张表**，学习闭环与工程复利 5 张表支持按需懒建表自愈；`listGroupIds` 自动合并核心图谱表与 5 张学习表）。
- **Cloudflare 原生全栈能力**：**Workers + Workers Static Assets (`run_worker_first`) + D1 (`CONFIG_DB`) + SQLite Durable Objects + Workflows + Workers AI** 一体化部署。
- **零命令行网页配置与边缘口令门禁**：部署完成打开浏览器即可图形化配置 MySQL 5.7、大模型与向量模型、现场测试连接、一键初始化全部 16 张表；支持 **控制台访问口令（`PBKDF2-SHA256` + `HttpOnly` Cookie 1–30 天本机免验）**，未验证访问 `/` 或前端静态包会在 Worker 边缘直接返回 HTTP 401 独立门禁拦截。
- **完整双时态图谱 + 云端自进化闭环 + 工程复利（24 个 MCP 工具 + 2 个原生 Prompt）**：完整兼容上游 13 个 Graphiti 工具，并内置技能演化、故障避坑本、设计架构蓝图、跨库护栏召回、用户偏好档案与跨会话记忆，开箱对接 Antigravity、Claude Code、Cursor、Windsurf 及 Cloudflare Zero Trust MCP Portals。
- **GRAPHITI ASTRA 中文控制台**：238px 磨砂雪白侧边栏与右斜青蓝（`#128AFA`）激活导航条、双主题切换（日间「晴空沙勒」/ 夜间「星夜沙勒」）、Hero 画廊 + KPI + 星区卡片总览页、星轨星座图谱画布，以及内置 **11 大领域自主资料提取与分类存放中心**（一键跨库提取、11 领域快捷筛选芯片、弹窗一键选标签、单卡/整包一键复制 Markdown）。

---

## 一、一键部署到 Cloudflare Workers（零命令行）

1. 点击上方 **Deploy to Cloudflare** 按钮（或在 Cloudflare Dashboard → **Workers & Pages → 导入 Git 仓库** 关联本仓库）。
   - [`wrangler.jsonc`](./wrangler.jsonc) 已配置 `"build": { "command": "npm run build:web" }` 与原生绑定（`CONFIG_DB` D1、`GROUP_QUEUE_DO`、`EPISODE_WORKFLOW`、`COMMUNITY_WORKFLOW`、`AI`、`ASSETS`），部署时自动创建 D1 并编译中文控制台一键上线。
2. 部署完成后，直接打开分配好的 Worker 网址 `/`（或 `/admin`）：
   - **步骤 1 · 配置 MySQL 5.7 数据库**：首次打开未连库时，前往 **「系统设置」** 填写 **主机 / 端口（默认 `3306`）/ 数据库名 / 用户名 / 密码 / TLS 加密开关**（或直接粘贴 `mysql://用户名:密码@主机:3306/数据库名` 点击 **解析填充**）→ 点击 **「测试连接」** 核验 MySQL 版本与延迟 → 点击 **「保存数据库配置」** → 点击 **「一键初始化 MySQL 5.7 表结构（16 张表）」**（也可手动导入 [`migrations/0001_init_mysql57.sql`](./migrations/0001_init_mysql57.sql)）。
   - **步骤 2 · 配置大模型与向量模型**：
     - 填入任意 OpenAI 兼容对话接口（如 OpenAI、智谱、DeepSeek、OpenRouter、OneAPI 等）的 **Base URL / API Key / 主推理模型 / 轻量模型**；
     - **向量引擎**可二选一：
       - **Cloudflare Workers AI（内置免费额度，推荐）**：自动挂载 `env.AI`，零外部 Key，默认 **`@cf/baai/bge-m3`**（`1024` 维，中英多语言，每日免费 10,000 Neurons ≈ 930 万 tokens）；
       - **OpenAI 兼容接口**：支持复用上方地址/Key，或在下方填写 **独立向量 Base URL / Key** 混搭第三方标准 `/v1/embeddings` 服务（如 `text-embedding-3-small`、`BAAI/bge-m3`）；
     - 点击 **「测试模型」** 同时验证对话模型与向量模型（自动探测并校准向量维度）→ 双绿后点击 **「保存模型配置」**。
   - **步骤 3 · 设置访问保护令牌与控制台访问口令（强烈建议）**：
     - 在 **「MCP 接入与访问保护」** 中设置 `API_AUTH_TOKEN`，立即为 `/mcp` 与 `/api/*` 开启恒定时间 Bearer 令牌校验；
     - 在 **「访问口令」** 页签中设置控制台口令（支持 1–30 天本机 `HttpOnly` Cookie 免验，换机或清理 Cookie 后强制在 Worker 边缘重新验证）。

> **持久化与安全说明**：控制台运行时配置与口令哈希（`PBKDF2-SHA256` + 随机盐 + 可轮换 HMAC 密钥）主存于 Cloudflare D1（`CONFIG_DB`）并镜像同步到 SQLite Durable Object（`GroupSerialQueueDO`），跨设备与后台 Workflows 实时共享；接口返回与错误日志严格脱敏，永不回传明文数据库密码、口令或 API Key。
> 也完全兼容在 Cloudflare Dashboard → **Settings → Variables and Secrets** 配置 `MYSQL_URI`、`OPENAI_API_KEY`、`API_AUTH_TOKEN` 或挂载 `HYPERDRIVE`（优先级：`HYPERDRIVE` 绑定 > D1/DO 控制台配置 > Worker Secrets/Vars；环境变量中的 `API_AUTH_TOKEN` 为最高安全底线）。

---

## 二、MCP 客户端接入与详细调用指南

### 1. 端点协议与客户端配置

- **MCP 端点**：`https://<your-worker>.workers.dev/mcp`（同时兼容 `/mcp/`）
- **传输协议**：无状态 Streamable HTTP（仅支持 `POST` JSON-RPC 2.0；`GET` 与 `DELETE` 固定返回 `405 Method Not Allowed` + `Allow: POST`，防止客户端反复重试无意义 SSE 长连接导致挂死）
- **鉴权方式**：请求头携带 `Authorization: Bearer <YOUR_API_AUTH_TOKEN>`（未配置令牌时可省略）
- **公开健康探针**：`GET /health`（免鉴权，用于监控探活）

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

#### Cloudflare Zero Trust MCP Portal
在 **Cloudflare Zero Trust → Access controls → MCP Portals** 中直接注册 `https://<your-worker>.workers.dev/mcp`，即可结合 Cloudflare Access 统一鉴权分发给团队 Agent。

---

### 2. Agent 推荐端到端 4 阶段调用时序

```text
[阶段 1 · 开工前召回]
  recall_guardrails(task, group_ids=["<project>"], include_global=true)
    ├─ 命中技能 → get_skill(identifier="<slug>") 读完整操作步骤
    └─ 需查历史细节 → search_memory_facts / search_nodes / search_sessions / get_episodes

[阶段 2 · 设计与排障中实时沉淀]
  ├─ 架构/接口/表结构定案 → record_design_blueprint(...)  （取代旧方案时将旧项标 superseded）
  ├─ 踩坑/多轮排障/用户纠正 → record_pitfall(...)         （同名 slug 自动累增 hit_count 提权）
  └─ 用户明确长期偏好/红线 → upsert_user_profile(...)     （category=constraint|preference|...）

[阶段 3 · 交付前闭环与技能演化]
  ├─ 复用过云端技能 → record_skill_feedback(identifier, outcome="success|failure|needs_update", note)
  ├─ 形成新套路/过审规范 → upsert_skill(...)              （自动升版并保留最近 10 版历史快照）
  ├─ 精炼增量事实 → add_memory(name, episode_body[200-350字], group_id)
  │   └─ 确定性关系直写（无需异步抽图）→ add_triplet(source, edge, target, fact, group_id)
  └─ 复杂里程碑交付 → save_session_digest(session_id, title, summary, key_decisions, skills_used)

[阶段 4 · 运维排查与图谱维护（按需）]
  只读诊断：get_status / get_entity_edge / get_episode_entities / summarize_saga / build_communities
  破坏性工具（严禁未经用户明确授权调用）：delete_episode / delete_entity_edge / clear_graph
```

---

### 3. 全部 24 个 MCP 工具详解（按场景分类）

> **通用参数规则**：
> - `group_id` / `group_ids`：分区标识（建议使用小写短横线，如 `my-app`、`backend-service`、`web-console`）；**`main` 专用于跨项目全局规则、通用偏好与通用技能**，避免把单一项目的业务细节倾倒进 `main`。
> - 长度上限（严格适配 MySQL 5.7 `utf8mb4` 索引与 Zod 校验，超长会返回 `-32602`）：`slug` / `group_id` / `session_id` **`<= 128` 字符**；`title` / `name` / `verify_command` / `source_note` **`<= 191` 字符**。
> - 标 `*` 表示必填参数；学习类查询工具默认 `include_global: true`（自动合并项目分区 + `main`）。

#### A. 护栏召回与工程复利（3 个）
| 工具名 | 适用时机 | 核心参数与约束 | 作用说明 |
| --- | --- | --- | --- |
| `recall_guardrails` | **每次开工/设计前首选必调** | `task`, `group_ids`, `include_global(true)`, `limit(def=6,max=20)` | 一次并发召回匹配的避坑记录、生效蓝图、可复用技能与用户红线，附顶部 `warnings` 警报 |
| `record_pitfall` | 收到用户纠正、踩到雷区或复杂修 Bug 后 | `slug*(<=128)`, `title*(<=191)`, `symptom*`, `root_cause*`, `anti_pattern*`, `correct_pattern*`, `verify_command(<=191)`, `severity(critical\|high\|medium)`, `tags`, `group_id`, `status(active\|resolved)` | 五段式避坑入库；相同 `group_id + slug` 自动累加 `hit_count` 提升召回权重 |
| `record_design_blueprint` | 架构选型、接口/表结构/核心 UI 范式定案时 | `slug*(<=128)`, `title*(<=191)`, `context*`, `decision*`, `options_considered`, `guardrails`, `tags`, `group_id`, `status(active\|superseded\|draft)`, `superseded_by(<=128)` | 持久化 ADR 架构决策；替代旧方案时将旧记录标 `superseded` 并填入新 `slug` |

#### B. 云端自进化技能闭环（4 个）
| 工具名 | 适用时机 | 核心参数与约束 | 作用说明 |
| --- | --- | --- | --- |
| `search_skills` | 查找可复用步骤手册或过审规范 | `query(空字符串列出活跃技能)`, `group_ids`, `tags`, `include_global(true)`, `include_deprecated(false)`, `limit(def=10,max=50)` | 混合词法 + 向量检索云端技能，支持按领域标签精准过滤 |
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
| `search_memory_facts` | 查询两实体间事实边及时间有效性 | `query*`, `group_ids`, `max_facts(def=10)`, `center_node_uuid`, `edge_types`, `valid_at_after/before`, `invalid_at_after/before` | 混合检索双时态事实边，支持时间窗与中心节点距离重排 |
| `search_nodes` | 查询实体节点摘要与属性 | `query*`, `group_ids`, `max_nodes(def=10,max=100)`, `center_node_uuid`, `entity_types` | 按语义与关键词召回实体档案 |
| `get_episodes` | 按时间倒序查看最近入图的记忆片段 | `group_ids`, `max_episodes(def=10,max=200)` | 核对最近写入了哪些事件与状态 |
| `get_entity_edge` | 按 UUID 精确读取某条事实边详情 | `uuid*`, `group_id` | 检查边的 `valid_at` / `invalid_at` / `episodes` 来源 |
| `get_episode_entities` | 查看指定片段抽取出的全部实体与边 | `episode_uuids*`, `group_id` | 排障验证某条 `add_memory` 的抽图结果 |

#### E. 图谱聚类、叙事摘要与运维维护（6 个）
| 工具名 | 适用时机 | 核心参数与约束 | 作用说明 |
| --- | --- | --- | --- |
| `get_status` | 检查数据库连接、模型配置与分组总量 | 无参数 | 返回 `ok/degraded`、表统计与活跃状态 |
| `build_communities` | 图谱积累大量新节点后异步聚类摘要 | `group_ids` | 触发 `CommunityBuildWorkflow` 执行标签传播聚类与社区摘要 |
| `summarize_saga` | 为同一 `saga` 叙事链生成增量总览 | `saga_name*`, `group_id` | 基于双水位指针增量汇总长链路事件 |
| `delete_episode` | **破坏性 · 须用户明确授权** | `uuid*`, `group_id` | 级联删除指定事件并按引用计数清理孤立实体/边 |
| `delete_entity_edge` | **破坏性 · 须用户明确授权** | `uuid*`, `group_id` | 永久删除单条事实边 |
| `clear_graph` | **高危破坏性 · 严禁擅自调用** | `group_ids` | 清空指定分组的全部图谱节点与边数据 |

---

### 4. 高频工具标准调用入参示例

#### 示例 1：开工前一次召回全部护栏（`recall_guardrails`）
```json
{
  "task": "优化 MySQL 5.7 向量查询并同步前端控制台",
  "group_ids": ["my-app"],
  "include_global": true,
  "limit": 6
}
```

#### 示例 2：收到纠正或修完复杂 Bug 后沉淀避坑（`record_pitfall`）
```json
{
  "group_id": "my-app",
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
  "group_id": "my-app",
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
  "slug": "cf-workers-deploy-checklist",
  "name": "Cloudflare Workers 构建验证与自动部署手册",
  "description": "修改 Workers 项目代码后执行类型检查、单测、干跑打包并推送触发自动部署",
  "triggers": ["部署workers", "发布检查", "构建验证"],
  "tags": ["步骤记录", "后台设计", "程序架构"],
  "changelog": "初始版本：覆盖 typecheck、vitest 与 wrangler dry-run",
  "status": "active",
  "content": "## 步骤\n1. npm run typecheck\n2. npm test\n3. npm run build\n4. 推送主分支并核验线上 /health"
}
```
使用完毕后立即调用 `record_skill_feedback`：
```json
{
  "identifier": "cf-workers-deploy-checklist",
  "group_ids": ["my-app"],
  "outcome": "success",
  "note": "typecheck/test/build 全绿并成功完成部署"
}
```

#### 示例 5：精炼增量记忆入图（`add_memory`）
```json
{
  "group_id": "my-app",
  "name": "合并学习表分组发现逻辑",
  "source": "text",
  "source_description": "Release Notes",
  "episode_body": "在驱动层 listGroupIds() 中合并查询 5 张学习复利表与 4 张图谱表，使仅含学习记录的分组也可在控制台星区下拉框中自动显示，便于多项目按 group_id 独立检索与归档。"
}
```
> **控长建议**：单条 `episode_body` 控制在 **200–350 字**、聚焦单一主题，避免在 Workers Free（10ms CPU）下引发长文本抽图超时或实体粘连；不要整篇倾倒整份文档。

---

### 5. 原生 MCP Prompts（2 个）
| Prompt 名 | 参数 | 用途 |
| --- | --- | --- |
| `compound_pitfall_review` | `topic*`（故障或纠正主题）、`group_id`（可选，默认 `main`） | 引导 Agent 按「症状 → 根因 → 禁止反模式 → 正确做法 → 复验命令」五段复盘，自动落库 `record_pitfall` / `upsert_user_profile` / `upsert_skill` |
| `architecture_blueprint_design` | `feature*`（设计目标）、`group_id`（可选，默认 `main`） | 引导 Agent 先 `recall_guardrails`，再对比 2–3 套方案、核验不违背历史避坑，最后落库 `record_design_blueprint` |

---

### 6. 11 大中文领域标准标签（与控制台完全互通）

写入 `record_pitfall`、`record_design_blueprint`、`upsert_skill` 时，优先选用以下 11 个预设领域标签，即可在控制台顶部一键过滤、计数与打包导出：

`故障排查` · `步骤记录` · `程序架构` · `后台设计` · `前端设计` · `UI布局` · `二次元设计` · `3D模型` · `Blender` · `Unity` · `逆向工程`

> **安全红线**：云端记忆、Git 文档与配置示例中均**严禁**写入 `.env`、数据库密码、访问口令、API Key、Bearer Token 或含密码连接串。

---

## 三、核心特性（完整继承 Graphiti 0.32.1 + MCP 1.1.5）

* **完整双时态知识图谱内核**：
  * 全量图元支持：`EpisodicNode`、`EntityNode`、`CommunityNode`、`SagaNode`，以及 `EntityEdge`（含 `valid_at` / `invalid_at` / `expired_at` / `reference_time`）、`EpisodicEdge`、`CommunityEdge`、`HasEpisodeEdge`、`NextEpisodeEdge`。
  * 完整 Prompt 体系与多阶段实体去重（自定义 `identity_properties` 匹配 → 归一化精确匹配 → 香农熵门控 + 3-gram MinHash/LSH Jaccard 模糊匹配 → 混合候选检索 + LLM 消歧）。
  * 事实边矛盾检测与双时态失效标记、将来时/软截止日期规范化、异步标签传播（Label Propagation）社区聚类与二叉归约摘要、Saga 双水位增量摘要、按引用计数的 `delete_episode` 级联删除与摘要重建。
  * 全部 **15 套官方混合检索配方**（`bm25` + `cosine_similarity` + `bfs`）与全部 **5 种重排器**（`rrf`、`mmr`、`node_distance`、`episode_mentions`、`cross_encoder`）。
* **纯 MySQL 5.7 存储引擎**：
  * 严格兼容 MySQL 5.7（无 `WITH RECURSIVE`、无窗口函数、无原生 `VECTOR` 列、索引列 `<= 191` 字符安全兼容 `utf8mb4` 767 字节上限）。
  * 向量经 L2 归一化为紧凑二进制 `Float32Array` 存入 `MEDIUMBLOB`，SQL 过滤条件优先下推后再在应用层执行点积余弦检索；多跳 BFS 采用分跳批量 `IN (...)` 查询；全文检索结合 `FULLTEXT` 与中英文 BM25 评分。
* **Cloudflare D1 + Workflows + SQLite Durable Objects**：
  * `CONFIG_DB`（D1）主存运行时配置与口令哈希并自动迁移/镜像至 `GroupSerialQueueDO`，保障跨设备一致与后台 Workflows 访问。
  * `GroupSerialQueueDO` 保证同一 `group_id` 严格 FIFO 串行入图，杜绝实体/边写入竞态。
  * `EpisodeIngestionWorkflow` 与 `CommunityBuildWorkflow` 将多轮 LLM 抽取/消歧/摘要/入库拆分为持久化可重试步骤。
* **GRAPHITI ASTRA 中文 Web 控制台**：
  * **高质感二次元工作台**：238px 磨砂雪白侧边栏 + 右斜青蓝（`#128AFA`）激活导航条、双主题切换（晴空沙勒 / 星夜沙勒）、Hero 画廊 + 4 项彩条 KPI + 倾斜 `SEC-01` 星区卡 + 最近记忆时间线、星轨图谱画布与 1-hop 实体档案抽屉；
  * **边缘 401 口令门禁**：未验证请求在 Worker 边缘即拦截，验证通过后颁发 1–30 天本机 `HttpOnly` Cookie 并直接放行控制台 `/api/*`；
  * **11 大领域自主提取与魔导书武装库**：内置 5 个全宽页签（**技能与步骤 / 故障避坑本 / 设计蓝图库 / 用户偏好档案 / 跨会话摘要**），顶部提供跨库聚合提取栏、11 领域快捷筛选芯片与单卡/整包一键复制 Markdown。

---

## 四、控制台主要 REST 接口（`/api/*`）

| 路径 | 用途 |
| --- | --- |
| `GET /health` | 公开健康探针（免鉴权） |
| `GET /api/passcode/status`、`POST /api/passcode/verify`、`POST /api/passcode/logout`、`PUT /api/passcode` | 控制台访问口令状态查询、验证签发 `HttpOnly` Cookie、登出与修改口令 |
| `GET /api/status`、`GET /api/groups` | 数据库、模型、工作流、全量分组（含 5 张学习表分组）与学习闭环总量状态 |
| `GET / PUT /api/config` | 读取（脱敏）与持久保存数据库 / 大模型 / 向量 / 访问令牌配置（D1 + DO 双写） |
| `POST /api/config/test-db` | 实测 MySQL 5.7 连通性、版本号与延迟 |
| `POST /api/config/test-llm` | 同步探测对话模型与向量模型（含实际维度校验） |
| `POST /api/init-schema` | 云端一键幂等初始化全部 16 张 MySQL 5.7 表与索引 |
| `GET /api/graph`、`POST /api/search` | 图谱快照与 15 套混合检索演练场 |
| `GET / POST / DELETE /api/learning/skills`、`.../pitfalls`、`.../blueprints`、`.../profile`、`.../sessions` | 自进化技能、故障避坑本、设计蓝图、偏好档案与跨会话摘要 CRUD 与检索 |
| `POST /api/learning/guardrails/recall` | 跨三库一站式语义 + `tags` 领域标签聚合提取（含护栏预警与完整技能正文） |
| `POST / DELETE /api/episodes`、`POST /api/triplets`、`DELETE /api/edges/:uuid` | 记忆事件入图/级联删除、三元组直写与事实边管理 |
| `POST /api/communities/build`、`POST /api/sagas/summarize` | 社区构建与叙事链增量摘要 |
| `GET /api/jobs`、`GET / PUT /api/ontology/:groupId` | Workflows + DO 队列监控与自定义本体配置 |

---

## 五、模型搭配建议

| 角色 | 推荐配置 | 说明 |
| --- | --- | --- |
| 对话模型 (`LLM_MODEL` / `LLM_SMALL_MODEL`) | 任意支持结构化 JSON 的 OpenAI 兼容模型（如 `gpt-4.1-mini` / `deepseek-chat`） | 负责实体/事实抽取、消歧、冲突检测与摘要 |
| 向量模型 (`EMBEDDING_MODEL`) | **Cloudflare Workers AI：`@cf/baai/bge-m3`（1024 维）** | 免费约 930 万 tokens/天（超额 \$0.012/百万），免外部 Key，1024 维更省 MySQL 空间与 Workers CPU |
| 向量模型（第三方替代） | 独立填写标准 `/v1/embeddings` 地址与 Key（如 `BAAI/bge-m3`、`text-embedding-3-small`） | 适合超大规模单日批量灌库；注意入图后勿随意混用不同维度模型 |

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
├── LICENSE                            # Apache-2.0 开源许可证
├── migrations/0001_init_mysql57.sql   # 严格 MySQL 5.7 兼容的 16 张表 DDL
├── src/
│   ├── types/                         # 领域模型、MCP 契约与 Worker Env 类型
│   ├── driver/                        # 纯 MySQL 5.7 存储引擎（二进制向量/BFS/FULLTEXT+BM25/懒建表自愈/学习表分组）
│   ├── llm/                           # OpenAI 兼容 LLM、OpenAI/Workers AI Embedder、重排器
│   ├── core/                          # Graphiti 0.32.1 双时态内核、学习闭环/工程复利、15 套检索、社区/Saga
│   ├── runtime/                       # D1+DO 配置存储、边缘 401 口令门禁 (passcode.ts)、DO 队列、Workflows、鉴权
│   ├── mcp/                           # 无状态 Streamable HTTP 24 个 MCP 工具 + 2 个原生 Prompt
│   └── api/                           # Hono REST 控制台与 11 领域知识提取 API
├── web/                               # React 19 + Vite GRAPHITI ASTRA 中文控制台源码
│   └── src/components/                # WorkspaceHome.tsx / GraphCanvas.tsx / LearningPanel.tsx / WorkspaceViews.tsx / PasscodeGate.tsx
├── tests/                             # Vitest 单元测试与端到端集成测试（5 套件 / 23 用例）
└── wrangler.jsonc                     # Cloudflare Workers + D1 + DO + Workflows + AI + Static Assets 配置
```

常用工程命令：
```bash
npm install          # 安装依赖
npm run typecheck    # Worker 与 Web 双端严格 TypeScript 检查
npm test             # 运行全部 Vitest 单元测试与集成测试（5 套件 / 23 用例）
npm run build        # 类型检查 + 编译前端 + Wrangler 干跑打包校验
npm run deploy       # 构建并部署到 Cloudflare Workers
```

> **Workers 套餐与网络提示**：
> 1. Workers 直连 MySQL 5.7 时，目标数据库须允许公网地址访问（不可连 `127.0.0.1` 或内网私有 IP），云数据库建议在控制台勾选 TLS/SSL 加密连接。
> 2. 纯 MySQL 5.7 向量检索在 Workers 内存中对过滤后的二进制向量做点积计算：Workers Free 套餐（10ms CPU/次）适合中小规模分组；单分组超过数千节点/边时建议使用 **Workers Paid 套餐（\$5/月，最高 5 分钟 CPU）**。

## 开源致谢与许可证

本项目核心双时态知识图谱引擎、提示词工程与 MCP 契约移植自开源项目 [`getzep/graphiti`](https://github.com/getzep/graphiti)，沿用 **Apache License 2.0** 协议开源（详见 [`LICENSE`](./LICENSE)）。
