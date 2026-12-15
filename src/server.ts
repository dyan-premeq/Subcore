import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { withReadDb, withReadContext } from './utils/db'
import { searchSource } from './tools/search-source'
import { readFile } from './tools/read-file'
import { listDirectory, listDirectoryOutputSchema } from './tools/list-directory'
import { getDefDetails, defDetailsOutputSchema } from './tools/get-def-details'
import { searchDefs, searchDefsOutputSchema } from './tools/search-defs'
import { listMods, listModsOutputSchema } from './tools/list-mods'
import { searchPatches, searchPatchesOutputSchema } from './tools/search-patches'
import { searchHarmony, searchHarmonyOutputSchema } from './tools/search-harmony'
import { findRefs, findRefsOutputSchema } from './tools/find-refs'
import pkg from '../package.json'

const name = 'subcore'
const version = pkg.version

const instructions = `Subcore indexes a local RimWorld install plus a dev profile of mods. Queries read the last published snapshot. Only loaded_only=false reads live disk files.

Routing:
- Know the defName -> get_def_details (default: surviving def after patches and inheritance; view=raw for authored XML)
- Looking for or listing defs -> search_defs (indexed, fast; omit query to
  enumerate all defs for a mod and/or defType)
- Colloquial / slang / paraphrased descriptions -> if literal keywords return 0
  hits, stop guessing synonyms: call list_mods to spot candidate mods, then
  search_defs with mod + defType (e.g. IncidentDef, QuestScriptDef, ThingDef,
  HediffDef) to inspect real candidates.
- Know the C# class or method -> read_csharp_symbol (prefer over read_file on
  large .cs files)
- "Who references / triggers / uses this def, class or method?" -> find_refs
  (indexed XML, C#, XML patches, Harmony). Verify a C#
  class or Def is actually referenced before treating it as active content.
- "Who changed this def?" -> search_patches (filters: defName / packageId / opClass)
- "Who hooks this C# method?" -> search_harmony (Harmony patches)
- Any other XML/C# text -> search_source (regex, slow, last resort)
- What is in the profile -> list_mods (overview; detail:true + page for per-mod folders/assets/warnings)
- Refresh the index on explicit request -> sync_profile (follows RimWorld's active ModsConfig.xml by default, or subcore.profile.json when present).
- structuredContent: sync_profile/search_defs/search_patches/search_harmony/find_refs/list_mods/list_directory/get_def_details return it; search_source/read_file/read_csharp_symbol are text-only.

Verification & data boundaries:
- Never guess runtime mechanics from XML tag or field names alone (e.g.
  workerClass, StorytellerCompProperties_*, QuestNode_*, CompProperties_*,
  delayTicks, minRefireDays). Use read_csharp_symbol on BOTH the mod C# class
  and its vanilla Assembly-CSharp base/comp class to confirm exact trigger
  conditions and behavior.
- Prefer get_def_details and read_csharp_symbol over large read_file ranges.
  When reading an XML slice with read_file, check the enclosing <Def> header
  (defName) so fields are not misattributed to another def.
- Mod dependencies / loadAfter / incompatibleWith are not indexed. Read the
  mod's About/About.xml with read_file when asked. Dependency PROBLEMS
  (missing, incompatible, cycles, version mismatch) already appear in
  list_mods warnings -- do not re-derive them.
- Patched XML is a static estimate. unresolvedPatchCount covers the whole profile.
  possiblePatches and possibleDefs are literal mentions, never proof a patch ran.
  Use search_patches(unresolvedOnly=true) to inspect unresolved operations, including
  those without a known target. Verify settings and custom C# before claiming runtime values.
- For mods shipping DLLs, read_csharp_symbol and search_harmony use decompiled code.
  Bundled source is searchable separately. Check list_mods warnings for missing assemblies.
  Harmony targets marked dynamic need source inspection.`

export function createServer() {
  const server = new McpServer({ name, version }, { instructions })
  registerTools(server)
  return server
}

function registerTools(server: McpServer) {
  const loadedOnly = z.boolean().default(true).describe(
    'Use the published snapshot. Set false for live files on disk, including inactive folders and translations. Live mode excludes decompiled files.',
  )

  server.registerTool(
    'search_source',
    {
      title: 'Search RimWorld source',
      description:
        'LAST RESORT full-text regex grep over every XML and C# file. Slow, and it cannot tell a definition from a mention. Prefer find_refs (who references X), search_defs (locate a def), search_harmony (who patches a C# method), search_patches (who patched a def), get_def_details (read one def). Use this only when none of those can express the query.',
      inputSchema: z.strictObject({
        query: z.string().describe(
          "Regex pattern. Plain identifiers can use the source index. Other patterns scan the selected snapshot or live files.",
        ),
        file_pattern: z
          .string()
          .optional()
          .describe("Glob filter (e.g. '*.cs', 'Defs/**/*.xml', '1.6/Languages/**/*.xml')."),
        case_sensitive: z
          .boolean()
          .default(false)
          .describe('Enforce exact case matching.'),
        scope: z
          .string()
          .optional()
          .describe(
            "Valid: 'all' (default), 'vanilla' (Defs + Patches + Source), 'mods', or a packageId (e.g. 'mehni.pickupandhaul').",
          ),
        loaded_only: loadedOnly,
        limit: z
          .number()
          .int()
          .min(1)
          .max(400)
          .default(400)
          .describe('Max result lines to return; output beyond this is truncated.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ query, file_pattern, case_sensitive, scope, loaded_only, limit }) =>
      withReadContext(({ db, sandbox }) => searchSource(db, sandbox, query, case_sensitive, file_pattern, {
        scope,
        loadedOnly: loaded_only,
        limit,
      })),
  )

  // tool: read file
  server.registerTool(
    'read_file',
    {
      title: 'Read source file',
      description:
        'Read one exact file by path, optionally a line range. You need the path already; use search_defs / find_refs / search_source to find it first.',
      inputSchema: z.strictObject({
        loaded_only: loadedOnly,
        path: z
          .string()
          .describe(
            'Path (e.g. `Source/Assembly-CSharp/RimWorld/AbilityDef.cs`, `Defs/Core/AbilityDefs/AbilityDefs.xml`).',
          ),
        start_line: z
          .number()
          .int()
          .min(1)
          .max(2_000_000)
          .default(1)
          .describe('1-based start line.'),
        line_count: z
          .number()
          .int()
          .min(1)
          .max(2_000)
          .default(400)
          .describe('Max lines to return.'),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ path, start_line, line_count, loaded_only }) =>
      withReadContext(({ sandbox }) => readFile(sandbox, path, start_line, line_count, loaded_only)),
  )

  // tool: list dir
  server.registerTool(
    'list_directory',
    {
      title: 'List directory',
      description:
        'Browse one directory to see what files a mod or namespace ships. To locate content by name, use search_defs or find_refs instead.',
      inputSchema: z.strictObject({
        loaded_only: loadedOnly,
        path: z
          .string()
          .default('')
          .describe('Path (e.g. `Source/Assembly-CSharp/Verse`). Empty for root.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .default(100)
          .describe('Max items to return.'),
      }),
      outputSchema: listDirectoryOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ path, limit, loaded_only }) => withReadContext(({ sandbox }) => listDirectory(sandbox, path, limit, loaded_only)),
  )

  // tool：get def details
  server.registerTool(
    'get_def_details',
    {
      title: 'Get Def details',
      description:
        '"What is inside this def, and which mod overrode it?" Static XML for one exact defName, its override lineage and possible unresolved patches. Requires the exact defName; use search_defs if you only have a partial name or a label.',
      inputSchema: z.strictObject({
        defName: z.string().describe('Exact defName (e.g. `Gun_Revolver`).'),
        defType: z
          .string()
          .optional()
          .describe('Type filter (e.g. `ThingDef`, `JobDef`).'),
        view: z
          .enum(['patched', 'raw'])
          .default('patched')
          .describe(
            'patched returns static XML after supported patches and inheritance. raw returns XML as authored.',
          ),
        mod: z
          .string()
          .optional()
          .describe(
            'Filter by source packageId. Use view="raw" and dup="all" to select an overridden mod version.',
          ),
        dup: z
          .enum(['effective', 'all'])
          .default('effective')
          .describe(
            'Applies to view="raw". effective returns the last authored version and all returns every defining mod in load order.',
          ),
      }),
      outputSchema: defDetailsOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ defName, defType, view, mod, dup }) =>
      withReadDb(db => getDefDetails(db, defName, defType, { view, mod, dup })),
  )

  // tool: search defs
  server.registerTool(
    'search_defs',
    {
      title: 'Search Defs',
      description:
        '"Is there a def named or labelled X, or what defs does mod Y define?" Fast indexed lookup by partial defName or in-game label; omit query to list all defs matching defType and/or mod. Switch to get_def_details once you have the exact defName.',
      inputSchema: z.strictObject({
        query: z
          .string()
          .default('')
          .describe(
            'Case-insensitive keyword (defName or label); omit or "" to list all defs matching defType / mod.',
          ),
        defType: z
          .string()
          .optional()
          .describe('Filter by type (e.g. "ThingDef", "JobDef").'),
        mod: z
          .string()
          .optional()
          .describe('Filter by owning mod packageId (e.g. "mehni.pickupandhaul").'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe('Max results to return.'),
        dup: z
          .enum(['effective', 'all'])
          .default('effective')
          .describe(
            'effective searches surviving defs by final name and label, including patch-created defs. all searches authored versions.',
          ),
      }),
      outputSchema: searchDefsOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ query, defType, mod, limit, dup }) =>
      withReadDb(db => searchDefs(db, query, defType, mod, limit, dup)),
  )

  // tool: read csharp symbol
  server.registerTool(
    'read_csharp_symbol',
    {
      title: 'Read C# symbol',
      description:
        'Read the source of a known C# type or method by name, without knowing its file path. Uses decompiled DLLs for mods that ship assemblies. Search bundled source with search_source.',
      inputSchema: z.strictObject({
        symbol: z
          .string()
          .describe(
            "Type name: bare ('FoodUtility'), namespace-qualified ('RimWorld.FoodUtility'), or Type.Member ('QuestUtility.IsQuestLodger' reads just that member).",
          ),
        memberName: z
          .string()
          .optional()
          .describe(
            'Optional member (method or field) name within the type (e.g. "ExposeData", "ConfigErrors").',
          ),
        file_path: z
          .string()
          .optional()
          .describe(
            'Exact file pick when the type is defined in several files (vanilla + mods). The multi-hit response lists valid values.',
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ symbol, memberName, file_path }) => {
      const { readCsharpSymbol } = await import('./tools/read-csharp-symbol')
      return withReadContext(({ db, sandbox }) => readCsharpSymbol(db, sandbox, symbol, memberName, file_path))
    },
  )

  // tool: list mods
  server.registerTool(
    'list_mods',
    {
      title: 'List indexed mods',
      description:
        '"What mods are in this profile, and are any of them broken?" One-line overview per mod by default; detail:true (+page) adds folders, assets and full warnings. Dependency problems (missing, incompatible, cycles, version mismatch) are already reported here.',
      inputSchema: z.strictObject({
        detail: z
          .boolean()
          .default(false)
          .describe(
            'Two-tier output: false (default) = one-line overview per mod; true = full detail (folders, assets, all warnings) paged 20 per page.',
          ),
        page: z
          .number()
          .int()
          .min(1)
          .default(1)
          .describe('Detail-mode page number (20 mods per page). Only used with detail:true.'),
        packageId: z
          .string()
          .optional()
          .describe(
            'Single-mod lookup: full detail (folders, assets, warnings) for just this mod. Overrides detail/page.',
          ),
      }),
      outputSchema: listModsOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ detail, page, packageId }) => withReadDb(db => listMods(db, { detail, page, packageId })),
  )

  // tool: search patches
  server.registerTool(
    'search_patches',
    {
      title: 'Search XML patches',
      description:
        '"Which mod changed this def, and how?" Reverse-lookup of XML PatchOperations by target defName, patching mod, or operation class. The entry point for writing compatibility patches.',
      inputSchema: z.strictObject({
        defName: z
          .string()
          .optional()
          .describe(
            'Find direct targets and literal mentions in unresolved operations. possibleDefs are unconfirmed.',
          ),
        packageId: z
          .string()
          .optional()
          .describe('Filter by patch-owning mod packageId (e.g. `mehni.pickupandhaul`).'),
        unresolvedOnly: z.boolean().default(false).describe(
          'List unsupported custom operations and evaluation errors, including unknown targets. Can be used alone.',
        ),
        opClass: z
          .string()
          .optional()
          .describe(
            'Filter by operation class, case-insensitive (e.g. `PatchOperationReplace`).',
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .default(50)
          .describe('Max results to return.'),
      }),
      outputSchema: searchPatchesOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ defName, packageId, opClass, unresolvedOnly, limit }) =>
      withReadDb(db => searchPatches(db, { defName, packageId, opClass, unresolvedOnly, limit })),
  )

  // tool: search harmony patches
  server.registerTool(
    'search_harmony',
    {
      title: 'Search Harmony patches',
      description:
        '"Which mod hooks, patches or overrides this vanilla C# method?" Reverse-lookup of Harmony patches by target type or method. Static parse of decompiled mod assemblies; runtime-resolved targets are marked dynamic and need the mod source read.',
      inputSchema: z.strictObject({
        targetType: z
          .string()
          .optional()
          .describe('Patched type name (e.g. `Pawn_InventoryTracker`). Include the namespace for an exact match.'),
        targetMethod: z
          .string()
          .optional()
          .describe('Exact patched method name (e.g. `Notify_ItemRemoved`).'),
        mod: z
          .string()
          .optional()
          .describe('Filter by patching mod packageId (e.g. `mehni.pickupandhaul`).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .default(50)
          .describe('Max results to return.'),
      }),
      outputSchema: searchHarmonyOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ targetType, targetMethod, mod, limit }) =>
      withReadDb(db => searchHarmony(db, {
        targetType,
        targetMethod,
        packageId: mod,
        limit,
      })),
  )

  // tool: find refs
  server.registerTool(
    'find_refs',
    {
      title: 'Find all references',
      description:
        'START HERE to trace who uses, spawns, consumes or references something. Returns surviving defs, source mentions, XML patch operations and Harmony patches. Takes one exact identifier: a defName, C# type, or method name.',
      inputSchema: z.strictObject({
        name: z
          .string()
          .regex(/^(?=.*[A-Za-z0-9_])[A-Za-z0-9_.]+$/)
          .describe(
            'Exact identifier: a defName, C# type or method name (e.g. `Gun_Revolver`, `StoreUtility`, `Notify_ItemRemoved`).',
          ),
      }),
      outputSchema: findRefsOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ name }) => withReadContext(({ db, sandbox }) => findRefs(db, sandbox, name)),
  )

  server.registerTool(
    'sync_profile',
    {
      title: 'Sync the mod profile',
      description: 'Refresh imported assets and the index (follows RimWorld ModsConfig.xml by default, or subcore.profile.json when present).',
      inputSchema: z.strictObject({
        gameRoot: z.string().min(1).optional().describe('Local RimWorld installation. Auto-detected from Steam if omitted and not previously synced.'),
        full: z.boolean().default(false).describe('Reimport and rebuild all layers even when the inputs are unchanged.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      outputSchema: z.object({
        status: z.enum(['up-to-date', 'synced']), mode: z.enum(['unchanged', 'incremental', 'full']),
        gameVersion: z.string(), activeMods: z.number().int(),
        changedMods: z.array(z.string()), removedMods: z.array(z.string()),
        xmlRebuilt: z.boolean(), elapsedMs: z.number(),
      }),
    },
    async options => {
      const { syncProfile } = await import('./sync/profile')
      const result = await syncProfile(options)
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { ...result } }
    },
  )
}
