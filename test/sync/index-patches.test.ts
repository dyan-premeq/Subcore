import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { write } from 'bun'
import { Database } from 'bun:sqlite'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syncProfile } from '../../src/sync/profile'
import { getDefDetailsRows } from '../../src/repositories/defs-repo'
import { countPatchOpsByStatus, searchPatchOps } from '../../src/repositories/patches-repo'
import { getDefDetails } from '../../src/tools/get-def-details'
import { searchDefs } from '../../src/tools/search-defs'
import { searchPatches } from '../../src/tools/search-patches'
import { findRefs } from '../../src/tools/find-refs'
import { PathSandbox } from '../../src/utils/path-sandbox'
import { rmTemp } from '../helpers/fs'

let tempRoot: string
let dbPath: string

beforeAll(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'rimsage-index-patches-'))
  dbPath = join(tempRoot, 'dist/index.db')

  // vanilla: Core defs + a Core patch (DLC ship patches too)
  const defsDir = join(tempRoot, 'Data/Core/Defs')
  const patchesDir = join(tempRoot, 'Data/Core/Patches')
  await mkdir(defsDir, { recursive: true })
  await mkdir(patchesDir, { recursive: true })

  await write(
    join(defsDir, 'Things.xml'),
    `
    <Defs>
      <ThingDef Name="GunBase" Abstract="True">
        <statBases><MaxHitPoints>100</MaxHitPoints></statBases>
      </ThingDef>
      <ThingDef ParentName="MidGun">
        <defName>Revolver</defName>
        <label>revolver</label>
      </ThingDef>
      <ThingDef Name="MidGun" ParentName="GunBase" Abstract="True" />
      <PawnKindDef><defName>Pawn</defName></PawnKindDef>
      <ThingDef><defName>Duplicate</defName><old/></ThingDef>
      <ThingDef><defName>Deleted</defName></ThingDef>
      <ThingDef><defName>Original</defName></ThingDef>
      <ThingDef><defName>Anchor</defName></ThingDef>
      <ThingDef>
        <defName>Pawn</defName>
        <comps><li><compClass>OldComp</compClass></li></comps>
      </ThingDef>
    </Defs>
    `,
  )
  // vanilla patch patches an abstract def: the child's patched view must
  // inherit the patched content (inheritance runs AFTER patches)
  await write(
    join(patchesDir, 'CorePatch.xml'),
    `
    <Patch>
      <Operation Class="PatchOperationAdd">
        <xpath>Defs/ThingDef[@Name="GunBase"]</xpath>
        <value><thingClass>PatchedClass</thingClass></value>
      </Operation>
    </Patch>
    `,
  )

  // mod: root-level Patches folder (legacy layout, no version folder)
  const modPatches = join(tempRoot, 'Mods/beta.mod/Patches')
  const modDefs = join(tempRoot, 'Mods/beta.mod/Defs')
  await mkdir(modPatches, { recursive: true })
  await mkdir(modDefs, { recursive: true })

  await write(
    join(modPatches, 'PatchMain.xml'),
    `
    <Patch>
      <Operation Class="PatchOperationreplace">
        <xpath>Defs/ThingDef[defName="Pawn"]/comps</xpath>
        <value>
          <comps>
            <li><compClass>NewComp</compClass></li>
            <li><compClass>AnotherComp</compClass></li>
          </comps>
        </value>
      </Operation>
      <Operation Class="PatchOperationAdd">
        <xpath>/Defs</xpath>
        <value><RecipeDef><defName>PatchRecipe</defName><label>patch-made</label></RecipeDef></value>
      </Operation>
      <Operation Class="PatchOperationAdd">
        <xpath>Defs/ThingDef[@Name="MidGun"]</xpath><value><midField>mid</midField></value>
      </Operation>
      <Operation Class="PatchOperationAdd">
        <xpath>Defs/ThingDef[defName="Duplicate" and old]</xpath><value><obsolete/></value>
      </Operation>
      <Operation Class="PatchOperationInsert">
        <xpath>Defs/ThingDef[defName="Anchor"]</xpath>
        <value><ThingDef><defName>Inserted</defName></ThingDef></value>
      </Operation>
      <Operation Class="PatchOperationReplace">
        <xpath>Defs/ThingDef[defName="Original"]</xpath>
        <value><ThingDef><defName>Replacement</defName></ThingDef></value>
      </Operation>
      <Operation Class="PatchOperationRemove"><xpath>Defs/ThingDef[defName="Deleted"]</xpath></Operation>
      <Operation Class="PatchOperationTest">
        <xpath>Defs/ThingDef[defName="DoesNotExist"]</xpath>
      </Operation>
    </Patch>
    `,
  )
  // same-mod duplicate defName: first file wins (game DefDatabase semantics)
  await write(
    join(modDefs, 'Dupes.xml'),
    `
    <Defs>
      <ThingDef><defName>ModThing</defName><label>first</label></ThingDef>
      <RecipeDef><defName>PatchRecipe</defName><label>original beta recipe</label></RecipeDef>
      <ThingDef><defName>Inserted</defName><label>original beta thing</label></ThingDef>
      <ThingDef MayRequire="not.active.mod"><defName>MayRequireGated</defName></ThingDef>
    </Defs>
    `,
  )
  await write(
    join(modDefs, 'ZDupes.xml'),
    `
    <Defs><ThingDef><defName>ModThing</defName><label>second (dropped)</label></ThingDef></Defs>
    `,
  )

  await write(join(tempRoot, 'Version.txt'), '1.7')
  await write(join(tempRoot, 'Data/Core/About/About.xml'), '<ModMetaData><packageId>ludeon.rimworld</packageId></ModMetaData>')
  await write(join(tempRoot, 'Mods/beta.mod/About/About.xml'), '<ModMetaData><packageId>beta.mod</packageId></ModMetaData>')
  await write(join(tempRoot, 'Mods/late.mod/About/About.xml'), '<ModMetaData><packageId>late.mod</packageId></ModMetaData>')
  await write(join(tempRoot, 'Mods/late.mod/Defs/Late.xml'), `
    <Defs>
      <ThingDef><defName>Duplicate</defName></ThingDef>
      <RecipeDef><defName>PatchRecipe</defName><label>authored recipe</label></RecipeDef>
    </Defs>`)
  await write(join(tempRoot, 'Mods/late.mod/Patches/Labels.xml'), `
    <Patch><Operation Class="PatchOperationReplace">
      <xpath>Defs/ThingDef[defName="Revolver"]/label</xpath><value><label>final revolver label</label></value>
    </Operation></Patch>`)
  const profilePath = join(tempRoot, 'profile.json')
  await write(profilePath, JSON.stringify({ name: 'patches', base: 'core-only', mods: ['beta.mod', 'late.mod'], autoOrder: false }))
  await syncProfile({ gameRoot: tempRoot, distRoot: join(tempRoot, 'dist'), profilePath, ilspyCmd: null })
})

afterAll(async () => {
  await rmTemp(tempRoot)
})

describe('sync XML patch evaluation', () => {
  test('writes patch_ops rows with targetDefs backfilled', () => {
    const db = new Database(dbPath, { readonly: true })
    const rows = searchPatchOps(db, { defName: 'Pawn' })
    db.close()

    expect(rows).toHaveLength(1)
    const row = rows[0]!
    expect(row.packageId).toBe('beta.mod')
    expect(row.opClass).toBe('patchoperationreplace')
    expect(JSON.parse(row.targetDefs)).toEqual(['Pawn'])
    expect(row.status).toBe('applied')
  })

  test('records no-match and vanilla patches alike', () => {
    const db = new Database(dbPath, { readonly: true })
    const stats = Object.fromEntries(countPatchOpsByStatus(db).map(r => [r.status, r.n]))
    const coreOps = searchPatchOps(db, { packageId: 'ludeon.rimworld' })
    db.close()

    expect(stats).toMatchObject({ applied: 9, 'no-match': 1 })
    // vanilla Core patch ops land in the table with the builtin mod row
    expect(coreOps).toHaveLength(1)
    expect(coreOps[0]!.xpath).toContain('GunBase')
  })

  test('patched view: patched comps replace the originals', () => {
    const db = new Database(dbPath, { readonly: true })
    const rows = getDefDetailsRows(db, 'Pawn', 'ThingDef')
    db.close()

    expect(rows).toHaveLength(1)
    const payload = JSON.parse(rows[0]!.payload)
    expect(payload.comps.li.map((li: any) => li.compClass)).toEqual(['NewComp', 'AnotherComp'])
    expect(JSON.parse(rows[0]!.changedBy!)).toEqual([2])
  })

  test('patched view: patching an abstract def flows into children (patch before inheritance)', () => {
    const db = new Database(dbPath, { readonly: true })
    const rows = getDefDetailsRows(db, 'Revolver')
    db.close()

    expect(rows).toHaveLength(1)
    const payload = JSON.parse(rows[0]!.payload)
    expect(payload.thingClass).toBe('PatchedClass') // inherited from patched GunBase
    expect(payload.statBases.MaxHitPoints).toBe(100)
    expect(payload.midField).toBe('mid')
    expect(payload.label).toBe('final revolver label')
    expect(JSON.parse(rows[0].changedBy!)).toEqual([1, 2, 3])
  })

  test('patch-added defs override everything (DefDatabase patch-def semantics)', () => {
    const db = new Database(dbPath, { readonly: true })
    const rows = getDefDetailsRows(db, 'PatchRecipe')
    db.close()

    expect(rows).toHaveLength(1)
    expect(JSON.parse(rows[0]!.payload).label).toBe('patch-made')
  })

  test('attribution belongs to the surviving node, across types and across versions of one type', () => {
    const db = new Database(dbPath, { readonly: true })
    try {
      const { defs } = getDefDetails(db, 'Pawn').structuredContent!
      expect(defs.map(row => [row.defType, row.patchedBy])).toEqual([
        ['PawnKindDef', []], ['ThingDef', ['beta.mod']],
      ])
      expect(getDefDetails(db, 'Duplicate').structuredContent!.defs[0]).toMatchObject({
        packageId: 'late.mod', patchedBy: [],
      })
      expect(getDefDetails(db, 'Anchor').structuredContent!.defs[0].patchedBy).toEqual([])
    } finally {
      db.close()
    }
  })

  test('all three operations credit and reverse-index the defs they introduce', async () => {
    const db = new Database(dbPath, { readonly: true })
    try {
      for (const [name, opClass] of [
        ['PatchRecipe', 'patchoperationadd'], ['Inserted', 'patchoperationinsert'], ['Replacement', 'patchoperationreplace'],
      ]) {
        const src = { packageId: 'beta.mod', loadOrder: 1, filePath: 'Mods/beta.mod/Patches/PatchMain.xml' }
        const detail = getDefDetails(db, name)
        expect(detail.structuredContent!.defs[0]).toMatchObject({ ...src, patchedBy: ['beta.mod'] })
        expect(searchDefs(db, name).structuredContent.results[0].packageId).toBe(src.packageId)
        const ops = searchPatches(db, { defName: name }).structuredContent!.results
        expect(ops).toHaveLength(1)
        expect(ops[0]).toMatchObject({ packageId: src.packageId, filePath: src.filePath, opClass })
        const refs = await findRefs(db, new PathSandbox(join(tempRoot, 'dist/assets')), name)
        expect(refs.structuredContent.defs).toHaveLength(1)
        expect(refs.structuredContent.defs[0]).toMatchObject(src)
      }
    } finally {
      db.close()
    }
  })

  test('search uses final labels and the authored view keeps removed and replaced definitions', async () => {
    const db = new Database(dbPath, { readonly: true })
    try {
      expect(searchDefs(db, 'final revolver label').structuredContent.results[0].defName).toBe('Revolver')
      expect(searchDefs(db, 'authored recipe').structuredContent.total).toBe(0)
      expect(searchDefs(db, 'authored recipe', undefined, undefined, 20, 'all').structuredContent.results[0].packageId).toBe('late.mod')
      for (const name of ['Deleted', 'Original']) {
        expect(getDefDetails(db, name).isError).toBe(true)
        expect(getDefDetails(db, name, undefined, { view: 'raw' }).structuredContent!.defs).toHaveLength(1)
        expect(searchDefs(db, name).structuredContent.total).toBe(0)
        const refs = await findRefs(db, new PathSandbox(join(tempRoot, 'dist/assets')), name)
        expect(refs.structuredContent.defs).toEqual([])
        expect(refs.structuredContent.patches).toHaveLength(1)
      }
    } finally {
      db.close()
    }
  })

  test('same-mod duplicate defName keeps the first; MayRequire-pruned defs stay out', () => {
    const db = new Database(dbPath, { readonly: true })
    const modThing = getDefDetailsRows(db, 'ModThing')
    const gated = getDefDetailsRows(db, 'MayRequireGated')
    db.close()

    expect(modThing).toHaveLength(1)
    expect(JSON.parse(modThing[0]!.payload).label).toBe('first')
    expect(gated).toHaveLength(0)
  })
})
