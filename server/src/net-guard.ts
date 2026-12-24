import type { LookupAddress } from "node:dns";
import { Resolver as DnsResolver } from "node:dns/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";

const blocked = new BlockList();
const v4: [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
for (const [net, prefix] of v4) blocked.addSubnet(net, prefix, "ipv4");

const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
const v6: [string, number][] = [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]];
for (const [net, prefix] of v6) blockedV6.addSubnet(net, prefix, "ipv6");

export class BlockedAddressError extends Error {
  code = "BLOCKED_ADDRESS";
  constructor(readonly address: string) {
    super("target address is not public");
  }
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6) return publicV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
  return false;
}

export function literalAddress(url: URL): string | null {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return isIP(host) ? host : null;
}

export type Resolve = (hostname: string) => Promise<LookupAddress[]>;

export function createResolver(options: { timeoutMs?: number; cacheMs?: number; servers?: string[] } = {}): Resolve {
  const resolver = new DnsResolver({ timeout: options.timeoutMs ?? 2000, tries: 2 });
  if (options.servers) resolver.setServers(options.servers);
  const cache = new Map<string, { expires: number; addresses: Promise<LookupAddress[]> }>();

  async function query(hostname: string): Promise<LookupAddress[]> {
    const [v4, v6] = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
    const addresses = [
      ...(v4.status === "fulfilled" ? v4.value.map((address) => ({ address, family: 4 })) : []),
      ...(v6.status === "fulfilled" ? v6.value.map((address) => ({ address, family: 6 })) : []),
    ];
    if (addresses.length === 0 && v4.status === "rejected") throw v4.reason;
    return addresses;
  }

  return (hostname) => {
    const now = Date.now();
    const cached = cache.get(hostname);
    if (cached && cached.expires > now) return cached.addresses;
    if (cache.size >= 1000) cache.clear();
    const addresses = query(hostname);
    cache.set(hostname, { expires: now + (options.cacheMs ?? 30_000), addresses });
    addresses.catch(() => cache.delete(hostname));
    return addresses;
  };
}

export function createGuardedLookup(resolve: Resolve = createResolver()): LookupFunction {
  return (hostname, options, callback) => {
    const family = options.family === "IPv4" ? 4 : options.family === "IPv6" ? 6 : options.family;
    const answer = (found: LookupAddress[]) => {
      const addresses = family ? found.filter((entry) => entry.family === family) : found;
      const bad = found.find((entry) => !isPublicAddress(entry.address));
      if (bad) return callback(new BlockedAddressError(bad.address), "", 0);
      const first = addresses[0];
      if (!first) return callback(new Error("host has no addresses"), "", 0);
      if (options.all) return callback(null, addresses);
      callback(null, first.address, first.family);
    };
    resolve(hostname).then(answer, (error: NodeJS.ErrnoException) => callback(error, "", 0));
  };
}

export function validateTargetUrl(value: string, allowPrivate: boolean): string | null {
  if (value.includes("\0") || !URL.canParse(value)) return "must be a valid URL";
  const url = new URL(value);
  if (url.protocol !== "https:" && !(allowPrivate && url.protocol === "http:")) return "must use https";
  if (url.username || url.password) return "must not contain a username or password";
  const literal = literalAddress(url);
  if (!allowPrivate && literal && !isPublicAddress(literal)) return "must point to a public address";
  return null;
}
