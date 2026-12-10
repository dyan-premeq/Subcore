import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ensureSchema, resetSchema, SCHEMA_VERSION } from '../db/schema'
import { getMeta, setMeta } from '../repositories/meta-repo'
import { importVanillaSource } from './vanilla'
import type { ModsManifest } from '../types'
import { findIlspycmd } from '../utils/decompile'
import { distPath, gameRootFromEnv, workshopRootFromEnv } from '../utils/env'
import { resolveProfileOrder } from '../utils/load-order'
import { discoverGameRoot, discoverMods, inferWorkshopRoot, parseVersionTxt } from '../utils/mod-discovery'
import { checkProfileGameVersion, resolveSyncProfile } from '../utils/profile'
import type { XmlPredicates } from '../utils/xml-conditions'
import {
  digest,
  fingerprintMod,
  fingerprintVanillaSource,
  fingerprintVanillaXml,
  hashValues,
  statFingerprintMod,
  statVanilla,
  type ModFingerprint,
  type VanillaFingerprints,
} from './fingerprints'
import { refreshIndexes } from './indexes'
import { prepareMods } from './mods'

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
  config: string
  snapshot: string
  manifestHash: string
  ilspy: string | null
  vanilla: VanillaFingerprints
  predicates: XmlPredicates
}

export async function syncProfile(options: SyncOptions = {}): Promise<SyncResult> {
  const start = performance.now()
  const dist = resolve(options.distRoot ?? distPath)
  mkdirSync(dist, { recursive: true })
  const db = new Database(join(dist, 'index.db'))
  try {
    db.run('PRAGMA busy_timeout=5000')
    if (db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode !== 'wal') {
      db.run('PRAGMA journal_mode=WAL')
    }
    db.run('BEGIN IMMEDIATE')

    const hasMeta = db.query("SELECT 1 FROM sqlite_master WHERE name='meta'").get()
    const version = hasMeta ? Number(getMeta(db, 'schema_version')) : 0
    if (version > SCHEMA_VERSION) throw new Error('This index requires a newer Subcore version.')
    if (version !== SCHEMA_VERSION) {
      resetSchema(db)
      ensureSchema(db)
      rmSync(join(dist, 'assets'), { recursive: true, force: true })
    }
    db.run('PRAGMA defer_foreign_keys=ON')

    const manifestPath = join(dist, 'mods-manifest.json')
    const manifestText = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : ''
    const prior: ModsManifest | null = manifestText ? JSON.parse(manifestText) : null
    const root = options.gameRoot ?? gameRootFromEnv() ?? prior?.gameRoot ?? getMeta(db, 'game_root') ?? discoverGameRoot()
    if (!root) {
      throw new Error('Could not auto-detect RimWorld installation. Pass gameRoot or set SUBCORE_GAME_ROOT.')
    }
    const gameRoot = resolve(root)
    const versionText = readFileSync(join(gameRoot, 'Version.txt'), 'utf8')
    const gameVersion = parseVersionTxt(versionText)
    if (!gameVersion) throw new Error('Invalid Version.txt in ' + gameRoot)

    const { profile, warnings } = resolveSyncProfile({
      profilePath: options.profilePath,
      modsConfigPath: options.modsConfigPath,
      gameRoot,
    })
    for (const warning of warnings) console.warn('[profile] ' + warning)
    const versionWarning = checkProfileGameVersion(profile, gameVersion)
    if (versionWarning) console.warn('[profile] ' + versionWarning)
    const workshop = options.workshopRoot ?? workshopRootFromEnv() ?? inferWorkshopRoot(gameRoot)
    const workshopRoot = workshop && resolve(workshop)
    const localModsRoot = resolve(options.localModsRoot ?? join(gameRoot, 'Mods'))
    const ilspy = options.ilspyCmd === undefined ? findIlspycmd() : options.ilspyCmd
    const config = hashValues([gameRoot, versionText, localModsRoot, workshopRoot, profile, ilspy])
    const state: SyncState | null = JSON.parse(getMeta(db, 'sync_state') ?? 'null')
    const full = Boolean(options.full || !state || !prior || digest(manifestText) !== state.manifestHash ||
      prior.gameRoot !== gameRoot || prior.gameVersion !== gameVersion || state.ilspy !== ilspy)
    const result: SyncResult = {
      status: 'up-to-date', mode: 'unchanged', gameVersion, activeMods: prior?.mods.length ?? 0,
      changedMods: [], removedMods: [], xmlRebuilt: false, elapsedMs: 0,
    }
    const finish = () => {
      db.run('COMMIT')
      result.elapsedMs = Math.round(performance.now() - start)
      return result
    }

    const discovered = discoverMods({ gameRoot, gameVersion, localModsRoot, workshopRoot })
    const resolved = resolveProfileOrder(discovered, profile, { gameVersion })

    const { xmlStat, sourceStat } = statVanilla(gameRoot, discovered)
    let vanillaXmlHash: string
    let vanillaSourceHash: string
    let vanillaStatsRefreshed = false
    if (!full && state?.vanilla.xml && state.vanilla.xmlStat === xmlStat) {
      vanillaXmlHash = state.vanilla.xml
    } else {
      vanillaXmlHash = fingerprintVanillaXml(gameRoot, discovered)
      vanillaStatsRefreshed = true
    }
    if (!full && state?.vanilla.source && state.vanilla.sourceStat === sourceStat) {
      vanillaSourceHash = state.vanilla.source
    } else {
      vanillaSourceHash = fingerprintVanillaSource(gameRoot)
      vanillaStatsRefreshed = true
    }
    const vanilla: VanillaFingerprints = {
      xml: vanillaXmlHash,
      xmlStat,
      source: vanillaSourceHash,
      sourceStat,
    }

    const known = new Map(prior?.mods.map(m => [m.packageId, m]))
    const fingerprints = new Map<string, ModFingerprint>()
    let modStatsRefreshed = false
    for (const mod of resolved.ordered) {
      if (mod.dataCategory) continue
      const statFingerprint = statFingerprintMod(mod)
      const old = known.get(mod.packageId)
      if (!full && old?.fingerprint && old.statFingerprint === statFingerprint && old.rootPath === mod.rootPath) {
        fingerprints.set(mod.packageId, { fingerprint: old.fingerprint, statFingerprint })
      } else {
        modStatsRefreshed = true
        fingerprints.set(mod.packageId, { fingerprint: fingerprintMod(mod), statFingerprint })
      }
    }

    const snapshot = hashValues([
      config,
      discovered,
      { xml: vanilla.xml, source: vanilla.source },
      Array.from(fingerprints, ([id, fp]) => [id, fp.fingerprint]),
    ])
    if (!full && state && prior && state.snapshot === snapshot) {
      let manifestHash = state.manifestHash
      if (modStatsRefreshed) {
        for (const mod of prior.mods) {
          const fp = fingerprints.get(mod.packageId)
          if (fp) mod.statFingerprint = fp.statFingerprint
        }
        const json = JSON.stringify(prior, null, 2)
        writeFileSync(manifestPath, json)
        manifestHash = digest(json)
      }
      if (modStatsRefreshed || vanillaStatsRefreshed) {
        setMeta(db, 'sync_state', JSON.stringify({ ...state, manifestHash, vanilla }))
      }
      return finish()
    }

    console.error(`[sync] RimWorld ${gameVersion} — syncing ${resolved.ordered.length} active packages (${full ? 'full' : 'incremental'})...`)
    for (const issue of resolved.issues) {
      if (issue.kind === 'not-found') console.warn('[sync] ' + issue.detail)
    }
    const decompiled = join(dist, 'decompiled')
    const { mods, changed, foldersChanged } = await prepareMods(resolved, fingerprints, full ? null : prior,
      gameRoot, gameVersion, ilspy, decompiled)
    const active = new Set(mods.map(m => m.packageId))
    const manifest: ModsManifest = {
      gameRoot, gameVersion, profile, generatedAt: new Date().toISOString(), mods,
      discoveredNotInProfile: discovered.filter(m => !active.has(m.packageId)),
    }
    const vanillaXml = full || !state || state.vanilla.xml !== vanilla.xml
    const vanillaSource = full || !state || state.vanilla.source !== vanilla.source || !existsSync(join(decompiled, 'Source'))
    if (vanillaSource) await importVanillaSource(gameRoot, decompiled, ilspy)

    const pathKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path
    const modDirs = new Set(mods.filter(m => m.assetPath).map(m => pathKey(m.assetPath)))
    const modsDir = join(decompiled, 'Mods')
    if (existsSync(modsDir)) {
      for (const name of readdirSync(modsDir)) {
        if (!modDirs.has(pathKey('Mods/' + name))) rmSync(join(modsDir, name), { recursive: true, force: true })
      }
    }
    const { removedMods, xmlRebuilt, predicates } = await refreshIndexes(db, manifest, prior, {
      full, changed, foldersChanged, vanillaSource, vanillaXml, predicates: state?.predicates,
    }, decompiled)

    const json = JSON.stringify(manifest, null, 2)
    writeFileSync(manifestPath, json)
    setMeta(db, 'sync_state', JSON.stringify({ config, snapshot, manifestHash: digest(json), ilspy, vanilla, predicates }))
    setMeta(db, 'game_root', gameRoot)
    setMeta(db, 'game_version', gameVersion)
    Object.assign(result, { status: 'synced', mode: full ? 'full' : 'incremental', activeMods: mods.length,
      changedMods: changed, removedMods, xmlRebuilt })
    return finish()
  } catch (error) {
    if (db.inTransaction) db.run('ROLLBACK')
    throw error
  } finally {
    db.close(true)
  }
}
