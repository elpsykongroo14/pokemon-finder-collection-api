//unit tests for ipKey (src/ip.ts): the key the rate limiters count a client
//under. pure function, so no worker and no database: a string in, a string out.
//
//addresses come from the ranges reserved for documentation, never real
//clients: 192.0.2.0/24 and 203.0.113.0/24 (RFC 5737), 2001:db8::/32 (RFC 3849).

import { describe, expect, it } from "vitest";
import { ipKey } from "../src/ip";

describe("ipKey for IPv4", () => {
  it.each(["203.0.113.7", "192.0.2.1", "0.0.0.0", "255.255.255.255"])(
    "keys %s as the address itself",
    (address) => {
      expect(ipKey(address)).toBe(address);
    },
  );

  it("keeps two IPv4 addresses apart, even neighbours", () => {
    expect(ipKey("203.0.113.7")).not.toBe(ipKey("203.0.113.8"));
  });
});

describe("ipKey for IPv6", () => {
  it("keys an address by its first 64 bits", () => {
    expect(ipKey("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
  });

  it("gives every address of one /64 the same key", () => {
    const keys = [
      "2001:db8:1:2::1",
      "2001:db8:1:2:ffff:ffff:ffff:ffff",
      "2001:db8:1:2:a:b:c:d",
    ].map(ipKey);

    expect(new Set(keys)).toEqual(new Set(["2001:db8:1:2::/64"]));
  });

  it("keeps two neighbouring /64s apart", () => {
    expect(ipKey("2001:db8:1:2::1")).not.toBe(ipKey("2001:db8:1:3::1"));
  });

  it.each([
    ["full form with leading zeros", "2001:0db8:0001:0002:0000:0000:0000:0001"],
    ["uppercase", "2001:DB8:1:2::1"],
    ["'::' in the middle", "2001:db8:1:2::1"],
    ["'::' inside the prefix", "2001:db8:1:2:0:0:0:1"],
  ])("gives the same key whatever the spelling (%s)", (_label, address) => {
    expect(ipKey(address)).toBe("2001:db8:1:2::/64");
  });

  it("expands '::' wherever it is", () => {
    expect(ipKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ipKey("::1")).toBe("0:0:0:0::/64");
    expect(ipKey("::")).toBe("0:0:0:0::/64");
    expect(ipKey("2001:db8:1:2::")).toBe("2001:db8:1:2::/64");
  });

  it("keys an IPv4-mapped address as the IPv4 address it carries", () => {
    expect(ipKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(ipKey("::FFFF:cb00:7107")).toBe("203.0.113.7"); //same, in hex
  });

  it("accepts a dotted IPv4 ending on an ordinary IPv6 address", () => {
    expect(ipKey("2001:db8:1:2::192.0.2.1")).toBe("2001:db8:1:2::/64");
  });
});

describe("ipKey for input that is not an address", () => {
  //a rate-limit key must always exist, so anything else is kept as it is
  it.each([
    ["the wrangler dev fallback", "local"],
    ["empty", ""],
    ["'::' twice", "2001::db8::1"],
    ["too many groups", "1:2:3:4:5:6:7:8:9"],
    ["too few groups, no '::'", "1:2:3:4:5:6:7"],
    ["'::' standing for nothing", "1:2:3:4::5:6:7:8"],
    ["a group of five digits", "2001:db8:1:12345::1"],
    ["not hexadecimal", "2001:db8:1:g::1"],
    ["a dotted IPv4 that is not at the end", "1.2.3.4::1"],
    ["an IPv4 octet above 255", "203.0.113.256"],
    ["a leading colon", ":1:2:3:4:5:6:7"],
    ["a trailing colon", "1:2:3:4:5:6:7:"],
  ])("returns %s unchanged", (_label, input) => {
    expect(ipKey(input)).toBe(input);
  });

  //no clock check here: inside workerd, Date.now() and performance.now() do
  //not advance while code runs (a defence against timing attacks), so a
  //measured duration would always be 0. a slow parser would instead hit
  //Vitest's 5-second test timeout.
  it("handles a very long hostile input", () => {
    const hostile = "1:".repeat(50_000) + "x";

    expect(ipKey(hostile)).toBe(hostile);
  });
});
