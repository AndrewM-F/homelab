/**
 * Shapes shared by the server (Worker), the browser and the collector.
 * Anything marked `secret` is stripped before the browser ever sees it.
 */

export type GuestType = 'qemu' | 'lxc'

/**
 * How a machine is presented and where its numbers come from:
 * `hypervisor` is the Proxmox host, `vm` and `lxc` are its guests (live stats
 * via pvesh), `device` is anything else on the network with no agent.
 */
export type MachineKind = 'hypervisor' | 'vm' | 'lxc' | 'device'

/**
 * Where a host or service can be reached off the public internet.
 * `tailnet` is a Tailscale address, `lan` an address on the home network.
 * Values are `host` for machines and `host[:port]` for services.
 */
export interface Addresses {
  tailnet?: string
  lan?: string
}

/** A footer tag, optionally with its own logo key from `src/lib/logos.ts`. */
export interface Tag {
  label: string
  icon?: string
}

export interface Machine {
  /** Stable id; referenced by `Service.machine`. */
  id: string
  name: string
  role?: string
  kind?: MachineKind
  /** Proxmox guest id. Absent for the hypervisor and for bare devices. */
  vmid?: number
  /** Logo key from `src/lib/logos.ts`. Falls back to a monogram. */
  icon?: string
  /** Direct addresses for the copy menu. Host only, no port. */
  addresses?: Addresses
  /** Public URL for this machine's own UI; makes the card a link. */
  url?: string
  /**
   * Fallback disk measurement for a guest that cannot run the agent, read over
   * SSH with a key pinned to `df -B1 <path>`.
   */
  diskProbe?: { ssh: string; path?: string }
  /**
   * Full resource sampling for a machine that is not a Proxmox guest. `jump` is
   * the vmid of a container on the same network as the target, used as the
   * place to run ssh from.
   */
  remoteStats?: { ssh: string; jump?: number }
  tags?: Tag[]
}

export type ConnectProtocol = 'rdp' | 'ssh' | 'vnc' | 'smb'

/**
 * How `<slug>.<apex>` is published.
 *
 * - `edge` (default): Cloudflare Tunnel, proxied, gated by Cloudflare Access.
 * - `tailnet`: DNS-only A record to `site.tailnetIngress`, served by the
 *   reverse proxy on that host. Never touches Cloudflare; only the tailnet (or
 *   the LAN) can reach it.
 * - `direct`: DNS-only A record straight to the machine's tailnet address, so
 *   every port the machine exposes (`<slug>.<apex>:8282`) works too.
 */
export type ServiceGate = 'edge' | 'tailnet' | 'direct'

export interface Service {
  /** Subdomain label: `<slug>.<apex>`. */
  slug: string
  name: string
  description?: string
  /**
   * Keep the service in the inventory (DNS, tunnel, config) but leave its card
   * off the dashboard. Used to park retired services without deleting them.
   */
  hidden?: boolean
  /** `Machine.id` this service runs on. */
  machine: string
  /** Logo key from `src/lib/logos.ts`. Falls back to a monogram. */
  icon?: string
  /** Upstream the tunnel proxies to. Never sent to the browser. */
  origin?: string
  /** `skip` sets cloudflared's `noTLSVerify` for self-signed origins. */
  originTLS?: 'verify' | 'skip'
  /** SNI override for origins behind a hostname-aware proxy. */
  originName?: string
  /** Host header to send to the origin when it validates one (e.g. Pi-hole). */
  originHost?: string
  /** Optional health probe run by the collector from the LAN. */
  probeUrl?: string
  /**
   * Probe run inside the guest via `pct exec`, for services that are only
   * reachable from within their own container (a tailnet-only listener).
   */
  probeExec?: { vmid: number; command: string }
  /** Plain TCP connect probe, for services with no HTTP surface (RDP, SSH). */
  probeTcp?: { host: string; port: number }
  /** Path appended to the public URL in the UI. */
  path?: string
  /** Absolute URL the card opens, for services that are not served on a subdomain. */
  url?: string
  /** Publication gate for the subdomain. Defaults to `edge`. */
  gate?: ServiceGate
  /** Extra hostnames for the same service; they get DNS but no dashboard card. */
  aliases?: string[]
  /**
   * Drop `X-Forwarded-For` and `X-Real-IP` before the origin. SABnzbd answers
   * 403 to any request carrying one, including a tailnet address.
   */
  stripForwardedFor?: boolean
  /**
   * Explicit `host[:port]` overrides for the copy menu. Normally derived from
   * `origin` and `probeUrl`; set this when a service only listens on one path
   * (for example a container bound to the tailnet interface alone).
   */
  addresses?: Addresses
  /** Non-HTTP services get a connect page instead of a tunnel. */
  connect?: {
    protocol: ConnectProtocol
    address: string
    command?: string
    /** Short card label; defaults to the protocol, e.g. "CI/CD" for a runner. */
    label?: string
  }
  tags?: Tag[]
}

export interface Inventory {
  site: {
    title: string
    subtitle?: string
    apex: string
    /**
     * Tailnet address of the host that reverse-proxies `gate: "tailnet"`
     * services. Required only when at least one service uses that gate.
     */
    tailnetIngress?: string
  }
  /**
   * Installation-specific deployment values. Never sent to the browser; set
   * them only in the untracked local inventory.
   */
  deploy?: DeployConfig
  machines: Machine[]
  services: Service[]
}

export interface DeployConfig {
  /** Worker name `bun run deploy` pushes to. Defaults to `homelab`. */
  worker?: string
  /** KV namespace bound as INVENTORY, created with `cf kv namespaces create --title INVENTORY`. */
  kvNamespaceId?: string
  /** Account holding the Worker; cf cannot pick one when the login sees several. */
  accountId?: string
}

/** Service fields that never leave the Worker. */
export const PRIVATE_SERVICE_FIELDS = [
  'origin',
  'originTLS',
  'originName',
  'originHost',
  'probeUrl',
  'probeExec',
  'probeTcp',
] as const

export interface GpuStat {
  /** Marketing name, e.g. "AMD Radeon Graphics" or "Intel Arc Pro B50". */
  name: string
  /**
   * `passthrough` means the guest owns the PCI device; `virtualized` means the
   * host GPU renders for this guest through virtio-gl.
   */
  mode: 'passthrough' | 'virtualized'
  /** Full PCI address of the device. */
  address?: string
  /** Dedicated video memory in use, bytes. Only known for some guests. */
  memUsed?: number
  /** Total dedicated video memory, bytes. */
  memTotal?: number
}

export interface GuestStat {
  /** A large non-root volume inside the guest (media array, NAS share). */
  diskExtra?: { label: string; used: number; total: number }
  /** Graphics device attached to this guest, from its Proxmox configuration. */
  gpu?: GpuStat
  vmid: number
  type: GuestType
  status: string
  /** Fraction of one core-pair, 0..1 as reported by Proxmox. */
  cpu: number
  maxcpu: number
  mem: number
  /** Reclaimable page cache included in `mem`; 0 when unknown. */
  memCache?: number
  maxmem: number
  disk: number
  maxdisk: number
  /**
   * Where `disk`/`maxdisk` came from. `guest` is real filesystem usage, read
   * from a container's rootfs or a VM's guest agent; `allocated` means the VM
   * answered no agent and only its provisioned size is known.
   */
  diskSource: 'guest' | 'allocated'
  /** Provisioned size, always known even when usage is not. */
  diskAllocated: number
  /**
   * `guest` when the guest reports its own memory use; `resident` when Proxmox
   * can only report the QEMU process size, which tends towards 100%.
   */
  memSource: 'guest' | 'resident'
  uptime: number
}

/**
 * LVM thin pool behind the hypervisor's VM storage. The pool is shared by every
 * guest, so it is measured separately from the root filesystem.
 */
export interface PoolStat {
  /** LVM thin pool name, e.g. "data". */
  name: string
  /** Data actually written to the pool, bytes. */
  used: number
  /** Thin pool data capacity, bytes. */
  total: number
  /** Sum of thin volume sizes: used plus committed-but-unwritten, bytes. */
  committed: number
  /** Thin pool metadata in use and provisioned, bytes. */
  metaUsed?: number
  metaTotal?: number
}

export interface HostStat {
  name: string
  cores: number
  load: [number, number, number]
  /** Busy CPU fraction from /proc/stat, 0..1. Load is only a first-tick fallback. */
  cpu: number
  /** Fraction of the sample window spent waiting on I/O, 0..1. */
  iowait?: number
  /** Fraction of the sample window stolen by a hypervisor, 0..1. */
  steal?: number
  /** Linux PSI I/O pressure, as fractions of wall-clock time. */
  ioPressure?: { some: number; full: number }
  /** The LVM thin pool used for guest disks, when this is a Proxmox host. */
  pool?: PoolStat
  memUsed: number
  /** Reclaimable page cache included in `memUsed`; 0 when unknown. */
  memCache?: number
  /** Root volume usage: provisioned size with the unwritable remainder counted. */
  disk?: number
  diskTotal?: number
  memTotal: number
  swapUsed: number
  swapTotal: number
  uptime: number
  net: {
    rx: number
    tx: number
    /** Bytes per second over the collector's sample window. */
    rxRate: number
    txRate: number
  }
}

/**
 * Resource sample for a machine that is not a Proxmox guest, collected by a
 * probe script on the host itself.
 */
export interface HostSample {
  id: string
  cores: number
  /** Utilisation 0..1 as reported by the host. */
  cpu: number
  mem: number
  memTotal: number
  disk: number
  diskTotal: number
  uptime: number
}

export interface ProbeResult {
  slug: string
  /** `null` when the service could not be probed from the collector host. */
  up: boolean | null
  status?: number
  ms?: number
  error?: string
}

export interface DiskStat {
  name: string
  used: number
  total: number
}

/**
 * UPS sample read from the local NUT daemon by the collector. `null` on the
 * snapshot when NUT is not configured or is not answering.
 */
export interface UpsStat {
  /** NUT device name, e.g. "cyberpower". */
  name: string
  /** Raw NUT status word, e.g. "OL" on mains, "OB LB" on low battery. */
  status: string
  onBattery: boolean
  lowBattery: boolean
  model?: string
  manufacturer?: string
  /** Battery charge, 0..100. */
  charge?: number | null
  /** Load as a percentage of capacity, 0..100. */
  load?: number | null
  /** Estimated runtime on battery, seconds. */
  runtime?: number | null
  /** Input voltage, volts. */
  voltage?: number | null
}

export interface Snapshot {
  /** Unix seconds when the collector produced this sample. */
  ts: number
  host: HostStat
  guests: GuestStat[]
  /** Samples for non-guest machines (a laptop on the tailnet, for example). */
  hosts: HostSample[]
  probes: ProbeResult[]
  /**
   * Raw filesystem samples, `used`/`total` as `df` reports them. These are not
   * capacity figures — a 96 GiB volume formats to 93.9 GiB. Cards measure
   * against the provisioned size (`host.diskTotal` or `GuestStat.maxdisk`).
   */
  disks: DiskStat[]
  /** UPS state, when the collector is configured with a NUT device. */
  ups?: UpsStat | null
  /** Set when the collector answered but reported its own trouble. */
  warnings: string[]
}

export interface StatsResponse {
  ok: boolean
  snapshot: Snapshot | null
  /** Why `snapshot` is null, when it is. */
  error?: string
  /** Wall-clock age of the proxied sample, seconds. */
  age?: number
}
