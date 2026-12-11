// Windows Firewall and Stitch (pure — `node scripts/test-firewall.mjs`). Other PCs and phones reach this PC's Stitch
// over the network: a main dials its node, phones dial their PC. Windows lets that in per *network type*: the
// prompt Windows shows the first time Stitch listens offers "private" and "public" networks, and many people allow
// only one. A network without internet — the main's own Wi-Fi (remote/direct.ts), two PCs joined by a cable, a
// router whose internet is down — is a new network Windows calls Public, so a node allowed only on private networks
// drops out exactly when the internet goes. `main/firewall.ts` reads Stitch's rules (no admin needed) and, on the
// user's click, adds one rule of Stitch's own: allowed on every network type, from local addresses only.

export type FwProfile = 'Domain' | 'Private' | 'Public'
export const FW_PROFILES: FwProfile[] = ['Domain', 'Private', 'Public']

export interface FwRule {
  name: string
  action: 'Allow' | 'Block'
  profiles: FwProfile[]
  enabled: boolean
}

export interface FwNetwork {
  name: string
  category: FwProfile
}

export interface FirewallState {
  /** False off Windows (and when the check itself couldn't run — `error` says why). */
  supported: boolean
  checkedAt?: number
  /** Network types whose firewall is switched on. */
  on: FwProfile[]
  /** Inbound rules for Stitch's own program. */
  rules: FwRule[]
  /** The networks this PC is on now and the type Windows gave each. */
  networks: FwNetwork[]
  /** Network types where other PCs and phones can't reach Stitch: the firewall is on there and nothing lets Stitch in (or a rule blocks it). */
  closed: FwProfile[]
  /** Stitch's own rule (from Allow on every network) is there and on. */
  ours: boolean
  error?: string
}

/** The name of the rule Stitch adds. */
export const FW_RULE_NAME = 'Stitch-LocalNetworks'
/** Where that rule lets connections come from: private ranges, link-local (a cable between two PCs), Tailscale's range. */
export const FW_REMOTE = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10', 'fe80::/10', 'fc00::/7']

/** "Any", "Private, Public", "Domain,Private"… → the types; "DomainAuthenticated" (a network category) = Domain. */
export function parseProfiles(s: unknown): FwProfile[] {
  const text = String(s ?? '').trim()
  if (!text || /^any$/i.test(text)) return [...FW_PROFILES]
  const out = new Set<FwProfile>()
  for (const part of text.split(/[,\s]+/)) {
    const p = part.toLowerCase()
    if (p.startsWith('domain')) out.add('Domain')
    else if (p === 'private') out.add('Private')
    else if (p === 'public') out.add('Public')
  }
  return FW_PROFILES.filter((p) => out.has(p))
}

/**
 * The network types where Stitch can't be reached. Private and Public always count — a network without internet is
 * Public, a home network may be either — and Domain only when this PC is on a domain network now. A block rule wins
 * over any allow rule, as in Windows.
 */
export function closedProfiles(on: FwProfile[], rules: FwRule[], networks: FwNetwork[]): FwProfile[] {
  const live = rules.filter((r) => r.enabled)
  const wanted = FW_PROFILES.filter((p) => p !== 'Domain' || networks.some((n) => n.category === 'Domain'))
  return wanted.filter((p) => on.includes(p) && (live.some((r) => r.action === 'Block' && r.profiles.includes(p)) || !live.some((r) => r.action === 'Allow' && r.profiles.includes(p))))
}

const TYPE_WORD: Record<FwProfile, string> = { Domain: 'work (domain)', Private: 'private', Public: 'public' }

/** "public networks", "private and public networks". */
export function profileWords(ps: FwProfile[]): string {
  const w = ps.map((p) => TYPE_WORD[p])
  return `${w.length > 1 ? `${w.slice(0, -1).join(', ')} and ${w[w.length - 1]}` : (w[0] ?? 'no')} networks`
}

/** One line for the user, or undefined when nothing is closed. */
export function firewallNote(s: Pick<FirewallState, 'supported' | 'closed' | 'networks'>): string | undefined {
  if (!s.supported || !s.closed.length) return undefined
  const now = s.networks.filter((n) => s.closed.includes(n.category))
  const where = now.length ? ` — including ${now.map((n) => `“${n.name}”`).join(', ')}, the network it’s on now` : ''
  const offline = s.closed.includes('Public') ? ' A network without internet (this PC’s own Wi-Fi, a cable between two PCs) is a public one, so linked PCs and phones lose it exactly when the internet goes.' : ''
  return `Windows Firewall keeps other PCs and phones from reaching Stitch on ${profileWords(s.closed)}${where}.${offline}`
}
