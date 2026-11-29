CREATE TABLE set_catalogue_documents (
  generation TEXT NOT NULL,
  path TEXT NOT NULL,
  position INTEGER NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (generation, path, position)
) WITHOUT ROWID;

CREATE TABLE set_catalogue_current (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generation TEXT NOT NULL,
  published_at TEXT NOT NULL,
  market_date TEXT NOT NULL
);
