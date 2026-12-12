use regex::Regex;

pub const MERMAID_MAX_SIZE: usize = 4000;

pub fn mermaid_title(source: &str) -> Option<String> {
    for line in source.lines() {
        let trimmed_start = line.trim_start_matches([' ', '\t']);
        if trimmed_start
            .get(..8)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("acctitle"))
        {
            let rest = trimmed_start[8..].trim_start_matches([' ', '\t']);
            if rest.strip_prefix(':').is_some() {
                let rest = rest
                    .strip_prefix(':')
                    .unwrap()
                    .trim_start_matches([' ', '\t']);
                if !rest.is_empty() && !rest.chars().next().is_some_and(char::is_whitespace) {
                    return Some(rest.trim().to_string());
                }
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
    let pattern = format!(
        r"^([ \t]*(?:\S+\s*{}\s*\S+|note\s+over\s+\S+(?:\s*,\s*\S+)?|note\s+(?:left|right)\s+of\s+\S+)\s*:\s*)([^\r\n]*)$",
        SEQUENCE_ARROW
    );
    let re = Regex::new(&format!("(?i){pattern}")).ok()?;
    let caps = re.captures(line)?;
    let prefix = caps.get(1)?;
    let text = caps.get(2)?;
    Some((prefix.end(), text.end()))
}

fn escape_text_semicolons(text: &str) -> String {
    let next_message =
        Regex::new(&format!(r"(?i)^[ \t]*\S+\s*{}\s*\S+\s*:", SEQUENCE_ARROW)).expect("regex");
    let mut out = String::with_capacity(text.len());
    for (index, ch) in text.char_indices() {
        if ch != ';' {
            out.push(ch);
            continue;
        }
        let rest = &text[index + ch.len_utf8()..];
        if rest.trim_start_matches([' ', '\t']).is_empty() || next_message.is_match(rest) {
            out.push(';');
        } else {
            out.push_str("#59;");
        }
    }
    out
}

fn escape_sequence_semicolons(source: &str) -> String {
    if !Regex::new(r"^sequenceDiagram[ \t]*\r?\n")
        .expect("regex")
        .is_match(source)
    {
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

fn contains_unsafe_html_tag(source: &str) -> bool {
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
            while k < bytes.len() && bytes[k] != b'>' {
                k += 1;
            }
            if k < bytes.len() {
                return true;
            }
        }
        i += 1;
    }
    false
}

pub fn prepare_mermaid(source: &str) -> Option<String> {
    // shortcut: escape simple Type<T> labels, extend if nested generic labels are needed.
    let escaped = escape_sequence_semicolons(source.trim());
    let generics = Regex::new(r"(\b[A-Za-z_$][\w.$]*)<([A-Z][\w.]*)>").expect("regex");
    let prepared = generics.replace_all(&escaped, "$1#60;$2#62;").to_string();
    let without_breaks = Regex::new(r"(?i)<br[ \t]*/?>")
        .expect("regex")
        .replace_all(&prepared, "")
        .to_string();
    let supported = Regex::new(r"^(?:flowchart[ \t]+(?:TB|TD|BT|RL|LR)|sequenceDiagram|stateDiagram-v2|erDiagram|classDiagram|mindmap|timeline)[ \t]*\r?\n")
        .expect("regex")
        .is_match(&prepared);
    let directive = Regex::new(r"%%\s*\{").expect("regex").is_match(&prepared);
    let commands = Regex::new(r"(?im)(?:^|\n)\s*(?:click|links?|style|classDef|linkStyle)\s")
        .expect("regex")
        .is_match(&prepared);
    let embedded = Regex::new(r"(?i)\b(?:img|icon)\s*:|url\s*\(")
        .expect("regex")
        .is_match(&without_breaks);
    let unsafe_html = contains_unsafe_html_tag(&without_breaks);
    if supported
        && !directive
        && !commands
        && !embedded
        && !unsafe_html
        && prepared.encode_utf16().count() <= MERMAID_MAX_SIZE
    {
        if prepared.starts_with("mindmap") {
            if Regex::new(r"(?i)::icon\s*\(").unwrap().is_match(&prepared) {
                return None;
            }
            // Keep accTitle for the caption, but not as a second mind map root.
            let title = Regex::new(r"(?im)^[ \t]*accTitle:[^\n]*\n?").unwrap();
            return Some(title.replace_all(&prepared, "").into_owned());
        }
        Some(prepared)
    } else {
        None
    }
}
