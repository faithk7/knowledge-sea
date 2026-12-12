use regex::Regex;
use std::sync::OnceLock;

const FRONTMATTER_KEYS: &[&str] = &[
    "slug",
    "title",
    "summary",
    "topics",
    "tags",
    "language",
    "status",
    "access",
    "published_at",
    "updated_at",
    "recommended",
    "related",
    "source",
];

fn fence_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?is)^```(?:markdown|md|yaml|yml)?[ \t]*\r?\n(.*?)\r?\n```[ \t]*$")
            .expect("fence regex")
    })
}

fn yaml_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^([A-Za-z_][A-Za-z0-9_-]*):(?:\s|$)").expect("yaml key regex"))
}

fn markdown_heading_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^#{1,6}\s").expect("markdown heading regex"))
}

pub fn strip_markdown_fence(text: &str) -> String {
    let mut current = text
        .trim()
        .trim_start_matches('\u{feff}')
        .trim()
        .to_string();
    for _ in 0..3 {
        let Some(caps) = fence_re().captures(&current) else {
            break;
        };
        let inner = caps
            .get(1)
            .map(|m| m.as_str().trim().to_string())
            .unwrap_or_default();
        if inner.is_empty() || inner == current {
            break;
        }
        current = inner;
    }
    current
}

fn is_delimiter(line: &str) -> bool {
    line.strip_prefix("---")
        .is_some_and(|rest| rest.chars().all(|ch| ch == ' ' || ch == '\t'))
}

fn yaml_key(line: &str) -> Option<String> {
    yaml_key_re()
        .captures(line)
        .and_then(|caps| caps.get(1).map(|m| m.as_str().to_string()))
}

fn yaml_shaped(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return true;
    }
    if line.chars().next().is_some_and(|ch| ch.is_whitespace()) {
        return true;
    }
    if trimmed.starts_with("- ") {
        return true;
    }
    yaml_key(line).is_some()
}

fn opening_looks_like_frontmatter(lines: &[&str], index: usize) -> bool {
    if !is_delimiter(lines.get(index).copied().unwrap_or("")) {
        return false;
    }
    let end = lines.len().min(index + 16);
    for line in lines.iter().take(end).skip(index + 1) {
        if is_delimiter(line) {
            return false;
        }
        if let Some(key) = yaml_key(line) {
            if FRONTMATTER_KEYS.contains(&key.as_str()) {
                return true;
            }
        }
        if !yaml_shaped(line) {
            return false;
        }
    }
    false
}

fn consume_block(lines: &[&str], opening: usize) -> (String, String) {
    let mut closing = None;
    let mut markdown_start = None;
    let scan_end = lines.len().min(opening + 201);
    for i in opening + 1..scan_end {
        let line = lines[i];
        if is_delimiter(line) {
            closing = Some(i);
            break;
        }
        // A heading followed by prose starts Markdown. A lone YAML comment can precede the fence.
        if markdown_start.is_none() && markdown_heading_re().is_match(line) {
            markdown_start = Some(i);
        }
        if markdown_start.is_some() && !yaml_shaped(line) {
            break;
        }
    }

    if let Some(closing) = closing {
        return (
            lines[opening + 1..closing].join("\n"),
            lines[closing + 1..].join("\n"),
        );
    }

    let mut body_start = lines.len();
    let shaped_end = markdown_start.unwrap_or(lines.len());
    for i in opening + 1..shaped_end {
        if !yaml_shaped(lines[i]) {
            body_start = i;
            break;
        }
    }
    if let Some(markdown_start) = markdown_start {
        body_start = body_start.min(markdown_start);
    }
    (
        lines[opening + 1..body_start].join("\n"),
        lines[body_start..].join("\n"),
    )
}

// Some models put a display title immediately before the article header.
fn header_start(text: &str) -> &str {
    let Some((title, rest)) = text.split_once('\n') else {
        return text;
    };
    let rest = rest.trim_start();
    if (title.starts_with("# ") || title.starts_with("#\t"))
        && title.trim_end() != "#"
        && rest.lines().next().is_some_and(is_delimiter)
    {
        return rest;
    }
    text
}

fn extract_block(text: &str, max_opening: usize) -> Option<(serde_yaml::Value, String)> {
    let start = header_start(text);
    let lines = start.lines().collect::<Vec<_>>();
    for opening in 0..lines.len().min(max_opening) {
        if markdown_heading_re().is_match(lines[opening]) {
            break;
        }
        if !opening_looks_like_frontmatter(&lines, opening) {
            continue;
        }
        let (yaml, body) = consume_block(&lines, opening);
        if start.len() != text.len() {
            let keys: Vec<_> = yaml.lines().filter_map(yaml_key).collect();
            if !["slug", "title", "summary"]
                .iter()
                .all(|key| keys.iter().any(|k| k == key))
            {
                return None;
            }
        }
        let value =
            serde_yaml::from_str::<serde_yaml::Value>(&yaml).unwrap_or(serde_yaml::Value::Null);
        return Some((value, body));
    }
    None
}

fn merge_missing(target: &mut serde_yaml::Value, extra: &serde_yaml::Value) {
    let Some(target_map) = target.as_mapping_mut() else {
        return;
    };
    let Some(extra_map) = extra.as_mapping() else {
        return;
    };
    for (key, value) in extra_map {
        if !target_map.contains_key(key) {
            target_map.insert(key.clone(), value.clone());
        }
    }
}

/// Extract model-supplied frontmatter, stripping malformed, unclosed, duplicated, or slightly wrapped blocks.
pub fn split_model_frontmatter(text: &str) -> (serde_yaml::Value, String) {
    let mut remaining = strip_markdown_fence(text)
        .trim_start_matches('\u{feff}')
        .trim_start()
        .to_string();
    let mut merged = serde_yaml::Value::Null;
    for _ in 0..8 {
        let Some((value, body)) = extract_block(&remaining, 10) else {
            break;
        };
        if value.is_mapping() {
            if merged.is_mapping() {
                merge_missing(&mut merged, &value);
            } else {
                merged = value;
            }
        }
        remaining = body.trim_start().to_string();
    }
    (merged, remaining)
}

/// True when the start of a markdown body still contains a YAML-frontmatter-like block.
pub fn has_frontmatter_like_block_at_start(text: &str) -> bool {
    extract_block(text.trim_start_matches('\u{feff}').trim_start(), 10).is_some()
}

/// Stored articles require a clear body boundary. Keep the original Markdown bytes.
pub(crate) fn leaked_header(body: &str) -> Option<(serde_yaml::Value, &str)> {
    let start = header_start(body.trim_start());
    let (header, markdown) = extract_block(start, 1)?;
    if !header.as_mapping()?.keys().all(|key| {
        key.as_str()
            .is_some_and(|name| FRONTMATTER_KEYS.contains(&name))
    }) {
        return None;
    }
    for key in ["slug", "title", "summary"] {
        if header[key].as_str()?.trim().is_empty() {
            return None;
        }
    }
    let heading = Regex::new(r"(?m)^#{1,6}[ \t]+\S").ok()?.find(start)?;
    let clean = &start[heading.start()..];
    if !clean.lines().eq(markdown.trim_start().lines()) {
        return None;
    }
    Some((header, clean))
}
