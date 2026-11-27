import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { getDefDetails } from '../../src/tools/get-def-details'
import { ensureSchema } from '../../src/db/schema'
import { replaceMods } from '../../src/repositories/mods-repo'
import { insertRawDefs, insertFinalDefs } from '../../src/repositories/defs-repo'

let db: Database

beforeAll(() => {
  db = new Database(':memory:')
  ensureSchema(db)

  replaceMods(db, [
    {
      packageId: 'ludeon.rimworld',
      name: 'Core',
      source: 'builtin',
      assetPath: '',
      loadOrder: 0,
      inProfile: true,
      activeFolders: null,
      warnings: [],
      dataCategory: null,
    },
    {
      packageId: 'beta.mod',
      name: 'Beta',
      source: 'workshop',
      assetPath: 'Mods/beta.mod',
      loadOrder: 2,
      inProfile: true,
      activeFolders: null,
      warnings: [],
      dataCategory: null,
    },
  ])

  const defRow = (modId: number, loadOrder: number, label: string) => ({
    defName: 'TestGun',
    defType: 'ThingDef',
    modId,
    loadOrder,
    label: null,
    filePath: modId === 1 ? 'Defs/Core/Guns.xml' : 'Mods/beta.mod/Defs/Guns.xml',
    rawPayload: JSON.stringify({
      '@_ParentName': 'BaseGun',
      defName: 'TestGun',
      label,
    }),
  })

  insertRawDefs(db, [
    defRow(1, 0, 'vanilla gun'),
    defRow(2, 2, 'beta gun'),
    ...['BodyDef', 'ThingDef'].map(defType => ({
      defName: 'SharedName',
      defType,
      modId: 1,
      loadOrder: 0,
      label: null,
      filePath: 'Defs/Core/Shared.xml',
      rawPayload: JSON.stringify({ defName: 'SharedName' }),
    })),
  ])
  insertFinalDefs(db, [
    {
      defName: 'TestGun', defType: 'ThingDef', modId: 2, loadOrder: 2, filePath: 'Mods/beta.mod/Defs/Guns.xml',
      label: 'patched gun', changedBy: [2],
      payload: JSON.stringify({ defName: 'TestGun', label: 'patched gun', alwaysHaulable: true, comps: { li: [{ compClass: 'X' }] } }),
    },
    ...['BodyDef', 'ThingDef'].map(defType => ({
      defName: 'SharedName', defType, modId: 1, loadOrder: 0, filePath: 'Defs/Core/Shared.xml',
      label: null, changedBy: [], payload: JSON.stringify({ defName: 'SharedName' }),
    })),
  ])
})

afterAll(() => db.close())

describe('get-def-details: view=patched', () => {
  test('renders the patched payload with its Patched by line', () => {
    const result = getDefDetails(db, 'TestGun', 'ThingDef', { view: 'patched' })
    const text = result.content[0].text as string

    expect(text).toContain('Authored [ThingDef]: ludeon.rimworld → beta.mod')
    expect(text).toContain('Patched by: beta.mod')
    expect(text).toContain('<label>patched gun</label>')
    expect(text).toContain('<compClass>X</compClass>')

    expect(result.structuredContent!.defs[0]).toMatchObject({
      packageId: 'beta.mod',
      patchedBy: ['beta.mod'],
    })
  })

  test('a raw-only row is available explicitly and absent from the default view', () => {
    insertRawDefs(db, [{
      defName: 'Removed', defType: 'BodyDef', modId: 1, loadOrder: 0,
      filePath: 'Defs/Core/Body.xml', label: null, rawPayload: '{"defName":"Removed"}',
    }])
    expect(getDefDetails(db, 'Removed').isError).toBe(true)
    expect(getDefDetails(db, 'Removed', 'BodyDef', { view: 'raw' }).structuredContent!.defs).toHaveLength(1)
  })

  test('unknown defs in patched view still error out', () => {
    const result = getDefDetails(db, 'MissingDef', 'ThingDef', { view: 'patched' })
    expect(result.isError).toBe(true)
  })
})

describe('get-def-details', () => {
  test('returns an MCP error when the Def is missing', () => {
    const result = getDefDetails(db, 'MissingDef')

    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('not found')
  })

  test('not-found suggests near-name defs (did-you-mean)', () => {
    const result = getDefDetails(db, 'TestGu')
    const text = result.content[0].text as string

    expect(result.isError).toBe(true)
    expect(text).toContain('not found')
    expect(text).toContain('Did you mean: TestGun (ThingDef, beta.mod)')
  })

  test('wrong defType still suggests the def (no type filter on did-you-mean)', () => {
    const text = getDefDetails(db, 'TestGun', 'NotARealDefType').content[0]
      .text as string

    expect(text).toContain('Did you mean: TestGun (ThingDef, beta.mod)')
  })

  test('did-you-mean lists at most five candidates', () => {
    insertFinalDefs(
      db,
      ['A', 'B', 'C', 'D', 'E', 'F'].map(s => ({
        defName: `DidYouMean_${s}`,
        defType: 'ThingDef',
        modId: 1,
        loadOrder: 0,
        label: null,
        filePath: 'Defs/Core/Guns.xml',
        changedBy: [], payload: '{}',
      })),
    )

    const text = getDefDetails(db, 'DidYouMean').content[0].text as string

    expect(text).toContain('DidYouMean_A (ThingDef, ludeon.rimworld)')
    expect(text).toContain('DidYouMean_E (ThingDef, ludeon.rimworld)')
    expect(text).not.toContain('DidYouMean_F')
  })

  test('not-found without candidates keeps the plain error text', () => {
    const result = getDefDetails(db, 'ZZZ_No_Such_Def')

    expect(result.isError).toBe(true)
    expect(result.content[0].text).toBe(
      `Def \`ZZZ_No_Such_Def\` not found. Try using 'search_source' to verify the exact name.`,
    )
  })

  test('renders authored and final views', () => {
    const raw = getDefDetails(db, 'TestGun', 'ThingDef', { view: 'raw' }).content[0]
      .text as string
    const final = getDefDetails(db, 'TestGun', 'ThingDef').content[0].text as string

    expect(raw).toContain('ParentName="BaseGun"')
    expect(raw).not.toContain('<alwaysHaulable>true</alwaysHaulable>')
    expect(final).toContain('<alwaysHaulable>true</alwaysHaulable>')
  })

  test('renders every Def when a name is shared across types', () => {
    const text = getDefDetails(db, 'SharedName').content[0].text as string

    expect(text).toContain('<BodyDef>')
    expect(text).toContain('<ThingDef>')
  })

  test('shows the override lineage for the effective version', () => {
    const text = getDefDetails(db, 'TestGun', 'ThingDef').content[0].text as string

    expect(text).toContain(
      'Authored [ThingDef]: ludeon.rimworld → beta.mod',
    )
    expect(text).toContain('<label>patched gun</label>')
  })

  test('states a single-source lineage without overrides', () => {
    const text = getDefDetails(db, 'SharedName', 'BodyDef').content[0].text as string

    expect(text).toContain('Effective [ludeon.rimworld] (loadOrder 0)')
  })

  test('dup=all lists every mod version along the chain', () => {
    const text = getDefDetails(db, 'TestGun', 'ThingDef', { view: 'raw', dup: 'all' }).content[0]
      .text as string

    expect(text).toContain('[ludeon.rimworld] (loadOrder 0)')
    expect(text).toContain('<label>vanilla gun</label>')
    expect(text).toContain('[beta.mod] (loadOrder 2)')
    expect(text).toContain('<label>beta gun</label>')
  })

  test('mod filter narrows to one defining mod but keeps the global lineage', () => {
    const text = getDefDetails(db, 'TestGun', 'ThingDef', {
      view: 'raw', dup: 'all',
      mod: 'ludeon.rimworld',
    }).content[0].text as string

    expect(text).toContain('<label>vanilla gun</label>')
    expect(text).not.toContain('beta gun')
    // The mod filter narrows the XML sections and leaves the authored chain complete.
    expect(text).toContain(
      'Authored [ThingDef]: ludeon.rimworld → beta.mod',
    )
  })

  test('returns structuredContent alongside the text rendering', () => {
    const result = getDefDetails(db, 'TestGun', 'ThingDef', { view: 'raw', dup: 'all' })

    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toEqual({
      lineage: [
        { defType: 'ThingDef', packageId: 'ludeon.rimworld', loadOrder: 0 },
        { defType: 'ThingDef', packageId: 'beta.mod', loadOrder: 2 },
      ],
      defs: [
        {
          defType: 'ThingDef',
          packageId: 'ludeon.rimworld',
          loadOrder: 0,
          filePath: 'Defs/Core/Guns.xml',
          xml: expect.stringContaining('<label>vanilla gun</label>'),
        },
        {
          defType: 'ThingDef',
          packageId: 'beta.mod',
          loadOrder: 2,
          filePath: 'Mods/beta.mod/Defs/Guns.xml',
          xml: expect.stringContaining('<label>beta gun</label>'),
        },
      ],
    })
  })
})
