import { Database } from 'bun:sqlite'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ensureSchema, resetSchema, SCHEMA_VERSION, SCHEMA_VERSION_META_KEY } from '../db/schema'
import { getMeta, setMeta } from '../repositories/meta-repo'
import { readModSyncState, writeModSyncState } from '../repositories/mod-sync-state-repo'
import { listProfileMods } from '../repositories/mods-repo'
import { invalidateReadDb } from '../utils/db'
import { findIlspycmd } from '../utils/decompile'
import { distPath, gameRootFromEnv, workshopRootFromEnv } from '../utils/env'
import { resolveProfileOrder } from '../utils/load-order'
import { discoverGameRoot, discoverMods, inferWorkshopRoot, parseVersionTxt } from '../utils/mod-discovery'
import { checkProfileGameVersion, resolveSyncProfile } from '../utils/profile'
import { fingerprintVanillaSource, fingerprintVanillaXml, hashValues, statVanilla, type VanillaFingerprints } from './fingerprints'
import { refreshIndexes, type XmlIndexState } from './indexes'
import { prepareModDecompilation, prepareMods } from './mods'
import { prepareVanillaSource } from './vanilla'

export interface SyncOptions {
  gameRoot?: string
  full?: boolean
  profilePath?: string
  modsConfigPath?: string
  workshopRoot?: string
  localModsRoot?: string
  distRoot?: string
  ilspyCmd?: string | null
}

export interface SyncResult {
  status: 'up-to-date' | 'synced'
  mode: 'unchanged' | 'incremental' | 'full'
  gameVersion: string
  activeMods: number
  changedMods: string[]
  removedMods: string[]
  xmlRebuilt: boolean
  elapsedMs: number
}

interface SyncState {
  snapshot: string
  ilspy: string | null
  vanilla: VanillaFingerprints
  xml: XmlIndexState
}

export async function syncProfile(options: SyncOptions = {}): Promise<SyncResult> {
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  const dist = resolve(options.distRoot ?? distPath)
  mkdirSync(dist, { recursive: true })
  const db = new Database(join(dist, 'index.db'))
  try {
    db.run('PRAGMA busy_timeout=5000')
    const readVersion = () => db.query<{ data_version: number }, []>('PRAGMA data_version').get()!.data_version
    const dataVersion = readVersion()
    const verifyUnchanged = () => {
      if (readVersion() !== dataVersion) throw new Error('Subcore index changed during sync preparation. Run sync again.')
    }
    const begin = () => {
      if (db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode !== 'wal') {
        db.run('PRAGMA journal_mode=WAL')
      }
      db.run('BEGIN IMMEDIATE')
      verifyUnchanged()
      db.run('PRAGMA defer_foreign_keys=ON')
    }

    const hasMeta = Boolean(db.query("SELECT 1 FROM sqlite_master WHERE name='meta'").get())
    const meta = (key: string) => hasMeta ? getMeta(db, key) : null
    const version = Number(meta(SCHEMA_VERSION_META_KEY) ?? 0)
    if (version > SCHEMA_VERSION) throw new Error('This index requires a newer Subcore version.')
    const root = options.gameRoot ?? gameRootFromEnv() ?? meta('game_root') ?? discoverGameRoot()
    if (!root) throw new Error('Could not auto-detect RimWorld installation. Pass gameRoot or set SUBCORE_GAME_ROOT.')
    const gameRoot = resolve(root)
    const versionText = readFileSync(join(gameRoot, 'Version.txt'), 'utf8')
    const gameVersion = parseVersionTxt(versionText)
    if (!gameVersion) throw new Error('Invalid Version.txt in ' + gameRoot)

    const { profile, warnings } = resolveSyncProfile({ profilePath: options.profilePath, modsConfigPath: options.modsConfigPath })
    for (const warning of warnings) console.warn('[profile] ' + warning)
    const versionWarning = checkProfileGameVersion(profile, gameVersion)
    if (versionWarning) console.warn('[profile] ' + versionWarning)
    const workshop = options.workshopRoot ?? workshopRootFromEnv() ?? inferWorkshopRoot(gameRoot)
    const workshopRoot = workshop && resolve(workshop)
    const localModsRoot = resolve(options.localModsRoot ?? join(gameRoot, 'Mods'))
    const ilspy = options.ilspyCmd === undefined ? findIlspycmd() : options.ilspyCmd
    const state: SyncState | null = version === SCHEMA_VERSION ? JSON.parse(meta('sync_state') ?? 'null') : null
    const full = Boolean(options.full || !state || meta('game_root') !== gameRoot ||
      meta('game_version') !== gameVersion || state.ilspy !== ilspy)
    const known = full ? new Map() : readModSyncState(db)
    const previous = version === SCHEMA_VERSION ? listProfileMods(db) : []

    const discovered = discoverMods({ gameRoot, gameVersion, localModsRoot, workshopRoot })
    const resolved = resolveProfileOrder(discovered, profile, { gameVersion })
    const stats = statVanilla(gameRoot, resolved.ordered)
    const vanilla: VanillaFingerprints = {
      ...stats,
      xml: !full && state?.vanilla.xmlStat === stats.xmlStat ? state.vanilla.xml : fingerprintVanillaXml(gameRoot, resolved.ordered),
      source: !full && state?.vanilla.sourceStat === stats.sourceStat ? state.vanilla.source : fingerprintVanillaSource(gameRoot),
    }
    const { mods, states, changed, statsRefreshed, handwritten } = prepareMods(resolved, known, gameVersion)
    const snapshot = hashValues([
      gameRoot, versionText, localModsRoot, workshopRoot, profile, ilspy, discovered,
      resolved.ordered.map(mod => mod.packageId), vanilla.xml, vanilla.source,
      states.map(mod => [mod.packageId, mod.activeFolders, mod.fingerprint, mod.xmlFingerprint, mod.usesHandwrittenSource]),
    ])
    if (!full && state?.snapshot === snapshot) {
      if (statsRefreshed || state.vanilla.xmlStat !== vanilla.xmlStat || state.vanilla.sourceStat !== vanilla.sourceStat) {
        begin()
        if (statsRefreshed) writeModSyncState(db, states)
        setMeta(db, 'sync_state', JSON.stringify({ ...state, vanilla }))
        db.run('COMMIT')
        invalidateReadDb()
      } else {
        verifyUnchanged()
      }
      cleanLegacyOutput(dist)
      return { status: 'up-to-date', mode: 'unchanged', gameVersion, activeMods: mods.length,
        changedMods: [], removedMods: [], xmlRebuilt: false, elapsedMs: elapsed() }
    }

    console.error(`[sync] RimWorld ${gameVersion} — syncing ${mods.length} active packages (${full ? 'full' : 'incremental'})...`)
    for (const issue of resolved.issues) if (issue.kind === 'not-found') console.warn('[sync] ' + issue.detail)
    const sourcesChanged = full || state?.vanilla.source !== vanilla.source
    const prep = await Promise.allSettled([
      sourcesChanged ? prepareVanillaSource(gameRoot, ilspy) : null,
      prepareModDecompilation(changed, known, gameRoot, ilspy),
    ] as const)
    if (prep[0].status === 'rejected') throw prep[0].reason
    if (prep[1].status === 'rejected') throw prep[1].reason

    begin()
    if (full) {
      resetSchema(db)
      ensureSchema(db)
    }
    const { xml, xmlRebuilt } = await refreshIndexes(db, {
      mods, discovered, changed, handwritten, vanillaSource: prep[0].value,
      vanillaXml: full || state?.vanilla.xml !== vanilla.xml,
      decompiled: prep[1].value.files, deletedPrefixes: prep[1].value.deletedPrefixes,
      xml: full ? undefined : state?.xml,
    })
    writeModSyncState(db, states)
    setMeta(db, 'sync_state', JSON.stringify({ snapshot, ilspy, vanilla, xml } satisfies SyncState))
    setMeta(db, 'game_root', gameRoot)
    setMeta(db, 'game_version', gameVersion)
    db.run('COMMIT')
    invalidateReadDb()
    cleanLegacyOutput(dist)

    const active = new Set(mods.map(mod => mod.packageId))
    return { status: 'synced', mode: full ? 'full' : 'incremental', gameVersion,
      activeMods: mods.length, changedMods: changed.map(mod => mod.packageId),
      removedMods: previous.filter(mod => mod.assetPath && !active.has(mod.packageId)).map(mod => mod.packageId),
      xmlRebuilt, elapsedMs: elapsed() }
  } catch (error) {
    if (db.inTransaction) db.run('ROLLBACK')
    throw error
  } finally {
    db.close(true)
  }
}

function cleanLegacyOutput(dist: string): void {
  for (const name of ['decompiled', 'mods-manifest.json']) {
    try {
      rmSync(join(dist, name), { recursive: true, force: true })
    } catch (error) {
      console.warn(`[sync] Could not remove legacy output ${name}: ${error}`)
    }
  }
}
