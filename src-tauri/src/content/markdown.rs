use crate::content::blocks::{make_block_id, normalize_block_text, prose_parts};
use crate::content::mermaid::{mermaid_title, prepare_mermaid};
use crate::domain::ArticleHeading;
use markdown::mdast::{Node, Root};
use markdown::{to_html_with_options, to_mdast, Options, ParseOptions};
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Asset {
    pub src: String,
    pub name: String,
}

#[derive(Debug)]
pub struct RenderContext {
    pub article_dir: PathBuf,
    pub line_offset: usize,
    pub article_slugs: HashSet<String>,
    pub errors: Vec<String>,
    pub assets: Vec<Asset>,
    pub headings: Option<Vec<ArticleHeading>>,
    pub mechanism_diagrams: Option<MechanismDiagrams>,
}

#[derive(Clone, Copy, Debug)]
pub struct MechanismDiagrams {
    pub require_section: bool,
}

impl RenderContext {
    pub fn new(article_dir: impl Into<PathBuf>) -> Self {
        Self {
            article_dir: article_dir.into(),
            line_offset: 0,
            article_slugs: HashSet::new(),
            errors: Vec::new(),
            assets: Vec::new(),
            headings: None,
            mechanism_diagrams: None,
        }
    }
}

fn node_position_line(node: &Node) -> usize {
    node.position().map(|p| p.start.line).unwrap_or(1)
}

fn at(ctx: &RenderContext, node: &Node) -> String {
    format!("第 {} 行", node_position_line(node) + ctx.line_offset)
}

fn decode_percent(input: &str) -> Result<String, ()> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(());
            }
            let hex = |b: u8| -> Result<u8, ()> {
                match b {
                    b'0'..=b'9' => Ok(b - b'0'),
                    b'a'..=b'f' => Ok(b - b'a' + 10),
                    b'A'..=b'F' => Ok(b - b'A' + 10),
                    _ => Err(()),
                }
            };
            out.push(hex(bytes[i + 1])? * 16 + hex(bytes[i + 2])?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

const IMAGE_TYPES: &[&str] = &[".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"];
const SAFE_SCHEMES: &[&str] = &["http", "https", "mailto"];

fn resolve_asset(raw_url: &str, ctx: &mut RenderContext) -> Result<Asset, String> {
    let without_query = raw_url.split(['?', '#']).next().unwrap_or("");
    let rel = decode_percent(without_query).map_err(|_| "资源路径编码无效".to_string())?;
    if rel.contains('\\') || rel.contains('\0') {
        return Err("资源路径含非法字符".to_string());
    }
    let assets_root = fs::canonicalize(ctx.article_dir.join("assets"))
        .map_err(|_| "文章目录下没有 assets/ 目录".to_string())?;
    let real =
        fs::canonicalize(ctx.article_dir.join(&rel)).map_err(|_| "资源文件不存在".to_string())?;
    if !real.starts_with(&assets_root) {
        return Err("资源必须位于本文章的 assets/ 目录内".to_string());
    }
    let meta = fs::metadata(&real).map_err(|_| "资源文件不存在".to_string())?;
    if !meta.is_file() {
        return Err("资源不是普通文件".to_string());
    }
    let ext = real
        .extension()
        .and_then(|x| x.to_str())
        .map(|x| format!(".{}", x.to_ascii_lowercase()))
        .unwrap_or_default();
    if !IMAGE_TYPES.contains(&ext.as_str()) {
        return Err(format!(
            "不支持的资源类型 {}，仅支持图片",
            if ext.is_empty() {
                "(无扩展名)"
            } else {
                &ext
            }
        ));
    }
    let data = fs::read(&real).map_err(|_| "资源文件不存在".to_string())?;
    if ext == ".svg" {
        let text = String::from_utf8_lossy(&data);
        let unsafe_svg = Regex::new(
            r"(?i)<script|<foreignObject|\son[a-z]+\s*=|javascript:|<iframe|<embed|<object",
        )
        .expect("regex");
        if unsafe_svg.is_match(&text) {
            return Err("SVG 含脚本或外部嵌入，不允许发布".to_string());
        }
    }
    let digest = Sha256::digest(&data);
    let hash = digest
        .iter()
        .take(16)
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    Ok(Asset {
        src: real.to_string_lossy().to_string(),
        name: format!("{hash}{ext}"),
    })
}

enum UrlCheck {
    Ok,
    Asset,
    Error(String),
}

fn check_url(url: &str, is_image: bool, ctx: &RenderContext) -> UrlCheck {
    let compact: String = url
        .chars()
        .filter(|c| *c as u32 > 0x20 && (*c as u32) != 0x7f)
        .collect();
    if compact.starts_with('#') {
        return UrlCheck::Ok;
    }
    let scheme_re = Regex::new(r"^([a-zA-Z][a-zA-Z0-9+.-]*):").expect("regex");
    if let Some(caps) = scheme_re.captures(&compact) {
        let scheme = caps[1].to_ascii_lowercase();
        if !SAFE_SCHEMES.contains(&scheme.as_str()) {
            return UrlCheck::Error(format!("不允许的链接协议 {scheme}:"));
        }
        if is_image && scheme == "mailto" {
            return UrlCheck::Error("图片不能使用 mailto:".to_string());
        }
        return UrlCheck::Ok;
    }
    if compact.starts_with("//") {
        return UrlCheck::Error("不允许协议相对链接".to_string());
    }
    if compact.starts_with('/') {
        let article_re = Regex::new(r"^/articles/([^/?#]+)/?(?:[?#].*)?$").expect("regex");
        let slug = article_re
            .captures(&compact)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str());
        if is_image || slug.is_none() {
            return UrlCheck::Error("站内链接只支持 /articles/<slug>/".to_string());
        }
        let slug = slug.expect("checked");
        return if ctx.article_slugs.contains(slug) {
            UrlCheck::Ok
        } else {
            UrlCheck::Error(format!("链接的文章 {slug} 不存在或未发布"))
        };
    }
    UrlCheck::Asset
}

fn visit_nodes<'a>(node: &'a Node, out: &mut Vec<&'a Node>) {
    out.push(node);
    if let Some(children) = node.children() {
        for child in children {
            visit_nodes(child, out);
        }
    }
}

pub(crate) fn is_mechanism_diagram(code: &markdown::mdast::Code) -> bool {
    if code.lang.as_deref() == Some("mermaid") {
        return mermaid_title(&code.value).is_some()
            && prepare_mermaid(&code.value).is_some()
            && code.value.trim().lines().skip(1).any(|line| {
                let content = line.trim();
                !content.is_empty()
                    && !Regex::new(r"(?i)^(?:accTitle:|accDescr:|%%)")
                        .expect("regex")
                        .is_match(content)
            });
    }
    let lang = code.lang.as_deref();
    if lang != Some("text") && lang != Some("plaintext") {
        return false;
    }
    let arrow = Regex::new(r"(?:[←→↔↑↓⇒├└]|--?>|<--?|<->)").expect("regex");
    let words = Regex::new(r"[\p{L}\p{N}]+").expect("regex");
    arrow.is_match(&code.value) && words.find_iter(&code.value).count() >= 2
}

fn check_mechanism_diagrams(root: &Root, ctx: &mut RenderContext) {
    let Some(config) = ctx.mechanism_diagrams else {
        return;
    };
    struct Section {
        depth: u8,
        title: String,
        line: usize,
        has_diagram: bool,
    }
    let mut sections: Vec<Section> = Vec::new();
    let mut found = false;
    let mut errors = Vec::new();
    let mechanism =
        Regex::new(r"(?i)^(?:机制(?:\s*[一二三四五六七八九十\d]+)?|mechanism(?:\s+\d+)?)\s*:\s*\S")
            .expect("regex");
    let close_sections = |depth: u8, sections: &mut Vec<Section>, errors: &mut Vec<String>| {
        while sections.last().is_some_and(|s| s.depth >= depth) {
            let section = sections.pop().expect("last checked");
            if !section.has_diagram {
                errors.push(format!(
                    "第 {} 行：「{}」需要一张带 accTitle 的 Mermaid 图或带箭头或树线的 text 文本图",
                    section.line, section.title
                ));
            }
        }
    };
    for node in &root.children {
        if let Node::Heading(heading) = node {
            close_sections(heading.depth, &mut sections, &mut errors);
            let title = normalize_block_text(&node.to_string());
            if heading.depth >= 2 && mechanism.is_match(&title) {
                found = true;
                sections.push(Section {
                    depth: heading.depth,
                    title,
                    line: node_position_line(node) + ctx.line_offset,
                    has_diagram: false,
                });
            }
        } else if let Some(section) = sections.last_mut() {
            if !section.has_diagram {
                let mut nodes = Vec::new();
                visit_nodes(node, &mut nodes);
                section.has_diagram = nodes
                    .into_iter()
                    .any(|n| matches!(n, Node::Code(code) if is_mechanism_diagram(code)));
            }
        }
    }
    close_sections(1, &mut sections, &mut errors);
    if config.require_section && !found {
        errors.push("关联仓库的生成文章至少需要一个「机制：名称」章节，并在该章节配图".to_string());
    }
    ctx.errors.extend(errors);
}

fn validate_transform(root: &Root, ctx: &mut RenderContext) -> HashMap<String, String> {
    let mut url_rewrites = HashMap::new();
    let mut nodes = Vec::new();
    for child in &root.children {
        visit_nodes(child, &mut nodes);
    }
    for node in nodes {
        match node {
            Node::Html(_) => {
                ctx.errors.push(format!(
                    "{}：不允许原始 HTML（含 HTML 注释），请改用 Markdown 语法",
                    at(ctx, node)
                ));
            }
            Node::Code(code) if code.lang.as_deref() == Some("mermaid") => {
                if prepare_mermaid(&code.value).is_none() {
                    ctx.errors.push(format!(
                        "{}：Mermaid 只允许简短的 flowchart、sequenceDiagram、stateDiagram-v2、erDiagram、classDiagram、mindmap 或 timeline，以及纯文本标签",
                        at(ctx, node)
                    ));
                }
            }
            Node::Link(link) => match check_url(&link.url, false, ctx) {
                UrlCheck::Ok => {}
                UrlCheck::Asset => match resolve_asset(&link.url, ctx) {
                    Ok(asset) => {
                        url_rewrites.insert(link.url.clone(), format!("/media/{}", asset.name));
                        ctx.assets.push(asset);
                    }
                    Err(error) => {
                        ctx.errors
                            .push(format!("{}：{}（{}）", at(ctx, node), error, link.url))
                    }
                },
                UrlCheck::Error(error) => {
                    ctx.errors
                        .push(format!("{}：{}（{}）", at(ctx, node), error, link.url))
                }
            },
            Node::Image(image) => match check_url(&image.url, true, ctx) {
                UrlCheck::Ok => {}
                UrlCheck::Asset => match resolve_asset(&image.url, ctx) {
                    Ok(asset) => {
                        url_rewrites.insert(image.url.clone(), format!("/media/{}", asset.name));
                        ctx.assets.push(asset);
                    }
                    Err(error) => {
                        ctx.errors
                            .push(format!("{}：{}（{}）", at(ctx, node), error, image.url))
                    }
                },
                UrlCheck::Error(error) => {
                    ctx.errors
                        .push(format!("{}：{}（{}）", at(ctx, node), error, image.url))
                }
            },
            Node::Definition(definition) => match check_url(&definition.url, false, ctx) {
                UrlCheck::Ok => {}
                UrlCheck::Asset => match resolve_asset(&definition.url, ctx) {
                    Ok(asset) => {
                        url_rewrites
                            .insert(definition.url.clone(), format!("/media/{}", asset.name));
                        ctx.assets.push(asset);
                    }
                    Err(error) => ctx.errors.push(format!(
                        "{}：{}（{}）",
                        at(ctx, node),
                        error,
                        definition.url
                    )),
                },
                UrlCheck::Error(error) => ctx.errors.push(format!(
                    "{}：{}（{}）",
                    at(ctx, node),
                    error,
                    definition.url
                )),
            },
            _ => {}
        }
    }
    check_mechanism_diagrams(root, ctx);
    url_rewrites
}

type HtmlAttrs = Vec<(String, String)>;
type HtmlFrame = (String, HtmlAttrs, Vec<HtmlNode>);

#[derive(Clone, Debug)]
enum HtmlNode {
    Element {
        tag: String,
        attrs: HtmlAttrs,
        children: Vec<HtmlNode>,
    },
    Text(String),
}

fn decode_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find('&') {
        out.push_str(&rest[..pos]);
        let tail = &rest[pos..];
        let Some(end) = tail.find(';') else {
            out.push('&');
            rest = &rest[pos + 1..];
            continue;
        };
        let entity = &tail[1..end];
        let decoded = match entity {
            "amp" => Some("&".to_string()),
            "lt" => Some("<".to_string()),
            "gt" => Some(">".to_string()),
            "quot" => Some("\"".to_string()),
            "apos" | "#x27" | "#X27" | "#39" => Some("'".to_string()),
            "nbsp" => Some("\u{a0}".to_string()),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                u32::from_str_radix(&entity[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
                    .map(|c| c.to_string())
            }
            _ if entity.starts_with('#') => entity[1..]
                .parse::<u32>()
                .ok()
                .and_then(char::from_u32)
                .map(|c| c.to_string()),
            _ => None,
        };
        if let Some(value) = decoded {
            out.push_str(&value);
            rest = &tail[end + 1..];
        } else {
            out.push('&');
            rest = &rest[pos + 1..];
        }
    }
    out.push_str(rest);
    out
}

fn escape_text(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn escape_attr(input: &str) -> String {
    escape_text(input).replace('"', "&quot;")
}

fn parse_html(input: &str) -> Vec<HtmlNode> {
    let mut root = Vec::new();
    let mut stack: Vec<HtmlFrame> = Vec::new();
    let mut pos = 0;
    let bytes = input.as_bytes();
    fn push_node(stack: &mut [HtmlFrame], root: &mut Vec<HtmlNode>, node: HtmlNode) {
        if let Some((_, _, children)) = stack.last_mut() {
            children.push(node);
        } else {
            root.push(node);
        }
    }
    while pos < input.len() {
        let Some(rel) = input[pos..].find('<') else {
            push_node(
                &mut stack,
                &mut root,
                HtmlNode::Text(decode_entities(&input[pos..])),
            );
            break;
        };
        let lt = pos + rel;
        if lt > pos {
            push_node(
                &mut stack,
                &mut root,
                HtmlNode::Text(decode_entities(&input[pos..lt])),
            );
        }
        if input[lt..].starts_with("<!--") {
            let end = input[lt + 4..]
                .find("-->")
                .map(|x| lt + 4 + x + 3)
                .unwrap_or(input.len());
            pos = end;
            continue;
        }
        if lt + 1 >= input.len() {
            push_node(&mut stack, &mut root, HtmlNode::Text("<".to_string()));
            pos = input.len();
            continue;
        }
        let closing = bytes[lt + 1] == b'/';
        let mut i = lt + 1 + usize::from(closing);
        while i < input.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let start = i;
        while i < input.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-') {
            i += 1;
        }
        if i == start {
            push_node(&mut stack, &mut root, HtmlNode::Text("<".to_string()));
            pos = lt + 1;
            continue;
        }
        let tag = input[start..i].to_ascii_lowercase();
        let mut attrs = Vec::new();
        let mut self_closing = false;
        loop {
            while i < input.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i >= input.len() {
                break;
            }
            if bytes[i] == b'>' {
                i += 1;
                break;
            }
            if bytes[i] == b'/' {
                if i + 1 < input.len() && bytes[i + 1] == b'>' {
                    self_closing = true;
                    i += 2;
                    break;
                }
                i += 1;
                continue;
            }
            let name_start = i;
            while i < input.len()
                && !bytes[i].is_ascii_whitespace()
                && bytes[i] != b'='
                && bytes[i] != b'>'
                && bytes[i] != b'/'
            {
                i += 1;
            }
            let name = input[name_start..i].to_ascii_lowercase();
            while i < input.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            let mut value = String::new();
            if i < input.len() && bytes[i] == b'=' {
                i += 1;
                while i < input.len() && bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                if i < input.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                    let quote = bytes[i];
                    i += 1;
                    let value_start = i;
                    while i < input.len() && bytes[i] != quote {
                        i += 1;
                    }
                    value = decode_entities(&input[value_start..i]);
                    if i < input.len() {
                        i += 1;
                    }
                } else {
                    let value_start = i;
                    while i < input.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                        i += 1;
                    }
                    value = decode_entities(&input[value_start..i]);
                }
            }
            if !name.is_empty() {
                attrs.push((name, value));
            }
        }
        if closing {
            let mut found = None;
            for idx in (0..stack.len()).rev() {
                if stack[idx].0 == tag {
                    found = Some(idx);
                    break;
                }
            }
            if let Some(idx) = found {
                while stack.len() > idx {
                    let (name, attrs, children) = stack.pop().expect("len checked");
                    push_node(
                        &mut stack,
                        &mut root,
                        HtmlNode::Element {
                            tag: name,
                            attrs,
                            children,
                        },
                    );
                }
            }
        } else {
            let void = matches!(
                tag.as_str(),
                "area"
                    | "base"
                    | "br"
                    | "col"
                    | "embed"
                    | "hr"
                    | "img"
                    | "input"
                    | "link"
                    | "meta"
                    | "param"
                    | "source"
                    | "track"
                    | "wbr"
            );
            if self_closing || void {
                push_node(
                    &mut stack,
                    &mut root,
                    HtmlNode::Element {
                        tag,
                        attrs,
                        children: Vec::new(),
                    },
                );
            } else {
                stack.push((tag, attrs, Vec::new()));
            }
        }
        pos = i;
    }
    while let Some((tag, attrs, children)) = stack.pop() {
        push_node(
            &mut stack,
            &mut root,
            HtmlNode::Element {
                tag,
                attrs,
                children,
            },
        );
    }
    root
}

fn serialize_nodes(nodes: &[HtmlNode]) -> String {
    let mut out = String::new();
    fn write_node(node: &HtmlNode, out: &mut String) {
        match node {
            HtmlNode::Text(text) => out.push_str(&escape_text(text)),
            HtmlNode::Element {
                tag,
                attrs,
                children,
            } => {
                out.push('<');
                out.push_str(tag);
                for (name, value) in attrs {
                    out.push(' ');
                    out.push_str(name);
                    out.push_str("=\"");
                    out.push_str(&escape_attr(value));
                    out.push('"');
                }
                out.push('>');
                if matches!(
                    tag.as_str(),
                    "area"
                        | "base"
                        | "br"
                        | "col"
                        | "embed"
                        | "hr"
                        | "img"
                        | "input"
                        | "link"
                        | "meta"
                        | "param"
                        | "source"
                        | "track"
                        | "wbr"
                ) {
                    return;
                }
                for child in children {
                    write_node(child, out);
                }
                out.push_str("</");
                out.push_str(tag);
                out.push('>');
            }
        }
    }
    for node in nodes {
        write_node(node, &mut out);
    }
    out
}

fn reading_emphasis(nodes: &mut Vec<HtmlNode>) {
    let mut result = Vec::with_capacity(nodes.len());
    for mut node in std::mem::take(nodes) {
        match &mut node {
            HtmlNode::Element { tag, children, .. } => {
                if !matches!(
                    tag.as_str(),
                    "pre" | "code" | "a" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
                ) {
                    reading_emphasis(children);
                }
                result.push(node);
            }
            HtmlNode::Text(text) if !text.contains("==") && !text.contains("::") => {
                result.push(node)
            }
            HtmlNode::Text(text) => {
                for (value, role) in prose_parts(text) {
                    let child = HtmlNode::Text(value.to_string());
                    result.push(match role {
                        Some(role) => HtmlNode::Element {
                            tag: "span".into(),
                            attrs: vec![("data-emphasis".into(), role.into())],
                            children: vec![child],
                        },
                        None => child,
                    });
                }
            }
        }
    }
    *nodes = result;
}

fn html_text(node: &HtmlNode) -> String {
    match node {
        HtmlNode::Text(text) => text.clone(),
        HtmlNode::Element { children, .. } => children.iter().map(html_text).collect(),
    }
}

fn set_attr(node: &mut HtmlNode, name: &str, value: String) {
    if let HtmlNode::Element { attrs, .. } = node {
        if let Some((_, existing)) = attrs.iter_mut().find(|(n, _)| n == name) {
            *existing = value;
        } else {
            attrs.push((name.to_string(), value));
        }
    }
}

fn inject_block_ids(nodes: &mut [HtmlNode]) {
    fn walk(node: &mut HtmlNode, inside: bool, counts: &mut HashMap<String, usize>) {
        if !matches!(node, HtmlNode::Element { .. }) {
            return;
        }
        let text = normalize_block_text(&html_text(node));
        let HtmlNode::Element {
            tag,
            attrs,
            children,
        } = node
        else {
            return;
        };
        let anchor = matches!(
            tag.as_str(),
            "p" | "h2" | "h3" | "h4" | "pre" | "blockquote" | "li"
        );
        let mut child_inside = inside;
        if !inside && anchor {
            if !text.is_empty() {
                let occurrence = counts.get(&text).copied().unwrap_or(0);
                counts.insert(text.clone(), occurrence + 1);
                let id = make_block_id(&text, occurrence);
                if let Some((_, existing)) = attrs.iter_mut().find(|(n, _)| n == "data-block-id") {
                    *existing = id;
                } else {
                    attrs.push(("data-block-id".to_string(), id));
                }
            }
            child_inside = true;
        }
        for child in children {
            walk(child, child_inside, counts);
        }
    }
    let mut counts = HashMap::new();
    for node in nodes {
        walk(node, false, &mut counts);
    }
}

fn rewrite_urls(nodes: &mut [HtmlNode], rewrites: &HashMap<String, String>) {
    for node in nodes {
        if let HtmlNode::Element {
            attrs, children, ..
        } = node
        {
            for (name, value) in attrs.iter_mut() {
                if name == "href" || name == "src" {
                    let decoded = decode_percent(value).unwrap_or_else(|_| value.clone());
                    if let Some(rewrite) = rewrites.get(&decoded) {
                        *value = rewrite.clone();
                    }
                }
            }
            rewrite_urls(children, rewrites);
        }
    }
}

fn remove_first_h1(nodes: &mut Vec<HtmlNode>) {
    let first = nodes.iter().position(|n| match n {
        HtmlNode::Element { .. } => true,
        HtmlNode::Text(t) => !t.trim().is_empty(),
    });
    if let Some(index) = first {
        if matches!(nodes.get(index), Some(HtmlNode::Element { tag, .. }) if tag == "h1") {
            nodes.remove(index);
        }
    }
}

fn heading_id(text: &str, used: &HashSet<String>) -> String {
    let lower = text.to_lowercase();
    let re = Regex::new(r"[^\p{L}\p{N}\p{M}]+").expect("regex");
    let stem = re.replace_all(&lower, "-").trim_matches('-').to_string();
    let base = format!(
        "section-{}",
        if stem.is_empty() { "heading" } else { &stem }
    );
    let mut id = base.clone();
    let mut suffix = 2;
    while used.contains(&id) {
        id = format!("{base}-{suffix}");
        suffix += 1;
    }
    id
}

fn inject_heading_ids(nodes: &mut [HtmlNode]) -> Vec<ArticleHeading> {
    let mut used = HashSet::new();
    let mut headings = Vec::new();
    for node in nodes.iter_mut() {
        let (is_heading, depth, text) = match node {
            HtmlNode::Element { tag, .. }
                if matches!(tag.as_str(), "h2" | "h3" | "h4" | "h5" | "h6") =>
            {
                (
                    true,
                    tag[1..].parse::<u8>().unwrap_or(2),
                    normalize_block_text(&html_text(node)),
                )
            }
            _ => (false, 0, String::new()),
        };
        if !is_heading || text.is_empty() {
            continue;
        }
        let id = heading_id(&text, &used);
        used.insert(id.clone());
        set_attr(node, "id", id.clone());
        headings.push(ArticleHeading { id, text, depth });
    }
    headings
}

fn sanitize_html(html: &str) -> String {
    let mut builder = ammonia::Builder::default();
    builder
        .add_generic_attributes(["id", "data-block-id"].iter())
        .add_tag_attributes("span", ["data-emphasis"].iter())
        .add_tag_attributes("code", ["class"].iter())
        .add_tag_attributes("li", ["class"].iter())
        .add_tag_attributes("ul", ["class"].iter())
        .add_tag_attributes("ol", ["class", "start"].iter())
        .add_tag_attributes("input", ["type", "disabled", "checked"].iter())
        .add_tag_attributes("section", ["class", "data-footnotes"].iter())
        .add_tag_attributes(
            "a",
            [
                "class",
                "data-footnote-backref",
                "data-footnote-ref",
                "aria-describedby",
                "aria-label",
                "aria-labelledby",
            ]
            .iter(),
        )
        .add_tag_attributes("img", ["src", "alt", "title", "width", "height"].iter());
    builder.clean(html).to_string()
}

/// Render article Markdown with the same validation, asset hashing, heading
/// identifiers, block anchors, and sanitization policy as the TypeScript pipeline.
pub fn render_markdown(body: &str, ctx: &mut RenderContext) -> String {
    let Ok(tree) = to_mdast(body, &ParseOptions::gfm()) else {
        ctx.errors.push("Markdown 解析失败".to_string());
        return String::new();
    };
    let Node::Root(root) = &tree else {
        ctx.errors.push("Markdown 解析失败".to_string());
        return String::new();
    };
    let first_is_h1 = matches!(root.children.first(), Some(Node::Heading(h)) if h.depth == 1);
    let rewrites = validate_transform(root, ctx);
    let raw_html = to_html_with_options(body, &Options::gfm()).unwrap_or_default();
    let mut nodes = parse_html(&raw_html);
    if first_is_h1 {
        remove_first_h1(&mut nodes);
    }
    rewrite_urls(&mut nodes, &rewrites);
    reading_emphasis(&mut nodes);
    inject_block_ids(&mut nodes);
    let headings = inject_heading_ids(&mut nodes);
    if let Some(target) = ctx.headings.as_mut() {
        *target = headings;
    }
    let transformed = serialize_nodes(&nodes);
    sanitize_html(&transformed)
}

/// Convert rendered HTML to the whitespace-collapsed plain text used for search.
pub fn html_to_text(html: &str) -> String {
    let nodes = parse_html(html);
    let text = nodes.iter().map(html_text).collect::<Vec<_>>().join(" ");
    normalize_block_text(&text)
}
