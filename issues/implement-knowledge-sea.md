# 实现 Knowledge Sea 本地优先工作台

## 上下文

当前仓库是静态 Markdown MVP；`docs/PRD.md` 与 `docs/ARCHITECTURE.md` 要求演进为本地优先 AI 深度研究与阅读工作台。实施前三个待确认项按架构倾向作出最小完整决策：

1. DeepSeek Harness：在仓库内实现轻量 Node/TS Runner，直接调用 DeepSeek Chat Completions API；同时保留 `DEEPSEEK_HARNESS_COMMAND` 作为本地 CLI 覆盖入口。DeepWiki 通过公开 Streamable HTTP MCP endpoint 调用。
2. P1 直接引入 SQLite FTS5；为避免 CJK 分词缺陷，索引写入前对 CJK 字符做确定性空格归一化，并保留直接文本匹配兜底。
3. 保留静态导出：`STATIC_EXPORT=1` 时启用 `output: "export"`；API 文件命名为 `route.local.ts`，仅本地服务模式把 `local.ts` 加入 `pageExtensions`，静态构建自然排除 API。

## 原子步骤

1. 基座配置
   - 修改 `next.config.mjs`、`package.json`、`.gitignore`。
   - 新增 `config/profiles.yml`。
   - 预期：默认本地服务可含 API；`STATIC_EXPORT=1` 可排除 API 并静态导出。

2. 内容模型与锚点
   - 扩展 `frontMatterSchema.source` 可选元数据。
   - 在 Markdown 渲染管线中为段落、标题、列表项、引用、代码块生成稳定 `data-block-id`。
   - 抽出块文本/章节信息，供笔记定位和问答上下文使用。
   - 预期：现有文章兼容，HTML 中可见确定性块 ID。

3. SQLite 与仓储层
   - 新增 `src/lib/db/`：连接、WAL pragma、版本化迁移。
   - 新增 `src/lib/store/`：`StateStore`、`QueueStore`、搜索索引同步与查询。
   - 覆盖 stars、notes/replies、topics、jobs/job_logs、search_fts。
   - 预期：重启数据不丢；任务入队幂等；领取任务原子化。

4. API Route Handlers
   - 新增 articles/search/stars/notes/topics/jobs/profiles/export 相关 `route.local.ts`。
   - 输入用 Zod 校验，错误返回一致 JSON。
   - 预期：前端所有动态操作只经仓储层和 API，不直接碰 SQL/文件系统。

5. 搜索、收藏与文章界面
   - 扩展搜索 Query（正文、收藏、笔记开关）与文章卡片来源信息。
   - 新增客户端 `StarButton`。
   - 搜索页本地模式调用 `/api/search`，静态模式退化为公开文章内容搜索。
   - 预期：URL 保留查询与筛选，收藏重启后保留。

6. 阅读页笔记与问答
   - 新增 `ArticleReader` 客户端组件：悬停块、划词采集、双锚点、定位/未定位分组、侧边抽屉。
   - 支持新增、编辑、删除、resolve、追问、提交 AI 问答、升格主题。
   - 预期：小幅修订后能通过 quote 重定位，原文删除不丢笔记。

7. 主题探索与队列 UI
   - 新增 `/explore` 与 `/queue` 页面及客户端视图。
   - 支持 backlog/queued、Profile 选择、取消、重试、优先级调整、日志查看、完成跳文章。
   - 预期：关闭页面后任务仍由 Worker 执行。

8. Harness、Worker 与发布门禁
   - 新增 Profile loader、DeepSeek adapter、DeepWiki MCP client、Harness registry。
   - 新增 `scripts/worker.ts` 与 `src/lib/worker/`：租约、心跳、僵尸回收、指数退避、取消、超时。
   - 新增 `generate_article` 与 `answer_question` handlers。
   - 新增原子发布：staging 校验 -> `content/articles/<slug>/` rename -> media 同步 -> FTS 更新。
   - 预期：无 API key 时失败清晰；有 key 时可自动生成/回答；坏 Markdown 不污染正式内容。

9. 导出、重建与单命令启动
   - 新增 `scripts/reindex.ts`、`scripts/export-notes.ts`、`scripts/dev-all.ts`。
   - `pnpm dev` 同时启动 Web 与 Worker；`pnpm worker` 单独运行 Worker。
   - 预期：本地一条命令可运行完整工作台。

10. 测试与验证
    - 增补 schema/block anchor、SQLite store/queue、QA context、发布门禁、搜索测试。
    - 运行 `pnpm test`、`pnpm typecheck`、`pnpm validate`、`pnpm build`、`STATIC_EXPORT=1 pnpm build`。
    - 启动本地服务做浏览器冒烟验证。
    - 预期：全部通过；若外部 DeepSeek 凭据缺失，仅真实模型端到端生成标记为环境依赖而非代码失败。
