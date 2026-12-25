/**
 * Which IP addresses a webhook may be sent to: global unicast, and nothing
 * else. Text that does not parse is refused, never guessed at.
 */

/** 4 bytes for IPv4, 16 for IPv6. Null for anything but the canonical notations. */
export function parseAddress(text: string): Uint8Array | null {
  return text.includes(":") ? parseIpv6(text) : parseIpv4(text);
}

export function isPublicAddress(text: string): boolean {
  const bytes = parseAddress(text);
  if (!bytes) return false;
  if (bytes.length === 4) return !REFUSED_IPV4.some((block) => contains(block, bytes));
  return contains(GLOBAL_UNICAST_IPV6, bytes) && !REFUSED_IPV6.some((block) => contains(block, bytes)) && !isIsatap(bytes);
}

function parseIpv4(text: string): Uint8Array | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const bytes = parts.map((part) => (/^(?:0|[1-9]\d{0,2})$/.test(part) ? Number(part) : 256));
  return bytes.every((byte) => byte <= 255) ? Uint8Array.from(bytes) : null;
}

function parseIpv6(text: string): Uint8Array | null {
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = parseGroups(halves[0], halves.length === 1);
  const tail = halves.length === 2 ? parseGroups(halves[1], true) : [];
  if (!head || !tail) return null;
  const missing = 16 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 2) return null;
  return Uint8Array.from([...head, ...new Array<number>(missing).fill(0), ...tail]);
}

function parseGroups(text: string, mayEndInIpv4: boolean): number[] | null {
  if (text === "") return [];
  const bytes: number[] = [];
  const groups = text.split(":");
  for (const [index, group] of groups.entries()) {
    if (/^[0-9a-f]{1,4}$/i.test(group)) {
      const value = parseInt(group, 16);
      bytes.push(value >> 8, value & 0xff);
      continue;
    }
    const embedded = mayEndInIpv4 && index === groups.length - 1 ? parseIpv4(group) : null;
    if (!embedded) return null;
    bytes.push(...embedded);
  }
  return bytes;
}

type Block = { prefix: Uint8Array; bits: number };

function block(cidr: string): Block {
  const [address, bits] = cidr.split("/");
  const prefix = parseAddress(address);
  if (!prefix) throw new Error(`bad address block ${cidr}`);
  return { prefix, bits: Number(bits) };
}

function contains({ prefix, bits }: Block, address: Uint8Array): boolean {
  for (let i = 0; i * 8 < bits; i++) {
    const mask = bits - i * 8 >= 8 ? 0xff : (0xff << (8 - (bits - i * 8))) & 0xff;
    if ((prefix[i] & mask) !== (address[i] & mask)) return false;
  }
  return true;
}

const REFUSED_IPV4 = [
  "0.0.0.0/8", "10.0.0.0/8", "127.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
  "100.64.0.0/10", // carrier-grade NAT, and one cloud's metadata address
  "169.254.0.0/16", // link-local, and most clouds' metadata address
  "168.63.129.16/32", // a public address that one cloud answers on inside every machine
  "192.0.0.0/24", // protocol assignments, and one cloud's metadata address
  "192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24", // documentation
  "192.88.99.0/24", // 6to4 relays
  "198.18.0.0/15", // benchmarking
  "224.0.0.0/4", "240.0.0.0/4", // multicast, then reserved and broadcast
].map(block);

/**
 * Everything outside it is refused whole: loopback, link-local, site-local,
 * unique local (fd00:ec2::254 too), multicast, IPv4-mapped, IPv4-compatible
 * and the NAT64 prefixes 64:ff9b::/96 and 64:ff9b:1::/48.
 */
const GLOBAL_UNICAST_IPV6 = block("2000::/3");

const REFUSED_IPV6 = [
  "2001::/23", // protocol assignments: Teredo, benchmarking, ORCHID
  "2001:db8::/32", "3fff::/20", // documentation
  "2002::/16", // 6to4, which embeds an IPv4 address
].map(block);

/** The interface ID `[02]00:5efe:a.b.c.d`, under any prefix, reaches an IPv4 address. */
function isIsatap(bytes: Uint8Array): boolean {
  return (bytes[8] & 0xfd) === 0 && bytes[9] === 0 && bytes[10] === 0x5e && bytes[11] === 0xfe;
}
