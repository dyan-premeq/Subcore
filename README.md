# Subcore

[![MCP Server](https://badge.mcpx.dev?type=server)](https://modelcontextprotocol.io/introduction) [![bun](https://img.shields.io/badge/Bun-%23000000.svg?style=flat&logo=bun)](https://bun.com/) [![ripgrep](https://img.shields.io/badge/ripgrep-%23000000.svg?style=flat&logo=rust)](https://github.com/BurntSushi/ripgrep)

English | [简体中文](./README_zh.md)

Subcore is a Model Context Protocol (MCP) server for RimWorld mod development and modded codebase analysis. It is an enhanced fork of [**realloon/RimSage**](https://github.com/realloon/RimSage), rebuilt for **modded environments**.

Subcore reconstructs RimWorld's mod loading pipeline—resolving `LoadFolders.xml`, evaluating XML `PatchOperation` rules in load order before `XmlInheritance`, indexing decompiled C# assemblies and Harmony hooks, and exposing fast, cross-layer lookups to AI agents over MCP.

---

## Quick Start

### 1. Prerequisites

- [Bun](https://bun.com/) (bundled with SQLite 3.43+ and [FTS5 contentless-delete](https://www.sqlite.org/fts5.html#contentless_delete_tables) support)
- [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg` on `PATH`)
- Optional, for C# assembly decompilation (RimWorld 1.6 and 1.7 layouts): [ilspycmd](https://github.com/icsharpcode/ILSpy) (requires the .NET runtime, or place a prebuilt binary at `bin/ilspycmd.exe` on Windows / `bin/ilspycmd` on Linux & macOS). Without it, XML Defs and Patches still sync cleanly while C#/Harmony assembly decompilation is skipped with a warning:
  ```sh
  dotnet tool install -g ilspycmd
  ```

### 2. Install

```sh
bun install
```

### 3. Run Your First Sync

Subcore auto-detects your Steam RimWorld installation and follows your live `ModsConfig.xml` by default:

```sh
bun run sync
```

If RimWorld lives outside standard Steam libraries, pass the directory containing `Version.txt` on the first run (Subcore remembers it afterwards, or set `SUBCORE_GAME_ROOT`):

```sh
bun run sync "/path/to/RimWorld"
```

> **Timing & storage**: On a 100+ mod pack, the first sync typically takes **several minutes** while decompiling C# assemblies (subsequent unchanged/incremental syncs finish in milliseconds to a few seconds). `<Subcore>/dist/` stores only `index.db`, `mods-manifest.json`, and `decompiled/` (there is no copy of game or mod assets); XML and C# sources are read directly from the game and mod directories, which are never modified.
> Decompiling RimWorld for mod development is permitted under the [RimWorld EULA](https://rimworldgame.com/eula).

---

## Profiles & Syncing

Subcore follows your game's active mod list out of the box, and lets mod authors **pin** a curated profile whenever they want isolation:

| Source                                                                                 | Role                                                                | Used by default?                                                                                                    |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `subcore.profile.json` (or `SUBCORE_PROFILE` / `--profile`)                            | Optional **pinned** development profile                             | **Only when present** — overrides `ModsConfig.xml` so personal playthrough changes do not touch your dev setup      |
| RimWorld `ModsConfig.xml` (auto-discovered or `SUBCORE_MODS_CONFIG` / `--mods-config`) | Live mod list and load order currently enabled in RimWorld / RimSort | **Yes** — read live whenever no pinned profile exists (falls back to vanilla-only if `ModsConfig.xml` is missing) |

### Common Sync Commands

```sh
# Incremental sync (auto-detects RimWorld and follows ModsConfig.xml, or subcore.profile.json when present)
bun run sync

# Force a full resync and rebuild of all indexes even when inputs are unchanged
bun run sync --full

# Override input paths for a single run
bun run sync "/path/to/RimWorld" \
  --profile ./my.profile.json \
  --mods-config "/path/to/ModsConfig.xml" \
  --workshop-root "/path/to/workshop"
```

`bun run sync` prints a JSON summary reporting `status` (`"up-to-date"` or `"synced"`), `mode` (`"unchanged"`, `"incremental"`, or `"full"`), `changedMods`, `removedMods`, `xmlRebuilt`, and `elapsedMs`. Older SQLite schema versions are rebuilt automatically on the first sync.

The CLI and the MCP tool `sync_profile` use the same sync pipeline. To audit patch compatibility in the published index, run `bun run regression:patches`.

### Optional Pinned Profile (`subcore.profile.json`)

Create `subcore.profile.json` in the repo root (or pass `--profile`) when you want a fixed mod list instead of following `ModsConfig.xml`:

```jsonc
{
  "name": "my-mod-project",
  "gameVersion": "1.7", // Optional: warns if major.minor differs from installed RimWorld
  "base": "all-dlc", // "all-dlc" | "core-only"
  "mods": [
    "brrainz.harmony",
    "oskarpotocki.vanillafactionsexpanded.core",
    "mehni.pickupandhaul"
  ],
  "autoOrder": true // true = topological sort by About.xml rules; false = preserve array order
}
```

When following `ModsConfig.xml`, Subcore preserves your exact in-game load order (`autoOrder: false`) and sets `base` to `"core-only"` with explicit DLC entries if only a subset of installed DLCs is active.

### Environment Variables

| Variable                | Purpose                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `SUBCORE_GAME_ROOT`     | RimWorld installation directory (overrides auto-detection and the remembered path)                     |
| `SUBCORE_WORKSHOP_ROOT` | Steam Workshop root containing `content/294100` (auto-discovered beside the game root by default)      |
| `SUBCORE_MODS_CONFIG`   | Path to `ModsConfig.xml` (overrides default discovery unless a pinned profile file overrides it)        |
| `SUBCORE_PROFILE`       | Pinned profile JSON path (overrides `ModsConfig.xml` when set)                                         |
| `PORT`                  | Listening port for `bun run start:http` (defaults to `3000`)                                           |

CLI flags take precedence over environment variables.

---

## Connect to MCP Clients

Subcore embeds built-in MCP server `instructions` and tool schemas so compliant MCP hosts automatically give the model tool-routing and verification guidance.

### Stdio Transport (Claude Code, Cursor, Claude Desktop, Antigravity, etc.)

Add Subcore to your client's MCP configuration (e.g. `.mcp.json`, `.cursor/mcp.json`, or `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "subcore": {
      "command": "bun",
      "args": ["run", "/path/to/Subcore/src/stdio.ts"]
    }
  }
}
```

On Windows, escape backslashes (or use forward slashes) in JSON, e.g. `"C:\\path\\to\\Subcore\\src\\stdio.ts"` or `"C:/path/to/Subcore/src/stdio.ts"`. No `cwd` setting is needed; any project directory pointing to the same Subcore checkout shares its `<Subcore>/dist/index.db`.

### Streamable HTTP Transport

Start the local HTTP server:

```sh
bun run start:http
# Exposes /mcp (Streamable HTTP) and /health
```

The server binds to `127.0.0.1` and `/mcp` rejects requests whose `Host` or `Origin` header is not localhost (DNS rebinding protection).

Then point your client at the local endpoint:

```json
{
  "mcpServers": {
    "subcore": {
      "url": "http://localhost:3000/mcp"
    }
  }
}
```

---

## MCP Tools

Subcore exposes **10 read-only query tools** and **1 explicit sync tool**.

### Cross-Layer Reference Tracing

- **`find_refs`** — Exhaustive reference lookup across all layers at once: vanilla Defs and C# source, mod XML, decompiled mod assemblies, XML patches, and Harmony hooks. Takes one exact identifier (`defName`, C# type, or method). Its Def section lists the surviving definition of each type. Source matches include authored files.

### Def Inspection & Discovery

- **`get_def_details`** returns the surviving Def for an exact `defName`. The default `view="patched"` includes the final XML, its source file and the mods that patched the Def or its selected parent templates. A Def removed by a patch has no final entry.
- Use `view="raw"` for the authored XML. Add `dup="all"` to inspect every defining mod in load order. The default raw result is the last authored version.
- **`search_defs`** searches surviving Defs by partial `defName` or final label, including Defs created by patches. Use `dup="all"` to search authored names and labels. Omit `query` to list results by `defType` or source `mod`.

### Patch & Hook Reverse-Lookup

- **`search_patches`** — Reverse lookup of XML `PatchOperation` rules by selected or newly created `defName`, patching mod (`packageId`), or operation class (e.g. `PatchOperationReplace`).
- **`search_harmony`** — Reverse lookup of Harmony patches by `targetType`, `targetMethod`, or patching `mod`. Static analysis of mod C# and decompiled assemblies; runtime-resolved targets are marked `dynamic`.

### C# & Source Navigation

- **`read_csharp_symbol`** — Read a C# class, method, or field without knowing its file path (`FoodUtility`, `RimWorld.FoodUtility`, `QuestUtility.IsQuestLodger`, or explicit `memberName`). Resolves across vanilla code and decompiled mod assemblies.
- **`search_source`** — Search across all XML and C# files with `scope` (`all`, `vanilla`, `mods`, or a `packageId`), `file_pattern`, and `loaded_only` filters. Plain identifiers use the FTS5 index; full regex falls back to `ripgrep`.
- **`read_file`** — Read a specific file from the game, mod, or decompiled sources by relative path and line range.
- **`list_directory`** — Browse directories across those sources.

### Profile & Index Management

- **`list_mods`** — Overview of active mods in the profile, load order, and dependency/compatibility warnings (`detail: true` + `page` or `packageId` for per-mod folders and asset counts).
- **`sync_profile`** — Refresh the index (follows RimWorld's active `ModsConfig.xml` by default, or `subcore.profile.json` when present).
  - `full` *(default `false`)*: Force a full re-index of all layers.
  - `gameRoot` *(optional)*: Override Steam auto-detection / `SUBCORE_GAME_ROOT` / remembered installation path.

---

## How It Works

### Incremental Sync

1. **Content-directory fingerprinting**: Sync hashes the game version, ordered development profile, metadata, and content directories (`About/`, `Defs/`, `Patches/`, `Source/`, `Assemblies/`, `Languages/`, `LoadFolders.xml` — skipping heavy binary assets like `Textures/` and `Sounds/`).
2. **Portable stat-first fingerprints**: Files are compared by `(mtimeMs, ctimeMs, size)` and only re-read when that tuple changes — the same on Windows, Linux, and macOS (no NTFS USN journal).
3. **Three-tier incremental updates**:
   - Per-mod decompilation with `ilspycmd -p` per type, for both vanilla and mods (RimWorld 1.6 and 1.7 layouts), cached by DLL hash.
   - Per-mod SQLite updates for `mods`, `csharp_index`, `harmony_patches`, and `source_fts` (`contentless_delete=1`). Pure load-order reordering preserves unchanged C#/Harmony/FTS rows.
   - Globally accurate XML evaluation (`defs` + `patches`) runs only when XML-contributing packages change content or order, a `LoadFolders.xml` selection switches, or a tracked `MayRequire` / `MayRequireAnyOf` / `PatchOperationFindMod` predicate changes outcome.
4. **Transactional SQLite index updates**: All SQLite updates are committed atomically in a single WAL transaction (`BEGIN IMMEDIATE`) so connected read-only MCP clients continue querying consistent snapshots.

### RimWorld Pipeline Fidelity

1. **Load-Order Accurate**: Supports topological sorting from `About.xml` rules (`autoOrder: true`) or exact player order (`autoOrder: false`).
2. **Patch Before Inheritance**: Faithful to RimWorld's `LoadedModManager`, XML `PatchOperation` rules run on the raw unified Def tree before `XmlInheritance` resolves abstract parents and templates. Both stages share one `libxml2-wasm` DOM, with no JSON round-trip in between.
3. During XML indexing, sync reads each Def file once to record the authored versions and assemble the patch tree. After patches and inheritance, each surviving `(defType, defName)` records its **source file and patching mods**.

---

## Development

```sh
# Type-check
bun run type-check

# Validate XML patch evaluation against the current index
bun run regression:patches

# Scan patches in the game, local mods and RimWorld Workshop (set SUBCORE_GAME_ROOT)
bun run regression:patches --workshop
```

## Disclaimer

Subcore is intended for RimWorld mod development, compatibility work, and debugging.

While decompiling RimWorld's own assemblies for mod development is permitted under the [RimWorld EULA](https://rimworldgame.com/eula), third-party mods are subject to their respective authors' licenses and terms. **Do not use Subcore to reverse-engineer, decompile, or extract code or assets from mods whose authors have chosen closed-source protection.**

You are solely responsible for how you use this tool. The author of Subcore assumes no responsibility or liability for any disputes, claims, or legal consequences arising from its misuse.

## License

Subcore is licensed under the [GNU General Public License v3.0](./LICENSE) (`GPL-3.0-only`).

Portions of this project are derived from [**realloon/RimSage**](https://github.com/realloon/RimSage) (MIT License); the original copyright and license notice are preserved in [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md).
