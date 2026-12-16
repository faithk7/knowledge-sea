use markdown::mdast::Node;
use markdown::{to_mdast, ParseOptions};
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ContentBlock {
    pub id: String,
    pub kind: BlockKind,
    pub text: String,
    pub section: Option<String>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum BlockKind {
    Paragraph,
    Heading,
    Code,
    Quote,
    ListItem,
}

pub fn normalize_block_text(text: &str) -> String {
    let normalized: String = text.nfkc().collect();
    let mut out = String::with_capacity(normalized.len());
    let mut in_space = false;
    for ch in normalized.chars() {
        if ch.is_whitespace() {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(ch);
            in_space = false;
        }
    }
    out.trim().to_string()
}

pub fn make_block_id(text: &str, occurrence: usize) -> String {
    let digest = Sha256::digest(normalize_block_text(text).as_bytes());
    let hash = digest
        .iter()
        .take(6)
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    format!("b-{hash}-{occurrence}")
}

pub(super) fn prose_parts(text: &str) -> Vec<(&str, Option<&str>)> {
    static MARKS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"==([^=\r\n]{1,80})==|::(principle|warning|success)\[([^\[\]\r\n]{1,80})\]")
            .unwrap()
    });
    let mut parts = Vec::new();
    let mut start = 0;
    for caps in MARKS.captures_iter(text) {
        let full = caps.get(0).unwrap();
        let value = caps.get(1).or_else(|| caps.get(3)).unwrap().as_str();
        if value.trim() != value {
            continue;
        }
        if start < full.start() {
            parts.push((&text[start..full.start()], None));
        }
        parts.push((value, Some(caps.get(2).map_or("key", |m| m.as_str()))));
        start = full.end();
    }
    if start < text.len() {
        parts.push((&text[start..], None));
    }
    parts
}

pub(crate) fn text_of(node: &Node) -> String {
    match node {
        Node::Heading(_) | Node::Link(_) | Node::LinkReference(_) => node.to_string(),
        Node::Text(t) if t.value.contains("==") || t.value.contains("::") => prose_parts(&t.value)
            .into_iter()
            .map(|(text, _)| text)
            .collect(),
        _ => match node.children() {
            Some(children) => children.iter().map(text_of).collect(),
            None => node.to_string(),
        },
    }
}

fn block_kind(node: &Node) -> Option<BlockKind> {
    match node {
        Node::Paragraph(_) => Some(BlockKind::Paragraph),
        Node::Heading(heading) if (2..=4).contains(&heading.depth) => Some(BlockKind::Heading),
        Node::Code(_) => Some(BlockKind::Code),
        Node::Blockquote(_) => Some(BlockKind::Quote),
        Node::ListItem(_) => Some(BlockKind::ListItem),
        _ => None,
    }
}

/// Extract anchorable outermost blocks using the same hash, occurrence ordering,
/// and section propagation as the TypeScript mdast implementation.
pub fn extract_blocks(markdown_text: &str) -> Vec<ContentBlock> {
    let Ok(tree) = to_mdast(markdown_text, &ParseOptions::gfm()) else {
        return Vec::new();
    };
    let mut blocks = Vec::new();
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut section: Option<String> = None;

    fn walk(
        node: &Node,
        inside_annotated: bool,
        counts: &mut HashMap<String, usize>,
        section: &mut Option<String>,
        blocks: &mut Vec<ContentBlock>,
    ) {
        let kind = block_kind(node);
        let text = normalize_block_text(&text_of(node));
        let mut child_inside = inside_annotated;

        if matches!(node, Node::Heading(h) if h.depth == 2 || h.depth == 3) && !text.is_empty() {
            *section = Some(text.clone());
        }

        if !inside_annotated && !text.is_empty() {
            if let Some(kind) = kind {
                let occurrence = counts.get(&text).copied().unwrap_or(0);
                counts.insert(text.clone(), occurrence + 1);
                blocks.push(ContentBlock {
                    id: make_block_id(&text, occurrence),
                    kind,
                    text,
                    section: section.clone(),
                });
                child_inside = true;
            }
        }

        if let Some(children) = node.children() {
            for child in children {
                walk(child, child_inside, counts, section, blocks);
            }
        }
    }

    walk(&tree, false, &mut counts, &mut section, &mut blocks);
    blocks
}
