import { expect, it } from "vitest";
import { compact, duration, niceCeiling, prettyJson } from "./format.ts";
import { createSseParser } from "./sse.ts";

it("puts stream messages back together however they are split", () => {
  const stream = 'event: stats\ndata: {"a":1}\n\n: keep-alive\n\nevent: stats\ndata: {"a":2}\n\ndata: {"a"';
  for (const size of [1, 3, 7, 500]) {
    const seen: string[] = [];
    const feed = createSseParser((data) => seen.push(data));
    for (let at = 0; at < stream.length; at += size) feed(stream.slice(at, at + size));
    expect(seen).toEqual(['{"a":1}', '{"a":2}']);
  }
});

it("formats numbers for people", () => {
  expect([compact(9999), compact(12_900)]).toEqual(["9,999", "12.9K"]);
  expect([duration(null), duration(12.4), duration(1500), duration(90_000), duration(7_200_000)]).toEqual(["–", "12 ms", "1.5 s", "2 min", "2.0 h"]);
  expect([niceCeiling(0), niceCeiling(5), niceCeiling(61), niceCeiling(100), niceCeiling(101)]).toEqual([4, 6, 80, 100, 200]);
  expect(prettyJson("oops")).toBe("oops");
});
