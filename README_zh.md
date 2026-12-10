# Subcore

[![MCP Server](https://badge.mcpx.dev?type=server)](https://modelcontextprotocol.io/introduction) [![bun](https://img.shields.io/badge/Bun-%23000000.svg?style=flat&logo=bun)](https://bun.com/) [![ripgrep](https://img.shields.io/badge/ripgrep-%23000000.svg?style=flat&logo=rust)](https://github.com/BurntSushi/ripgrep)

[English](./README.md) | 简体中文

Subcore 是一个给 RimWorld Mod 开发用的 MCP Server，基于 [**realloon/RimSage**](https://github.com/realloon/RimSage) 改写，重点适配了装有大量 Mod 的环境。

它会在本地还原 RimWorld 的加载流程——解析 `LoadFolders.xml`、按加载顺序跑完 XML `PatchOperation` 再做 `XmlInheritance` 继承、反编译并索引 C# 程序集和 Harmony 补丁。接上 AI 编程助手后，模型可以直接查“游戏里最终生效的 Def 和代码是什么”，不用靠猜，也不用对着几万个文件盲搜。

---

## 快速开始

### 1. 环境准备

- [Bun](https://bun.com/)（内置 SQLite 3.43+，需要支持 [FTS5 contentless-delete](https://www.sqlite.org/fts5.html#contentless_delete_tables)）
- [ripgrep](https://github.com/BurntSushi/ripgrep)（确保 `rg` 在 `PATH` 中）
- 反编译 DLL 用（可选，支持 RimWorld 1.6 与 1.7 目录结构）：[ilspycmd](https://github.com/icsharpcode/ILSpy)（通过下述 `dotnet tool` 全局安装需要本机具备 `.NET` 运行时；也可直接把独立可执行文件放在 `bin/ilspycmd.exe`（Windows）或 `bin/ilspycmd`（Linux/macOS））。未安装时依然可以正常同步和排查 XML Def 与补丁冲突，只是跳过 C#/Harmony 程序集反编译并给出警告：
  ```sh
  dotnet tool install -g ilspycmd
  ```

### 2. 安装依赖

```sh
bun install
```

### 3. 第一次同步

Subcore 会自动查找本机 Steam 环世界目录，并默认直接跟随游戏当前启用的 `ModsConfig.xml`：

```sh
bun run sync
```

如果游戏装在非标准目录，首次运行手动传入一次包含 `Version.txt` 的游戏根目录即可（后续会记住，也可通过环境变量 `SUBCORE_GAME_ROOT` 覆盖）：

```sh
bun run sync "/path/to/RimWorld"
```

> **耗时与存储说明**：百模组级别的整合包首次全量同步需反编译原版与 Mod DLL，通常需要**数分钟**（之后无改动时几十毫秒跳过，单 Mod 改动增量同步通常只需数秒）。`<Subcore>/dist/` 下只存放 `index.db`、`mods-manifest.json` 和 `decompiled/`（不再复制游戏或 Mod 资产）；XML 和 C# 源码直接从游戏与 Mod 目录读取，这些目录不会被修改。
> 根据 [RimWorld EULA](https://rimworldgame.com/eula)，为开发 Mod 反编译游戏代码是允许的。

---

## Profile 与同步机制

Subcore 默认实时跟随你游戏/启动器里当前的 Mod 列表，不需要手动维护配置；同时允许 Mod 开发者按需**锁定**一份独立配置：

| 来源 | 用途 | 默认行为 |
| --- | --- | --- |
| `subcore.profile.json`（可用 `SUBCORE_PROFILE` 或 `--profile` 指定） | 可选的**锁定开发配置** | **存在时才生效**——只要文件存在或传了 `--profile`，就优先按它走，避免日常换 Mod 玩影响开发环境 |
| RimWorld 的 `ModsConfig.xml`（自动探测，也可用 `SUBCORE_MODS_CONFIG` / `--mods-config` 指定） | 玩家当前在游戏 / RimSort 里启用的 Mod 与排序 | **默认实时跟随**——没有锁定 profile 时每次同步自动读取它（找不到则按纯原版 + 全 DLC 索引） |

### 常用同步命令

```sh
# 增量同步（自动探测环世界并实时跟随 ModsConfig.xml；若有 subcore.profile.json 则按它走）
bun run sync

# 强制全量重同步并重建所有索引
bun run sync --full

# 单次运行临时指定路径
bun run sync "/path/to/RimWorld" \
  --profile ./my.profile.json \
  --mods-config "/path/to/ModsConfig.xml" \
  --workshop-root "/path/to/workshop"
```

同步结束后会输出一段 JSON，告诉你这次是 `"up-to-date"` 还是 `"synced"`、走了 `"unchanged"` / `"incremental"` / `"full"` 哪种模式、哪些 Mod 变动或移除了、有没有重算 XML，以及耗时。遇到旧版数据库结构时，第一次同步会自动重建。

命令行和 MCP 工具 `sync_profile` 使用同一套同步流程。运行 `bun run regression:patches` 可以查看当前索引的补丁执行统计。

### 可选锁定配置（`subcore.profile.json`）

如果你在开发自己的 Mod，不想被平时玩的整合包列表干扰，可以在仓库根目录放一个 `subcore.profile.json`（或传 `--profile`）：

```jsonc
{
  "name": "my-mod-project",
  "gameVersion": "1.7", // 可选：主次版本和当前游戏不一致时会给出警告
  "base": "all-dlc", // "all-dlc" | "core-only"
  "mods": [
    "brrainz.harmony",
    "oskarpotocki.vanillafactionsexpanded.core",
    "mehni.pickupandhaul"
  ],
  "autoOrder": true // true = 按 About.xml 依赖关系自动排序；false = 严格按数组顺序
}
```

默认直接跟随 `ModsConfig.xml` 时，Subcore 会设为 `autoOrder: false`，原样保留你在游戏里的排序；如果已安装的 DLC 里只启用了一部分，`base` 会切换为 `"core-only"` 并把启用的 DLC 显式列出来。

### 环境变量

| 变量名 | 说明 |
| --- | --- |
| `SUBCORE_GAME_ROOT` | RimWorld 安装目录（优先级高于自动探测与上次记住的路径） |
| `SUBCORE_WORKSHOP_ROOT` | 包含 `content/294100` 的 Steam 创意工坊目录（默认会顺着游戏目录自动找） |
| `SUBCORE_MODS_CONFIG` | `ModsConfig.xml` 路径（未设置锁定 profile 时覆盖默认探测路径） |
| `SUBCORE_PROFILE` | 锁定 profile JSON 路径（设置后优先于 `ModsConfig.xml`） |
| `PORT` | `bun run start:http` 的监听端口（默认 `3000`） |

命令行参数的优先级高于环境变量。

---

## 接入 AI 客户端

Subcore 内置了 MCP server `instructions` 和各工具的参数说明，支持 MCP 的客户端连上之后会自动告诉模型该怎么选工具、怎么核对代码，一般不需要自己手写提示词。

### Stdio 模式（Claude Code、Cursor、Claude Desktop、Antigravity 等）

在客户端的 MCP 配置文件（如 `.mcp.json`、`.cursor/mcp.json`、`claude_desktop_config.json`）里加上：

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

Windows 下请写双反斜杠或正斜杠路径（如 `"C:\\path\\to\\Subcore\\src\\stdio.ts"` 或 `"C:/path/to/Subcore/src/stdio.ts"`）。该配置**无需额外指定 `cwd`**，任意 Mod 项目目录指向同一份 Subcore 仓库即可共享其 `<Subcore>/dist/index.db`。

### Streamable HTTP 模式

先在本地把 HTTP 服务起起来：

```sh
bun run start:http
# 提供 /mcp（Streamable HTTP）和 /health 接口
```

服务只绑定 `127.0.0.1`，且 `/mcp` 会拒绝 `Host` 或 `Origin` 头不是 localhost 的请求（防 DNS rebinding）。

然后把客户端指向这个地址：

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

## MCP 工具列表

一共提供 **10 个只读查询工具**和 **1 个同步工具**。

### 跨层反查引用

- **`find_refs`** — 给一个精确标识符（`defName`、C# 类名或方法名），查询各类型最终生效的 Def、XML 和 C# 源文件中的引用，以及相关的 XML 和 Harmony 补丁。

### 查 Def

- **`get_def_details`** 按精确的 `defName` 返回 Def。默认视图 `view="patched"` 包含补丁和继承生效后的 XML、定义来源文件，以及修改过该 Def 或其父模板的 Mod。补丁移除的 Def 在此视图中查不到。
- 使用 `view="raw"` 查看作者写的 XML。默认返回加载顺序中最后一份原文，加上 `dup="all"` 可以按顺序查看各个 Mod 的定义。
- **`search_defs`** 按部分 `defName` 或最终生效的 `label` 搜索，结果包含补丁新增的 Def。使用 `dup="all"` 可搜索各版本的原始名称和标签。留空 `query` 可按 `defType` 或来源 `mod` 列出结果。

### 查 Patch 和 Harmony

- **`search_patches`** — 反查 XML `PatchOperation`，支持按操作选中或新增的 `defName`、来源 Mod（`packageId`）或操作类（如 `PatchOperationReplace`）过滤。
- **`search_harmony`** — 反查 Harmony 补丁，支持按目标类 `targetType`、目标方法 `targetMethod` 或来源 `mod` 过滤。基于静态解析；运行时动态拼目标的补丁会标成 `dynamic`，需要再去读对应源码。

### 看 C# 和源码文件

- **`read_csharp_symbol`** — 知道类名或方法名就能直接读代码，不用先找文件路径。支持 `FoodUtility`、`RimWorld.FoodUtility`、`QuestUtility.IsQuestLodger` 或显式传 `memberName`，原版和 Mod 反编译代码都能查。
- **`search_source`** — 全文搜 XML 和 C#，支持按 `scope`（`all`、`vanilla`、`mods` 或单个 `packageId`）、`file_pattern` 和 `loaded_only` 过滤。纯标识符直接走 FTS5 索引（很快），正则才会回退到 `ripgrep`。
- **`read_file`** — 按相对路径和行号读取已导入资产里的文件。
- **`list_directory`** — 列出资产目录里的文件结构。

### Profile 与索引管理

- **`list_mods`** — 查看当前 profile 里有哪些 Mod、加载顺序以及依赖/兼容警告（`detail: true` + `page` 或传单个 `packageId` 可看详细目录和资产计数）。
- **`sync_profile`** — 刷新索引（默认实时跟随游戏 `ModsConfig.xml`，存在 `subcore.profile.json` 时按锁定配置走）：
  - `full`（默认 `false`）：强制全量重建索引。
  - `gameRoot`（可选）：临时指定 RimWorld 安装目录（未指定时自动探测或使用记忆路径）。

---

## 底层是怎么跑的

### 增量同步

1. **按内容目录算指纹**：同步时会哈希游戏版本、排序后的 profile、元数据以及实际代码/配置目录（`About/`、`Defs/`、`Patches/`、`Source/`、`Assemblies/`、`Languages/`、`LoadFolders.xml`），跳过 `Textures/` 和 `Sounds/` 这些大体积二进制素材。
2. **跨平台 stat 优先指纹**：按 `(mtimeMs, ctimeMs, size)` 比较文件，只有这个三元组变化才重新读取内容，Windows、Linux、macOS 行为一致（不依赖 NTFS USN 日志）。
3. **分层局部更新**：
   - 单个 Mod 改动时，只重新反编译有变化的 Mod：原版和 Mod 都按类型逐个调用 `ilspycmd -p`（兼容 RimWorld 1.6 / 1.7 目录结构），DLL 哈希没变会复用旧结果。
   - `mods`、`csharp_index`、`harmony_patches` 和 `source_fts`（`contentless_delete=1`）按 Mod 增量替换；只是调整加载顺序时不会重算这些表。
   - 只有涉及 XML 的包内容或顺序变了、`LoadFolders.xml` 命中的版本目录变了，或者 `MayRequire` / `MayRequireAnyOf` / `PatchOperationFindMod` 的判断结果变了，才会重跑全局 XML 求值。
4. **单事务索引提交**：资产原位增量同步，SQLite 变更在单个 WAL 写事务（`BEGIN IMMEDIATE`）里一次性提交，正在查库的只读 MCP 客户端始终读取一致的快照。

### 贴合 RimWorld 加载规则

1. **加载顺序**：既支持按 `About.xml` 的 `loadAfter` / `loadBefore` / 依赖自动拓扑排序，也支持 `autoOrder: false` 原样照搬玩家顺序。
2. **先 Patch 后继承**：和 RimWorld 的 `LoadedModManager` 一致，先在原始 Def 树上按顺序跑完 `PatchOperation`，再做 `XmlInheritance` 继承展开。两个阶段共用同一份 `libxml2-wasm` DOM，中间不经过 JSON 转换。
3. 构建 XML 索引时，Subcore 读取每个 Def 文件一次，记录原文并构建补丁使用的 XML 树。补丁与继承完成后，索引按 `(defType, defName)` 保存最终定义，并记录其**来源文件和修改它的 Mod**。

---

## 开发

```sh
# 类型检查
bun run type-check

# 用当前索引验证 XML Patch 求值回归
bun run regression:patches

# 设置 SUBCORE_GAME_ROOT 后，扫描游戏、本地 Mod 和 RimWorld 创意工坊的补丁
bun run regression:patches --workshop
```

## 免责声明

Subcore 仅用于 RimWorld Mod 开发、兼容性排查和调试。

虽然根据 [RimWorld EULA](https://rimworldgame.com/eula)，为开发 Mod 反编译游戏本体是允许的，但第三方 Mod 仍受各自作者的协议和版权保护。**请勿使用本工具去逆向分析、反编译或提取作者选择闭源保护的 Mod。**

本工具仅作为本地开发辅助提供，具体使用方式及后果由使用者自行承担。因使用本工具引发的任何版权、协议或其他纠纷，作者概不负责。

## 开源协议

Subcore 整体采用 [GNU General Public License v3.0](./LICENSE)（`GPL-3.0-only`）开源。

项目包含源自 [**realloon/RimSage**](https://github.com/realloon/RimSage)（MIT 协议）的代码，原始版权与许可声明保留在 [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)。
