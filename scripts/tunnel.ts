#!/usr/bin/env bun
/**
 * Reconciles the Cloudflare Tunnel and its DNS records with inventory.local.json.
 *
 * Every service that has an `origin` becomes a tunnel hostname:
 *
 *     jellyfin.<apex>      ──▶  http://<tailnet-ip>:8097
 *
 * The exception is a service with `gate: "tailnet"` or `gate: "direct"`: it
 * gets a DNS-only A record instead, so traffic never reaches Cloudflare. A
 * `tailnet` service points at `site.tailnetIngress`, whose reverse proxy is
 * generated here; a `direct` service points at the machine's own tailnet
 * address so every port on it works.
 *
 * The ingress table lives in Cloudflare (remotely-managed tunnel), so this
 * repository never contains internal addresses. Re-running is safe: the tunnel
 * config is replaced wholesale and DNS records are updated in place.
 *
 *   bun run tunnel plan                  show what would change
 *   bun run tunnel apply --tunnel <id>   push config + DNS
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseInventory } from '../src/lib/inventory'
import type { Service } from '../src/lib/types'

const ROOT = join(import.meta.dir, '..')
const args = process.argv.slice(2)
const mode = args[0] ?? 'plan'
function flag(name: string): string | undefined {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

const tunnelId = flag('--tunnel') ?? process.env.TUNNEL_ID

function die(message: string): never {
  console.error(`tunnel: ${message}`)
  process.exit(1)
}

if (!existsSync(join(ROOT, 'inventory.local.json'))) {
  die('missing inventory.local.json')
}

const inventory = parseInventory(JSON.parse(readFileSync(join(ROOT, 'inventory.local.json'), 'utf8')))
const zone = flag('--zone') ?? process.env.CLOUDFLARE_ZONE ?? inventory.site.apex
if (mode !== 'plan' && !tunnelId) {
  die('pass --tunnel <id> (or set TUNNEL_ID)')
}

// --------------------------------------------------------------- ingress

interface IngressEntry {
  hostname?: string
  service: string
  originRequest?: {
    noTLSVerify?: boolean
    originServerName?: string
    httpHostHeader?: string
  }
}

const tunnelServices: Service[] = inventory.services.filter(
  (service) => service.origin && service.gate !== 'tailnet' && service.gate !== 'direct',
)
const tailnetServices: Service[] = inventory.services.filter((service) => service.gate === 'tailnet')
const directServices: Service[] = inventory.services.filter((service) => service.gate === 'direct')

function hostnames(service: Service): string[] {
  return [service.slug, ...(service.aliases ?? [])].map((label) => `${label}.${inventory.site.apex}`)
}

const ingress: IngressEntry[] = tunnelServices.map((service) => {
  const entry: IngressEntry = { hostname: `${service.slug}.${inventory.site.apex}`, service: service.origin! }
  const origin: IngressEntry['originRequest'] = {}
  if (service.originTLS === 'skip') origin.noTLSVerify = true
  if (service.originName) origin.originServerName = service.originName
  if (service.originHost) origin.httpHostHeader = service.originHost
  if (Object.keys(origin).length > 0) entry.originRequest = origin
  return entry
})

// Hosts served by the collector rather than an inventory service: the connect
// page for non-HTTP machines, and the stats endpoint the dashboard proxies.
const collectorOrigin = process.env.COLLECTOR_URL
if (!collectorOrigin) {
  die('set COLLECTOR_URL (the collector host as the tunnel connector sees it) before applying')
}
// Every connect page gets its own hostname; the collector picks the page by Host.
for (const service of inventory.services.filter((entry) => entry.connect)) {
  ingress.push({
    hostname: `${service.slug}.${inventory.site.apex}`,
    service: collectorOrigin,
  })
}
ingress.push({ hostname: `metrics.${inventory.site.apex}`, service: collectorOrigin })

ingress.push({ service: 'http_status:404' })

// ------------------------------------------------- tailnet ingress config

/**
 * Wildcard certificate the tailnet proxy serves, renewed by certbot's timer.
 * Kept out of the committed values so a checkout stays generic; override with
 * TAILNET_TLS_CERT / TAILNET_TLS_KEY when the lineage has another name.
 */
const TLS_CERT = process.env.TAILNET_TLS_CERT ?? '/etc/letsencrypt/live/tailnet-wildcard/fullchain.pem'
const TLS_KEY = process.env.TAILNET_TLS_KEY ?? '/etc/letsencrypt/live/tailnet-wildcard/privkey.pem'

/** nginx vhosts for the tailnet proxy, generated from the same inventory. */
function tailnetIngressConf(): string {
  const lines = [
    '# Generated from inventory.local.json by `bun run tunnel apply`. Do not edit.',
    '#',
    '# Deploy on the host at site.tailnetIngress:',
    '#   /etc/nginx/sites-available/tailnet-ingress',
    '# then `nginx -t && systemctl reload nginx`.',
    '#',
    '# The wildcard certificate comes from certbot (dns-cloudflare), which renews',
    '# it and reloads nginx through its deploy hook.',
    '',
    'map $http_upgrade $connection_upgrade {',
    '    default upgrade;',
    "    ''      close;",
    '}',
    '',
    'server {',
    '    listen 80 default_server;',
    '    listen 443 ssl default_server;',
    '    http2 on;',
    `    ssl_certificate ${TLS_CERT};`,
    `    ssl_certificate_key ${TLS_KEY};`,
    '    server_name _;',
    '    return 404;',
    '}',
  ]

  for (const service of tailnetServices) {
    const forwarded = service.stripForwardedFor
      ? ['X-Real-IP ""', 'X-Forwarded-For ""']
      : ['X-Real-IP $remote_addr', 'X-Forwarded-For $proxy_add_x_forwarded_for']
    lines.push(
      '',
      `# ${service.name}`,
      'server {',
      '    listen 80;',
      '    listen 443 ssl;',
      '    http2 on;',
      `    ssl_certificate ${TLS_CERT};`,
      `    ssl_certificate_key ${TLS_KEY};`,
      `    server_name ${hostnames(service).join(' ')};`,
      '    client_max_body_size 0;',
      '',
      '    location / {',
      `        proxy_pass ${service.origin};`,
      '        proxy_http_version 1.1;',
      '        proxy_set_header Host $host;',
      ...forwarded.map((header) => `        proxy_set_header ${header};`),
      '        proxy_set_header X-Forwarded-Proto $scheme;',
      '        proxy_set_header Upgrade $http_upgrade;',
      '        proxy_set_header Connection $connection_upgrade;',
      '        proxy_buffering off;',
      '        proxy_read_timeout 3600s;',
      '    }',
      '}',
    )
  }

  return `${lines.join('\n')}\n`
}

// ---------------------------------------------------------------- output

console.log(`${mode === 'plan' ? 'plan' : 'apply'}: ${ingress.length - 1} hostnames on ${inventory.site.apex}`)
for (const entry of ingress) {
  if (!entry.hostname) {
    console.log(`  ${entry.service}`)
    continue
  }
  const notes = [
    entry.originRequest?.noTLSVerify ? 'insecure-origin' : '',
    entry.originRequest?.originServerName ? `sni=${entry.originRequest.originServerName}` : '',
    entry.originRequest?.httpHostHeader ? `host=${entry.originRequest.httpHostHeader}` : '',
  ]
    .filter(Boolean)
    .join(' ')
  console.log(`  ${entry.hostname.padEnd(34)} → ${entry.service}${notes ? `  (${notes})` : ''}`)
}

if (tailnetServices.length) {
  console.log(`\n  tailnet-only on ${inventory.site.tailnetIngress ?? '?'} (DNS only, no Cloudflare):`)
  for (const service of tailnetServices) {
    console.log(`  ${hostnames(service).join(' ').padEnd(34)} → ${service.origin}`)
  }
}
if (directServices.length) {
  console.log('\n  direct to the machine, all ports (DNS only, no Cloudflare):')
  for (const service of directServices) {
    const machine = inventory.machines.find((entry) => entry.id === service.machine)!
    console.log(`  ${hostnames(service).join(' ').padEnd(34)} → ${machine.addresses?.tailnet}`)
  }
}

if (mode === 'plan') {
  console.log('\napply with: bun run tunnel apply --tunnel <tunnel-id>')
  process.exit(0)
}

// ------------------------------------------------------------------- cf

async function cf(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(['cf', ...argv], { stdout: 'pipe', stderr: 'pipe', env: process.env })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

function parseJson<T>(text: string): T | undefined {
  const start = text.indexOf('[') === -1 ? text.indexOf('{') : text.indexOf('[')
  if (start === -1) return undefined
  try {
    return JSON.parse(text.slice(start)) as T
  } catch {
    return undefined
  }
}

// 1. tunnel ingress
const configResult = await cf([
  'tunnels',
  'config',
  'update',
  tunnelId!,
  '--tunnel-config-ingress',
  JSON.stringify(ingress),
])
if (configResult.code !== 0) {
  die(`updating tunnel ingress failed: ${configResult.stderr.trim() || configResult.stdout.trim()}`)
}
console.log(`\n  ingress pushed to tunnel ${tunnelId}`)

// 2. DNS records
const target = `${tunnelId}.cfargotunnel.com`
const listResult = await cf(['dns', 'records', 'list', '--zone', zone])
if (listResult.code !== 0) die(`listing DNS failed: ${listResult.stderr.trim()}`)

interface DnsRecord {
  id: string
  name: string
  type: string
  content: string
  proxied: boolean
}
const records = parseJson<DnsRecord[]>(listResult.stdout) ?? []

let created = 0
let updated = 0
for (const entry of ingress) {
  if (!entry.hostname) continue
  const existing = records.find((record) => record.name === entry.hostname)
  const body = JSON.stringify({ type: 'CNAME', name: entry.hostname, content: target, proxied: true, ttl: 1 })

  if (existing) {
    if (existing.type === 'CNAME' && existing.content === target && existing.proxied) continue
    const result = await cf(['dns', 'records', 'update', existing.id, '--zone', zone, '--body', body])
    if (result.code !== 0) die(`updating ${entry.hostname} failed: ${result.stderr.trim()}`)
    updated++
    console.log(`  updated ${entry.hostname}`)
    continue
  }

  const result = await cf(['dns', 'records', 'create', '--zone', zone, '--body', body])
  if (result.code !== 0) die(`creating ${entry.hostname} failed: ${result.stderr.trim()}`)
  created++
  console.log(`  created ${entry.hostname}`)
}

console.log(`\n  dns: ${created} created, ${updated} updated, target ${target}`)

// 3. tailnet-gated hostnames. DNS-only A records: Cloudflare never sees them.
interface AddressRecord {
  hostname: string
  target: string
  note: string
}
const addressRecords: AddressRecord[] = []
for (const service of tailnetServices) {
  for (const hostname of hostnames(service)) {
    addressRecords.push({ hostname, target: inventory.site.tailnetIngress!, note: 'tailnet proxy' })
  }
}
for (const service of directServices) {
  const machine = inventory.machines.find((entry) => entry.id === service.machine)!
  for (const hostname of hostnames(service)) {
    addressRecords.push({ hostname, target: machine.addresses!.tailnet!, note: `${machine.name} direct` })
  }
}

let moved = 0
for (const { hostname, target, note } of addressRecords) {
  const existing = records.find((record) => record.name === hostname)
  if (existing && existing.type === 'A' && existing.content === target && !existing.proxied) continue
  if (existing) {
    const deleted = await cf(['dns', 'records', 'delete', existing.id, '--zone', zone, '--force'])
    if (deleted.code !== 0) die(`deleting ${hostname} failed: ${deleted.stderr.trim() || deleted.stdout.trim()}`)
  }
  const body = JSON.stringify({ type: 'A', name: hostname, content: target, proxied: false, ttl: 60 })
  const result = await cf(['dns', 'records', 'create', '--zone', zone, '--body', body])
  if (result.code !== 0) die(`creating ${hostname} failed: ${result.stderr.trim() || result.stdout.trim()}`)
  moved++
  console.log(`  ${existing ? 'moved' : 'created'} ${hostname} → ${target}  (${note}, DNS only)`)
}
console.log(`  tailnet dns: ${moved} changed`)

const confPath = join(ROOT, 'tunnel', '.generated', 'tailnet-ingress.nginx.conf')
mkdirSync(join(ROOT, 'tunnel', '.generated'), { recursive: true })
writeFileSync(confPath, tailnetIngressConf())
console.log(`  wrote ${confPath}`)
process.exit(0)
