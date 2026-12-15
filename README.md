# Subcore

[![MCP Server](https://badge.mcpx.dev?type=server)](https://modelcontextprotocol.io/introduction) [![bun](https://img.shields.io/badge/Bun-%23000000.svg?style=flat&logo=bun)](https://bun.com/) [![ripgrep](https://img.shields.io/badge/ripgrep-%23000000.svg?style=flat&logo=rust)](https://github.com/BurntSushi/ripgrep)

English | [简体中文](./README_zh.md)

Subcore is a Model Context Protocol (MCP) server for RimWorld mod development and modded codebase analysis. It is an enhanced fork of [**realloon/RimSage**](https://github.com/realloon/RimSage), rebuilt for **modded environments**.

Subcore reconstructs RimWorld's mod loading pipeline—resolving `LoadFolders.xml`, evaluating XML `PatchOperation` rules in load order before `XmlInheritance`, indexing decompiled C# assemblies and Harmony hooks, and exposing fast, cross-layer lookups to AI agents over MCP.

---

## What It Does

- **Offline, built for heavy modlists**: Edit XML patches or debug modpack conflicts without waiting five minutes for RimWorld to boot. Even if a modlist crashes before reaching the main menu, you can still inspect dependency warnings and patch override chains offline.
- **Not just the final value, but who changed it**: One server connects **XML Defs ↔ XML Patches ↔ C# types/methods ↔ Harmony hooks**, so you can trace both the resulting definition and which mod produced it.
- **Zero clutter in game folders**: Snapshots, zstd-compressed sources, and FTS5 indexes live in a single `dist/index.db`, leaving your game and Workshop directories untouched.
- **Static reconstruction with explicit boundaries**: Offline evaluation cannot equal live game runtime (custom C# `PatchOperation` subclasses, runtime Def mutations, or reflection-based Harmony targets). Instead of silently skipping or guessing, Subcore flags them as unresolved or `dynamic` so the agent reads the underlying source.
- **Complementary to runtime tools**: Use Subcore for offline static analysis and patch tracing; pair it with [kearril/RimSearcher](https://github.com/kearril/RimSearcher) when you need an in-game runtime Def snapshot, or [pardeike/RimBridgeServer](https://github.com/pardeike/RimBridgeServer) for live UI/in-game automation testing.

---

## Quick Start

> **Automated Setup via AI Agent**: If you use an AI coding agent with terminal access (Claude Code, Cursor, Codex, Antigravity, etc.), paste the prompt below to let it check prerequisites, clone and install Subcore, run the initial sync, and register the MCP server automatically:
>
> ```text
> Read the README at https://github.com/dyan-premeq/Subcore, clone and install Subcore locally, run the initial sync (bun run sync), and register it in this client's global MCP configuration.
> ```

### 1. Prerequisites

- [Bun](https://bun.com/) (bundled with SQLite 3.43+ and [FTS5 contentless-delete](https://www.sqlite.org/fts5.html#contentless_delete_tables) support)
- [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg` on `PATH`)
  On Windows, install both with `winget` (restart your terminal afterwards so `PATH` refreshes):
  ```powershell
  winget install Oven-sh.Bun BurntSushi.ripgrep.MSVC
  ```
- Optional, for C# assembly decompilation: [ilspycmd](https://github.com/icsharpcode/ILSpy) (requires the .NET runtime, or place a prebuilt binary at `bin/ilspycmd.exe` on Windows / `bin/ilspycmd` on Linux & macOS).
  ```sh
  dotnet tool install -g ilspycmd
  ```
  Without it, XML Defs and Patches still sync cleanly while C#/Harmony assembly decompilation is skipped with a warning.

### 2. Clone & Install

```sh
git clone https://github.com/dyan-premeq/Subcore.git
cd Subcore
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

> **Storage** `dist/index.db` stores indexes, sync metadata, and compressed XML, authored C#, and decompiled C#. Run `bun run sync` to rebuild the index. Sync leaves the game and mod directories untouched.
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

When following `ModsConfig.xml`, Subcore keeps every active package in the listed order, including Core and DLC. In a pinned profile with `autoOrder: false`, it adds only missing packages from `base` at the start. If an explicit profile path does not exist, sync stops with an error.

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

**Claude Code one-liner (global user scope):**

```sh
claude mcp add --scope user subcore -- bun run /path/to/Subcore/src/stdio.ts
```

**Other clients** — add Subcore to your client's MCP configuration (e.g. `.mcp.json`, `.cursor/mcp.json`, or `claude_desktop_config.json`):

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

- **`find_refs`** — Reference lookup across all layers at once: vanilla Defs and C# source, mod XML, decompiled mod assemblies, XML patches, and Harmony hooks. Takes one exact identifier (`defName`, C# type, or method). Its Def section lists the surviving definition of each type. Source matches include authored files.

### Def Inspection & Discovery

- **`get_def_details`** returns the surviving Def for an exact `defName`. The default `view="patched"` includes the final XML, its source file and the mods that patched the Def or its selected parent templates. A Def removed by a patch has no final entry.
- Use `view="raw"` for the authored XML. Add `dup="all"` to inspect every defining mod in load order. The default raw result is the last authored version.
- **`search_defs`** searches surviving Defs by partial `defName` or final label, including Defs created by patches. Use `dup="all"` to search authored names and labels. Omit `query` to list results by `defType` or source `mod`.

### Patch & Hook Reverse-Lookup

- **`search_patches`** filters by `defName`, `packageId` or `opClass`. Use `unresolvedOnly: true` alone to list unsupported custom operations and evaluation errors, including those with unknown targets.
- **Patch coverage** `unresolvedPatchCount` covers the entire profile. `possibleDefs` and the `possiblePatches` in `get_def_details` come from literal `<defName>` values and XPath `defName = "..."` comparisons inside unresolved operations, including nested branches. These hints never count toward `patchedBy`. Dynamic targets can leave no hints. Check the patch source, settings and C# before inferring runtime values.
- **`search_harmony`** — Reverse lookup of Harmony patches by `targetType`, `targetMethod`, or patching `mod`. Static analysis of decompiled mod assemblies; runtime-resolved targets are marked `dynamic`.

### C# & Source Navigation

- **`read_csharp_symbol`** — Read a C# type, method, or field by name, for example `RimWorld.FoodUtility` or `QuestUtility.IsQuestLodger`. A qualified type name must match its namespace. Long type results show hidden line ranges. Long member results give a line number for `read_file`.
- **`search_source`** searches by `scope` and `file_pattern`. FTS5 narrows candidates where possible. Other patterns scan the snapshot.
- **`read_file`** — Read a specific file from the game, mod, or decompiled sources by relative path and line range.
- **`list_directory`** browses virtual directories.

`search_source`, `read_file` and `list_directory` default to the published snapshot. Set `loaded_only: false` to inspect live disk files, including translations and inactive versions. This mode excludes database-only decompiled files and uses `ripgrep` for search.

### Profile & Index Management

- **`list_mods`** — Overview of active mods in the profile, load order, and dependency/compatibility warnings (`detail: true` + `page` or `packageId` for per-mod folders and asset counts).
- **`sync_profile`** — Refresh the index (follows RimWorld's active `ModsConfig.xml` by default, or `subcore.profile.json` when present).
  - `full` *(default `false`)*: Force a full re-index of all layers.
  - `gameRoot` *(optional)*: Override Steam auto-detection / `SUBCORE_GAME_ROOT` / remembered installation path.

---

## How It Works

### Incremental Sync

1. **Fingerprints**: Sync checks the root and active folders for metadata, XML, C# source, and DLLs. It uses file size and timestamps before it reads file contents. `Languages/` and inactive version folders are not part of the fingerprint.
2. **C# source** Sync decompiles selected assemblies even when a mod bundles source, excluding Harmony framework libraries. For mods with eligible DLLs, symbols and Harmony hooks come from decompiled code. Bundled source remains readable and searchable. Source-only mods also provide type lookups. Check `list_mods` for decompilation warnings.
3. **XML**: XML evaluation uses a separate fingerprint for active `Defs/` and `Patches/`. It also responds to changes in the order of XML contributors and in tracked load conditions. Raw XML is compressed; identical final XML uses the same stored copy.
4. **SQLite**: Preparation and decompilation do not hold the database write lock. Sync publishes the new index in one transaction (`BEGIN IMMEDIATE`).

### RimWorld Pipeline Fidelity

1. **Load-Order Accurate**: Supports topological sorting from `About.xml` rules (`autoOrder: true`) or exact player order (`autoOrder: false`).
2. **Patch Before Inheritance**: Faithful to RimWorld's `LoadedModManager`, XML `PatchOperation` rules run on the raw unified Def tree before `XmlInheritance` resolves abstract parents and templates. Both stages share one `libxml2-wasm` DOM, with no JSON round-trip in between.
3. The evaluator reads the same XML snapshot as the full-text index. Each surviving `(defType, defName)` records its source file and confirmed patching mods. `defType` is the XML tag. The runtime `Class` can differ.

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

This project has no official affiliation or commercial partnership with Ludeon Studios. RimWorld is a registered trademark of Ludeon Studios.

While decompiling RimWorld's own assemblies for mod development is permitted under the [RimWorld EULA](https://rimworldgame.com/eula), third-party mods are subject to their respective authors' licenses and terms. **Do not use Subcore to reverse-engineer, decompile, or extract code or assets from mods whose authors have chosen closed-source protection.**

You are solely responsible for how you use this tool. The author of Subcore assumes no responsibility or liability for any disputes, claims, or legal consequences arising from its misuse.

## License

Subcore is licensed under the [GNU General Public License v3.0](./LICENSE) (`GPL-3.0-only`).

Portions of this project are derived from [**realloon/RimSage**](https://github.com/realloon/RimSage) (MIT License); the original copyright and license notice are preserved in [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md).
