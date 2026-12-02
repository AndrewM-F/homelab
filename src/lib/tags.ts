import type { Tag } from './types'

/**
 * Default marks for footer tags. An inventory tag can override this with
 * `{ "label": "docker", "icon": "docker" }`; otherwise a well-known label gets
 * its mark here and unknown labels fall back to the Logo monogram.
 */
const TAG_ICONS: Record<string, string> = {
  ubuntu: 'ubuntu-linux',
  docker: 'docker',
  ci: 'gitlab',
  'ci/cd': 'gitlab',
  arch: 'arch-linux',
  hyprland: 'hyprland',
  proxmox: 'proxmox',
  debian: 'debian',
  'windows 11': 'windows-11',
  macos: 'apple',
  arm: 'arm',
  testing: 'testing',
  tailnet: 'tailscale',
  dns: 'pi-hole',
  monitoring: 'uptime-kuma',
  passwords: 'vaultwarden',
  streaming: 'jellyfin',
  requests: 'seerr',
  acquisition: 'seerr',
  automation: 'radarr',
  indexers: 'prowlarr',
  subtitles: 'bazarr',
  downloads: 'sabnzbd',
  retro: 'romm',
  nas: 'zimaos',
}

export function tagIcon(tag: Tag): string | undefined {
  return tag.icon ?? TAG_ICONS[tag.label.toLowerCase()]
}

/** Searchable text for a machine's or service's tags. */
export function tagText(tags: Tag[] | undefined): string {
  return tags?.map((tag) => tag.label).join(' ') ?? ''
}
