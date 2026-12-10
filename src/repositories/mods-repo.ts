import type { Database } from 'bun:sqlite'
import type { ModSource, ModsManifest, ModsRow, SqlNamedParams } from '../types'

export interface ModInsertRow {
  packageId: string
  name: string | null
  source: ModSource
  rootPath: string
  assetPath: string
  loadOrder: number
  inProfile: boolean
  activeFolders: string[] | null
  warnings: string[]
  dataCategory: string | null
}

export function replaceMods(db: Database, rows: ModInsertRow[]): void {
  const insert = db.prepare(`
    INSERT INTO mods (
      packageId, name, source, rootPath, assetPath, loadOrder, inProfile,
      activeFolders, warnings, dataCategory
    ) VALUES (
      $packageId, $name, $source, $rootPath, $assetPath, $loadOrder, $inProfile,
      $activeFolders, $warnings, $dataCategory
    )
    ON CONFLICT(packageId) DO UPDATE SET
      name=excluded.name, source=excluded.source, rootPath=excluded.rootPath,
      assetPath=excluded.assetPath, loadOrder=excluded.loadOrder, inProfile=excluded.inProfile,
      activeFolders=excluded.activeFolders, warnings=excluded.warnings, dataCategory=excluded.dataCategory
    WHERE (name,source,rootPath,assetPath,loadOrder,inProfile,activeFolders,warnings,dataCategory)
      IS NOT (excluded.name,excluded.source,excluded.rootPath,excluded.assetPath,excluded.loadOrder,excluded.inProfile,
              excluded.activeFolders,excluded.warnings,excluded.dataCategory)
  `)

  db.transaction((all: ModInsertRow[]) => {
    for (const row of all) {
      insert.run({
        $packageId: row.packageId,
        $name: row.name,
        $source: row.source,
        $rootPath: row.rootPath,
        $assetPath: row.assetPath,
        $loadOrder: row.loadOrder,
        $inProfile: row.inProfile ? 1 : 0,
        $activeFolders: row.activeFolders ? JSON.stringify(row.activeFolders) : null,
        $warnings: JSON.stringify(row.warnings),
        $dataCategory: row.dataCategory,
      })
    }
  })(rows)
}

export function listProfileMods(db: Database): ModsRow[] {
  return db
    .query<ModsRow, []>(
      `SELECT * FROM mods WHERE inProfile = 1
       ORDER BY CASE WHEN loadOrder < 0 THEN 1 ELSE 0 END, loadOrder, packageId`,
    )
    .all()
}

export function getModByPackageId(db: Database, packageId: string): ModsRow | null {
  return (
    db
      .query<ModsRow, SqlNamedParams>('SELECT * FROM mods WHERE packageId = $packageId')
      .get({ $packageId: packageId.toLowerCase() }) ?? null
  )
}

export function insertFromManifest(db: Database, manifest: ModsManifest): void {
  const rows: ModInsertRow[] = manifest.mods.map(mod => {
    const hasVersionWarn = mod.warnings.some(w => w.startsWith('unsupportedVersion:'))
    return {
      packageId: mod.packageId,
      name: mod.name,
      source: mod.source,
      rootPath: mod.rootPath,
      assetPath: mod.assetPath,
      loadOrder: mod.loadOrder,
      inProfile: mod.inProfile,
      activeFolders: mod.activeFolders,
      warnings: [
        ...mod.warnings,
        ...mod.issues
          .filter(i => !(hasVersionWarn && i.kind === 'version-unsupported'))
          .map(i => `${i.kind}: ${i.detail}`),
      ],
      dataCategory: mod.dataCategory ?? null,
    }
  })

  for (const extra of manifest.discoveredNotInProfile) {
    rows.push({
      packageId: extra.packageId,
      name: extra.name,
      source: extra.source,
      rootPath: extra.rootPath,
      assetPath: '',
      loadOrder: -1,
      inProfile: false,
      activeFolders: [],
      warnings: extra.warnings,
      dataCategory: extra.dataCategory ?? null,
    })
  }

  replaceMods(db, rows)
  const keep = new Set(rows.map(row => row.packageId))
  for (const { packageId } of db.query<{ packageId: string }, []>('SELECT packageId FROM mods').all()) {
    if (!keep.has(packageId)) db.query('DELETE FROM mods WHERE packageId = ?').run(packageId)
  }
}

export function getPackageIdMap(db: Database): Map<number, string> {
  const rows = db
    .query<{ modId: number; packageId: string }, SqlNamedParams>(
      'SELECT modId, packageId FROM mods',
    )
    .all({})
  return new Map(rows.map(row => [row.modId, row.packageId]))
}
