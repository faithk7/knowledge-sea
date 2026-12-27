CREATE TABLE collections (
  name TEXT PRIMARY KEY COLLATE NOCASE NOT NULL
);

CREATE TABLE collection_articles (
  name TEXT COLLATE NOCASE NOT NULL REFERENCES collections(name) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  PRIMARY KEY (name, slug)
);

CREATE VIEW collection_list AS
SELECT c.name, json_group_array(a.slug) FILTER (WHERE a.slug IS NOT NULL) AS slugs
FROM collections c LEFT JOIN collection_articles a ON a.name = c.name
GROUP BY c.name;
