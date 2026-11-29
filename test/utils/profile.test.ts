import { describe, expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { rmTemp } from '../helpers/fs'
import { join } from 'node:path'
import {
  checkProfileGameVersion,
  discoverModsConfigPath,
  loadProfile,
  parseModsConfig,
  parseProfile,
  profileFromModsConfig,
  readPlayerActiveMods,
  resolveSyncProfile,
} from '../../src/utils/profile'

describe('profile', () => {
  test('missing file or garbage falls back to vanilla-only', () => {
    const missing = loadProfile(join(import.meta.dir, 'does-not-exist.json'))
    expect(missing.exists).toBe(false)
    expect(missing.profile.mods).toEqual([])

    const warnings: string[] = []
    const garbage = parseProfile('nope', warnings)
    expect(garbage.base).toBe('all-dlc')
    expect(warnings.length).toBeGreaterThan(0)
  })

  test('parses a profile: lowercases, dedupes, defaults autoOrder', () => {
    const profile = parseProfile({
      name: 've-compat-dev',
      base: 'core-only',
      mods: ['VanillaExpanded.Framework', 'mehni.pickupandhaul', 'mehni.pickupandhaul'],
    })
    expect(profile.base).toBe('core-only')
    expect(profile.mods).toEqual(['vanillaexpanded.framework', 'mehni.pickupandhaul'])
    expect(profile.autoOrder).toBe(true)
  })

  test('parses ModsConfig activeMods in order', () => {
    const xml = `
      <ModsConfigData>
        <activeMods>
          <li>brrainz.harmony</li>
          <li>ludeon.rimworld</li>
          <li>beta.core</li>
        </activeMods>
      </ModsConfigData>
    `
    expect(parseModsConfig(xml)).toEqual(['brrainz.harmony', 'ludeon.rimworld', 'beta.core'])
  })

  test('snapshots a game config (vanilla stripped, order kept, autoOrder=false)', () => {
    const profile = profileFromModsConfig([
      'brrainz.harmony',
      'ludeon.rimworld',
      'ludeon.rimworld.royalty',
      'beta.core',
      'alpha.tools',
    ])
    expect(profile.autoOrder).toBe(false)
    expect(profile.mods).toEqual(['brrainz.harmony', 'beta.core', 'alpha.tools'])
  })

  test('discovers the Waylith config paths on Windows, Linux/XDG and macOS', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rimsage-config-'))
    const keys = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'LOCALAPPDATA', 'SUBCORE_MODS_CONFIG']
    const original = keys.map(key => process.env[key])
    try {
      process.env.HOME = dir
      process.env.USERPROFILE = dir
      process.env.LOCALAPPDATA = join(dir, 'AppData/Local')
      process.env.XDG_CONFIG_HOME = join(dir, 'custom')
      delete process.env.SUBCORE_MODS_CONFIG
      const suffix = 'Ludeon Studios/RimWorld by Ludeon Studios/Config/ModsConfig.xml'
      const locations = [
        ['win32', join(dir, 'AppData/LocalLow', suffix)],
        ['darwin', join(dir, 'Library/Application Support/RimWorld/Config/ModsConfig.xml')],
        ['linux', join(dir, 'custom/unity3d', suffix)],
      ] as const
      for (const [platform, path] of locations) {
        await Bun.write(path, '')
        expect(discoverModsConfigPath(platform)).toBe(path)
      }
      delete process.env.XDG_CONFIG_HOME
      const standard = join(dir, '.config/unity3d', suffix)
      await Bun.write(standard, '')
      expect(discoverModsConfigPath('linux')).toBe(standard)
    } finally {
      keys.forEach((key, i) => {
        if (original[i] === undefined) delete process.env[key]
        else process.env[key] = original[i]
      })
      await rmTemp(dir)
    }
  })

  test('reads the player ModsConfig from an explicit path', () => {
    const modsConfig = join(import.meta.dir, '../fixtures/game-root/ModsConfig.xml')
    const active = readPlayerActiveMods(modsConfig)
    expect(active?.[0]).toBe('brrainz.harmony')
    expect(active).toContain('gamma.conditional')
  })

  test('checkProfileGameVersion warns on major.minor mismatch only', () => {
    // no declaration -> silent
    expect(checkProfileGameVersion(parseProfile({ mods: [] }), '1.6.4871')).toBeUndefined()
    // same major.minor, different build -> fine
    expect(
      checkProfileGameVersion(parseProfile({ mods: [], gameVersion: '1.6' }), '1.6.4871'),
    ).toBeUndefined()
    // different minor -> mismatch
    const mismatch = checkProfileGameVersion(
      parseProfile({ mods: [], gameVersion: '1.5' }),
      '1.6.4871',
    )
    expect(mismatch).toContain('does not match game version 1.6.4871')
    // unparseable declaration
    const invalid = checkProfileGameVersion(
      parseProfile({ mods: [], gameVersion: 'abc' }),
      '1.6.4871',
    )
    expect(invalid).toContain('not a valid version')
  })

  test('resolveSyncProfile defaults to live ModsConfig, pins when profile exists, and rejects corrupt ModsConfig', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'subcore-resolve-profile-'))
    const prevEnvProfile = process.env.SUBCORE_PROFILE
    const prevEnvModsConfig = process.env.SUBCORE_MODS_CONFIG
    delete process.env.SUBCORE_PROFILE
    delete process.env.SUBCORE_MODS_CONFIG
    try {
      const pinnedPath = join(dir, 'subcore.profile.json')
      const configPath = join(dir, 'ModsConfig.xml')
      const otherConfigPath = join(dir, 'OtherModsConfig.xml')
      await Bun.write(
        configPath,
        '<ModsConfigData><activeMods><li>ludeon.rimworld</li><li>live.mod</li></activeMods></ModsConfigData>',
      )
      await Bun.write(
        otherConfigPath,
        '<ModsConfigData><activeMods><li>ludeon.rimworld</li><li>override.mod</li></activeMods></ModsConfigData>',
      )

      // No pinned file -> uses live ModsConfig via env/discovery
      process.env.SUBCORE_MODS_CONFIG = configPath
      const live = resolveSyncProfile({ defaultProfilePath: pinnedPath })
      expect(live.exists).toBe(false)
      expect(live.profile.mods).toEqual(['live.mod'])
      expect(live.profile.autoOrder).toBe(false)

      // Pinned subcore.profile.json overrides ModsConfig when present
      await Bun.write(
        pinnedPath,
        JSON.stringify({ name: 'pinned', base: 'all-dlc', mods: ['pinned.mod'], autoOrder: true }),
      )
      const pinned = resolveSyncProfile({ defaultProfilePath: pinnedPath })
      expect(pinned.exists).toBe(true)
      expect(pinned.profile.mods).toEqual(['pinned.mod'])

      // Explicit modsConfigPath overrides defaultProfilePath when profilePath is omitted
      const explicitConfig = resolveSyncProfile({ modsConfigPath: otherConfigPath, defaultProfilePath: pinnedPath })
      expect(explicitConfig.exists).toBe(false)
      expect(explicitConfig.profile.mods).toEqual(['override.mod'])

      // Corrupt ModsConfig throws clearly
      await Bun.write(otherConfigPath, '<broken>')
      expect(() => resolveSyncProfile({ modsConfigPath: otherConfigPath })).toThrow('ModsConfig.xml')
    } finally {
      if (prevEnvProfile === undefined) delete process.env.SUBCORE_PROFILE
      else process.env.SUBCORE_PROFILE = prevEnvProfile
      if (prevEnvModsConfig === undefined) delete process.env.SUBCORE_MODS_CONFIG
      else process.env.SUBCORE_MODS_CONFIG = prevEnvModsConfig
      await rmTemp(dir)
    }
  })
})
