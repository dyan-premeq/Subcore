import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { write } from 'bun'
import { Database } from 'bun:sqlite'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syncProfile } from '../../src/sync/profile'
import { searchDefRows, getDefDetailsRows } from '../../src/repositories/defs-repo'
import { rmTemp } from '../helpers/fs'

let tempRoot: string

beforeAll(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'rimsage-index-defs-'))

  // vanilla defs: Core category with base + vanilla version of OverrideMe
  const defsPath = join(tempRoot, 'Data/Core/Defs')
  await mkdir(defsPath, { recursive: true })
  await write(
    join(defsPath, 'Things.xml'),
    `
      <Defs>
        <ThingDef Name="GunBase" Abstract="True">
          <label>gun base</label>
          <statBases><MaxHitPoints>100</MaxHitPoints></statBases>
        </ThingDef>
        <ThingDef ParentName="GunBase">
          <defName>OverrideMe</defName>
          <label>vanilla gun</label>
        </ThingDef>
        <ThingDef>
          <defName>VanillaOnly</defName>
          <label>vanilla only</label>
        </ThingDef>
        <ThingDef Name="SharedBase" Abstract="True">
          <label>core shared base</label>
        </ThingDef>
        <AlienRace.ThingDef_AlienRace ParentName="GunBase">
          <defName>TestAlienRace</defName>
          <label>namespace def inheriting across tags</label>
        </AlienRace.ThingDef_AlienRace>
      </Defs>
    `,
  )

  // mod dist: beta.mod/1.6/Defs overrides OverrideMe, adds ModOnly
  const modDefs = join(tempRoot, 'Mods/beta.mod/1.6/Defs')
  await mkdir(modDefs, { recursive: true })
  await write(
    join(modDefs, 'PatchDefs.xml'),
    `
      <Defs>
        <ThingDef ParentName="GunBase">
          <defName>OverrideMe</defName>
          <label>beta gun (overridden)</label>
        </ThingDef>
        <ThingDef MayRequire="some.mod">
          <defName>ModOnly</defName>
          <label>inactive in the profile: must be skipped</label>
        </ThingDef>
        <ThingDef MayRequire="beta.mod">
          <defName>ModConditional</defName>
          <label>active in the profile: indexed</label>
        </ThingDef>
        <ThingDef ParentName="GhostBase">
          <defName>Orphan</defName>
          <label>missing parent must not crash the build</label>
        </ThingDef>
        <ThingDef Name="SharedBase" Abstract="True">
          <label>beta shared base</label>
        </ThingDef>
      </Defs>
    `,
  )
  // duplicate defName+defType within the same mod: ZDupes.xml sorts after
  // PatchDefs.xml, so its OverrideMe must be dropped (first file wins)
  await write(
    join(tempRoot, 'Mods/beta.mod/1.6/Defs/ZDupes.xml'),
    `
      <Defs>
        <ThingDef ParentName="GunBase">
          <defName>OverrideMe</defName>
          <label>dupe gun (must be dropped)</label>
        </ThingDef>
        <ThingDef>
          <defName>UniqueFromDupes</defName>
          <label>unique</label>
        </ThingDef>
      </Defs>
    `,
  )
  // shadowed file: root Defs with the same relative path must be skipped
  await mkdir(join(tempRoot, 'Mods/beta.mod/Defs'), { recursive: true })
  await write(
    join(tempRoot, 'Mods/beta.mod/Defs/PatchDefs.xml'),
    `
      <Defs>
        <ThingDef>
          <defName>ShadowedDef</defName>
          <label>should not be indexed</label>
        </ThingDef>
      </Defs>
    `,
  )

  // mod dir absent from the manifest: the manifest is the single source of
  // truth for the effective file set, so the whole dir must be skipped
  await mkdir(join(tempRoot, 'Mods/ghost.mod/Defs'), { recursive: true })
  await write(
    join(tempRoot, 'Mods/ghost.mod/Defs/Ghost.xml'),
    `
      <Defs>
        <ThingDef>
          <defName>GhostDef</defName>
          <label>must not be indexed</label>
        </ThingDef>
      </Defs>
    `,
  )

  await write(join(tempRoot, 'Version.txt'), '1.6.4871')
  await write(join(tempRoot, 'Data/Core/About/About.xml'), '<ModMetaData><packageId>ludeon.rimworld</packageId></ModMetaData>')
  await write(join(tempRoot, 'Mods/beta.mod/About/About.xml'), '<ModMetaData><packageId>beta.mod</packageId></ModMetaData>')
  const profilePath = join(tempRoot, 'profile.json')
  await write(profilePath, JSON.stringify({ name: 'defs', base: 'core-only', mods: ['beta.mod'], autoOrder: false }))
  await syncProfile({ gameRoot: tempRoot, distRoot: join(tempRoot, 'dist'), profilePath, ilspyCmd: null })
})

afterAll(async () => {
  await rmTemp(tempRoot)
})

describe('sync XML indexing without patches', () => {
  test('resolves inherited content in a profile with no patches and preserves the authored XML', () => {
    const db = new Database(join(tempRoot, 'dist/index.db'), { readonly: true })
    try {
      const raw = getDefDetailsRows(db, 'OverrideMe', 'ThingDef', { view: 'raw', dup: 'all' })
      expect(raw).toHaveLength(2)
      expect(JSON.parse(raw[0].payload).statBases).toBeUndefined()
      const [final] = getDefDetailsRows(db, 'OverrideMe', 'ThingDef')
      expect(JSON.parse(final.payload).statBases.MaxHitPoints).toBe(100)
      expect(JSON.parse(final.changedBy!)).toEqual([])
    } finally {
      db.close()
    }
  })

  test('keeps both versions of an overridden def (no INSERT OR REPLACE)', () => {
    const db = new Database(join(tempRoot, 'dist/index.db'), { readonly: true })
    try {
      const rows = db
        .query<
          { defName: string; modId: number; loadOrder: number },
          { $name: string }
        >(
          'SELECT defName, modId, loadOrder FROM defs WHERE defName = $name ORDER BY loadOrder',
        )
        .all({ $name: 'OverrideMe' })
      expect(rows).toHaveLength(2)
      expect(rows[0]).toMatchObject({ modId: 1, loadOrder: 0 })
      expect(rows[1]).toMatchObject({ modId: 2, loadOrder: 1 })
    } finally {
      db.close()
    }
  })

  test('same-mod duplicate def keeps the first file (game AddAllInMods)', () => {
    const db = new Database(join(tempRoot, 'dist/index.db'), { readonly: true })
    try {
      const dupes = db
        .query<{ filePath: string; label: string | null }, { $name: string }>(
          'SELECT filePath, label FROM defs WHERE defName = $name AND modId = 2',
        )
        .all({ $name: 'OverrideMe' })
      // PatchDefs.xml < ZDupes.xml in byte order -> its row is kept
      expect(dupes).toHaveLength(1)
      expect(dupes[0]!.filePath).toBe('Mods/beta.mod/1.6/Defs/PatchDefs.xml')

      // the rest of ZDupes.xml is still indexed
      const unique = db
        .query<{ filePath: string }, { $name: string }>(
          'SELECT filePath FROM defs WHERE defName = $name',
        )
        .all({ $name: 'UniqueFromDupes' })
      expect(unique).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  test('effective search returns the highest loadOrder row with override count', () => {
    const db = new Database(join(tempRoot, 'dist/index.db'), { readonly: true })
    try {
      const rows = searchDefRows(db, 'OverrideMe', undefined, undefined, 10)
      expect(rows).toHaveLength(1)
      expect(rows[0]!.packageId).toBe('beta.mod')
      expect(rows[0]!.versions).toBe(2)
    } finally {
      db.close()
    }
  })

  test('indexes only effective files, with dist-relative paths', () => {
    const db = new Database(join(tempRoot, 'dist/index.db'), { readonly: true })
    try {
      const shadowed = db
        .query<{ defName: string }, { $name: string }>(
          'SELECT defName FROM defs WHERE defName = $name',
        )
        .all({ $name: 'ShadowedDef' })
      expect(shadowed).toHaveLength(0) // root Defs copy was shadowed by 1.6/

      const row = db
        .query<{ filePath: string }, { $name: string }>(
          'SELECT filePath FROM defs WHERE defName = $name',
        )
        .get({ $name: 'ModConditional' })
      expect(row?.filePath).toBe('Mods/beta.mod/1.6/Defs/PatchDefs.xml')
    } finally {
      db.close()
    }
  })

  test('skips defs whose MayRequire is unsatisfied in the profile (game: not loaded)', () => {
    const db = new Database(join(tempRoot, 'dist/index.db'), { readonly: true })
    try {
      const skipped = db
        .query<{ defName: string }, { $name: string }>(
          'SELECT defName FROM defs WHERE defName = $name',
        )
        .all({ $name: 'ModOnly' })
      expect(skipped).toHaveLength(0) // some.mod is not in the profile
    } finally {
      db.close()
    }
  })

  test('missing-parent defs index as roots instead of crashing the build', () => {
    const db = new Database(join(tempRoot, 'dist/index.db'), { readonly: true })
    try {
      const rows = db
        .query<{ payload: string }, { $name: string }>(
          'SELECT payload FROM final_defs WHERE defName = $name',
        )
        .all({ $name: 'Orphan' })
      expect(rows).toHaveLength(1)
      const final = JSON.parse(rows[0]!.payload)
      expect(final.label).toBe('missing parent must not crash the build')
      expect(final['@_ParentName']).toBeUndefined()
    } finally {
      db.close()
    }
  })

  test('skips dist mod dirs with no manifest entry (manifest is the source of truth)', () => {
    const db = new Database(join(tempRoot, 'dist/index.db'), { readonly: true })
    try {
      const rows = db
        .query<{ defName: string }, { $name: string }>(
          'SELECT defName FROM defs WHERE defName = $name',
        )
        .all({ $name: 'GhostDef' })
      expect(rows).toHaveLength(0)
    } finally {
      db.close()
    }
  })

  test('namespace-qualified def tags index with verbatim defType and cross-tag inheritance', () => {
    const db = new Database(join(tempRoot, 'dist/index.db'), { readonly: true })
    try {
      const rows = db
        .query<
          { defType: string; rawPayload: string; payload: string },
          { $name: string }
        >('SELECT d.defType, d.rawPayload, f.payload FROM defs d JOIN final_defs f USING(defName,defType) WHERE d.defName = $name')
        .all({ $name: 'TestAlienRace' })
      expect(rows).toHaveLength(1)
      // defType is the literal XML tag (game: GetTypeInAnyAssembly(node.Name))
      expect(rows[0]!.defType).toBe('AlienRace.ThingDef_AlienRace')

      // raw payload stays as authored
      const raw = JSON.parse(rows[0]!.rawPayload)
      expect(raw.statBases).toBeUndefined()

      // The final Def inherits from the ThingDef @Name template across tags
      // (registry is keyed by @Name only, game XmlInheritance.GetBestParentFor)
      const final = JSON.parse(rows[0]!.payload)
      expect(final.statBases.MaxHitPoints).toBe(100)
      expect(final.label).toBe('namespace def inheriting across tags')
      expect(final['@_ParentName']).toBeUndefined()

      // reachable through the repo API with the namespace defType
      const details = getDefDetailsRows(db, 'TestAlienRace', 'AlienRace.ThingDef_AlienRace')
      expect(details).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  test('resolves inheritance across the load-order-sorted corpus', () => {
    const db = new Database(join(tempRoot, 'dist/index.db'), { readonly: true })
    try {
      const rows = getDefDetailsRows(db, 'OverrideMe', 'ThingDef')
      expect(rows).toHaveLength(1)
      const final = JSON.parse(rows[0]!.payload)
      // statBases inherited from the abstract parent defined in Core
      expect(final.statBases.MaxHitPoints).toBe(100)
      expect(final.label).toBe('beta gun (overridden)')
    } finally {
      db.close()
    }
  })
})
