// Single source of truth for index.db DDL.
//
// All CREATE TABLE statements live here — scripts and repositories must not
// define tables inline. JSON columns are TEXT parsed in the application
// layer.

import type { Database } from 'bun:sqlite'

export const SCHEMA_VERSION = 12

const DDL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS mods (
  modId         INTEGER PRIMARY KEY,
  packageId     TEXT UNIQUE NOT NULL,
  name          TEXT,
  source        TEXT NOT NULL,
  rootPath      TEXT NOT NULL DEFAULT '',
  assetPath     TEXT NOT NULL,
  loadOrder     INTEGER NOT NULL,
  inProfile     INTEGER NOT NULL DEFAULT 0,
  activeFolders TEXT,
  shadowedFiles TEXT,
  warnings      TEXT,
  dataCategory  TEXT
);

CREATE TABLE IF NOT EXISTS mod_sync_state (
  packageId TEXT PRIMARY KEY,
  rootPath TEXT NOT NULL,
  activeFolders TEXT NOT NULL,
  effectiveFiles TEXT NOT NULL,
  shadowedFiles TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  xmlFingerprint TEXT NOT NULL,
  statFingerprint TEXT NOT NULL,
  assemblyHashes TEXT NOT NULL,
  decompileWarnings TEXT NOT NULL,
  usesHandwrittenSource INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS decompiled_files (
  path TEXT PRIMARY KEY,
  modId INTEGER,
  content BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decompiled_mod ON decompiled_files(modId);

CREATE TABLE IF NOT EXISTS defs (
  defName    TEXT NOT NULL,
  defType    TEXT NOT NULL,
  modId      INTEGER NOT NULL REFERENCES mods(modId),
  loadOrder  INTEGER NOT NULL,
  label      TEXT,
  filePath   TEXT,
  rawXml     BLOB NOT NULL,
  PRIMARY KEY (defName, defType, modId)
);

CREATE INDEX IF NOT EXISTS idx_defs_by_name ON defs (defName, defType, loadOrder);

CREATE TABLE IF NOT EXISTS csharp_index (
  namespace TEXT NOT NULL DEFAULT '',
  typeName  TEXT,
  filePath  TEXT,
  startLine INTEGER,
  modId     INTEGER,          -- NULL 表示原版反编译源码
  PRIMARY KEY (namespace, typeName, filePath, startLine)
);

CREATE INDEX IF NOT EXISTS idx_csharp_mod ON csharp_index(modId);
CREATE INDEX IF NOT EXISTS idx_csharp_type ON csharp_index(typeName, namespace);

CREATE TABLE IF NOT EXISTS patch_ops (
  patchId   INTEGER PRIMARY KEY,
  modId     INTEGER,
  filePath  TEXT,
  seq       INTEGER,
  opClass   TEXT,
  xpath     TEXT,
  targetDefs TEXT,
  status    TEXT
);

CREATE TABLE IF NOT EXISTS patch_op_targets (
  defName TEXT NOT NULL,
  patchId INTEGER NOT NULL,
  PRIMARY KEY (defName, patchId)
);

CREATE TABLE IF NOT EXISTS final_defs (
  defType   TEXT NOT NULL,
  defName   TEXT NOT NULL,
  modId     INTEGER NOT NULL REFERENCES mods(modId),
  loadOrder INTEGER NOT NULL,
  filePath  TEXT NOT NULL,
  label     TEXT,
  xml       BLOB,
  changedBy TEXT NOT NULL,
  PRIMARY KEY (defType, defName)
);

CREATE INDEX IF NOT EXISTS idx_final_defs_by_name ON final_defs (defName);

CREATE TABLE IF NOT EXISTS harmony_patches (
  patchId      INTEGER PRIMARY KEY,
  modId        INTEGER,
  filePath     TEXT,
  patchClass   TEXT,
  targetType   TEXT,
  targetMethod TEXT,
  prefix       INTEGER,
  postfix      INTEGER,
  transpiler   INTEGER,
  finalizer    INTEGER
);

CREATE INDEX IF NOT EXISTS idx_harmony_mod ON harmony_patches(modId);

-- find_refs file-level prefilter: contentless FTS5 over active corpus text files.
-- Token class (alnum + '_') mirrors rg's \b so a per-token AND is a superset of rg hits.
CREATE VIRTUAL TABLE IF NOT EXISTS source_fts USING fts5(
  body, content='', contentless_delete=1, detail=none,
  tokenize="unicode61 tokenchars '_'"
);
CREATE TABLE IF NOT EXISTS source_files (
  id   INTEGER PRIMARY KEY,   -- = source_fts rowid
  path TEXT UNIQUE NOT NULL   -- virtual posix path (same form as csharp_index.filePath)
);
`

export function ensureSchema(db: Database): void {
  db.run(DDL)
  const stored = db
    .prepare<{ value: string }, [string]>('SELECT value FROM meta WHERE key = ?')
    .get(SCHEMA_VERSION_META_KEY)
  // no migration layer by design: a stale db is rebuilt from source, never patched
  if (stored && stored.value !== String(SCHEMA_VERSION)) {
    throw new Error(
      `index.db is schema v${stored.value} but this build expects v${SCHEMA_VERSION} — run "bun run sync" to rebuild it.`,
    )
  }
  db
    .prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
    .run(SCHEMA_VERSION_META_KEY, String(SCHEMA_VERSION))
}

export const SCHEMA_VERSION_META_KEY = 'schema_version'

/** Drop the old index in the transaction that builds its replacement. FTS owns its shadow tables. */
export function resetSchema(db: Database): void {
  for (const { name } of db.query<{ name: string }, []>(
    "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table','virtual') AND name NOT LIKE 'sqlite_%' ORDER BY name = 'mods'",
  ).all()) {
    db.exec('DROP TABLE "' + name.replaceAll('"', '""') + '"')
  }
}
