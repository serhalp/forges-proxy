import { BlockList, isIPv4, isIPv6 } from "node:net"

/** IPv4 ranges that are not public, plus the one cloud metadata address that looks public. */
const blockedV4 = blockList("ipv4", [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT, and Alibaba Cloud's metadata service
  ["127.0.0.0", 8],
  ["168.63.129.16", 32], // Azure's WireServer: a public address served inside every VM
  ["169.254.0.0", 16], // link-local, and most clouds' metadata service
  ["172.16.0.0", 12],
  ["192.0.0.0", 24], // IETF protocol assignments, and Oracle Cloud's metadata service
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
])

/** The only IPv6 range allocated for public use. Loopback, ULA, link-local, etc. all fall outside it. */
const globalV6 = blockList("ipv6", [["2000::", 3]])

/** Parts of `2000::/3` that are not public, or that tunnel to an IPv4 address. */
const blockedV6 = blockList("ipv6", [
  ["2001::", 23], // IETF protocol assignments, including Teredo
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4
  ["3fff::", 20],
])

/** Prefixes whose last 32 bits are the IPv4 address actually reached: IPv4-mapped, and NAT64 (DNS64). */
const embedsV4 = blockList("ipv6", [
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
])

/**
 * Whether `address` is an IP address on the public internet. False for anything that isn't an IP
 * address.
 */
export function isPublicAddress(address: string): boolean {
  if (isIPv4(address)) return !blockedV4.check(address, "ipv4")
  // A zone (`fe80::1%eth0`) only applies to non-public scopes.
  if (!isIPv6(address) || address.includes("%")) return false
  if (embedsV4.check(address, "ipv6")) return isPublicAddress(embeddedV4(address))
  return globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6")
}

function embeddedV4(address: string): string {
  // The URL parser normalizes to hex groups (`::ffff:7f00:1`), without a dotted-quad tail.
  const groups = new URL(`http://[${address}]`).hostname.slice(1, -1).split(":").slice(-2)
  return groups
    .map((group) => Number.parseInt(group || "0", 16))
    .flatMap((group) => [group >> 8, group & 0xff])
    .join(".")
}

function blockList(family: "ipv4" | "ipv6", subnets: [string, number][]): BlockList {
  const list = new BlockList()
  for (const [network, prefix] of subnets) list.addSubnet(network, prefix, family)
  return list
}
