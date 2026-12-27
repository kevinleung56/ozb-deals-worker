import { describe, expect, it, vi } from "vitest";
import { fetchDealsFeed, parseDealsFeed } from "../src/rss";

const SAMPLE = `<?xml version="1.0"?><rss xmlns:ozb="https://www.ozbargain.com.au"><channel>
<item>
 <title>Deal A</title>
 <link>https://www.ozbargain.com.au/node/101</link>
 <ozb:meta comment-count="3" click-count="42" expiry="2026-12-29T00:00:00+11:00" votes-pos="7" votes-neg="1" />
</item>
<item>
 <title>Deal B</title>
 <link>https://www.ozbargain.com.au/node/102</link>
 <ozb:meta comment-count="0" click-count="10" votes-pos="1" votes-neg="0" />
</item>
<item>
 <title>Deal C</title>
 <link>https://www.ozbargain.com.au/node/103</link>
 <ozb:meta comment-count="2" click-count="50" expiry="2026-12-25T16:43:46+11:00" votes-pos="20" votes-neg="0" />
 <ozb:title-msg type="expired">out of stock</ozb:title-msg>
</item>
<item>
 <title>No meta</title>
 <link>https://www.ozbargain.com.au/node/104</link>
</item>
</channel></rss>`;

describe("parseDealsFeed", () => {
  it("parses votes/comments/clicks/expiry/expired marker and skips missing meta", () => {
    const metas = parseDealsFeed(SAMPLE);
    expect(metas).toEqual([
      {
        nodeId: 101,
        votesUp: 7,
        votesDown: 1,
        commentCount: 3,
        clickCount: 42,
        expiresAt: Date.parse("2026-12-29T00:00:00+11:00") / 1000,
        expiredFlag: false,
        titleNote: "",
        imageUrl: null,
      },
      {
        nodeId: 102,
        votesUp: 1,
        votesDown: 0,
        commentCount: 0,
        clickCount: 10,
        expiresAt: null,
        expiredFlag: false,
        titleNote: "",
        imageUrl: null,
      },
      {
        nodeId: 103,
        votesUp: 20,
        votesDown: 0,
        commentCount: 2,
        clickCount: 50,
        expiresAt: Date.parse("2026-12-25T16:43:46+11:00") / 1000,
        expiredFlag: true,
        titleNote: "out of stock",
        imageUrl: null,
      },
    ]);
  });

  it("decodes XML entities once instead of double-decoding escaped text", () => {
    const xml = `<item><link>/node/302</link><ozb:meta votes-pos="5" /><ozb:title-msg type="expired">&amp;lt;b&amp;gt; &amp;amp; &#x26;lt;</ozb:title-msg></item>`;
    const metas = parseDealsFeed(xml);
    expect(metas[0].titleNote).toBe("&lt;b&gt; &amp; &lt;");
  });

  it("does not throw on out-of-range numeric entities", () => {
    const xml = `<item><link>/node/301</link><ozb:meta votes-pos="5" /><ozb:title-msg type="expired">Broken &#x110000; and &#99999999; &amp; OK &#x1F600;</ozb:title-msg></item>`;
    const metas = parseDealsFeed(xml);
    expect(metas).toHaveLength(1);
    expect(metas[0].titleNote).toContain("OK");
    expect(metas[0].titleNote).toContain("😀");
  });

  it("parses and validates OzBargain feed image URLs", () => {
    const xml = `<item><link>/node/401</link><ozb:meta votes-pos="1" image="https://files.ozbargain.com.au/n/401l.jpg?h=abc" /></item>
      <item><link>/node/402</link><ozb:meta votes-pos="1" /><description><![CDATA[<div><img src="https://files.ozbargain.com.au/upload/402.jpg?x=1&y=2"></div>]]></description></item>
      <item><link>/node/403</link><ozb:meta votes-pos="1" image="http://files.ozbargain.com.au/n/403.jpg" /></item>
      <item><link>/node/404</link><ozb:meta votes-pos="1" image="https://evil.example/x.jpg" /></item>`;
    expect(parseDealsFeed(xml).map((m) => m.imageUrl)).toEqual([
      "https://files.ozbargain.com.au/n/401l.jpg?h=abc",
      "https://files.ozbargain.com.au/upload/402.jpg?x=1&y=2",
      null,
      null,
    ]);
  });

  it("tolerates bad numbers/expiry and decodes entities", () => {
    const xml = `<item><link>/node/201</link><ozb:meta votes-pos="-4" votes-neg="x" comment-count="" expiry="not-a-date" /><ozb:title-msg type="expired">A &amp; B</ozb:title-msg></item>`;
    expect(parseDealsFeed(xml)).toEqual([
      {
        nodeId: 201,
        votesUp: 0,
        votesDown: 0,
        commentCount: 0,
        clickCount: 0,
        expiresAt: null,
        expiredFlag: true,
        titleNote: "A & B",
        imageUrl: null,
      },
    ]);
  });
});

describe("fetchDealsFeed", () => {
  it("sends conditional headers and returns notModified on 304", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(null, { status: 304, headers: { etag: "e1" } }),
    );
    const res = await fetchDealsFeed("https://www.ozbargain.com.au/deals/feed", {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      etag: "e0",
      lastModified: "Fri, 25 Dec 2026 07:59:32 GMT",
    });
    expect(res.notModified).toBe(true);
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect(init.headers).toMatchObject({
      "if-none-match": "e0",
      "if-modified-since": "Fri, 25 Dec 2026 07:59:32 GMT",
    });
  });

  it("rejects non-feed responses", async () => {
    const fetchImpl = vi.fn(async () => new Response("<html>challenge</html>", { status: 200 }));
    await expect(
      fetchDealsFeed("https://www.ozbargain.com.au/deals/feed", {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/not a feed/);
  });
});
