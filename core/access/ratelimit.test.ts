import { expect, test } from "vitest";
import { ATTEMPTS_PER_CLIENT, ATTEMPTS_PER_SITE, ATTEMPTS_WITHOUT_ADDRESS, networksOf } from "./ratelimit";

const client = (name: string) => ({ name, limit: ATTEMPTS_PER_CLIENT });
const site = (name: string) => ({ name, limit: ATTEMPTS_PER_SITE });
const v4 = [client("192.0.2.1")];
const v6 = [client("2001:db8:1:2::/64"), site("2001:db8:1::/48")];
const unknown = [{ name: "unknown", limit: ATTEMPTS_WITHOUT_ADDRESS }];

test.each([
  ["192.0.2.1", v4],
  ["192.0.2.1:5000", v4],
  ["::ffff:192.0.2.1", v4],
  ["::FFFF:c000:201", v4],
  ["0:0:0:0:0:ffff:192.0.2.1", v4],
  ["[::ffff:192.0.2.1]:5000", v4],
  ["2001:db8:1:2:3:4:5:6", v6],
  ["2001:0DB8:0001:0002::", v6],
  ["[2001:db8:1:2::9]:443", v6],
  ["2001:db8:1:2::9%eth0", v6],
  ["::1", [client("0:0:0:0::/64"), site("0:0:0::/48")]],
  ["fe80::1", [client("fe80:0:0:0::/64"), site("fe80:0:0::/48")]],
  [null, unknown],
  ["", unknown],
  ["unknown", unknown],
  ["256.0.0.1", unknown],
  ["1.2.3", unknown],
  ["2001:db8::1/64", unknown],
  ["2001:db8:::1", unknown],
  ["evil]@host[", unknown],
])("%s", (ip, networks) => {
  expect(networksOf(ip)).toEqual(networks);
});
