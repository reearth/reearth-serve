import { expect, test } from "vitest";
import { isPublicAddress, parseAddress } from "./address";

const bytes = (text: string) => parseAddress(text) && Array.from(parseAddress(text)!);

test("parses each notation of IPv6 to the same bytes", () => {
  const loopback = [...new Array(15).fill(0), 1];
  for (const text of ["::1", "0:0:0:0:0:0:0:1", "0000:0000:0000:0000:0000:0000:0000:0001", "::0.0.0.1"]) expect(bytes(text), text).toEqual(loopback);
  expect(bytes("2606:4700::1111")).toEqual([0x26, 0x06, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x11, 0x11]);
  expect(bytes("2606:4700::")).toEqual([0x26, 0x06, 0x47, ...new Array(13).fill(0)]);
});

test.each([
  "", " ", "1.2.3", "1.2.3.4.5", "1.2.3.256", "01.2.3.4", "0x7f.0.0.1", "2130706433", "1.2.3.4 ", "+1.2.3.4", "1.2.3.-4", "8.8.8.8/32",
  ":", ":::", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "1::2::3", "1:2:3:4:5:6:7::8", "12345::", "g::1", "fe80::1%eth0", "[::1]",
  "::1.2.3", "::1.2.3.4:5", "1.2.3.4::", "2606:4700::1111 ", "cname.example.com",
])("%j does not parse, and is refused", (text) => {
  expect(parseAddress(text)).toBeNull();
  expect(isPublicAddress(text)).toBe(false);
});

test.each([
  "8.8.8.8", "1.1.1.1", "9.255.255.255", "11.0.0.0", "100.63.255.255", "100.128.0.0", "126.255.255.255", "128.0.0.0", "169.253.255.255",
  "172.15.255.255", "172.32.0.0", "192.0.1.0", "192.0.3.0", "192.167.255.255", "192.169.0.0", "198.17.255.255", "198.20.0.0", "223.255.255.255",
  "2606:4700:4700::1111", "2a00:1450:4001:81b::200e", "2001:200::1", "2400:cb00::1", "2001:4860:4860::8888",
])("%s is public", (text) => {
  expect(isPublicAddress(text)).toBe(true);
});

test.each([
  "0.0.0.0", "0.255.255.255", "10.0.0.0", "10.255.255.255", "100.64.0.0", "100.100.100.200", "100.127.255.255", "127.0.0.1", "127.255.255.255",
  "169.254.169.254", "168.63.129.16", "172.16.0.0", "172.31.255.255", "192.0.0.0", "192.0.0.192", "192.0.2.1", "192.88.99.1", "192.168.0.0",
  "192.168.255.255", "198.18.0.0", "198.19.255.255", "198.51.100.1", "203.0.113.255", "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255",
])("%s is refused, and so is every IPv6 address that embeds it", (v4) => {
  expect(isPublicAddress(v4)).toBe(false);
  const [a, b, c, d] = v4.split(".").map(Number);
  const hex = `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  for (const v6 of [`::ffff:${v4}`, `::ffff:${hex}`, `::${v4}`, `::ffff:0:${v4}`, `64:ff9b::${v4}`, `64:ff9b:1::${v4}`, `2002:${hex}::1`, `2606:4700::5efe:${v4}`, `2606:4700::200:5efe:${v4}`]) {
    expect(isPublicAddress(v6), v6).toBe(false);
  }
});

test.each([
  "::", "::1", "::ffff:8.8.8.8", "64:ff9b::8.8.8.8", "100::1", "2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "2001:2::1", "2001:20::1", "2001:1ff::1",
  "2001:db8::1", "2002:808:808::1", "3fff::1", "3fff:fff::1", "4000::1", "5f00::1", "fc00::1", "fd00:ec2::254", "fe80::1", "febf::1", "fec0::1", "ff02::1",
  "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
])("%s is refused", (text) => {
  expect(isPublicAddress(text)).toBe(false);
});
