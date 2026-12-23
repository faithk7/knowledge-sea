use regex::Regex;
use std::fmt;
use std::sync::LazyLock;

pub const MERMAID_MAX_SIZE: usize = 4000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MermaidError {
    pub code: &'static str,
    pub message: String,
}

impl MermaidError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for MermaidError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for MermaidError {}

pub fn mermaid_title(source: &str) -> Option<String> {
    for line in source.lines() {
        let trimmed_start = line.trim_start_matches([' ', '\t']);
        if trimmed_start
            .get(..9)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("acctitle:"))
        {
            let rest = trimmed_start[9..].trim_start_matches([' ', '\t']);
            if !rest.is_empty() {
                return Some(rest.trim().to_string());
            }
        }
    }
    None
}

const SEQUENCE_ARROW: &str = r"(?:<<-->>|<<->>|-->>|->>|-->|->|--x|-x|--\)|-\))";

fn is_sequence_text_line(line: &str) -> Option<(usize, usize)> {
    // Return the byte range of the message text after the colon for sequence
    // messages / notes. The regex is split in two because Rust regexes do not
    // support captures inside a dynamically concatenated assertion.
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        let pattern = format!(
            r"(?i)^([ \t]*(?:\S+\s*{}\s*\S+|note\s+over\s+\S+(?:\s*,\s*\S+)?|note\s+(?:left|right)\s+of\s+\S+)\s*:\s*)([^\r\n]*)$",
            SEQUENCE_ARROW
        );
        Regex::new(&pattern).expect("sequence text regex")
    });
    let caps = RE.captures(line)?;
    let prefix = caps.get(1)?;
    let text = caps.get(2)?;
    Some((prefix.end(), text.end()))
}

fn escape_text_semicolons(text: &str) -> String {
    static NEXT_MESSAGE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!(r"(?i)^[ \t]*\S+\s*{}\s*\S+\s*:", SEQUENCE_ARROW)).expect("regex")
    });
    let mut out = String::with_capacity(text.len());
    for (index, ch) in text.char_indices() {
        if ch != ';' {
            out.push(ch);
            continue;
        }
        let rest = &text[index + ch.len_utf8()..];
        if rest.trim_start_matches([' ', '\t']).is_empty() || NEXT_MESSAGE.is_match(rest) {
            out.push(';');
        } else {
            out.push_str("#59;");
        }
    }
    out
}

fn escape_sequence_semicolons(source: &str) -> String {
    static HEADER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^sequenceDiagram[ \t]*\r?\n").expect("regex"));
    if !HEADER.is_match(source) {
        return source.to_string();
    }
    source
        .split_inclusive('\n')
        .map(|part| {
            let line = part.strip_suffix('\n').unwrap_or(part);
            if let Some((start, end)) = is_sequence_text_line(line) {
                let mut rebuilt = String::with_capacity(part.len());
                rebuilt.push_str(&line[..start]);
                rebuilt.push_str(&escape_text_semicolons(&line[start..end]));
                rebuilt.push_str(&line[end..]);
                if part.ends_with('\n') {
                    rebuilt.push('\n');
                }
                rebuilt
            } else {
                part.to_string()
            }
        })
        .collect()
}

fn find_unsafe_html_tag(source: &str) -> Option<String> {
    let bytes = source.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        if i > 0 && bytes[i - 1] == b'<' {
            i += 1;
            continue;
        }
        let mut j = i + 1;
        if j < bytes.len() && bytes[j] == b'/' {
            j += 1;
        }
        if j < bytes.len() && bytes[j].is_ascii_alphabetic() {
            let mut k = j + 1;
            while k < bytes.len() && bytes[k] != b'>' && bytes[k] != b'\n' && bytes[k] != b'\r' {
                k += 1;
            }
            if k < bytes.len() && bytes[k] == b'>' {
                return Some(source[i..=k].to_string());
            }
        }
        i += 1;
    }
    None
}

fn short_snippet(raw: &str) -> String {
    let compact = raw
        .replace(['\r', '\n'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = compact.chars();
    let head: String = chars.by_ref().take(40).collect();
    if chars.next().is_some() {
        format!("{head}...")
    } else {
        head
    }
}

pub fn validate_mermaid(source: &str) -> Result<String, MermaidError> {
    static GENERICS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(\b[A-Za-z_$][\w.$]*)<([A-Z][\w.]*|[A-Za-z_$][\w.]*[ \t]*,[ \t]*[A-Za-z_$][\w.]*|(?:string|number|boolean|void|unknown|any|never|null|undefined|object|u\d+|i\d+|f\d+|usize|isize|bool|str|char))>").expect("generics regex")
    });
    static BREAKS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)<br[ \t]*/?>").expect("breaks regex"));
    static SUPPORTED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:flowchart[ \t]+(?:TB|TD|BT|RL|LR)|sequenceDiagram|stateDiagram-v2|erDiagram|classDiagram|mindmap|timeline)[ \t]*\r?\n").expect("supported regex")
    });
    static DIRECTIVE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"%%\s*\{").expect("regex"));
    static COMMANDS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?im)(?:^|\n)[ \t]*(?:click|links?|style|classDef|linkStyle)[ \t]")
            .expect("commands regex")
    });
    static ICON_DIRECTIVE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)::icon\s*\(").expect("icon directive regex"));
    static EMBEDDED_ATTR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)@\{[^}]*\b(?:img|icon)\s*:").expect("embedded attr regex")
    });
    static EMBEDDED_URL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\burl\s*\(").expect("embedded url regex"));
    static ACC_TITLE_LINE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?im)^[ \t]*accTitle:[^\n]*\n?").expect("accTitle regex"));

    let escaped = escape_sequence_semicolons(source.trim());
    let prepared = GENERICS.replace_all(&escaped, "$1#60;$2#62;").to_string();
    if !SUPPORTED.is_match(&prepared) {
        let first_line = prepared.lines().next().unwrap_or("");
        return Err(MermaidError::new(
            "unsupported_header",
            format!(
                "不支持的 Mermaid 图表头「{}」，仅支持 flowchart TB/TD/BT/RL/LR、sequenceDiagram、stateDiagram-v2、erDiagram、classDiagram、mindmap 或 timeline",
                short_snippet(first_line)
            ),
        ));
    }
    let utf16_len = prepared.encode_utf16().count();
    if utf16_len > MERMAID_MAX_SIZE {
        return Err(MermaidError::new(
            "too_long",
            format!("Mermaid 源码长度 {utf16_len} 超过上限 {MERMAID_MAX_SIZE}"),
        ));
    }
    if let Some(hit) = DIRECTIVE.find(&prepared) {
        return Err(MermaidError::new(
            "directive",
            format!("不允许 Mermaid 配置指令（{}）", short_snippet(hit.as_str())),
        ));
    }
    let is_outline_diagram = prepared.starts_with("mindmap") || prepared.starts_with("timeline");
    if !is_outline_diagram {
        if let Some(hit) = COMMANDS.find(&prepared) {
            return Err(MermaidError::new(
                "command",
                format!(
                    "不允许 Mermaid 交互或样式指令（{}）",
                    short_snippet(hit.as_str())
                ),
            ));
        }
    }
    let without_breaks = BREAKS.replace_all(&prepared, "").to_string();
    if let Some(hit) = ICON_DIRECTIVE.find(&without_breaks) {
        return Err(MermaidError::new(
            "icon_directive",
            format!("不允许 Mermaid icon 指令（{}）", short_snippet(hit.as_str())),
        ));
    }
    if let Some(hit) = EMBEDDED_ATTR.find(&without_breaks) {
        return Err(MermaidError::new(
            "embedded_attr",
            format!(
                "不允许 Mermaid 节点内嵌 img/icon 属性（{}）",
                short_snippet(hit.as_str())
            ),
        ));
    }
    if let Some(hit) = EMBEDDED_URL.find(&without_breaks) {
        return Err(MermaidError::new(
            "embedded_url",
            format!(
                "不允许 Mermaid 内嵌 url(...) 引用（{}）",
                short_snippet(hit.as_str())
            ),
        ));
    }
    if let Some(tag) = find_unsafe_html_tag(&without_breaks) {
        return Err(MermaidError::new(
            "unsafe_html",
            format!("不允许原始 HTML 标签（{}），换行请使用 <br/>", short_snippet(&tag)),
        ));
    }
    if prepared.starts_with("mindmap") {
        // Keep accTitle for the caption, but not as a second mind map root.
        return Ok(ACC_TITLE_LINE.replace_all(&prepared, "").into_owned());
    }
    Ok(prepared)
}

pub fn prepare_mermaid(source: &str) -> Option<String> {
    validate_mermaid(source).ok()
}
