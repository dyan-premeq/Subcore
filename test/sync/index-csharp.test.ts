import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { write } from 'bun'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { findCsharpTypes } from '../../src/repositories/csharp-repo'
import { readCsharpSymbolImpl } from '../../src/tools/read-csharp-symbol'
import { indexCsharp } from '../../src/sync/csharp-index'
import { ensureSchema } from '../../src/db/schema'
import { replaceMods, type ModInsertRow } from '../../src/repositories/mods-repo'
import { rmTemp } from '../helpers/fs'

const tempDirs: string[] = []

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'rimsage-index-csharp-'))
  tempDirs.push(dir)
  return dir
}

function seedMod(dbPath: string, packageId: string, assetPath: string): number {
  const db = new Database(dbPath)
  try {
    ensureSchema(db)
    const row: ModInsertRow = {
      packageId,
      name: packageId,
      source: 'workshop',
      assetPath,
      loadOrder: 1,
      inProfile: true,
      activeFolders: null,
      warnings: [],
      dataCategory: null,
    }
    replaceMods(db, [row])
    return (
      db.query<{ modId: number }, [string]>('SELECT modId FROM mods WHERE packageId = ?')
        .get(packageId)!.modId
    )
  } finally {
    db.close()
  }
}

async function indexDirectories(dbPath: string, root: string, ...prefixes: string[]) {
  const db = new Database(dbPath)
  try {
    ensureSchema(db)
    await indexCsharp(db, prefixes.map(prefix => ({ prefix, dir: join(root, prefix) })), [], true)
  } finally {
    db.close()
  }
}

describe('C# index', () => {
  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rmTemp(dir)
    }
  })

  test('scans vanilla root and mod roots, resolves modId, keeps same-name types apart', async () => {
    const tempRoot = await makeTempDir()
    const assetsRoot = join(tempRoot, 'assets')
    const dbPath = join(tempRoot, 'index.db')

    await mkdir(join(assetsRoot, 'Source/Assembly-CSharp/Verse'), { recursive: true })
    await write(
      join(assetsRoot, 'Source/Assembly-CSharp/Verse/Shared.cs'),
      'namespace Verse;\n\npublic class Shared\n{\n}\n',
    )

    await mkdir(join(assetsRoot, 'Mods/test.mod/Source'), { recursive: true })
    await write(
      join(assetsRoot, 'Mods/test.mod/Source/Shared.cs'),
      'public class Shared\n{\n}\n',
    )
    // reference corpus: old version folders are never indexed
    await mkdir(join(assetsRoot, 'Mods/test.mod/1.5/Source'), { recursive: true })
    await write(
      join(assetsRoot, 'Mods/test.mod/1.5/Source/Shared.cs'),
      'public class Shared\n{\n}\n',
    )

    const modId = seedMod(dbPath, 'test.mod', 'Mods/test.mod')
    await indexDirectories(dbPath, assetsRoot, 'Source', 'Mods/test.mod')

    const db = new Database(dbPath, { readonly: true })
    try {
      const rows = db
        .query<
          { modId: number | null; filePath: string },
          []
        >("SELECT modId, filePath FROM csharp_index WHERE typeName = 'Shared' ORDER BY filePath")
        .all()

      expect(rows).toEqual([
        { modId, filePath: 'Mods/test.mod/Source/Shared.cs' },
        { modId: null, filePath: 'Source/Assembly-CSharp/Verse/Shared.cs' },
      ])
    } finally {
      db.close()
    }
  })

  test('indexes modern type declarations and reads a positional record as one line', async () => {
    const dir = await makeTempDir()
    const dbPath = join(dir, 'index.db')
    const lines = [
      'public readonly ref struct SpanView {}', 'file class Local {}',
      'public sealed record Label(string Name);', 'public readonly record struct Value(int X);',
      'public record Foo(int X);', 'internal record class Other {}',
    ]
    await write(join(dir, 'Source/UnityStubs/Types.cs'), lines.join('\n'))
    await indexDirectories(dbPath, dir, 'Source')
    const db = new Database(dbPath)
    try {
      for (const name of ['SpanView', 'Local', 'Label', 'Value', 'Foo', 'Other']) {
        expect(findCsharpTypes(db, name)).toHaveLength(1)
      }
      const [symbol] = await readCsharpSymbolImpl(dir, findCsharpTypes(db, 'Foo'))
      expect(symbol.code).toBe('public record Foo(int X);')
      expect(symbol.lineCount).toBe(1)
    } finally {
      db.close()
    }
  })

  test('fills harmony_patches from mod sources and the vanilla root', async () => {
    const tempRoot = await makeTempDir()
    const assetsRoot = join(tempRoot, 'assets')
    const dbPath = join(tempRoot, 'index.db')

    await mkdir(join(assetsRoot, 'Mods/test.mod/Source-decompiled'), { recursive: true })
    await write(
      join(assetsRoot, 'Mods/test.mod/Source-decompiled/Mod.decompiled.cs'),
      '[HarmonyPatch(typeof(PawnUtility), "CanPickUp")]\npublic static class CanPickUp_Patch\n{\n    [HarmonyPrefix]\n    public static void Prefix() { }\n}\n',
    )
    await mkdir(join(assetsRoot, 'Source'), { recursive: true })
    await write(
      join(assetsRoot, 'Source/Boot.cs'),
      'public class Boot\n{\n    public static void Init() { new Harmony("x").PatchAll(); }\n}\n',
    )

    const modId = seedMod(dbPath, 'test.mod', 'Mods/test.mod')
    await indexDirectories(dbPath, assetsRoot, 'Source', 'Mods/test.mod')

    const db = new Database(dbPath, { readonly: true })
    try {
      const rows = db
        .query<
          { modId: number | null; patchClass: string; targetType: string; prefix: number },
          []
        >('SELECT modId, patchClass, targetType, prefix FROM harmony_patches ORDER BY targetType')
        .all()

      expect(rows).toEqual([
        { modId: null, patchClass: 'Boot', targetType: '*Assembly*', prefix: 0 },
        { modId, patchClass: 'CanPickUp_Patch', targetType: 'PawnUtility', prefix: 1 },
      ])
    } finally {
      db.close()
    }
  })

  test('C# files under an unknown mod dir fail loudly', async () => {
    const tempRoot = await makeTempDir()
    const assetsRoot = join(tempRoot, 'assets')
    const dbPath = join(tempRoot, 'index.db')

    await mkdir(join(assetsRoot, 'Mods/ghost.mod/Source'), { recursive: true })
    await write(join(assetsRoot, 'Mods/ghost.mod/Source/G.cs'), 'public class G\n{\n}\n')

    // no mods table rows: ghost.mod is unknown
    const db = new Database(dbPath)
    ensureSchema(db)
    db.close()

    await expect(indexDirectories(dbPath, assetsRoot, 'Mods/ghost.mod')).rejects.toThrow(
      /unknown mod dir 'ghost.mod'/,
    )
  })
})
