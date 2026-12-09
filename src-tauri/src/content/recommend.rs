use crate::content::meta::by_newest;
use crate::domain::ArticleMeta;
use std::collections::{HashMap, HashSet};

pub const FEATURED_LIMIT: usize = 6;
pub const RELATED_LIMIT: usize = 4;

pub fn featured(index: &[ArticleMeta], limit: Option<usize>) -> Vec<ArticleMeta> {
    let mut sorted = index.to_vec();
    sorted.sort_by(by_newest);
    let picked = sorted.iter().filter(|a| a.recommended).cloned();
    let rest = sorted.iter().filter(|a| !a.recommended).cloned();
    picked
        .chain(rest)
        .take(limit.unwrap_or(FEATURED_LIMIT))
        .collect()
}

pub fn related_to(
    article: &ArticleMeta,
    index: &[ArticleMeta],
    limit: Option<usize>,
) -> Vec<ArticleMeta> {
    let by_slug: HashMap<&str, &ArticleMeta> = index.iter().map(|a| (a.slug.as_str(), a)).collect();
    let mut chosen: Vec<ArticleMeta> = Vec::new();
    let mut chosen_slugs = HashSet::new();
    for slug in &article.related {
        if let Some(candidate) = by_slug.get(slug.as_str()) {
            if candidate.slug != article.slug && chosen_slugs.insert(candidate.slug.clone()) {
                chosen.push((*candidate).clone());
            }
        }
    }
    let shared = |a: &ArticleMeta| {
        a.topics
            .iter()
            .filter(|t| article.topics.contains(t))
            .count()
            + a.tags.iter().filter(|t| article.tags.contains(t)).count()
    };
    let mut filler: Vec<ArticleMeta> = index
        .iter()
        .filter(|a| a.slug != article.slug && !chosen_slugs.contains(&a.slug) && shared(a) > 0)
        .cloned()
        .collect();
    filler.sort_by(|a, b| shared(b).cmp(&shared(a)).then_with(|| by_newest(a, b)));
    chosen.extend(filler);
    chosen.truncate(limit.unwrap_or(RELATED_LIMIT));
    chosen
}
