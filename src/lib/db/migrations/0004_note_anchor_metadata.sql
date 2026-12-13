ALTER TABLE notes ADD COLUMN quote_raw TEXT;
ALTER TABLE notes ADD COLUMN snippet_kind TEXT
  CHECK (snippet_kind IS NULL OR snippet_kind IN (
    'paragraph', 'heading', 'code', 'quote', 'list-item', 'table'
  ));
ALTER TABLE notes ADD COLUMN snippet_language TEXT;
ALTER TABLE notes ADD COLUMN block_index INTEGER;
ALTER TABLE notes ADD COLUMN anchor_section TEXT;
ALTER TABLE notes ADD COLUMN anchor_article_updated_at TEXT;
