CREATE TABLE IF NOT EXISTS family_books (
  id TEXT PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  envelope TEXT,
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
  updated_at INTEGER NOT NULL,
  CHECK ((deleted = 1 AND envelope IS NULL) OR (deleted = 0 AND envelope IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS family_mutations (
  mutation_id TEXT PRIMARY KEY NOT NULL,
  book_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  result_version INTEGER NOT NULL CHECK (result_version > 0),
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
  created_at INTEGER NOT NULL
);
