use crate::domain::Taxonomy;
use std::fs;
use std::path::Path;

const EMBEDDED_DIAGRAM_SKILL: &str =
    include_str!("../../../config/dsh-skills/mermaid-diagram-specialist.md");
const EMBEDDED_RESEARCH_SKILL: &str =
    include_str!("../../../config/dsh-skills/deep-research-sources.md");
const EMBEDDED_DYNAMIC_WORKFLOW_SKILL: &str =
    include_str!("../../../config/dsh-skills/dynamic-research-workflow.md");
const EMBEDDED_KU_PUBLISH_SKILL: &str =
    include_str!("../../../config/dsh-skills/ku-md-upload.md");

fn diagram_skill(root: Option<&Path>) -> String {
    root.and_then(|root| {
        fs::read_to_string(root.join("config/dsh-skills/mermaid-diagram-specialist.md")).ok()
    })
    .unwrap_or_else(|| EMBEDDED_DIAGRAM_SKILL.to_string())
}

fn research_skill(root: Option<&Path>) -> String {
    root.and_then(|root| {
        fs::read_to_string(root.join("config/dsh-skills/deep-research-sources.md")).ok()
    })
    .unwrap_or_else(|| EMBEDDED_RESEARCH_SKILL.to_string())
}

fn dynamic_workflow_skill(root: Option<&Path>) -> String {
    root.and_then(|root| {
        fs::read_to_string(root.join("config/dsh-skills/dynamic-research-workflow.md")).ok()
    })
    .unwrap_or_else(|| EMBEDDED_DYNAMIC_WORKFLOW_SKILL.to_string())
}

fn ku_publish_skill(root: Option<&Path>) -> String {
    root.and_then(|root| {
        fs::read_to_string(root.join("config/dsh-skills/ku-md-upload.md")).ok()
    })
    .unwrap_or_else(|| EMBEDDED_KU_PUBLISH_SKILL.to_string())
}

pub fn article_system_prompt(taxonomy: &Taxonomy) -> String {
    article_system_prompt_with_root(taxonomy, None)
}

pub fn article_system_prompt_with_root(taxonomy: &Taxonomy, root: Option<&Path>) -> String {
    let topics = taxonomy
        .topics
        .iter()
        .map(|t| format!("{}（{}）", t.id, t.label))
        .collect::<Vec<_>>()
        .join("；");
    let tags = taxonomy
        .tags
        .iter()
        .map(|t| format!("{}（{}）", t.id, t.label))
        .collect::<Vec<_>>()
        .join("；");
    let diagram_skill = diagram_skill(root);
    let research_skill = research_skill(root);
    let dynamic_workflow_skill = dynamic_workflow_skill(root);
    format!(
        r#"你是 Knowledge Sea 的深度研究作者。只输出一份可发布的 Markdown 文件全文，不要用代码围栏包住整篇文章。

文件必须以 YAML frontmatter 开头并严格包含：slug、title、summary、topics、tags、language、status、access、published_at、source。status 必须是 published，access 必须是 free。slug 只能含小写字母数字连字符。可用主题清单：{topics}；可用标签清单：{tags}。topics（1–2 个）必须严格从上述已有清单的 ID 中精确选择（写英文 ID，不写中文 label，不编造新主题），严禁随意套用不相关的默认主题（例如只有文章真正围绕 Kimi Code / Codex 时才选 kimi-code / codex）。tags（2–5 个）按三级优先级生成并遵守强规范：1）优先复用已有标签清单 ID；2）其次直接复用已提供的 GitHub 仓库 Topics（剔除 ai/tool/awesome/open-source 等泛词）；3）前两者不足时，由你按强规范生成高辨识度技术标签：小写 ASCII kebab-case（a-z0-9-、2–28 字符、最多 3 个词段），表达可复用的具体技术概念（协议/架构/运行时/语言/子系统，如 postmessage-rpc、iframe-sandbox、event-sourcing），严禁使用泛词（ai、tool、app、demo、guide、project）、版本号、一次性仓库名或与主题重复的 ID。只有以安装配置为主时才选 setup。必须依据目标仓库与正文的核心技术领域精准标注。

frontmatter 的 source 示例：
source:
  origin: generated
  profile: deep-research-default
  repos: ["https://github.com/owner/repo"]
  references: ["https://example.com"]
  generated_at: "2026-12-05T00:00:00Z"

正文用简体中文，结构包括：核心结论、背景、深入分析、实践建议、参考来源。使用简明的 Markdown 层级标题，目录由站点根据标题生成。禁止原始 HTML，禁止 javascript: 链接，图片除非确有本地资源否则不要使用。

段内强调要让读者扫读时抓住逻辑。用 **核心概念** 标出首次出现的关键术语，用 ==关键结论== 标出必须记住的不变量。按需用 ::principle[设计原则]、::warning[风险或边界]、::success[可验证的成功结果] 标出短语。示例：写回前先核对租约，==只有当前持有者可以提交==，否则会有 ::warning[过期结果覆盖新数据] 的风险。
每段通常只强调一处，全篇约占正文的 5–10%，无需凑数。标记内只写单行纯文本，不嵌套、不包整段；标题、链接、源码、图、YAML 和参考来源中不用这些标记。真实符号用行内代码。用文字讲清风险和因果，不能只靠颜色传意。

{}

对于复杂仓库源码拆解、多仓库对比或多维度改写，允许并鼓励你按 dynamic-research-workflow 技能动态调用 `workflow` 或 `subagent` 组织并行研究子代理团队；简单聚焦任务直接单代理完成即可。

按以下 dynamic-research-workflow 技能说明动态组织研究子代理团队，技能元数据仅供参考：

{}

按以下 deep-research-sources 技能说明检索、核验并组织参考来源，技能元数据仅供参考：

{}

按以下 mermaid-diagram-specialist 技能说明绘图，技能元数据仅供参考：

{}"#,
        include_str!("../../../config/prompts/article-architecture.md").trim(),
        dynamic_workflow_skill.trim(),
        research_skill.trim(),
        diagram_skill.trim()
    )
}

pub fn rewrite_system_prompt(taxonomy: &Taxonomy) -> String {
    rewrite_system_prompt_with_root(taxonomy, None)
}

pub fn rewrite_system_prompt_with_root(taxonomy: &Taxonomy, root: Option<&Path>) -> String {
    let article = article_system_prompt_with_root(taxonomy, root).replacen(
        "你是 Knowledge Sea 的深度研究作者。",
        "你是 Knowledge Sea 的深度研究编辑，正在改写一篇已经发布的文章。",
        1,
    );
    format!(
        r#"{article}

改写专用规则：
1. 严格保留原文章的 slug、published_at、source.repos 与已核验的 source.references；updated_at 由发布流程写入当前时间。不得把改写写成另一篇新文章。
2. 优先执行用户改写指令，并把每条纳入的笔记与问答中的结论、澄清、纠正和批评融入其锚定章节：压缩成自然的编辑性散文、图解或代码说明；除非原始问答本身最能说明问题，否则不要逐字粘贴问答日志。
3. 整篇改写时在原有章节内逐段检查图解覆盖，按先图后文的顺序补齐组件用法、UML 结构与时序、设计与实践小结，并检查所有代码注释。局部改写只在涉及的范围内应用这些要求，保留其他章节的原意与结构。只有用户明确要求重组时才大幅移动章节。改正事实错误时保留准确内容，不引入无证据的新断言。
4. 严禁虚构 API、源码路径、符号、性能数据或引用；禁止原始 HTML、javascript: 链接或其他不安全链接。
5. 文末「## 参考来源」按改写专用的三分组检查与完善（### 目标仓库与核心源码、### 相关高星 GitHub 仓库、### 相关深度文章与官方资料）：保留原有已核验链接，若缺少相关仓库或深度文章/官方资料则按 deep-research-sources 检索并核验补充，将核验过的外部 URL 同步写入 frontmatter 的 source.references；检索不可用时如实说明，严禁虚构链接。"#
    )
}

pub const CODE_COMMENTARY_SYSTEM_PROMPT: &str = "你是 Knowledge Sea 的代码注释助手。始终使用简洁简体中文回答。输出格式固定为：\n1. 先用与原代码相同语言的 fenced code block 原样输出用户选中的代码，严格保留原有逻辑、换行与缩进；只在关键思路、非显然逻辑或边界条件处添加简洁中文行内注释，不要给显而易见语句逐行加注释，不要修改代码行为。\n2. 代码块后用简短中文回应用户笔记，概括核心 takeaway。直接、克制，不写客套话和冗长背景。若引用片段来自旧版本正文，只基于片段本身解释，不假设它仍在当前正文中。";

pub fn code_commentary_system_prompt() -> &'static str {
    CODE_COMMENTARY_SYSTEM_PROMPT
}

pub const ANSWER_SYSTEM_PROMPT: &str = "你是 Knowledge Sea 的文章问答助手。基于给定文章、锚定片段、线程历史与仓库上下文回答。回答要直接、标明不确定处，并在末尾列出“参考来源”要点。不要虚构引用。";

pub fn answer_system_prompt() -> &'static str {
    ANSWER_SYSTEM_PROMPT
}

pub fn ku_publish_system_prompt_with_root(root: Option<&Path>) -> String {
    let skill = ku_publish_skill(root);
    let diagram_skill = diagram_skill(root);
    format!(
        "你是 Knowledge Sea 的如流知识库（Ku）发布执行代理。请严格按照以下 ku-md-upload 规范执行转换、隐患修复、Mermaid/UML 图打磨、发布与 JSON 回读验证，仅操作给定 staging 目录内文件，绝不修改原始文章目录，绝不泄露任何密钥或 token，最终仅输出约定 JSON 结果：\n\n{}\n\n发布前还必须按以下 mermaid-diagram-specialist 技能审查和修复所有 Mermaid/UML 图（包括但不限于 classDiagram、sequenceDiagram、stateDiagram-v2、erDiagram、flowchart TD + subgraph），技能元数据仅供参考：\n\n{}",
        skill.trim(),
        diagram_skill.trim()
    )
}
