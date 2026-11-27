import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { write } from 'bun'
import { Database } from 'bun:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { searchSource, searchSourceImpl } from '../../src/tools/search-source'
import { ensureSchema } from '../../src/db/schema'
import { indexSourceFiles } from '../../src/sync/source-index'
import { PathSandbox } from '../../src/utils/path-sandbox'

const indexFixture = (db: Database, dir: string) =>
  indexSourceFiles(db, [{ dir, prefix: '' }], [], true)

describe('search-source', () => {
  let testDir: string
  let sandbox: PathSandbox
  let db: Database

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'rimsage-search-source-'))
    sandbox = new PathSandbox(testDir)
    db = new Database(':memory:')
    ensureSchema(db)
    await indexFixture(db, testDir)
  })

  afterEach(async () => {
    db.close()
    await rm(testDir, { recursive: true, force: true })
  })

  test('supports case-sensitive and case-insensitive searches', async () => {
    await write(join(testDir, 'test.ts'), 'Hello\nhello')
    await indexFixture(db, testDir)

    const insensitive = await searchSourceImpl(db, sandbox, 'hello')
    const sensitive = await searchSourceImpl(db, sandbox, 'hello', true)

    expect(insensitive.output).toContain('Hello')
    expect(insensitive.output).toContain('hello')
    expect(sensitive.output).not.toContain('Hello')
    expect(sensitive.output).toContain('hello')
  })

  test('filters results by file pattern', async () => {
    await write(join(testDir, 'test.ts'), 'needle')
    await write(join(testDir, 'test.js'), 'needle')
    await indexFixture(db, testDir)

    const result = await searchSourceImpl(db, sandbox, 'needle', false, '*.ts')

    expect(result.output).toContain('test.ts')
    expect(result.output).not.toContain('test.js')
  })

  test('returns an empty-result message echoing the query and scope', async () => {
    await write(join(testDir, 'test.ts'), 'content')
    await indexFixture(db, testDir)

    const text = (await searchSource(db, sandbox, 'missing')).content[0].text

    expect(text).toBe(`No matches for /missing/ in scope 'all'`)
  })

  test('empty result echoes file_pattern without the glob note for a bare pattern', async () => {
    await write(join(testDir, 'test.ts'), 'content')
    await indexFixture(db, testDir)

    const text = (await searchSource(db, sandbox, 'missing', false, '*.ts')).content[0]
      .text as string

    expect(text).toBe(`No matches for /missing/ in scope 'all', file_pattern '*.ts'`)
  })

  test('single-star glob crossing "/" gets the gitignore-semantics note', async () => {
    const text = (await searchSource(db, sandbox, 'missing', false, 'Mods/m1/*')).content[0]
      .text as string

    expect(text).toBe(
      `No matches for /missing/ in scope 'all', file_pattern 'Mods/m1/*'\n` +
        `Note: globs use gitignore semantics — a single '*' does not cross '/'; to limit to one mod use scope:'<packageId>' instead.`,
    )
  })

  test('double-star glob does not get the gitignore-semantics note', async () => {
    const text = (
      await searchSource(db, sandbox, 'missing', false, 'Mods/m1/**', { scope: 'vanilla' })
    ).content[0].text as string

    expect(text).toBe(`No matches for /missing/ in scope 'vanilla', file_pattern 'Mods/m1/**'`)
  })

  test('limits output by result count', async () => {
    const content = Array.from({ length: 450 }, (_, i) => `hit ${i}`).join('\n')
    await write(join(testDir, 'many.txt'), content)
    await indexFixture(db, testDir)

    const text = (await searchSource(db, sandbox, 'hit')).content[0].text

    expect(text).toContain('[TRUNCATED] Showing 400/')
  })

  test('a smaller limit caps result lines and the truncation hint reports it', async () => {
    const content = Array.from({ length: 450 }, (_, i) => `hit ${i}`).join('\n')
    await write(join(testDir, 'many.txt'), content)
    await indexFixture(db, testDir)

    const text = (
      await searchSource(db, sandbox, 'hit', false, undefined, { limit: 30 })
    ).content[0].text as string

    // line-based like the 400 cap: rg's --heading filename line takes a slot
    expect(text).toContain('[TRUNCATED] Showing 30/451 results.')
    const resultLines = text.split(/\r?\n/).filter(line => line.includes('hit '))
    expect(resultLines).toHaveLength(29)
  })

  test('limits output by byte size', async () => {
    await write(join(testDir, 'large.txt'), 'x'.repeat(120 * 1024))
    await indexFixture(db, testDir)

    const text = (await searchSource(db, sandbox, 'x')).content[0].text
    const output = text.split('\n\n[TRUNCATED]')[0]

    expect(text).toContain('[TRUNCATED] Output size exceeded 100KB.')
    expect(new TextEncoder().encode(output).byteLength).toBeLessThanOrEqual(
      100 * 1024,
    )
  })

  test('propagates invalid regular expressions', async () => {
    await write(join(testDir, 'test.ts'), 'hello')
    await indexFixture(db, testDir)

    expect(searchSource(db, sandbox, '[abc')).rejects.toThrow()
  })

  test('FTS path matches a fragment inside one token; case-sensitive query misses', async () => {
    await write(join(testDir, 'Defs', 'Races.xml'), '<alienrefugeekinds>2</alienrefugeekinds>')
    await indexFixture(db, testDir)

    const hit = await searchSourceImpl(db, sandbox, 'refugee')
    expect(hit.output).toContain('alienrefugeekinds')

    const sensitiveMiss = await searchSourceImpl(db, sandbox, 'Refugee', true)
    expect(sensitiveMiss.output).toBe('')
  })

  test('a plain identifier (FTS path) and its regex equivalent (rg path) agree line by line', async () => {
    await write(join(testDir, 'Defs', 'a.txt'), 'hello world\nnope\nsay HELLO\n')
    await indexFixture(db, testDir)

    // compared after the wrapper's heading normalization: Windows rg emits
    // backslash separators, the FTS path emits posix
    const fts = await searchSource(db, sandbox, 'hello', false, undefined, { scope: 'vanilla' })
    const viaRg = await searchSource(db, sandbox, '(?:hello)', false, undefined, {
      scope: 'vanilla',
    })

    expect(fts.content[0].text!.split('\n')).toEqual(viaRg.content[0].text!.split('\n'))
  })

  test('FTS path stops reading files once the output passes 100KB', async () => {
    await write(join(testDir, 'big1.txt'), 'x'.repeat(60 * 1024))
    await write(join(testDir, 'big2.txt'), 'x'.repeat(60 * 1024))
    await indexFixture(db, testDir)

    const text = (await searchSource(db, sandbox, 'x')).content[0].text as string

    expect(text).toContain('[TRUNCATED] Output size exceeded 100KB.')
  })
})

describe('search-source scope', () => {
  let testDir: string
  let sandbox: PathSandbox
  let db: Database

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'rimsage-scope-'))
    sandbox = new PathSandbox(testDir)
    await write(join(testDir, 'Defs', 'vanilla.xml'), 'target_vanilla')
    await write(join(testDir, 'Mods/m1/1.6/Defs/active.xml'), 'target_mod_active')
    await write(join(testDir, 'Mods/m1/1.5/Defs/old.xml'), 'target_mod_old')
    await write(join(testDir, 'Mods/m1/Defs/shadowed.xml'), 'target_mod_shadowed')
    db = new Database(':memory:')
    ensureSchema(db)
    await indexFixture(db, testDir)
  })

  afterEach(async () => {
    db.close()
    await rm(testDir, { recursive: true, force: true })
  })

  test('scope=vanilla searches only game Defs/Patches/Source', async () => {
    await write(join(testDir, 'Patches', 'vanilla_patch.xml'), 'target_vanilla_patch')
    await indexFixture(db, testDir)
    const result = await searchSourceImpl(db, sandbox, 'target_', false, undefined, {
      scope: 'vanilla',
    })
    expect(result.output).toContain('vanilla.xml')
    expect(result.output).toContain('vanilla_patch.xml')
    expect(result.output).not.toContain('Mods')
  })

  test('scope=mods searches only imported mods', async () => {
    const result = await searchSourceImpl(db, sandbox, 'target_', false, undefined, {
      scope: 'mods',
    })
    expect(result.output).toContain('active.xml')
    expect(result.output).not.toContain('vanilla.xml')
  })

  test('scope=packageId searches one mod; unknown ids yield guidance with isError', async () => {
    const result = await searchSourceImpl(db, sandbox, 'target_', false, undefined, {
      scope: 'm1',
    })
    expect(result.output).toContain('active.xml')
    expect(result.output).not.toContain('vanilla.xml')

    const unknown = await searchSourceImpl(db, sandbox, 'target_', false, undefined, {
      scope: 'nope.mod',
    })
    expect(unknown.guidance).toContain('nope.mod')

    const mcpResp = await searchSource(db, sandbox, 'target_', false, undefined, {
      scope: 'nope.mod',
    })
    expect(mcpResp.isError).toBe(true)
    expect(mcpResp.content[0].text).toContain('nope.mod')
  })

  test('scope "Mods/<packageId>" (any case) resolves like the bare packageId', async () => {
    const bare = await searchSourceImpl(db, sandbox, 'target_', false, undefined, {
      scope: 'm1',
    })
    expect(bare.output).toContain('active.xml')

    const sorted = (s: string) => s.split('\n').sort().join('\n')
    for (const scope of ['Mods/m1', 'mods/m1', 'MODS/m1']) {
      const prefixed = await searchSourceImpl(db, sandbox, 'target_', false, undefined, { scope })
      expect(sorted(prefixed.output)).toBe(sorted(bare.output))
    }
  })

  test('unknown scope guidance lists the four valid forms', async () => {
    const unknown = await searchSourceImpl(db, sandbox, 'target_', false, undefined, {
      scope: 'Source',
    })
    expect(unknown.guidance).toContain('Unknown scope "Source"')
    expect(unknown.guidance).toContain('Valid:')
    expect(unknown.guidance).toContain("'all'")
    expect(unknown.guidance).toContain("'vanilla'")
    expect(unknown.guidance).toContain("'mods'")
    expect(unknown.guidance).toContain('packageId')
    expect(unknown.guidance).not.toContain('dist/')
  })

  test('loaded_only=true excludes non-active version folders, shadowed files, and preserves scope guidance', async () => {
    const manifest = {
      generatedAt: '',
      gameVersion: '1.6',
      profile: { name: 't', base: 'all-dlc' as const, mods: ['m1'], autoOrder: true },
      mods: [
        {
          packageId: 'm1',
          name: 'm1',
          source: 'local' as const,
          rootPath: '/mods/m1',
          assetPath: 'Mods/m1',
          loadOrder: 1,
          inProfile: true,
          supportedVersions: [],
          loadFolders: {},
          versionDirs: ['1.5'],
          dependencies: [],
          loadAfter: [],
          loadBefore: [],
          incompatibleWith: [],
          warnings: [],
          activeFolders: ['1.6', '.'],
          effectiveFiles: ['1.6/Defs/active.xml'],
          shadowedFiles: [process.platform === 'win32' ? 'defs/SHADOWED.xml' : 'Defs/shadowed.xml'],
          issues: [],
        },
      ],
      discoveredNotInProfile: [
        {
          packageId: 'unloaded.mod',
          name: 'Unloaded',
          source: 'workshop' as const,
          rootPath: '/workshop/unloaded',
          supportedVersions: ['1.6'],
          loadFolders: {},
          versionDirs: [],
          dependencies: [],
          loadAfter: [],
          loadBefore: [],
          incompatibleWith: [],
          warnings: [],
        },
      ],
    }

    const loaded = await searchSourceImpl(db, sandbox, 'target_mod', false, undefined, {
      scope: 'mods',
      loadedOnly: true,
      manifest,
    })
    expect(loaded.output).toContain('active.xml')
    expect(loaded.output).not.toContain('old.xml')
    expect(loaded.output).not.toContain('shadowed.xml')

    const regex = await searchSourceImpl(db, sandbox, 'target_mod_(active|shadowed)', false, '*.xml', {
      scope: 'mods', loadedOnly: true, manifest,
    })
    expect(regex.output).toContain('active.xml')
    expect(regex.output).not.toContain('shadowed.xml')

    // loaded_only=true preserves unknown-scope, non-profile-mod, and missing-Mods guidance
    const unknownLoaded = await searchSource(db, sandbox, 'target_', false, undefined, {
      scope: 'nope.mod', loadedOnly: true, manifest,
    })
    expect(unknownLoaded.isError).toBe(true)
    expect(unknownLoaded.content[0].text).toContain('Unknown scope "nope.mod"')

    const inactiveLoaded = await searchSource(db, sandbox, 'target_', false, undefined, {
      scope: 'unloaded.mod', loadedOnly: true, manifest,
    })
    expect(inactiveLoaded.isError).toBe(true)
    expect(inactiveLoaded.content[0].text).toContain('not in the active profile')
    expect(inactiveLoaded.content[0].text).toContain('loaded_only=false')

    const empty = await searchSourceImpl(db, sandbox, 'target_.*', false, undefined, {
      scope: 'mods', loadedOnly: true, manifest: { ...manifest, mods: [] },
    })
    expect(empty).toEqual({ output: '', exceededOutputLimit: false })

    await rm(join(testDir, 'Mods'), { recursive: true, force: true })
    const noModsLoaded = await searchSource(db, sandbox, 'target_', false, undefined, {
      scope: 'mods', loadedOnly: true, manifest: { ...manifest, mods: [] },
    })
    expect(noModsLoaded.isError).toBe(true)
    expect(noModsLoaded.content[0].text).toContain('No mods imported yet')

    // restore Mods/m1 fixtures for remaining checks in this test
    await write(join(testDir, 'Mods/m1/1.6/Defs/active.xml'), 'target_mod_active')
    await write(join(testDir, 'Mods/m1/1.5/Defs/old.xml'), 'target_mod_old')
    await write(join(testDir, 'Mods/m1/Defs/shadowed.xml'), 'target_mod_shadowed')

    for (const [folder, name] of [
      ['1.7', 'Direct'], ['1.7/Biotech', 'InactiveChild'],
      ['1.6/Released', 'Nested'], ['1.6', 'InactiveParent'], ['Old', 'Old'],
    ]) {
      await write(join(testDir, 'Mods/m1', folder, 'Source', name + '.cs'), 'needle')
    }
    await write(join(testDir, 'Mods/m1/1.7/Defs/Other.xml'), 'needle')
    await indexFixture(db, testDir)
    manifest.mods[0].activeFolders = ['1.7', '1.6/Released']
    for (const query of ['needle', 'need(le)']) {
      const result = await searchSourceImpl(db, sandbox, query, false, '*.cs', {
        scope: 'm1', loadedOnly: true, manifest,
      })
      expect(result.output).toContain('Nested.cs')
      expect(result.output).toContain('Direct.cs')
      expect(result.output).not.toContain('Inactive')
      expect(result.output).not.toContain('Old.cs')
      expect(result.output).not.toContain('Other.xml')
    }

    const everything = await searchSourceImpl(db, sandbox, 'target_mod', false, undefined, {
      scope: 'mods',
    })
    expect(everything.output).toContain('old.xml')
    expect(everything.output).toContain('shadowed.xml')
  })

  test('FTS path file_pattern: basename glob without "/", anchored glob with "/"', async () => {
    await write(join(testDir, 'Mods/m1/1.6/Source/Util.cs'), 'target_cs')
    await write(join(testDir, 'Mods/m1/1.6/Defs/Deep.xml'), 'target_cs')
    await write(join(testDir, 'Defs/nested/Vanilla.xml'), 'target_xml')
    await indexFixture(db, testDir)

    // no '/' in the pattern: rg matches it against the basename only, so the
    // in-scope Deep.xml is excluded despite matching the query
    const csOnly = await searchSourceImpl(db, sandbox, 'target_cs', false, '*.cs', {
      scope: 'm1',
    })
    expect(csOnly.output).toContain('Util.cs')
    expect(csOnly.output).not.toContain('Deep.xml')

    // anchored: matches the whole sandbox-relative path from the root
    const anchored = await searchSourceImpl(db, sandbox, 'target_', false, 'Defs/**/*.xml')
    expect(anchored.output).toContain('Defs/nested/Vanilla.xml')
    expect(anchored.output).not.toContain('Util.cs')
    expect(anchored.output).not.toContain('Mods')
  })

  test('regex queries keep rg semantics on the rg path', async () => {
    const alternation = await searchSourceImpl(db, sandbox, 'target_mod_(active|old)', false, undefined, {
      scope: 'mods',
    })
    expect(alternation.output).toContain('active.xml')
    expect(alternation.output).toContain('old.xml')
    expect(alternation.output).not.toContain('shadowed.xml')
    expect(alternation.output).not.toContain('vanilla.xml')
  })

  test('subpath file_pattern without leading Mods/ or **/ matches mod files on both FTS and rg paths', async () => {
    for (const query of ['target_mod_active', 'target_mod_(active)']) {
      const byModFolder = await searchSource(db, sandbox, query, false, 'm1/1.6/**')
      expect(byModFolder.content[0].text).toContain('Mods/m1/1.6/Defs/active.xml')

      const bySubpathInModScope = await searchSource(db, sandbox, query, false, '1.6/Defs/*.xml', {
        scope: 'm1',
      })
      expect(bySubpathInModScope.content[0].text).toContain('Mods/m1/1.6/Defs/active.xml')

      const byDefsInModScope = await searchSource(db, sandbox, query, false, 'Defs/*.xml', {
        scope: 'm1',
      })
      expect(byDefsInModScope.content[0].text).toContain('Mods/m1/1.6/Defs/active.xml')
    }
  })
})
