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
    time_ms(Some(&a.published_at)).max(time_ms(a.updated_at.as_deref()))
}

/// Newest effective update first, then publication time, generation time, and slug.
pub fn by_newest(a: &ArticleMeta, b: &ArticleMeta) -> Ordering {
    effective_time_ms(b)
        .cmp(&effective_time_ms(a))
        .then_with(|| time_ms(Some(&b.published_at)).cmp(&time_ms(Some(&a.published_at))))
        .then_with(|| {
            let ag = a.source.as_ref().and_then(|s| s.generated_at.as_deref());
            let bg = b.source.as_ref().and_then(|s| s.generated_at.as_deref());
            time_ms(bg).cmp(&time_ms(ag))
        })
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
