# knowledge-sea

围绕开源软件与编程 Agent 的精选阅读网站。

当前首版只做公开 Markdown 文章的发布、阅读、搜索、标签筛选与推荐。账户、付费试读、兑换码、支付和管理员功能延后。

范围与验收以 [MVP.md](MVP.md) 为准。[原规格](spec.md)及[原计划](specs/001-oss-agent-reading-site/plan.md)保留为后续设计参考。

## 使用

需要 Node.js 22+ 和 pnpm。无需登录、支付或模型服务凭据。

```bash
pnpm install
pnpm validate   # 只校验内容，失败时列出所有问题
pnpm build      # 校验 + 生成静态站点到 out/（校验失败则不构建，out/ 保持上一版）
pnpm preview    # 在 http://localhost:4173 预览 out/（找不到的页面返回 404）
pnpm dev        # 本地开发，改动文章后需重启以刷新图片
pnpm test
```

## 同步生成结果

桌面端和 Web worker 在新文章生成成功后，自动向 `origin/main` 推送一次提交。工作区需已执行 `pnpm install`，Git 需能免交互推送。当前分支必须是跟踪 `origin/main` 的 `main`，且本地提交与上次获取的远端记录一致。

每次只提交新文章的 `index.md`、`assets/` 图片、文章依赖的新分类和 `content/results/<slug>.json`。JSON 只记录文章标题、slug、主题与任务 ID、配置名称和时间。提示词、任务日志、笔记、星标和 SQLite 文件保留在本机。改写、删除和历史文章不会触发同步。

在另一台设备上执行 `git pull --ff-only`。桌面端或 Web worker 运行时每两秒检查一次文件变化，自动补入缺少的已完成记录，在文章变化时重建本地搜索索引。应用关闭时，下次启动会自动恢复。导入会保留已有记录，不会重新执行任务。

同步失败时文章仍会保存在本地，原因可在任务日志查看。若已提交，核对 `git log origin/main..main` 后执行 `git push origin main`。若尚未提交，处理分支或暂存区冲突后可执行 `node scripts/sync-article.mjs <任务ID>` 重试。

## 写文章

若已发布的生成文章在正文开头重复输出元数据，阅读和校验会先在内存中恢复正文。只有元数据可解析、能确认文章身份且正文以标题开始时，任务才会自动修复文件。任务会先校验内容库，将原文备份到 `.data/revisions/<slug>/repair-*.md`，再原子替换文件并记录备份路径。手写文章和无法确定边界的内容需要人工检查，修正文件后可重试。

每篇文章一个目录：`content/articles/<目录>/index.md`，图片放同目录 `assets/`，用相对路径引用。头部元数据：

```yaml
---
slug: kimi-code-getting-started   # 小写字母、数字、连字符，URL 为 /articles/<slug>/
title: 标题
summary: 摘要
topics: [kimi-code]               # 必填，须在 content/taxonomy.yml 中登记
tags: [setup]                     # 可选，同上，最多 8 个
language: zh                      # zh | en
status: published                 # draft | published | archived
access: free                      # 首版只发布 free；paid 会让校验失败
published_at: 2026-09-15          # published 必填，ISO 8601
updated_at: 2026-09-16            # 可选
recommended: false                # 首页精选
related: [other-slug]             # 可选，文章页相关阅读优先项
---
```

- 正文开头的 `# 一级标题` 会被省略（页面标题取自 `title`）。
- 不允许原始 HTML 和 `javascript:` 等链接协议；站内链接写 `/articles/<slug>/`，目标须已公开。
- 只有被公开文章引用的图片才会发布。草稿、已归档文章不进入构建产物，URL 返回 404。
- 公开文章改 slug 时，在 `content/redirects.yml` 添加 `旧slug: 新slug`。
- 默认 `noindex` 且 `robots.txt` 禁止收录；确定允许收录后，构建时设置 `PUBLIC_INDEXING=true`。

`content/` 下现有文章是示例，发布前请替换。部署方式尚未选定，构建产物是 `out/` 下的纯静态文件，部署和回退说明待托管方式确定后补充。

