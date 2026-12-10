import { spawnSync } from 'bun'
import { readdirSync, existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type {
  LoadFolderEntry,
  ModDependency,
  ModInfo,
  ModSource,
} from '../types'
import { compareStrings } from './compare'
import { XmlDocument, XmlElement } from 'libxml2-wasm'

// Official package ids in ProductPackageIDs order (ModContentPack.cs:50-62).
export const PRODUCT_PACKAGE_IDS = [
  'ludeon.rimworld',
  'ludeon.rimworld.royalty',
  'ludeon.rimworld.ideology',
  'ludeon.rimworld.biotech',
  'ludeon.rimworld.anomaly',
  'ludeon.rimworld.odyssey',
] as const

/** Official Core package id (first of ProductPackageIDs, ModContentPack.cs:50-62). */
export const CORE_PACKAGE_ID = PRODUCT_PACKAGE_IDS[0]

/** Fallback mapping Data/<folder> -> packageId when About.xml is unreadable. */
const DATA_CATEGORY_PACKAGE_IDS: Record<string, string> = {
  Core: CORE_PACKAGE_ID,
  Royalty: 'ludeon.rimworld.royalty',
  Ideology: 'ludeon.rimworld.ideology',
  Biotech: 'ludeon.rimworld.biotech',
  Anomaly: 'ludeon.rimworld.anomaly',
  Odyssey: 'ludeon.rimworld.odyssey',
}

export interface DiscoverModsOptions {
  gameRoot: string
  workshopRoot?: string
  localModsRoot?: string
  /** current game version ("1.6.4871"); enables version warnings when given */
  gameVersion?: string
}

/**
 * Metadata-level scan of every known mod location. Discovery is always
 * exhaustive and cheap (About.xml + LoadFolders.xml only); profile selection
 * happens separately (profile.ts + load-order.ts).
 */
export function discoverMods(opts: DiscoverModsOptions): ModInfo[] {
  const mods = discoverBaseMods(opts)

  // 2. Local mods (<gameRoot>/Mods).
  const localModsRoot = opts.localModsRoot ?? join(opts.gameRoot, 'Mods')
  mods.push(...discoverDirectory(localModsRoot, 'local', opts.gameVersion))

  // 3. Workshop mods.
  const workshopRoot = opts.workshopRoot ?? inferWorkshopRoot(opts.gameRoot)
  if (workshopRoot) {
    const contentRoot = join(workshopRoot, 'content', '294100')
    mods.push(...discoverDirectory(contentRoot, 'workshop', opts.gameVersion))
  }

  return mods
}

export function discoverBaseMods(opts: DiscoverModsOptions): ModInfo[] {
  const mods: ModInfo[] = []

  // 1. Data packages (builtin Core + DLCs), Core first, then Data order.
  const dataDir = join(opts.gameRoot, 'Data')
  const categories = existsSync(dataDir)
    ? readdirSync(dataDir, { withFileTypes: true })
        .filter(e => e.isDirectory())
        .map(e => e.name)
        .sort((a, b) => (a === 'Core' ? -1 : b === 'Core' ? 1 : compareStrings(a, b)))
    : []

  for (const category of categories) {
    const rootPath = join(dataDir, category)
    const fallbackPackageId =
      DATA_CATEGORY_PACKAGE_IDS[category] ?? `ludeon.rimworld.${category.toLowerCase()}`
    const info = readModDir(
      rootPath,
      category === 'Core' ? 'builtin' : 'dlc',
      fallbackPackageId,
      opts.gameVersion,
    )
    if (info) {
      info.dataCategory = category
      mods.push(info)
    }
  }

  return mods
}

function discoverDirectory(
  dir: string,
  source: ModSource,
  gameVersion?: string,
): ModInfo[] {
  if (!existsSync(dir)) return []

  const mods: ModInfo[] = []
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name)
    .sort()

  for (const name of entries) {
    const info = readModDir(join(dir, name), source, normalizePackageId(name), gameVersion)
    if (info) mods.push(info)
  }
  return mods
}

// 1.7 ModMetaData.Init uses GenFile.ResolveCaseInsensitiveFilePath for metadata.
function resolveMetadataPath(root: string, ...names: string[]): string | undefined {
  let path = root
  for (const name of names) {
    const entries = readdirSync(path, { withFileTypes: true })
    const entry = entries.find(e => e.name === name)
      ?? entries.find(e => e.name.toLowerCase() === name.toLowerCase())
    if (!entry || (name === 'About' && !entry.isDirectory())) return undefined
    path = join(path, entry.name)
  }
  return path
}

export function readModDir(
  rootPath: string,
  source: ModSource,
  fallbackPackageId: string,
  gameVersion?: string,
): ModInfo | undefined {
  if (!existsSync(rootPath)) return undefined

  const warnings: string[] = []
  const dirName = basename(rootPath)

  const aboutPath = resolveMetadataPath(rootPath, 'About', 'About.xml')
  let aboutXml: string | undefined
  if (!aboutPath) {
    warnings.push('missing About.xml; using directory name as packageId')
  }

  if (aboutPath) {
    try {
      aboutXml = readFileSync(aboutPath, 'utf8')
    } catch {
      warnings.push(`failed to read ${aboutPath}`)
    }
  }

  const meta = aboutXml ? parseAboutXml(aboutXml, warnings) : undefined

  const packageId = normalizePackageId(meta?.packageId ?? '') || fallbackPackageId
  if (!meta?.packageId) {
    warnings.push('missing packageId in About.xml; using directory name as packageId')
  }

  const supportedVersions = (meta?.supportedVersions ?? [])
    .map(parseVersionToken)
    .filter((v): v is string => v !== undefined)

  const mod: ModInfo = {
    packageId,
    name: meta?.name || dirName,
    author: meta?.author || undefined,
    source,
    rootPath,
    supportedVersions,
    loadFolders: parseLoadFoldersXmlRaw(rootPath),
    versionDirs: listVersionDirs(rootPath),
    dependencies: meta?.dependencies ?? [],
    loadAfter: meta?.loadAfter ?? [],
    loadBefore: meta?.loadBefore ?? [],
    incompatibleWith: meta?.incompatibleWith ?? [],
    warnings,
    dataCategory: undefined,
  }

  applyPerVersionData(mod, meta, gameVersion)

  if (gameVersion && supportedVersions.length > 0) {
    const current = gameVersion.split('.').slice(0, 2).join('.')
    if (!supportedVersions.includes(current)) {
      mod.warnings.push(`unsupportedVersion: ${current} not in supportedVersions`)
    }
  }

  return mod
}

// #region About.xml parsing

/** Per-version blocks in document order: [normalized version key, parsed list]. */
type VersionedList<T> = Array<[string, T[]]>

interface AboutMetaData {
  packageId?: string
  name?: string
  author?: string
  supportedVersions: string[]
  dependencies: ModDependency[]
  loadAfter: string[]
  loadBefore: string[]
  incompatibleWith: string[]
  dependenciesByVersion: VersionedList<ModDependency>
  loadAfterByVersion: VersionedList<string>
  loadBeforeByVersion: VersionedList<string>
  incompatibleWithByVersion: VersionedList<string>
}

function childElements(el: XmlElement | undefined, name?: string): XmlElement[] {
  const result: XmlElement[] = []
  for (let node = el?.firstChild; node; node = node.next) {
    if (node instanceof XmlElement && (name === undefined || node.name === name)) result.push(node)
  }
  return result
}

function childText(el: XmlElement | undefined, name: string): string | undefined {
  return childElements(el, name)[0]?.content.trim()
}

function readStrings(el?: XmlElement): string[] {
  return childElements(el, 'li').map(li => li.content.trim()).filter(v => v !== '')
}

function readDependencies(el?: XmlElement): ModDependency[] {
  return childElements(el, 'li').flatMap(li => {
    const packageId = childText(li, 'packageId')
    if (!packageId) return []
    const dep: ModDependency = { packageId: normalizePackageId(packageId) }
    const displayName = childText(li, 'displayName')
    if (displayName) dep.displayName = displayName
    return [dep]
  })
}

function readVersioned<T>(el: XmlElement | undefined, read: (block: XmlElement) => T[]): VersionedList<T> {
  const result: VersionedList<T> = []
  for (const block of childElements(el)) {
    const key = normalizeVersionKey(block.name)
    if (key !== undefined) result.push([key, read(block)])
  }
  return result
}

function parseAboutXml(xml: string, warnings: string[]): AboutMetaData | undefined {
  let doc: XmlDocument
  try {
    doc = XmlDocument.fromString(xml)
  } catch (error) {
    warnings.push(`failed to parse About.xml: ${String(error)}`)
    return undefined
  }
  try {
    // 1.7 DirectXmlLoader.ItemFromXmlFile reads DocumentElement regardless of its name.
    const root = doc.root
    const field = (name: string) => childElements(root, name)[0]
    // ModMetaData.Authors prefers non-empty <authors><li>...</li></authors>, falling back to <author>.
    const authorsList = readStrings(field('authors'))
    const authorEl = field('author')
    const authors = authorsList.length > 0 ? authorsList : authorEl ? [authorEl.content.trim()] : []
    return {
      packageId: childText(root, 'packageId'),
      name: childText(root, 'name'),
      author: authors.filter(v => v !== '').join(', '),
      supportedVersions: readStrings(field('supportedVersions')),
      dependencies: readDependencies(field('modDependencies')),
      loadAfter: readStrings(field('loadAfter')),
      loadBefore: readStrings(field('loadBefore')),
      incompatibleWith: readStrings(field('incompatibleWith')),
      dependenciesByVersion: readVersioned(field('modDependenciesByVersion'), readDependencies),
      loadAfterByVersion: readVersioned(field('loadAfterByVersion'), readStrings),
      loadBeforeByVersion: readVersioned(field('loadBeforeByVersion'), readStrings),
      incompatibleWithByVersion: readVersioned(field('incompatibleWithByVersion'), readStrings),
    }
  } finally {
    doc.dispose()
  }
}

// 1.7 ModMetaData.InitVersionedData and VersionedData<T>.GetItemForVersion.
function applyPerVersionData(
  mod: ModInfo,
  meta: AboutMetaData | undefined,
  gameVersion?: string,
): void {
  if (!meta || !gameVersion) return

  const current = parseVersionTuple(gameVersion)
  if (!current) return

  const version = current.slice(0, 2).join('.')
  const supported = mod.supportedVersions.map(v => parseVersionTuple(v)!)
  const fallback = supported.some(v => v[0] === current[0] && v[1] === current[1])
    ? undefined
    : supported.filter(v => compareTuples(v, current) < 0)
        .sort((a, b) => compareTuples(b, a))[0]?.slice(0, 2).join('.')

  // First matching block wins; an explicit empty block replaces the unversioned list.
  const pick = <T>(blocks: VersionedList<T>): T[] | undefined => {
    for (const wanted of [version, fallback]) {
      if (!wanted) continue
      const block = blocks.find(([key]) => key === wanted)
      if (block) return block[1]
    }
    return undefined
  }

  mod.dependencies = pick(meta.dependenciesByVersion) ?? mod.dependencies
  mod.loadAfter = pick(meta.loadAfterByVersion) ?? mod.loadAfter
  mod.loadBefore = pick(meta.loadBeforeByVersion) ?? mod.loadBefore
  mod.incompatibleWith = pick(meta.incompatibleWithByVersion) ?? mod.incompatibleWith
}

// #endregion

// #region LoadFolders.xml parsing (raw)

/**
 * Parses <root>/LoadFolders.xml into normalized per-version folder lists.
 * Keys are lowercased with a leading 'v' stripped ("v1.6" -> "1.6"), matching
 * ModLoadFolders.LoadDataFromXmlCustom.
 */
export function parseLoadFoldersXmlRaw(rootPath: string): ModInfo['loadFolders'] {
  const path = resolveMetadataPath(rootPath, 'LoadFolders.xml')
  if (!path) return {}

  const result: ModInfo['loadFolders'] = Object.create(null)
  try {
    const doc = XmlDocument.fromString(readFileSync(path, 'utf8'))
    try {
      // 1.7 ModLoadFolders.LoadDataFromXmlCustom appends repeated blocks in document order.
      for (let block = doc.root.firstChild; block; block = block.next) {
        if (!(block instanceof XmlElement)) continue
        const key = normalizeVersionKey(block.name)
        if (key === undefined) continue
        const list = result[key] ??= []
        for (let item = block.firstChild; item; item = item.next) {
          if (!(item instanceof XmlElement)) continue
          const text = item.content.replaceAll('\\', '/')
          const entry: LoadFolderEntry = { folderName: text === '/' ? '' : text }
          const any = splitPackageIds(item.attr('IfModActive')?.value)
          const all = splitPackageIds(item.attr('IfModActiveAll')?.value)
          const none = splitPackageIds(item.attr('IfModNotActive')?.value)
          if (any) entry.requiredAnyOf = any
          if (all) entry.requiredAllOf = all
          if (none) entry.disallowedAnyOf = none
          list.push(entry)
        }
      }
    } finally {
      doc.dispose()
    }
  } catch {
    return {}
  }
  return result
}

function splitPackageIds(value: unknown): string[] | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  return value
    .split(',')
    .map(s => s.trim())
    .filter(s => s !== '')
}

// #endregion

// #region Small helpers

export function normalizePackageId(id: string): string {
  return id.trim().toLowerCase()
}

/** Lowercase + strip "|postfix" (the game's ignorePostfix matching). */
export function packageIdNoSuffix(id: string): string {
  return normalizePackageId(id).split('|')[0]
}

// 1.7 VersionControl.TryParseVersionString parses only the first two Int32 components.
export function parseVersionToken(text: string): string | undefined {
  const parts = text.split('.').slice(0, 2)
  if (parts.length !== 2) return undefined
  const version = parseVersionTuple(parts.join('.'))
  return version?.slice(0, 2).join('.')
}

function listVersionDirs(rootPath: string): string[] {
  if (!existsSync(rootPath)) return []
  return readdirSync(rootPath, { withFileTypes: true })
    .filter(e => e.isDirectory() && parseVersionToken(e.name) !== undefined)
    .map(e => e.name)
}

/** "v1.6" -> "1.6"; returns undefined for keys that cannot be version keys. */
export function normalizeVersionKey(key: string): string | undefined {
  const lower = key.toLowerCase()
  const stripped = lower.startsWith('v') ? lower.slice(1) : lower
  return stripped === '' ? undefined : stripped
}

/** Parses "1.6" / "1.6.4871" into a comparable tuple, or undefined. */
export function parseVersionTuple(version: string): [number, number, number] | undefined {
  const parts = version.trim().split('.')
  if (parts.length < 2 || parts.length > 3) return undefined
  const nums: number[] = []
  for (const part of parts) {
    if (!/^[+-]?\d+$/.test(part.trim())) return undefined
    const value = Number(part)
    if (value < 0 || value > 2147483647) return undefined
    nums.push(value)
  }
  return [nums[0], nums[1], nums[2] ?? 0]
}

/**
 * Extracts the version token from Version.txt content ("1.6.4871 rev590" ->
 * "1.6.4871"). Returns undefined when no version token is found.
 */
export function parseVersionTxt(text: string): string | undefined {
  return /^\s*v?(\d+\.\d+(?:\.\d+)?)/.exec(text)?.[1]
}

export function compareTuples(
  a: [number, number, number],
  b: [number, number, number],
): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

// #endregion

/** Escapes a packageId for use as a dist directory name. */
export function escapePackageDirName(packageId: string): string {
  return packageId.toLowerCase().replace(/[^a-z0-9.]/g, '_')
}

// #region Game & Workshop root discovery

export interface DiscoverGameRootOptions {
  cwd?: string
  platform?: NodeJS.Platform
  homeDir?: string
  steamRoots?: string[]
}

/**
 * Parses Steam's libraryfolders.vdf (both modern `"path"` blocks and legacy
 * numbered entries) into unescaped library root paths.
 */
export function parseSteamLibraryFolders(vdf: string): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  const add = (raw: string) => {
    const clean = raw.replaceAll('\\\\', '\\').trim()
    if (!clean) return
    const key = process.platform === 'win32' ? clean.toLowerCase() : clean
    if (seen.has(key)) return
    seen.add(key)
    paths.push(clean)
  }

  for (const match of vdf.matchAll(/"path"\s+"([^"]+)"/gi)) {
    add(match[1]!)
  }
  for (const match of vdf.matchAll(/^\s*"\d+"\s+"([^"]+)"/gm)) {
    add(match[1]!)
  }
  return paths
}

function canonicalPath(dir: string): string {
  try {
    return realpathSync.native(dir)
  } catch {
    return resolve(dir)
  }
}

function isValidGameRoot(dir: string): boolean {
  if (!existsSync(join(dir, 'Data/Core'))) return false
  const versionPath = join(dir, 'Version.txt')
  if (!existsSync(versionPath)) return false
  try {
    return parseVersionTxt(readFileSync(versionPath, 'utf8')) !== undefined
  } catch {
    return false
  }
}

function checkSteamApps(steamapps: string): { root: string; hasManifest: boolean } | undefined {
  if (!existsSync(steamapps)) return undefined
  const acfPath = join(steamapps, 'appmanifest_294100.acf')
  const hasManifest = existsSync(acfPath)
  let installDir: string | undefined
  if (hasManifest) {
    try {
      const acf = readFileSync(acfPath, 'utf8')
      installDir = /"installdir"\s+"([^"]+)"/i.exec(acf)?.[1]?.replaceAll('\\\\', '\\')
    } catch {
      // fall back to default directory name
    }
  }
  const dirNames = Array.from(new Set([installDir, 'RimWorld'].filter((n): n is string => Boolean(n))))
  for (const name of dirNames) {
    const appDir = join(steamapps, 'common', name)
    for (const candidate of [appDir, join(appDir, 'RimWorldMac.app/Contents/Resources')]) {
      if (isValidGameRoot(candidate)) {
        return { root: canonicalPath(candidate), hasManifest }
      }
    }
  }
  return undefined
}

function queryWindowsSteamRegistry(): string[] {
  const queries: [string, string][] = [
    ['HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'],
    ['HKLM\\SOFTWARE\\Valve\\Steam', 'InstallPath'],
    ['HKCU\\Software\\Valve\\Steam', 'SteamPath'],
  ]
  const found: string[] = []
  for (const [key, value] of queries) {
    try {
      const res = spawnSync(['reg.exe', 'query', key, '/v', value], {
        stdout: 'pipe',
        stderr: 'ignore',
      })
      if (res.exitCode !== 0) continue
      const match = /REG_SZ\s+(.+)$/im.exec(res.stdout.toString())
      if (match?.[1]?.trim()) found.push(match[1].trim())
    } catch {
      // ignore missing reg.exe or registry lookup failures
    }
  }
  return found
}

function platformSteamRoots(platform: NodeJS.Platform, home: string): string[] {
  switch (platform) {
    case 'win32':
      return [
        ...queryWindowsSteamRegistry(),
        join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Steam'),
        join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Steam'),
      ]
    case 'linux':
      return [
        join(home, '.local/share/Steam'),
        join(home, '.steam/steam'),
        join(home, '.steam/root'),
        join(home, '.var/app/com.valvesoftware.Steam/.local/share/Steam'),
      ]
    case 'darwin':
      return [join(home, 'Library/Application Support/Steam')]
    default:
      return []
  }
}

/**
 * Discovers the local RimWorld installation by walking `cwd` ancestors
 * and scanning Steam libraries via registry / platform paths + libraryfolders.vdf.
 */
export function discoverGameRoot(options: DiscoverGameRootOptions = {}): string | undefined {
  const cwd = resolve(options.cwd ?? process.cwd())
  let cur = cwd
  while (true) {
    if (isValidGameRoot(cur)) return canonicalPath(cur)
    if (basename(cur).toLowerCase() === 'steamapps') {
      const found = checkSteamApps(cur)
      if (found) return found.root
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }

  const platform = options.platform ?? process.platform
  const home = options.homeDir ?? homedir()
  const roots = options.steamRoots ?? platformSteamRoots(platform, home)

  const libraries: string[] = []
  const seenLibs = new Set<string>()
  const addLibrary = (dir: string) => {
    const resolved = canonicalPath(dir)
    const key = platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seenLibs.has(key)) return
    seenLibs.add(key)
    libraries.push(resolved)
  }

  for (const steamRoot of roots) {
    if (!existsSync(steamRoot)) continue
    addLibrary(steamRoot)
    for (const vdfRel of ['steamapps/libraryfolders.vdf', 'config/libraryfolders.vdf']) {
      const vdfPath = join(steamRoot, vdfRel)
      if (!existsSync(vdfPath)) continue
      try {
        for (const lib of parseSteamLibraryFolders(readFileSync(vdfPath, 'utf8'))) {
          if (existsSync(lib)) addLibrary(lib)
        }
      } catch {
        // ignore unreadable libraryfolders.vdf
      }
    }
  }

  let fallback: string | undefined
  for (const lib of libraries) {
    const found = checkSteamApps(join(lib, 'steamapps'))
    if (!found) continue
    if (found.hasManifest) return found.root
    fallback ??= found.root
  }
  return fallback
}

/**
 * Steam default layout: game lives at <steam>/steamapps/common/RimWorld ->
 * workshop content at <steam>/steamapps/workshop. Anything else: set
 * SUBCORE_WORKSHOP_ROOT.
 */
export function inferWorkshopRoot(gameRoot: string): string | undefined {
  const candidate = join(gameRoot, '../../workshop')
  return existsSync(candidate) ? candidate : undefined
}

// #endregion
