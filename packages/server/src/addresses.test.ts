import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { isPublicAddress } from "./addresses.ts"

describe("isPublicAddress", () => {
  for (const address of [
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "100.100.100.200", // Alibaba Cloud metadata
    "127.0.0.1",
    "127.255.255.254",
    "168.63.129.16", // Azure WireServer
    "169.254.169.254", // AWS, Google Cloud, Azure, etc. metadata
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.192", // Oracle Cloud metadata
    "192.168.1.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::7f00:1", // IPv4-compatible
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "0:0:0:0:0:ffff:a9fe:a9fe",
    "::ffff:0:0",
    "::ffff:0:127.0.0.1", // IPv4-translated
    "64:ff9b::10.0.0.1",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b:1::1",
    "100::1",
    "2001::1",
    "2001:db8::1",
    "2002:7f00:1::",
    "3fff::1",
    "fc00::1",
    "fd00:ec2::254", // AWS metadata over IPv6
    "fe80::1",
    "fe80::1%eth0",
    "2606:4700::1%eth0",
    "fec0::1",
    "ff02::1",
    "",
    "localhost",
    "2130706433",
  ]) {
    it(`rejects ${address || "an empty string"}`, () =>
      assert.equal(isPublicAddress(address), false))
  }

  for (const address of [
    "1.1.1.1",
    "100.63.255.255",
    "100.128.0.0",
    "140.82.121.4",
    "168.63.129.15",
    "172.15.255.255",
    "172.32.0.0",
    "::ffff:140.82.121.4",
    "64:ff9b::140.82.121.4", // what DNS64 answers on an IPv6-only network
    "2001:200::1",
    "2606:4700:4700::1111",
    "2a0a:a440::1",
  ]) {
    it(`accepts ${address}`, () => assert.equal(isPublicAddress(address), true))
  }
})
