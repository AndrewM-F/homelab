import type { Addresses, DeployConfig, Inventory, Machine, Service, Tag } from './types'

class ShapeError extends Error {}

function fail(path: string, expected: string, got: unknown): never {
  const seen = got === null ? 'null' : Array.isArray(got) ? 'array' : typeof got
  throw new ShapeError(`inventory: ${path} must be ${expected} (got ${seen})`)
}

function asString(value: unknown, path: string, optional = false): string | undefined {
  if (value === undefined || value === null) {
    if (optional) return undefined
    fail(path, 'a non-empty string', value)
  }
  if (typeof value !== 'string' || value.trim() === '') fail(path, 'a non-empty string', value)
  return value.trim()
}

function asStringArray(value: unknown, path: string): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) fail(path, 'an array of strings', value)
  return value.map((item, i) => asString(item, `${path}[${i}]`)!)
}

function parseTags(value: unknown, path: string): Tag[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) fail(path, 'an array of tag strings or objects', value)
  return value.map((item, i) => {
    if (typeof item === 'string') return { label: asString(item, `${path}[${i}]`)! }
    if (typeof item !== 'object' || item === null) {
      fail(`${path}[${i}]`, 'a tag string or { label, icon } object', item)
    }
    const tag = item as Record<string, unknown>
    return {
      label: asString(tag.label, `${path}[${i}].label`)!,
      icon: asString(tag.icon, `${path}[${i}].icon`, true),
    }
  })
}

function asNumber(value: unknown, path: string, optional = false): number | undefined {
  if (value === undefined || value === null) {
    if (optional) return undefined
    fail(path, 'a number', value)
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'a number', value)
  return value
}

function parseAddresses(value: unknown, path: string): Addresses | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object') fail(path, 'an object', value)
  const raw = value as Record<string, unknown>
  const tailnet = asString(raw.tailnet, `${path}.tailnet`, true)
  const lan = asString(raw.lan, `${path}.lan`, true)
  if (!tailnet && !lan) return undefined
  return { tailnet, lan }
}

function parseUrl(value: unknown, path: string): string | undefined {
  const raw = asString(value, path, true)
  if (!raw) return undefined
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') fail(path, 'an http(s) URL', raw)
    return url.toString()
  } catch {
    return fail(path, 'a valid URL', raw)
  }
}

function parseProbeExec(value: unknown, path: string): Service['probeExec'] {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object') fail(path, 'an object', value)
  const raw = value as Record<string, unknown>
  return {
    vmid: asNumber(raw.vmid, `${path}.vmid`)!,
    command: asString(raw.command, `${path}.command`)!,
  }
}

function parseProbeTcp(value: unknown, path: string): Service['probeTcp'] {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object') fail(path, 'an object', value)
  const raw = value as Record<string, unknown>
  const port = asNumber(raw.port, `${path}.port`)!
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`${path}.port`, 'a TCP port', port)
  return { host: asString(raw.host, `${path}.host`)!, port }
}

function parseRemoteStats(value: unknown, path: string): Machine['remoteStats'] {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object') fail(path, 'an object', value)
  const raw = value as Record<string, unknown>
  const ssh = asString(raw.ssh, `${path}.ssh`)!
  if (!/^[a-z_][a-z0-9_-]*@[a-z0-9.-]+$/i.test(ssh)) fail(`${path}.ssh`, 'user@host', ssh)
  return { ssh, jump: asNumber(raw.jump, `${path}.jump`, true) }
}

function parseDiskProbe(value: unknown, path: string): Machine['diskProbe'] {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object') fail(path, 'an object', value)
  const raw = value as Record<string, unknown>
  const ssh = asString(raw.ssh, `${path}.ssh`)!
  if (!/^[a-z_][a-z0-9_-]*@[a-z0-9.-]+$/i.test(ssh)) fail(`${path}.ssh`, 'user@host', ssh)
  return { ssh, path: asString(raw.path, `${path}.path`, true) }
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const RESERVED = new Set(['www', 'api', 'metrics', 'admin', 'mail', 'ftp', 'ns1', 'ns2'])

const KINDS = new Set(['hypervisor', 'vm', 'lxc', 'device'])

function parseKind(value: unknown, vmid: unknown, path: string): Machine['kind'] {
  if (value === undefined || value === null) return vmid === undefined ? 'device' : 'vm'
  const kind = asString(value, path)!
  if (!KINDS.has(kind)) fail(path, 'hypervisor, vm, lxc or device', kind)
  return kind as Machine['kind']
}

function parseMachine(raw: unknown, index: number): Machine {
  const path = `machines[${index}]`
  if (typeof raw !== 'object' || raw === null) fail(path, 'an object', raw)
  const m = raw as Record<string, unknown>
  return {
    id: asString(m.id, `${path}.id`)!,
    name: asString(m.name, `${path}.name`)!,
    role: asString(m.role, `${path}.role`, true),
    kind: parseKind(m.kind, m.vmid, `${path}.kind`),
    vmid: asNumber(m.vmid, `${path}.vmid`, true),
    icon: asString(m.icon, `${path}.icon`, true),
    addresses: parseAddresses(m.addresses, `${path}.addresses`),
    url: parseUrl(m.url, `${path}.url`),
    diskProbe: parseDiskProbe(m.diskProbe, `${path}.diskProbe`),
    remoteStats: parseRemoteStats(m.remoteStats, `${path}.remoteStats`),
    tags: parseTags(m.tags, `${path}.tags`),
  }
}

const GATES = new Set(['edge', 'tailnet', 'direct'])

function parseGate(value: unknown, path: string): Service['gate'] {
  const gate = asString(value, path, true)
  if (!gate) return undefined
  if (!GATES.has(gate)) fail(path, 'edge, tailnet or direct', gate)
  return gate as Service['gate']
}

function parseAliases(value: unknown, path: string): string[] | undefined {
  const aliases = asStringArray(value, path)
  if (!aliases) return undefined
  for (const [i, alias] of aliases.entries()) {
    if (!SLUG.test(alias)) fail(`${path}[${i}]`, 'a lowercase DNS label', alias)
    if (RESERVED.has(alias)) fail(`${path}[${i}]`, 'a slug outside the reserved set', alias)
  }
  return aliases
}

function parseService(raw: unknown, index: number): Service {
  const path = `services[${index}]`
  if (typeof raw !== 'object' || raw === null) fail(path, 'an object', raw)
  const s = raw as Record<string, unknown>

  const slug = asString(s.slug, `${path}.slug`)!
  if (!SLUG.test(slug)) fail(`${path}.slug`, 'a lowercase DNS label', slug)
  if (RESERVED.has(slug)) fail(`${path}.slug`, 'a slug outside the reserved set', slug)

  const originTLS = asString(s.originTLS, `${path}.originTLS`, true)
  if (originTLS && originTLS !== 'verify' && originTLS !== 'skip') {
    fail(`${path}.originTLS`, '"verify" or "skip"', originTLS)
  }

  let connect: Service['connect']
  if (s.connect !== undefined && s.connect !== null) {
    if (typeof s.connect !== 'object') fail(`${path}.connect`, 'an object', s.connect)
    const c = s.connect as Record<string, unknown>
    const protocol = asString(c.protocol, `${path}.connect.protocol`)!
    if (!['rdp', 'ssh', 'vnc', 'smb'].includes(protocol)) {
      fail(`${path}.connect.protocol`, 'rdp, ssh, vnc or smb', protocol)
    }
    connect = {
      protocol: protocol as NonNullable<Service['connect']>['protocol'],
      address: asString(c.address, `${path}.connect.address`)!,
      command: asString(c.command, `${path}.connect.command`, true),
      label: asString(c.label, `${path}.connect.label`, true),
    }
  }

  return {
    slug,
    name: asString(s.name, `${path}.name`)!,
    description: asString(s.description, `${path}.description`, true),
    hidden: s.hidden === true ? true : undefined,
    machine: asString(s.machine, `${path}.machine`)!,
    icon: asString(s.icon, `${path}.icon`, true),
    origin: asString(s.origin, `${path}.origin`, true),
    originTLS: originTLS as Service['originTLS'],
    originName: asString(s.originName, `${path}.originName`, true),
    originHost: asString(s.originHost, `${path}.originHost`, true),
    probeUrl: asString(s.probeUrl, `${path}.probeUrl`, true),
    probeExec: parseProbeExec(s.probeExec, `${path}.probeExec`),
    probeTcp: parseProbeTcp(s.probeTcp, `${path}.probeTcp`),
    path: asString(s.path, `${path}.path`, true),
    url: parseUrl(s.url, `${path}.url`),
    gate: parseGate(s.gate, `${path}.gate`),
    aliases: parseAliases(s.aliases, `${path}.aliases`),
    stripForwardedFor: s.stripForwardedFor === true ? true : undefined,
    addresses: parseAddresses(s.addresses, `${path}.addresses`),
    connect,
    tags: parseTags(s.tags, `${path}.tags`),
  }
}

function parseDeploy(raw: unknown): DeployConfig | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('deploy', 'an object', raw)
  const deploy = raw as Record<string, unknown>
  return {
    worker: asString(deploy.worker, 'deploy.worker', true),
    kvNamespaceId: asString(deploy.kvNamespaceId, 'deploy.kvNamespaceId', true),
    accountId: asString(deploy.accountId, 'deploy.accountId', true),
  }
}

/**
 * Validates an inventory document. Throws with a precise path on the first
 * problem so a bad `sync` fails loudly instead of shipping a broken dashboard.
 */
export function parseInventory(raw: unknown): Inventory {
  if (typeof raw !== 'object' || raw === null) fail('root', 'an object', raw)
  const doc = raw as Record<string, unknown>

  if (typeof doc.site !== 'object' || doc.site === null) fail('site', 'an object', doc.site)
  const site = doc.site as Record<string, unknown>
  const apex = asString(site.apex, 'site.apex')!
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(apex)) fail('site.apex', 'a apex domain', apex)
  const tailnetIngress = asString(site.tailnetIngress, 'site.tailnetIngress', true)

  if (!Array.isArray(doc.machines) || doc.machines.length === 0) {
    fail('machines', 'a non-empty array', doc.machines)
  }
  const machines = doc.machines.map(parseMachine)

  const machineIds = new Set<string>()
  for (const machine of machines) {
    if (machineIds.has(machine.id)) fail('machines', `unique ids (duplicate "${machine.id}")`, machine.id)
    machineIds.add(machine.id)
  }

  if (!Array.isArray(doc.services)) fail('services', 'an array', doc.services)
  const services = doc.services.map(parseService)

  const byId = new Map(machines.map((machine) => [machine.id, machine]))
  const slugs = new Set<string>()
  for (const service of services) {
    if (slugs.has(service.slug)) fail('services', `unique slugs (duplicate "${service.slug}")`, service.slug)
    slugs.add(service.slug)
    for (const alias of service.aliases ?? []) {
      if (slugs.has(alias)) fail(`services[${service.slug}].aliases`, `unique slugs (duplicate "${alias}")`, alias)
      slugs.add(alias)
    }
    const machine = byId.get(service.machine)
    if (!machine) {
      fail(`services[${service.slug}].machine`, `a known machine id (got "${service.machine}")`, service.machine)
    }
    if (!service.origin && !service.connect && !service.url) {
      fail(`services[${service.slug}]`, 'an origin, a connect block or a url', service)
    }
    if (service.gate === 'tailnet') {
      if (!tailnetIngress) fail('site.tailnetIngress', 'an address, because a service uses gate "tailnet"', site.tailnetIngress)
      if (!service.origin) fail(`services[${service.slug}].origin`, 'an origin, because gate is "tailnet"', service.origin)
    }
    if (service.gate === 'direct' && !machine?.addresses?.tailnet) {
      fail(`machines[${service.machine}].addresses.tailnet`, 'an address, because gate is "direct"', machine?.addresses)
    }
  }

  return {
    site: {
      title: asString(site.title, 'site.title')!,
      subtitle: asString(site.subtitle, 'site.subtitle', true),
      apex,
      tailnetIngress,
    },
    deploy: parseDeploy(doc.deploy),
    machines,
    services,
  }
}

/**
 * Public URL for a service on the apex domain. `direct` services are plain
 * HTTP because they point at the machine itself (ZimaOS has no TLS listener),
 * so its port endpoints keep working. The tailnet proxy terminates TLS with a
 * wildcard certificate, so `tailnet` services are HTTPS like the edge ones.
 */
export function publicUrl(inventory: Inventory, service: Service): string {
  const path = service.path ?? ''
  const scheme = service.gate === 'direct' ? 'http' : 'https'
  return `${scheme}://${service.slug}.${inventory.site.apex}${path}`
}
