// Real-corpus patch regression.
//
// Two modes:
//
//   bun run regression:patches
//     Reports status distribution over the evaluated patch_ops table in
//     dist/index.db (run after `bun run sync`).
//
//   bun run regression:patches --workshop
//     Statically scans EVERY patch XML on this machine (game Data/*/Patches +
//     Workshop + local Mods) without importing or evaluating — a full-corpus
//     unsupported-custom audit against the <2% acceptance threshold.
//
// Run manually.

import { Database } from 'bun:sqlite'
import { Glob } from 'bun'
import { existsSync, readFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { gameRootFromEnv, indexDbPath, workshopRootFromEnv } from '../utils/env'
import { discoverGameRoot, inferWorkshopRoot } from '../utils/mod-discovery'
import { countPatchOpsByStatus } from '../repositories/patches-repo'
import { PatchEvaluator } from '../utils/patch-evaluator'

if (process.argv.includes('--workshop')) {
  await reportWorkshopCorpus()
} else {
  reportIndexedCorpus()
}

// #region --workshop: full static scan of every patch file on disk

async function reportWorkshopCorpus(): Promise<void> {
  const gameRoot = gameRootFromEnv() ?? discoverGameRoot()
  if (!gameRoot) {
    console.error('Could not find RimWorld installation. Set SUBCORE_GAME_ROOT (required for --workshop).')
    process.exit(1)
  }

  const roots: { dir: string; label: string }[] = [
    { dir: join(gameRoot, 'Data'), label: 'vanilla' },
    { dir: join(gameRoot, 'Mods'), label: 'local mods' },
  ]
  const workshopRoot = workshopRootFromEnv() ?? inferWorkshopRoot(gameRoot)
  if (workshopRoot) {
    const rimworldMods = join(workshopRoot, 'content', '294100')
    if (existsSync(rimworldMods)) roots.push({ dir: rimworldMods, label: 'workshop' })
  }

  const evaluator = new PatchEvaluator({ activeModNames: new Set() })
  try {
    let files = 0

    for (const root of roots) {
      const glob = new Glob('**/Patches/**/*.xml')
      let rootFiles = 0
      for await (const relativePath of glob.scan({ cwd: root.dir, onlyFiles: true })) {
        if (relativePath.split(sep).some(part => part.startsWith('.'))) continue
        await evaluator.collectPatchMetadata([
          { read: () => readFileSync(join(root.dir, relativePath), 'utf8'), filePath: `${root.label}/${relativePath}`, modId: 0, loadOrder: 0 },
        ])
        rootFiles++
      }
      files += rootFiles
      console.log(`${root.label}: ${rootFiles} patch files (${root.dir})`)
    }

    const stats = evaluator.stats()
    const total = Object.values(stats).reduce((a, b) => a + b, 0)
    console.log(`\nStatic scan of ${files} files, ${total} operations:\n`)
    if (total === 0) {
      console.log('No patch operations found.')
      return
    }
    for (const [status, n] of Object.entries(stats)) {
      if (n === 0) continue
      console.log(`  ${status.padEnd(20)} ${String(n).padStart(7)}  (${((n / total) * 100).toFixed(2)}%)`)
    }

    const unsupported = stats['unsupported-custom'] ?? 0
    const rate = (unsupported / total) * 100
    // per-class breakdown shows which custom classes (often mod-framework
    // PatchOperations) make up the rate
    const byClass = new Map<string, number>()
    for (const record of evaluator.opRecords) {
      if (record.status !== 'unsupported-custom') continue
      byClass.set(record.opClass, (byClass.get(record.opClass) ?? 0) + 1)
    }

    console.log(
      `\nunsupported-custom rate: ${rate.toFixed(2)}% (${unsupported}/${total}) — ${rate < 2 ? 'PASS' : 'FAIL'} (<2%)\ntop custom classes:`,
    )
    for (const [opClass, n] of [...byClass.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
      console.log(`  ${opClass} ×${n}`)
    }
  } finally {
    evaluator.dispose()
  }
}

// #endregion

// #region default: report over the evaluated index

function reportIndexedCorpus(): void {
  const db = new Database(indexDbPath, { readonly: true })

  try {
    const byStatus = countPatchOpsByStatus(db)
    const total = byStatus.reduce((sum, row) => sum + row.n, 0)

    if (total === 0) {
      console.log('patch_ops is empty — run "bun run sync" to evaluate the active profile.')
      return
    }

    console.log(`Patch op evaluation report (${total} ops):\n`)
    for (const row of byStatus) {
      const pct = ((row.n / total) * 100).toFixed(2)
      console.log(`  ${row.status.padEnd(20)} ${String(row.n).padStart(7)}  (${pct}%)`)
    }

    const unsupported = byStatus.find(row => row.status === 'unsupported-custom')?.n ?? 0
    const rate = (unsupported / total) * 100
    console.log(
      `\nunsupported-custom rate: ${rate.toFixed(2)}% — ${rate < 2 ? 'PASS' : 'FAIL'} (<2%)`,
    )

    const errors = byStatus.find(row => row.status === 'error')?.n ?? 0
    if (errors > 0) {
      console.log(`\n${errors} ops hit xpath evaluation errors; first 10:`)
      const errorRows = db
        .query<{ packageId: string; filePath: string; seq: number; opClass: string; xpath: string | null }, []>(
          `SELECT m.packageId, p.filePath, p.seq, p.opClass, p.xpath
           FROM patch_ops p JOIN mods m ON m.modId = p.modId
           WHERE p.status = 'error' LIMIT 10`,
        )
        .all()
      for (const row of errorRows) {
        console.log(`  [${row.packageId}] ${row.filePath} #${row.seq} ${row.opClass} ${row.xpath ?? ''}`)
      }
    }

    const unsupportedRows = db
      .query<{ packageId: string; filePath: string; opClass: string; n: number }, []>(
        `SELECT m.packageId, p.filePath, p.opClass, COUNT(*) AS n
         FROM patch_ops p JOIN mods m ON m.modId = p.modId
         WHERE p.status = 'unsupported-custom'
         GROUP BY m.packageId, p.filePath, p.opClass
         ORDER BY n DESC LIMIT 20`,
      )
      .all()
    if (unsupportedRows.length > 0) {
      console.log(`\nTop unsupported-custom operations:`)
      for (const row of unsupportedRows) {
        console.log(`  [${row.packageId}] ${row.filePath} ${row.opClass} ×${row.n}`)
      }
    }
  } finally {
    db.close()
  }
}

// #endregion
