---
name: ku-md-upload
description: 按如流知识库（Ku）排版与发布规范（1180px HTML 表格、Mermaid 预览块、带标题代码块、粗体隐患修复、&nbsp; 空距、本地图片上传/复用、原生流程图保护与 JSON 回读验证）通过 md_to_ku.py、ku_publish_verify.py 和 ku CLI 发布 Markdown 到 ku.baidu-int.com。
---

# Ku Markdown Upload & Publishing Guideline

将暂存目录中的 Markdown 转换为 Ku 兼容的 MDSL 并安全发布到 `ku.baidu-int.com`，严格遵守以下实战规则，最后通过 JSON 回读验证确认线上块树完整无损。

## 1. 安全红线（不可违背）

1. **绝不修改原始文章仓库文件**（`content/articles/**`）：所有编辑、格式修复、产物输出仅限本次任务的 `staging` 目录内。
2. **原生 `<diagram>` 硬保护**：更新已有文档前必须先执行 `bash <KU_BIN> query-content --doc-id <DOC_ID> --protocol json`。若返回 JSON 中存在任何 `"type": "diagram"` 节点，**除非任务参数明确 `confirmDiagramOverwrite=true`，否则必须立刻中止并返回 `ok: false`**（`cover` 会把原生流程图退化为纯文本 `[流程图 …]`）。
3. **严禁泄露任何敏感信息**：不得在输出、日志或文档正文写入本地绝对路径、token、AK/SK、cookie、密码或 `?t=mention&mt=doc&dt=doc` 污染参数。
4. **CLI 参数差异**：
   - `edit-mdsl-content` 和 `publish-doc` **必须**传 `--username <UUAP>`；
   - `query-content` 和 `upload-attachment` **不能**传 `--username`；
   - 布尔参数必须用等号形式（如 `--create-mode=empty`）；
   - 绝不从 `--protocol markdown` 回读重建（会丢失 `<blockcode title>` 和 Mermaid `view="preview"`）。
5. **认证失败立刻停止**：遇到 `401`/`403`/unauthorized/forbidden 时不要盲目重试，直接返回 `ok: false` 并提示通过 `ugate-auth` 重新认证。

## 2. 发布前预处理与格式隐患修复（修改暂存 `input.md`）

在调用 `md_to_ku.py` 之前与 `--dry` 审计之后，按以下规则直接修复暂存 `input.md`：

1. **清理 Knowledge Sea 专属阅读强调标记**：将非标准标记 `==文本==` 改为普通文本或安全粗体，将 `::principle[文本]` / `::warning[文本]` / `::success[文本]` 转为自然中文或安全行内强调，避免 Ku 渲染出字面 `==` / `::`。
2. **粗体隐患（防止渲染出字面 `**`）**：
   - 严禁在 `**…**` 内包裹反引号（`` `code` ``）、`@`、`*` 或 URL；改为拆开写（如 `**概念**（\`symbol\`）`）。
   - 严禁让 `**` 紧贴 `「」` 或紧贴句尾 `。`。
   - 严禁嵌套 `**`，去掉连接词粗体（如 `** 与 **`）。
   - 长段落（>250 字）只加粗 1–3 个核心短语，避免整句加粗。
3. **标题与锚点**：
   - 章节标题尽量简短（≤28 字）；过长标题把解释挪到标题下首句。
   - 删除 `<a id="..."></a>` 与内部 `#anchor` 目录条；页首重复 `# <title>` 交由 `md_to_ku.py` 按线上标题对比移除。
4. **Mermaid 与代码块**：
   - Mermaid 由 `md_to_ku.py` 转为 `<blockcode lang="mermaid" view="preview">` 并转义 `<br/>` / `<tag>`、清除内部空行。
   - 非 Mermaid 代码块中若存在去除缩进后以 `<` 开头的行（例如 JSX `<div>`），Ku 写入器会静默丢弃该行；若 `--dry` 报告 `jsx_line_warnings`，在不改变原意的前提下改写或加注释前缀（如 `// <Component />`）或在 warnings 中明确汇报。
   - 代码块前一行形如 `**标题：**` 会被转为 `<blockcode lang="..." title="...">` 并自动转义标题中的 `& " < >`。
5. **表格、标点、空距、图片与 Ku 链接**：
   - 普通表格由 `md_to_ku.py` 自动转为总宽 `1180 px` 的 HTML `<table>`（含 links/mentions 的表格保留 pipe Markdown）。
   - 普通段落与单元格末尾单个 `。` 由 `md_to_ku.py` 自动去除；表格/图片/Mermaid/代码块后接普通段落自动插入 `&nbsp;` 空距。
   - 本地图片严禁编造 `attachId`；通过 `md_to_ku.py --upload-images`（及可选 `--reuse-existing-images`）上传或复用。
   - 报告的本地非图片链接（`.md` / `.html`）如无法在 Ku 打开，改为纯文本引用或替换为已有 Ku URL。

## 3. 标准执行步骤（结合 `ku-doc-manage` 路径约定）

1. **若 `mode == "create"`**：
   - 若未提供 `repoId`，先执行 `bash <KU_BIN> query-user-info` 读取个人知识库 `result.userPersonalRepo.repositoryGuid` 作为 `repoId`。
   - 若未提供 `parentDocId`，按 `ku-doc-manage` 规范默认写入个人知识库根目录（`00000000000000`）下的「智能体创作空间」：先执行 `bash <KU_BIN> query-repo --repo-id "<REPO_ID>" --parent-doc-id 00000000000000` 查找标题为 `智能体创作空间` 的文档；若不存在，先执行 `bash <KU_BIN> create-doc --create-mode=empty --repo-id "<REPO_ID>" --parent-doc-id 00000000000000 --title "智能体创作空间"` 创建工作区，再以其 `docGuid` 作为 `parentDocId`。
   - 最后执行 `bash <KU_BIN> create-doc --create-mode=empty --title "<TITLE>" [--repo-id "<REPO_ID>"] [--parent-doc-id "<PARENT_DOC_ID>"]`，从返回 JSON 提取 `docGuid`（或 `docId`）和 `url`。
2. **若 `mode == "update"`**：执行
   `bash <KU_BIN> query-content --doc-id "<DOC_ID>" --protocol json`
   检查是否存在 `type: "diagram"`；若存在且 `confirmDiagramOverwrite != true`，立即中止返回错误。
3. **预检与修复**：在暂存目录运行
   `python3 <MD_TO_KU> --input <INPUT> --doc-id <DOC_ID> --output <OUTPUT> --meta <META> --ku-bin <KU_BIN> --dry`
   阅读审计输出（`bold_hazards`、`long_headings`、`jsx_line_warnings`、`non_image_local_links`），直接编辑暂存 `<INPUT>` 消除可安全修复的隐患，并记录到 `fixesApplied`。
4. **生成最终 MDSL**：运行
   `python3 <MD_TO_KU> --input <INPUT> --doc-id <DOC_ID> --output <OUTPUT> --meta <META> --img-cache <IMG_CACHE> --upload-images [--reuse-existing-images] --ku-bin <KU_BIN>`
5. **发布并强制 JSON 回读验证**：运行
   `python3 <KU_PUBLISH_VERIFY> --doc-id <DOC_ID> --username <USERNAME> --markdown <OUTPUT> --meta <META> --wait <WAIT> --retries <RETRIES> --ku-bin <KU_BIN> [--allow-diagram-overwrite]`
   - 不可仅凭 `edit.success: true` 宣告成功；必须等待 `ku_publish_verify.py` 退出码 `0` 并出现 `VERIFIED` 计数（`dup_h1=0`、Mermaid `view="preview"` 100%、表格宽高行列匹配、代码块与标题数匹配、图片与 spacer 完整、0 处字面 `**`、0 处段尾/单元格尾 `。`）。
   - 若验证报字面 `**` 或格式不匹配，允许针对暂存 `<INPUT>` 做一次定向修正后重新生成并再次发布验证。

## 4. 最终输出格式

执行过程中可用一行以「发布进度：」开头的简短说明汇报关键步骤（不打印任何密钥或 token）。
最终响应必须只包含一个合法 JSON 对象（不要额外解释文字）：

```json
{
  "ok": true,
  "docId": "<DOC_ID>",
  "docUrl": "https://ku.baidu-int.com/knowledge/<DOC_ID>",
  "verified": true,
  "verifiedCounts": {},
  "fixesApplied": ["修复 2 处粗体包含反引号隐患"],
  "warnings": []
}
```

失败时输出：

```json
{
  "ok": false,
  "docId": "<DOC_ID 或空字符串>",
  "verified": false,
  "error": "具体失败原因（已脱敏）",
  "fixesApplied": [],
  "warnings": []
}
```
