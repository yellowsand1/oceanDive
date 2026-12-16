/** The client's OS, mirroring freefall's `platforms.py`.
 *
 * It decides which keyboard the planner writes for (ctrl shortcuts off
 * macOS, where `cmd` is the Windows or Super key), which key combos the
 * safety gate treats as deleting or as plain navigation, and which shell
 * text it denies. A client that names no platform gets the host's own OS.
 */

export type Platform = 'macos' | 'windows' | 'linux'

export const PLATFORMS: readonly Platform[] = ['macos', 'windows', 'linux']

export const PLATFORM_NAMES: Record<Platform, string> = {
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
}

/** The host OS, as freefall's brain sees it: Windows on win32, else macOS. */
export function localPlatform(): Platform {
  return process.platform === 'win32' ? 'windows' : 'macos'
}

/** Resolve a `platform` value; absent means the host's own OS. */
export function resolvePlatform(platform: string | null | undefined): Platform {
  if (platform === null || platform === undefined) return localPlatform()
  if (!(PLATFORMS as readonly string[]).includes(platform)) {
    throw new Error(`unknown platform ${JSON.stringify(platform)}`)
  }
  return platform as Platform
}
