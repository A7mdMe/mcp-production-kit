import dns from 'node:dns/promises';
import net from 'node:net';

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type HostResolver = (hostname: string) => Promise<ResolvedAddress[]>;

const BLOCKED_IPV4: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // Carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // Link-local, including cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
];

// Ranges that embed an IPv4 address (mapped, NAT64, 6to4, Teredo) are blocked
// whole: they are never needed to reach a public host by name.
const BLOCKED_IPV6: Array<[string, number]> = [
  ['::', 96],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8]
];

const ipv4Blocks = new net.BlockList();
for (const [address, prefix] of BLOCKED_IPV4) ipv4Blocks.addSubnet(address, prefix, 'ipv4');

const ipv6Blocks = new net.BlockList();
for (const [address, prefix] of BLOCKED_IPV6) ipv6Blocks.addSubnet(address, prefix, 'ipv6');

/** True for any address that is not a plain public unicast address. */
export function isBlockedAddress(address: string): boolean {
  const bare = address.split('%')[0]; // Drop an IPv6 zone id
  if (net.isIPv4(bare)) return ipv4Blocks.check(bare, 'ipv4');
  if (net.isIPv6(bare)) return ipv6Blocks.check(bare, 'ipv6');
  return true;
}

/** Host as used for checks: lower case, no IPv6 brackets, no trailing dot. */
export function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

const systemResolver: HostResolver = async hostname => {
  const records = await dns.lookup(hostname, { all: true });
  return records.map(r => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
};

function blocked(hostname: string): Error {
  return new Error(
    `[Security Violation] Access to private host or link-local address '${hostname}' is strictly blocked.`
  );
}

/**
 * Resolves a host and returns the addresses the caller must connect to.
 * Connecting to these, instead of resolving again, is what defeats DNS rebinding.
 */
export async function resolvePublicHost(
  hostname: string,
  resolver: HostResolver = systemResolver,
  isBlocked: (address: string) => boolean = isBlockedAddress
): Promise<ResolvedAddress[]> {
  const host = normalizeHostname(hostname);
  if (host === '' || host === 'localhost' || host.endsWith('.localhost')) throw blocked(host || hostname);

  const family = net.isIP(host);
  const addresses: ResolvedAddress[] = family
    ? [{ address: host, family: family === 6 ? 6 : 4 }]
    : await resolver(host);

  if (addresses.length === 0) throw new Error(`Host '${host}' did not resolve to any address.`);
  // One private record is enough to refuse: the client could be steered to it.
  if (addresses.some(a => isBlocked(a.address))) throw blocked(host);
  return addresses;
}
