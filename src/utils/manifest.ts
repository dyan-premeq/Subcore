import { existsSync, readFileSync } from 'node:fs'
import { modsManifestPath } from './env'
import type { ModsManifest } from '../types'

/** Published profile and effective files for loaded_only source searches. */
export function readManifest(path = modsManifestPath): ModsManifest | null {
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, 'utf8')) as ModsManifest
}
