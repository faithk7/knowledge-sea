use crate::content::schema::parse_iso_date;
use crate::domain::ArticleMeta;
use std::cmp::Ordering;

pub fn time_ms(value: Option<&str>) -> i64 {
    let Some(value) = value else { return 0 };
    let raw = value.trim();
    if raw.is_empty() {
        return 0;
    }
    if let Some(iso) = parse_iso_date(raw) {
        if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(&iso) {
            return dt.timestamp_millis();
        }
    }
    0
}

fn effective_time_ms(a: &ArticleMeta) -> i64 {
    let added = a
        .source
        .as_ref()
        .and_then(|s| s.generated_at.as_deref())
        .unwrap_or(&a.published_at);
    time_ms(Some(added)).max(time_ms(a.updated_at.as_deref()))
}

/// Most recently added or updated first, using publication for articles without a generation time.
pub fn by_newest(a: &ArticleMeta, b: &ArticleMeta) -> Ordering {
    effective_time_ms(b)
        .cmp(&effective_time_ms(a))
        .then_with(|| a.slug.cmp(&b.slug))
}

pub fn sort_by_newest<T: AsRef<ArticleMeta>>(items: &mut [T]) {
    items.sort_by(|a, b| by_newest(a.as_ref(), b.as_ref()));
}

impl AsRef<ArticleMeta> for ArticleMeta {
    fn as_ref(&self) -> &ArticleMeta {
        self
    }
}
