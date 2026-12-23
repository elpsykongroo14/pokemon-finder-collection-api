//the rate limit key for a client's IP address.
//
//an IPv4 is one connection, more or less, so it is its own key.
//an IPv6 connection is usually given a whole prefix of at least 64 bits by its
//ISP: 2^64 addresses that its owner can switch between freely. keyed by the
//full address, one home connection would have practically unlimited keys and
//the per IP limits would mean nothing. so an IPV6 address is keyed by its
//first 64 bits (its "/64"), the usual unit of one connection.
//
//pure: a string in, a string out. it never throws, because a rate limit key
//must always exist: input that is not an address (the "local" fallback of
//'wrangler dev', or anything a test sends) is returned unchanged.

//four decimal numbers 0-255 sepreated by dots, nothing before or after
const IPV4 =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

//one group of an IPv6 address: 1 to 4 hexadecimal digits (16 bits)
const HEX_GROUP = /^[0-9a-f]{1,4}$/;

//the key the rate limiters count this client under
export function ipKey(address: string): string {
  if (IPV4.test(address)) return address;

  const groups = parseIpv6(address);
  if (groups === null) return address;

  //"::ffff:a.b.c.d" is an IPv4 client written in IPv6 form (an "IPv4-mapped" address)
  //its first 64 bits are all zero. the same for every such client.
  //so the /64 rule would put them all in one bucket: key it as the IPv4 it is
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const [high = 0, low = 0] = groups.slice(6);
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
  }

  //the first four groups, in one canonical spelling (lowercase hex, no
  //leading zeros), so every way of writing the same prefix gives the same key
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(":")}::/64`;
}

//an IPv6 address as its eight 16 bit groups, or null if it is not one.
//handles the two shorthands of the text format (RFC 4291, section 2.2):
//- "::" stands for one or more groups of zeros, at most once per address;
//- the last 32 bits may be written as an IPv4 address ("::ffff:1.2.3.4").
//leading zeros may be omitted ("db8" = "0db8") an case does not matter.
function parseIpv6(address: string): number[] | null {
  //"2001:db8::1" -> head "2001:db8", tail "1"; no "::" -> head only
  const halves = address.toLowerCase().split("::");
  if (halves.length > 2) return null; //"::" twice: ambiguous, not an address

  //a dotted IPv4 ending belong at the very end of the whole address: in the
  //head only when there is no tail
  const head = toGroups(halves[0] ?? "", halves.length === 1);
  const tail = halves.length === 2 ? toGroups(halves[1] ?? "", true) : [];
  if (head === null || tail === null) return null;

  if (halves.length === 1) {
    return head.length === 8 ? head : null;
  }

  //"::" mustr replace at least one group
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

//"2001:db8:1" -> [0x2001, 0xdb8, 1]; "" -> []; null if a group is invalid.
//when ipv4Ending is true, the last part may be a dotted IPv4 address, which
//stands for two groups (32 bits)
function toGroups(text: string, ipv4Ending: boolean): number[] | null {
  if (text === "") return [];
  const parts = text.split(":");
  const groups: number[] = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    if (ipv4Ending && i === parts.length - 1 && IPV4.test(part)) {
      const [a = 0, b = 0, c = 0, d = 0] = part.split(".").map(Number);
      groups.push((a << 8) | b, (c << 8) | d);
    } else if (HEX_GROUP.test(part)) {
      groups.push(parseInt(part, 16));
    } else {
      return null;
    }
  }
  return groups;
}
