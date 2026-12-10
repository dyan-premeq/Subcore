import { join } from 'node:path'

export const root = join(import.meta.dir, '../../')
export const distPath = join(root, 'dist')

export const decompiledPath = join(distPath, 'decompiled')
export const indexDbPath = join(distPath, 'index.db')
export const modsManifestPath = join(distPath, 'mods-manifest.json')

// #region Optional mod-support configuration (M1)
// All are environment-overridable; CLI args take precedence over these (see
// sync/profile.ts). They are functions (not constants) so tests and callers can
// set process.env at runtime.

export function gameRootFromEnv(): string | undefined {
  return process.env.SUBCORE_GAME_ROOT
}

export function workshopRootFromEnv(): string | undefined {
  return process.env.SUBCORE_WORKSHOP_ROOT
}

export function modsConfigFromEnv(): string | undefined {
  return process.env.SUBCORE_MODS_CONFIG
}

export function profilePathFromEnv(): string {
  return process.env.SUBCORE_PROFILE ?? join(root, 'subcore.profile.json')
}
// #endregion
