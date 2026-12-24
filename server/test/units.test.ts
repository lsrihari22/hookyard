import { createSocket } from "node:dgram";
import { lookup, type LookupAddress } from "node:dns";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { Webhook } from "standardwebhooks";
import { describe, expect, it } from "vitest";
import { decrypt, encrypt, newSigningSecret, signatureHeader } from "../src/crypto.ts";
import { createGuardedLookup, createResolver, isPublicAddress, validateTargetUrl } from "../src/net-guard.ts";
import { backoffMs, parseRetryAfter, retryDelayMs } from "../src/retry.ts";
import { masterKey } from "./helpers.ts";

describe("retry timing", () => {
  it("grows exponentially, stays inside the jitter range and respects the cap", () => {
    expect(backoffMs(1, 1000, 100_000, () => 0)).toBe(500);
    expect(backoffMs(1, 1000, 100_000, () => 1)).toBe(1000);
    expect(backoffMs(3, 1000, 100_000, () => 1)).toBe(16_000);
    expect(backoffMs(40, 1000, 100_000, () => 1)).toBe(100_000);
  });

  it("reads Retry-After as seconds or as a date", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfter("120", now)).toBe(120_000);
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:01:00 GMT", now)).toBe(60_000);
    expect(parseRetryAfter("Wed, 31 Dec 2025 00:00:00 GMT", now)).toBe(0);
    expect(parseRetryAfter("soon", now)).toBeNull();
    expect(parseRetryAfter(undefined, now)).toBeNull();
  });

  it("waits at least Retry-After, but a receiver cannot push it past the cap", () => {
    expect(retryDelayMs(1, 60_000, 1000, 100_000)).toBe(60_000);
    expect(retryDelayMs(1, 999_999_999, 1000, 100_000)).toBe(100_000);
  });
});

describe("signing and encryption", () => {
  it("produces signatures the official Standard Webhooks library accepts", () => {
    const secret = newSigningSecret();
    const timestamp = Math.floor(Date.now() / 1000);
    const body = '{"name":"Zoë 🎉"}';
    const headers = {
      "webhook-id": "evt_1",
      "webhook-timestamp": String(timestamp),
      "webhook-signature": signatureHeader("evt_1", timestamp, body, [secret]),
    };
    expect(new Webhook(secret).verify(body, headers)).toEqual({ name: "Zoë 🎉" });
    expect(() => new Webhook(secret).verify(body.replace("Zoë", "Eve"), headers)).toThrow();
    expect(() => new Webhook(newSigningSecret()).verify(body, headers)).toThrow();
  });

  it("detects a changed ciphertext", () => {
    const sealed = encrypt("whsec_value", masterKey);
    expect(decrypt(sealed, masterKey)).toBe("whsec_value");
    const bytes = Buffer.from(sealed, "base64");
    bytes[bytes.length - 1]! ^= 1;
    expect(() => decrypt(bytes.toString("base64"), masterKey)).toThrow();
  });
});

describe("network guard", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fc00::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:db8::1", "not-an-ip",
  ])("blocks %s", (address) => expect(isPublicAddress(address)).toBe(false));

  it.each(["8.8.8.8", "1.1.1.1", "172.32.0.1", "2606:4700:4700::1111"])("allows %s", (address) =>
    expect(isPublicAddress(address)).toBe(true));

  it.each([
    ["http://example.com", "must use https"],
    ["ftp://example.com", "must use https"],
    ["https://user:pass@example.com", "must not contain a username or password"],
    ["https://127.0.0.1/x", "must point to a public address"],
    ["https://2130706433/x", "must point to a public address"],
    ["https://0x7f.1/x", "must point to a public address"],
    ["https://[::ffff:127.0.0.1]/x", "must point to a public address"],
    ["nonsense", "must be a valid URL"],
  ])("rejects %s", (url, reason) => expect(validateTargetUrl(url, false)).toBe(reason));

  const resolveWith = (addresses: LookupAddress[]) =>
    new Promise((resolve, reject) =>
      createGuardedLookup(async () => addresses)("hook.test", { all: true }, (error, result) =>
        error ? reject(error) : resolve(result)));

  it("rejects a hostname if any of its addresses is private", async () => {
    await expect(resolveWith([{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.5", family: 4 }])).rejects.toThrow("not public");
    await expect(resolveWith([{ address: "8.8.8.8", family: 4 }])).resolves.toEqual([{ address: "8.8.8.8", family: 4 }]);
  });

  it("does not name the private address in the error", async () => {
    await expect(resolveWith([{ address: "10.0.0.5", family: 4 }])).rejects.toThrow(/^target address is not public$/);
  });

  it("does not let a silent DNS server hold up other lookups", async () => {
    const silent = createSocket("udp4");
    await new Promise<void>((resolve) => silent.bind(0, "127.0.0.1", resolve));
    const resolve = createResolver({ servers: [`127.0.0.1:${(silent.address() as AddressInfo).port}`], timeoutMs: 300 });
    const stuck = Promise.allSettled(Array.from({ length: 40 }, (_, n) => resolve(`host-${n}.example.com`)));
    const startedAt = performance.now();
    await promisify(lookup)("localhost");
    expect(performance.now() - startedAt).toBeLessThan(250);
    expect((await stuck).every((result) => result.status === "rejected")).toBe(true);
    silent.close();
  });
});
