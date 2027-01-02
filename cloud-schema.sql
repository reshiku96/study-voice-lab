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

CREATE TABLE IF NOT EXISTS family_auth (
  singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  iterations INTEGER NOT NULL CHECK (iterations > 0 AND iterations <= 100000),
  version INTEGER NOT NULL CHECK (version > 0),
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS family_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  auth_version INTEGER NOT NULL CHECK (auth_version > 0),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS family_sessions_expiry ON family_sessions (expires_at);
