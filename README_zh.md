# Subcore

[![MCP Server](https://badge.mcpx.dev?type=server)](https://modelcontextprotocol.io/introduction) [![bun](https://img.shields.io/badge/Bun-%23000000.svg?style=flat&logo=bun)](https://bun.com/) [![ripgrep](https://img.shields.io/badge/ripgrep-%23000000.svg?style=flat&logo=rust)](https://github.com/BurntSushi/ripgrep)

[English](./README.md) | 简体中文

Subcore 是一个给 RimWorld Mod 开发用的 MCP Server，基于 [**realloon/RimSage**](https://github.com/realloon/RimSage) 改写，重点适配了装有大量 Mod 的环境。

Subcore 按加载顺序解析 `LoadFolders.xml`、执行支持的 XML 补丁、展开继承，并索引 C# 和 Harmony。AI 可以离线查阅上次同步的 XML 和源码。

---

## 能做什么？

- **不开游戏、专治百 Mod 叠罗汉**：改完 XML Patch 或排查整合包冲突时，不用每次花五分钟重启游戏；哪怕整合包崩得进不去主菜单，照样能离线查依赖警告和补丁覆盖链。
- **不仅看“最终长啥样”，还能查“是谁干的”**：一个 Server 串起 **XML 定义 ↔ XML Patch ↔ C# 类/方法 ↔ Harmony 钩子** 四层。不仅能看到数值和逻辑，还能看到是哪个 Mod 最终决定了它。
- **不污染目录**：所有快照、zstd 压缩源码与 FTS5 索引收敛在单个 `dist/index.db`，不动游戏和创意工坊目录一分一毫。
- **静态重建，显式标出边界**：离线重建无法等价于游戏运行时（如自定义 C# `PatchOperation`、运行时改写 Def 或动态反射 Harmony）。遇到这类情况不会静默忽略或猜测，而是显式标记为未解析或 `dynamic`，引导 AI 去读对应源码。
- **与其他工具互补**：离线静态查阅与补丁冲突溯源用 Subcore；需要运行时 Def 最终态快照可配合 [kearril/RimSearcher](https://github.com/kearril/RimSearcher)；需要进游戏实机点 UI / 自动化测试可配合 [pardeike/RimBridgeServer](https://github.com/pardeike/RimBridgeServer)。

---

## 快速开始

> **交给 AI 助手自动安装**：如果你在使用带终端权限的编码助手（Claude Code、Cursor、Codex、Antigravity 等），可以直接把下面这句话发给它，由它代为检查环境、克隆安装、执行首次同步并写入客户端 MCP 配置：
>
> ```text
> 请参考 https://github.com/dyan-premeq/Subcore 的 README，帮我在本地克隆安装 Subcore、执行首次同步（bun run sync），并把它注册到当前客户端的全局 MCP 配置中。
> ```

### 1. 环境准备

- [Bun](https://bun.com/)（内置 SQLite 3.43+，需要支持 [FTS5 contentless-delete](https://www.sqlite.org/fts5.html#contentless_delete_tables)）
- [ripgrep](https://github.com/BurntSushi/ripgrep)（确保 `rg` 在 `PATH` 中）
  Windows 可通过 `winget` 一键安装上述两项（安装后重开终端以刷新 `PATH`）：
  ```powershell
  winget install Oven-sh.Bun BurntSushi.ripgrep.MSVC
  ```
- 反编译 DLL 用（可选）：[ilspycmd](https://github.com/icsharpcode/ILSpy)（通过下述 `dotnet tool` 全局安装需要本机具备 `.NET` 运行时；也可直接把独立可执行文件放在 `bin/ilspycmd.exe`（Windows）或 `bin/ilspycmd`（Linux/macOS））。
  ```sh
  dotnet tool install -g ilspycmd
  ```
  未安装时依然可以正常同步和排查 XML Def 与补丁冲突，只是跳过 C#/Harmony 程序集反编译并给出警告。

### 2. 克隆与安装依赖

```sh
git clone https://github.com/dyan-premeq/Subcore.git
cd Subcore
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

> **存储**　`dist/index.db` 保存索引、同步元数据和压缩的 XML、手写及反编译 C#。运行 `bun run sync` 即可重建索引。同步不修改游戏和 Mod 目录。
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

跟随 `ModsConfig.xml` 时，Subcore 按文件顺序加载所有启用的包，包括 Core 和 DLC。手写 profile 设置 `autoOrder: false` 时，只把 `base` 中未列出的包补到开头。显式指定的 profile 路径不存在时，同步报错退出。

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

**Claude Code 一键全局接入：**

```sh
claude mcp add --scope user subcore -- bun run /path/to/Subcore/src/stdio.ts
```

**其他客户端**在对应的 MCP 配置文件（如 `.mcp.json`、`.cursor/mcp.json`、`claude_desktop_config.json`）里加上：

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

- **`search_patches`** 可按 `defName`、`packageId` 或 `opClass` 查询。单独使用 `unresolvedOnly: true` 可列出不支持的自定义操作和求值错误，包括无法定位目标的操作。
- **补丁覆盖范围**　`unresolvedPatchCount` 统计整个配置中未求值的操作。`possibleDefs` 和 `get_def_details` 的 `possiblePatches` 根据操作及其嵌套 XML 中的 `<defName>` 和 XPath 的 `defName = "..."` 提取线索。这些线索不计入 `patchedBy`。动态目标可能没有线索，需查对应的补丁文件、设置和 C#。
- **`search_harmony`** — 反查 Harmony 补丁，支持按目标类 `targetType`、目标方法 `targetMethod` 或来源 `mod` 过滤。基于静态解析；运行时动态拼目标的补丁会标成 `dynamic`，需要再去读对应源码。

### 看 C# 和源码文件

- **`read_csharp_symbol`**：按类型名或成员名读 C# 源码，例如 `RimWorld.FoodUtility` 和 `QuestUtility.IsQuestLodger`。指定命名空间时必须精确匹配。长类型会标出折叠行号，长成员会给出 `read_file` 的续读行号。
- **`search_source`** 按 `scope` 和 `file_pattern` 搜索。能用 FTS5 时先缩小候选范围，其余正则直接扫描快照。
- **`read_file`**：按虚拟路径和行号读取文件。
- **`list_directory`** 列出虚拟目录中的文件和子目录。

`search_source`、`read_file` 和 `list_directory` 默认只查快照。传 `loaded_only: false` 可查看当前磁盘上的文件，包括翻译和未激活的版本目录。此模式不包含库内反编译文件，搜索使用 `ripgrep`。

### Profile 与索引管理

- **`list_mods`** — 查看当前 profile 里有哪些 Mod、加载顺序以及依赖/兼容警告（`detail: true` + `page` 或传单个 `packageId` 可看详细目录和资产计数）。
- **`sync_profile`** — 刷新索引（默认实时跟随游戏 `ModsConfig.xml`，存在 `subcore.profile.json` 时按锁定配置走）：
  - `full`（默认 `false`）：强制全量重建索引。
  - `gameRoot`（可选）：临时指定 RimWorld 安装目录（未指定时自动探测或使用记忆路径）。

---

## 底层是怎么跑的

### 增量同步

1. **指纹**：只检查根目录和激活目录中的元数据、XML、C# 源码和 DLL。先比较文件时间戳和大小，再决定是否读取文件内容。`Languages/` 和未激活的版本目录不计入指纹。
2. **C# 源码**　同步会反编译选中的 Mod 程序集，跳过 Harmony 框架库。存在待反编译 DLL 时，符号和 Harmony 记录取自反编译结果，随附源码可供全文搜索和阅读。无此类 DLL 时，手写源码仍提供类型索引。反编译缺失请查看 `list_mods` 警告。
3. **XML**：激活的 `Defs/` 和 `Patches/` 有独立指纹。参与 XML 加载的包调整顺序或已记录的加载条件改变时，也会重算。原始 XML 压缩入库，内容相同的最终 XML 复用原文。
4. **SQLite**：准备和反编译阶段不持有数据库写锁。同步在一个事务（`BEGIN IMMEDIATE`）内提交新索引。

### 贴合 RimWorld 加载规则

1. **加载顺序**：既支持按 `About.xml` 的 `loadAfter` / `loadBefore` / 依赖自动拓扑排序，也支持 `autoOrder: false` 原样照搬玩家顺序。
2. **先 Patch 后继承**：和 RimWorld 的 `LoadedModManager` 一致，先在原始 Def 树上按顺序跑完 `PatchOperation`，再做 `XmlInheritance` 继承展开。两个阶段共用同一份 `libxml2-wasm` DOM，中间不经过 JSON 转换。
3. XML 求值读取和全文索引相同的快照内容。结果按 `(defType, defName)` 保存，记录来源文件和已确认的修改者。`defType` 是 XML 标签，运行时实例的 `Class` 可能不同。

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

本项目与 Ludeon Studios 无任何官方从属或商业合作关系。RimWorld 是 Ludeon Studios 的注册商标。

虽然根据 [RimWorld EULA](https://rimworldgame.com/eula)，为开发 Mod 反编译游戏本体是允许的，但第三方 Mod 仍受各自作者的协议和版权保护。**请勿使用本工具去逆向分析、反编译或提取作者选择闭源保护的 Mod。**

本工具仅作为本地开发辅助提供，具体使用方式及后果由使用者自行承担。因使用本工具引发的任何版权、协议或其他纠纷，作者概不负责。

## 开源协议

Subcore 采用 [GNU General Public License v3.0](./LICENSE)（`GPL-3.0-only`）开源。

项目包含源自 [**realloon/RimSage**](https://github.com/realloon/RimSage)（MIT 协议）的代码，原始版权与许可声明保留在 [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)。
