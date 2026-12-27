import { describe, expect, it } from "vitest";
import { fetchLive, FeedError, liveUrlWithLast, parseLivePayload } from "../src/ozbargain";
import {
  extractMerchant,
  fitLabel,
  htmlEscape,
  merchantKey,
  nodeIdFromLink,
  safeEqual,
  truncate,
} from "../src/util";

describe("util helpers", () => {
  it("extracts merchant from OzBargain titles", () => {
    expect(extractMerchant("Samsung 990 Pro 2TB NVMe SSD $149 Delivered @ Amazon AU")).toBe(
      "Amazon AU",
    );
    expect(
      extractMerchant(
        "Sony A7C II (Body Only) $2,388 & 10% Bonus Gift Card @ Harvey Norman | eBay Plus",
      ),
    ).toBe("Harvey Norman");
    expect(
      extractMerchant("SanDisk Extreme PRO microSDXC U3 512GB $99 + Delivery via PLE Computers"),
    ).toBe("PLE Computers");
    expect(extractMerchant("Samsung 990 Pro 2TB SSD $149 via Amazon AU")).toBe("Amazon AU");
    expect(extractMerchant("Sony Camera $999 with Delivery via JB Hi-Fi | eBay")).toBe("JB Hi-Fi");
    expect(extractMerchant("USB-C Cable 2m $10 via USB-C")).toBe("");
    expect(extractMerchant("No store mentioned here")).toBe("");
    expect(
      extractMerchant(`${"x".repeat(200)} @ ${"Store".repeat(30)}`).length,
    ).toBeLessThanOrEqual(80);
  });

  it("normalises merchant keys and node ids", () => {
    expect(merchantKey("  Harvey   Norman. ")).toBe("harvey norman");
    expect(merchantKey("JB HI-FI!")).toBe("jb hi-fi");
    expect(nodeIdFromLink("/node/990393")).toBe(990393);
    expect(nodeIdFromLink("https://www.ozbargain.com.au/node/42?ref=x")).toBe(42);
    expect(nodeIdFromLink("/forum/123")).toBeNull();
    expect(nodeIdFromLink("")).toBeNull();
  });

  it("escapes HTML and truncates safely", () => {
    expect(htmlEscape(`<b>A & "B"</b>`)).toBe("&lt;b&gt;A &amp; &quot;B&quot;&lt;/b&gt;");
    expect(truncate("hello world", 8)).toBe("hello w…");
    expect(truncate("short", 20)).toBe("short");
    expect(fitLabel(4)).toBe("Excellent fit");
    expect(fitLabel(3.5)).toBe("Excellent fit");
    expect(fitLabel(2.5)).toBe("Good fit");
    expect(fitLabel(1.5)).toBe("Partial fit");
    expect(fitLabel(0.5)).toBe("Weak fit");
    expect(fitLabel(0)).toBe("No fit");
  });

  it("compares secrets", () => {
    expect(safeEqual("secret-1", "secret-1")).toBe(true);
    expect(safeEqual("secret-1", "secret-2")).toBe(false);
    expect(safeEqual("secret", "secret-longer")).toBe(false);
  });
});

describe("OzBargain live feed", () => {
  it("builds the live URL with last and strips update", () => {
    const url = liveUrlWithLast(
      "https://www.ozbargain.com.au/api/live?disable=comments%2Cvotes%2Cwiki&types=Forum%2CComp%2CAd&update=1",
      1798170000,
    );
    const parsed = new URL(url);
    expect(parsed.searchParams.get("last")).toBe("1798170000");
    expect(parsed.searchParams.has("update")).toBe(false);
    expect(parsed.searchParams.get("disable")).toBe("comments,votes,wiki");
    expect(parsed.searchParams.get("types")).toBe("Forum,Comp,Ad");
  });

  it("parses records and skips junk entries", () => {
    const payload = {
      timestamp: 1000,
      records: [
        {
          action: "Post",
          type: "Deal",
          title: "SSD $99 @ Amazon AU",
          link: "/node/111",
          timestamp: 999,
          name: "alice",
        },
        { action: "Post", type: "Deal", title: "  ", link: "/node/112" },
        { action: "Post", type: "Deal", title: "No link id", link: "/forum/1" },
        {
          action: "Edit",
          type: "Deal",
          title: "Edited deal",
          link: "https://www.ozbargain.com.au/node/113",
          timestamp: 998,
        },
        "junk",
      ],
    };
    const res = parseLivePayload(payload);
    expect(res.timestamp).toBe(1000);
    expect(res.records).toHaveLength(2);
    expect(res.records[0]).toMatchObject({
      nodeId: 111,
      title: "SSD $99 @ Amazon AU",
      permalink: "https://www.ozbargain.com.au/node/111",
      dealType: "Deal",
      action: "Post",
      postedTs: 999,
      author: "alice",
    });
    expect(res.records[1].permalink).toBe("https://www.ozbargain.com.au/node/113");
  });

  it("falls back to newest record timestamp when payload timestamp is missing", () => {
    const res = parseLivePayload(
      { records: [{ action: "Post", type: "Deal", title: "A", link: "/node/1", timestamp: 1234 }] },
      9999,
    );
    expect(res.timestamp).toBe(1234);
    const empty = parseLivePayload({ records: [] }, 9999);
    expect(empty.timestamp).toBe(9999);
    expect(empty.records).toEqual([]);
  });

  it("uses the payload timestamp for records with a missing timestamp", () => {
    const res = parseLivePayload({
      timestamp: 2000,
      records: [
        { action: "Post", type: "Deal", title: "No timestamp $10 @ Store", link: "/node/11" },
      ],
    });
    expect(res.records[0].postedTs).toBe(2000);
  });

  it("rejects non-object payloads", () => {
    expect(() => parseLivePayload([])).toThrow(FeedError);
    expect(() => parseLivePayload("nope")).toThrow(FeedError);
  });

  it("fetches and parses a live response", async () => {
    const calls: string[] = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));
      expect((init?.headers as Record<string, string>)["User-Agent"]).toContain("ozb-deals");
      return new Response(
        JSON.stringify({
          timestamp: 2000,
          records: [
            { action: "Post", type: "Deal", title: "Monitor $199 @ JB Hi-Fi", link: "/node/5" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const res = await fetchLive("https://www.ozbargain.com.au/api/live?types=Forum", 1500, {
      fetchImpl: fakeFetch,
    });
    expect(res.records[0].title).toBe("Monitor $199 @ JB Hi-Fi");
    expect(calls[0]).toContain("last=1500");
  });

  it("treats HTML responses (Cloudflare challenge) as feed errors", async () => {
    const fakeFetch = (async () =>
      new Response("<!DOCTYPE html><html>Just a moment...</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as typeof fetch;
    await expect(
      fetchLive("https://www.ozbargain.com.au/api/live", 1500, { fetchImpl: fakeFetch }),
    ).rejects.toThrow(/HTML instead of JSON/);
  });

  it("throws on non-200 and invalid JSON", async () => {
    const make = (body: string, status = 200) =>
      (async () =>
        new Response(body, {
          status,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
    await expect(
      fetchLive("https://x.test/api/live", 1, { fetchImpl: make("{}", 503) }),
    ).rejects.toThrow(/HTTP 503/);
    await expect(
      fetchLive("https://x.test/api/live", 1, { fetchImpl: make("not json") }),
    ).rejects.toThrow(/invalid JSON/);
  });

  it("wraps network errors", async () => {
    const fakeFetch = (async () => {
      throw new Error("ECONNRESET");
    }) as typeof fetch;
    await expect(fetchLive("https://x.test/api/live", 1, { fetchImpl: fakeFetch })).rejects.toThrow(
      /request failed: ECONNRESET/,
    );
  });
});
