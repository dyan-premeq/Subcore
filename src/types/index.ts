import type { SQLQueryBindings } from 'bun:sqlite'

export interface CsharpIndexRow {
  namespace: string
  typeName: string
  filePath: string
  startLine: number
  /** owning mods row; null = vanilla decompiled root (Source/...) */
  modId: number | null
}

export type SqlNamedParams = Extract<SQLQueryBindings, Record<string, unknown>>

// #region Mod support (M1)

export type ModSource = 'builtin' | 'dlc' | 'local' | 'workshop'

export interface ModDependency {
  packageId: string
  displayName?: string
}

/** One <li> entry of a LoadFolders.xml version key. */
export interface LoadFolderEntry {
  /** '' means the mod root itself (the game's "/" shorthand). */
  folderName: string
  requiredAnyOf?: string[]
  requiredAllOf?: string[]
  disallowedAnyOf?: string[]
}

export interface ModInfo {
  /** lowercase normalized */
  packageId: string
  name: string
  author?: string
  source: ModSource
  /** original directory on disk */
  rootPath: string
  supportedVersions: string[]
  /** LoadFolders.xml parse result keyed by normalized version ("1.6", "default") */
  loadFolders: Record<string, LoadFolderEntry[]>
  /** legacy 'N.N' folders present at the mod root */
  versionDirs: string[]
  dependencies: ModDependency[]
  loadAfter: string[]
  loadBefore: string[]
  incompatibleWith: string[]
  warnings: string[]
  /** Data/<folder> folder name for builtin/dlc packages (used to map vanilla defs) */
  dataCategory?: string
}

export type ProfileBase = 'core-only' | 'all-dlc' | 'none'

export interface Profile {
  name: string
  gameVersion?: string
  base: ProfileBase
  /** order irrelevant when autoOrder=true */
  mods: string[]
  autoOrder: boolean
}

export type LoadOrderIssueKind =
  | 'not-found'
  | 'missing-dependency'
  | 'incompatible-with'
  | 'version-unsupported'
  | 'cycle'

export interface LoadOrderIssue {
  packageId: string
  kind: LoadOrderIssueKind
  detail: string
}

export interface ResolvedLoadOrder {
  /** includes the vanilla base; loadOrder = array index */
  ordered: ModInfo[]
  issues: LoadOrderIssue[]
}

export interface ModSyncState {
  packageId: string
  rootPath: string
  activeFolders: string[]
  effectiveFiles: string[]
  shadowedFiles: string[]
  fingerprint: string
  xmlFingerprint: string
  statFingerprint: string
  assemblyHashes: Record<string, string>
  decompileWarnings: string[]
  usesHandwrittenSource: boolean
}

export interface SyncMod extends ModInfo {
  loadOrder: number
  assetPath: string
  issues: LoadOrderIssue[]
  sync: ModSyncState | null
}

export interface ModsRow {
  modId: number
  packageId: string
  name: string | null
  source: ModSource
  rootPath: string
  assetPath: string
  loadOrder: number
  inProfile: number
  activeFolders: string | null
  shadowedFiles: string | null
  warnings: string | null
  dataCategory: string | null
}

// #endregion
