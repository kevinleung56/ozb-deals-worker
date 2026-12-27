/** OzBargain RSS metadata parser (votes/comments/clicks/expiry) + fetcher. */
export class RssError extends Error {}

export interface DealMeta {
  nodeId: number;
  votesUp: number;
  votesDown: number;
  commentCount: number;
  clickCount: number;
  /** Unix seconds, or null when OzBargain did not provide an expiry. */
  expiresAt: number | null;
  expiredFlag: boolean;
  /** Short note from <ozb:title-msg type="expired">, e.g. "out of stock". */
  titleNote: string;
  /** Validated OzBargain-hosted image URL, or null. */
  imageUrl: string | null;
}

export interface CommunityContext {
  votesUp: number;
  votesDown: number;
  commentCount: number;
  expiresAt: number | null;
  fetchedAt: number;
}

export interface DealsFeedResult {
  notModified: boolean;
  metas: DealMeta[];
  etag: string | null;
  lastModified: string | null;
}

const ITEM_RE = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
const META_RE = /<ozb:meta\b([^>]*?)\/?>/i;
const ATTR_RE = /([A-Za-z0-9:_-]+)\s*=\s*"([^"]*)"/g;
const LINK_RE = /<link>([\s\S]*?)<\/link>/i;
const TITLE_MSG_RE = /<ozb:title-msg\b([^>]*)>([\s\S]*?)<\/ozb:title-msg>/i;

function decodeCodePoint(codePoint: number): string {
  if (
    !Number.isInteger(codePoint) ||
    codePoint <= 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return "\uFFFD";
  }
  return String.fromCodePoint(codePoint);
}

const NAMED_ENTITIES: Record<string, string> = {
  apos: "'",
  quot: '"',
  amp: "&",
  lt: "<",
  gt: ">",
};

function decodeEntities(text: string): string {
  return text.replace(
    /&#x([0-9a-f]+);|&#(\d+);|&(apos|quot|amp|lt|gt);/gi,
    (match: string, hex?: string, dec?: string, name?: string) => {
      if (hex !== undefined) return decodeCodePoint(parseInt(hex, 16));
      if (dec !== undefined) return decodeCodePoint(Number(dec));
      if (name !== undefined) return NAMED_ENTITIES[name.toLowerCase()] ?? match;
      return match;
    },
  );
}

function intAttr(attrs: Record<string, string>, name: string): number {
  const raw = attrs[name];
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of raw.matchAll(ATTR_RE)) {
    attrs[match[1].toLowerCase()] = decodeEntities(match[2]);
  }
  return attrs;
}

function normalizeImageUrl(raw: string | null | undefined): string | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  try {
    const url = new URL(decodeEntities(value));
    if (url.protocol !== "https:" || url.hostname !== "files.ozbargain.com.au") return null;
    return url.toString();
  } catch {
    return null;
  }
}

function imageFromItem(item: string, attrs: Record<string, string>): string | null {
  const metaImage = normalizeImageUrl(attrs.image);
  if (metaImage) return metaImage;
  const desc = /<description\b[^>]*>([\s\S]*?)<\/description>/i.exec(item)?.[1] ?? "";
  const src = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(desc);
  return normalizeImageUrl(src?.[1] ?? src?.[2]);
}

function nodeIdFromItem(item: string): number | null {
  const link = LINK_RE.exec(item)?.[1] ?? "";
  const match = /\/node\/(\d+)/.exec(link);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function parseDealsFeed(xml: string): DealMeta[] {
  const out: DealMeta[] = [];
  for (const itemMatch of xml.matchAll(ITEM_RE)) {
    const item = itemMatch[1];
    const nodeId = nodeIdFromItem(item);
    if (nodeId === null) continue;
    const metaRaw = META_RE.exec(item)?.[1];
    if (!metaRaw) continue;
    const attrs = parseAttrs(metaRaw);
    const expiryRaw = attrs.expiry;
    let expiresAt: number | null = null;
    if (expiryRaw) {
      const ms = Date.parse(expiryRaw);
      if (Number.isFinite(ms)) expiresAt = Math.floor(ms / 1000);
    }
    const titleMsg = TITLE_MSG_RE.exec(item);
    let expiredFlag = false;
    let titleNote = "";
    if (titleMsg) {
      const msgAttrs = parseAttrs(titleMsg[1]);
      expiredFlag = (msgAttrs.type ?? "").toLowerCase() === "expired";
      titleNote = decodeEntities(titleMsg[2].replace(/<[^>]+>/g, " "))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 100);
    }
    out.push({
      nodeId,
      votesUp: intAttr(attrs, "votes-pos"),
      votesDown: intAttr(attrs, "votes-neg"),
      commentCount: intAttr(attrs, "comment-count"),
      clickCount: intAttr(attrs, "click-count"),
      expiresAt,
      expiredFlag,
      titleNote,
      imageUrl: imageFromItem(item, attrs),
    });
  }
  return out;
}

export async function fetchDealsFeed(
  url: string,
  opts: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    etag?: string | null;
    lastModified?: string | null;
  } = {},
): Promise<DealsFeedResult> {
  const fetchImpl =
    opts.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const headers: Record<string, string> = { "user-agent": "ozb-deals-worker/0.1" };
  if (opts.etag) headers["if-none-match"] = opts.etag;
  if (opts.lastModified) headers["if-modified-since"] = opts.lastModified;
  let resp: Response;
  try {
    resp = await fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 12_000),
    });
  } catch (err) {
    throw new RssError(`RSS fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const etag = resp.headers.get("etag");
  const lastModified = resp.headers.get("last-modified");
  if (resp.status === 304) return { notModified: true, metas: [], etag, lastModified };
  if (!resp.ok) throw new RssError(`RSS returned HTTP ${resp.status}`);
  let xml: string;
  try {
    xml = await resp.text();
  } catch (err) {
    throw new RssError(`RSS read failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!xml.includes("<rss") && !xml.includes("<item")) {
    throw new RssError("RSS response was not a feed");
  }
  return { notModified: false, metas: parseDealsFeed(xml), etag, lastModified };
}
