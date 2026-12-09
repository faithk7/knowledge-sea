use crate::domain::{ArticleOrigin, ArticleSource, Language};
use chrono::{FixedOffset, NaiveDate, NaiveTime, TimeZone};
use regex::Regex;
use serde::Deserialize;
use std::collections::HashSet;
use url::Url;

pub const ID_RE: &str = r"^[a-z0-9]+(-[a-z0-9]+)*$";

#[derive(Clone, Copy, Debug, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ArticleStatus {
    Draft,
    Published,
    Archived,
}

#[derive(Clone, Copy, Debug, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ArticleAccess {
    Free,
    Paid,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct FrontMatter {
    pub slug: String,
    pub title: String,
    pub summary: String,
    pub topics: Vec<String>,
    pub tags: Vec<String>,
    pub language: Language,
    pub status: ArticleStatus,
    pub access: ArticleAccess,
    pub published_at: Option<String>,
    pub updated_at: Option<String>,
    pub recommended: bool,
    pub related: Vec<String>,
    pub source: Option<ArticleSource>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct FrontMatterWire {
    slug: String,
    title: String,
    summary: String,
    topics: Vec<String>,
    #[serde(default)]
    tags: Vec<String>,
    language: Language,
    status: ArticleStatus,
    access: ArticleAccess,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    updated_at: Option<String>,
    #[serde(default)]
    recommended: bool,
    #[serde(default)]
    related: Vec<String>,
    #[serde(default)]
    source: Option<ArticleSourceWire>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ArticleSourceWire {
    origin: ArticleOrigin,
    #[serde(default)]
    profile: Option<String>,
    #[serde(default)]
    repos: Vec<String>,
    #[serde(default)]
    references: Vec<String>,
    #[serde(default)]
    generated_at: Option<String>,
}

pub fn valid_id(value: &str) -> bool {
    Regex::new(ID_RE).expect("valid id regex").is_match(value)
}

/// Strictly parse the ISO-8601 subset accepted by the TypeScript validator and
/// return a JavaScript-style UTC ISO string with millisecond precision.
pub fn parse_iso_date(value: &str) -> Option<String> {
    let re = Regex::new(r"^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2}))?$").ok()?;
    let caps = re.captures(value)?;
    let num = |idx: usize| caps.get(idx)?.as_str().parse::<u32>().ok();
    let (year, month, day) = (num(1)?, num(2)?, num(3)?);
    let date = NaiveDate::from_ymd_opt(year as i32, month, day)?;
    let hour = caps
        .get(4)
        .and_then(|m| m.as_str().parse::<u32>().ok())
        .unwrap_or(0);
    let minute = caps
        .get(5)
        .and_then(|m| m.as_str().parse::<u32>().ok())
        .unwrap_or(0);
    let second = caps
        .get(6)
        .and_then(|m| m.as_str().parse::<u32>().ok())
        .unwrap_or(0);
    if hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let fraction = caps.get(7).map(|m| m.as_str()).unwrap_or("");
    let millis = if fraction.is_empty() {
        0
    } else {
        let mut digits = fraction
            .chars()
            .filter(|c| c.is_ascii_digit())
            .collect::<String>();
        digits.truncate(3);
        while digits.len() < 3 {
            digits.push('0');
        }
        digits.parse::<u32>().ok()?
    };
    let time = NaiveTime::from_hms_milli_opt(hour, minute, second, millis)?;
    let naive = date.and_time(time);
    let zone = caps.get(8).map(|m| m.as_str()).unwrap_or("Z");
    let offset_seconds = if zone == "Z" {
        0
    } else {
        let sign = if zone.starts_with('-') { -1 } else { 1 };
        let hours = zone.get(1..3)?.parse::<i32>().ok()?;
        let minutes = zone.get(4..6)?.parse::<i32>().ok()?;
        if hours > 23 || minutes > 59 {
            return None;
        }
        sign * (hours * 3600 + minutes * 60)
    };
    let offset = FixedOffset::east_opt(offset_seconds)?;
    let dt = offset.from_utc_datetime(&naive).with_timezone(&chrono::Utc);
    Some(dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
}

fn push_unique_id_errors(field: &str, values: &[String], max: usize, errors: &mut Vec<String>) {
    if values.len() > max {
        errors.push(format!("{field}：最多 {max} 项"));
    }
    let mut seen = HashSet::new();
    for value in values {
        if !valid_id(value) {
            errors.push(format!(
                "{field}：只能使用小写字母、数字和连字符（如 coding-agent）"
            ));
        }
        if !seen.insert(value) {
            errors.push(format!("{field}：不能包含重复项"));
        }
    }
}

fn normalize_source(wire: ArticleSourceWire, errors: &mut Vec<String>) -> ArticleSource {
    if let Some(profile) = &wire.profile {
        let len = profile.trim().chars().count();
        if len == 0 || len > 80 {
            errors.push("source.profile：长度必须在 1 到 80 个字符之间".to_string());
        }
    }
    if wire.repos.len() > 20 {
        errors.push("source.repos：最多 20 项".to_string());
    }
    if wire.references.len() > 50 {
        errors.push("source.references：最多 50 项".to_string());
    }
    for (field, values) in [
        ("source.repos", &wire.repos),
        ("source.references", &wire.references),
    ] {
        for value in values {
            if Url::parse(value.trim()).is_err() {
                errors.push(format!("{field}：必须是有效 URL"));
            }
        }
    }
    let generated_at = wire.generated_at.and_then(|value| {
        let parsed = parse_iso_date(&value);
        if parsed.is_none() {
            errors.push(
                "source.generated_at：必须是有效的 ISO 8601 日期（如 2026-09-15）".to_string(),
            );
        }
        parsed
    });
    ArticleSource {
        origin: Some(wire.origin),
        profile: wire
            .profile
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty()),
        repos: wire.repos.iter().map(|v| v.trim().to_string()).collect(),
        references: wire
            .references
            .iter()
            .map(|v| v.trim().to_string())
            .collect(),
        generated_at,
    }
}

pub fn parse_front_matter(value: serde_yaml::Value) -> Result<FrontMatter, Vec<String>> {
    let wire: FrontMatterWire =
        serde_yaml::from_value(value).map_err(|error| vec![error.to_string()])?;
    let mut errors = Vec::new();
    if !valid_id(&wire.slug) || wire.slug.len() > 80 {
        errors.push("slug：只能使用小写字母、数字和连字符（如 coding-agent）".to_string());
    }
    let title = wire.title.trim().to_string();
    if title.is_empty() || title.chars().count() > 120 {
        errors.push("title：长度必须在 1 到 120 个字符之间".to_string());
    }
    let summary = wire.summary.trim().to_string();
    if summary.is_empty() || summary.chars().count() > 300 {
        errors.push("summary：长度必须在 1 到 300 个字符之间".to_string());
    }
    if wire.topics.is_empty() {
        errors.push("topics：至少需要一个主题".to_string());
    }
    push_unique_id_errors("topics", &wire.topics, 8, &mut errors);
    push_unique_id_errors("tags", &wire.tags, 8, &mut errors);
    push_unique_id_errors("related", &wire.related, 20, &mut errors);
    let published_at = wire.published_at.and_then(|value| {
        let parsed = parse_iso_date(&value);
        if parsed.is_none() {
            errors.push("published_at：必须是有效的 ISO 8601 日期（如 2026-09-15）".to_string());
        }
        parsed
    });
    let updated_at = wire.updated_at.and_then(|value| {
        let parsed = parse_iso_date(&value);
        if parsed.is_none() {
            errors.push("updated_at：必须是有效的 ISO 8601 日期（如 2026-09-15）".to_string());
        }
        parsed
    });
    let source = wire
        .source
        .map(|source| normalize_source(source, &mut errors));
    if errors.is_empty() {
        Ok(FrontMatter {
            slug: wire.slug,
            title,
            summary,
            topics: wire.topics,
            tags: wire.tags,
            language: wire.language,
            status: wire.status,
            access: wire.access,
            published_at,
            updated_at,
            recommended: wire.recommended,
            related: wire.related,
            source,
        })
    } else {
        Err(errors)
    }
}

pub fn validate_taxonomy_value(
    value: &serde_yaml::Value,
) -> Result<crate::domain::Taxonomy, Vec<String>> {
    let mut errors = Vec::new();
    if let Some(mapping) = value.as_mapping() {
        for (key, _) in mapping {
            if key.as_str().is_some_and(|k| k != "topics" && k != "tags") {
                errors.push(format!("{}：未知字段", key.as_str().unwrap_or("(根)")));
            }
        }
    }
    for section in ["topics", "tags"] {
        if let Some(terms) = value.get(section).and_then(|v| v.as_sequence()) {
            for term in terms {
                if let Some(map) = term.as_mapping() {
                    for (key, _) in map {
                        if key.as_str().is_some_and(|k| k != "id" && k != "label") {
                            errors.push(format!(
                                "{section}：未知字段 {}",
                                key.as_str().unwrap_or("")
                            ));
                        }
                    }
                }
            }
        }
    }
    let parsed: crate::domain::Taxonomy =
        serde_yaml::from_value(value.clone()).map_err(|error| vec![error.to_string()])?;
    for term in parsed.topics.iter().chain(parsed.tags.iter()) {
        if !valid_id(&term.id) {
            errors.push(format!("id「{}」只能使用小写字母、数字和连字符", term.id));
        }
        if term.label.trim().is_empty() {
            errors.push("label：不能为空".to_string());
        }
    }
    if errors.is_empty() {
        Ok(parsed)
    } else {
        Err(errors)
    }
}

pub fn validate_redirects_value(
    value: &serde_yaml::Value,
) -> Result<std::collections::BTreeMap<String, String>, Vec<String>> {
    let raw: std::collections::BTreeMap<String, String> =
        serde_yaml::from_value(value.clone()).map_err(|error| vec![error.to_string()])?;
    let mut errors = Vec::new();
    for (from, to) in &raw {
        if !valid_id(from) || !valid_id(to) {
            errors.push(format!("{from} → {to}：重定向只能使用合法 slug"));
        }
    }
    if errors.is_empty() {
        Ok(raw)
    } else {
        Err(errors)
    }
}
