/** OzBargain live JSON feed client. */
import type { LiveRecord, LiveResponse } from "./types";
import { nodeIdFromLink } from "./util";

const OZB_BASE = "https://www.ozbargain.com.au";

export class FeedError extends Error {}

export function liveUrlWithLast(baseUrl: string, lastTs: number): string {
  const url = new URL(baseUrl);
  url.searchParams.delete("last");
  url.searchParams.delete("update");
  url.searchParams.set("last", String(Math.floor(lastTs)));
  return url.toString();
}

function toInt(value: unknown, fallback = 0): number {
  const raw = String(value ?? "").trim();
  if (raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.floor(n) : fallback;
}

export function parseLivePayload(
  payload: unknown,
  now = Math.floor(Date.now() / 1000),
): LiveResponse {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new FeedError("live API payload is not a JSON object");
  }
  const data = payload as Record<string, unknown>;
  let timestamp = toInt(data.timestamp, 0);
  const records: LiveRecord[] = [];
  const rawRecords = Array.isArray(data.records) ? data.records : [];
  for (const raw of rawRecords) {
    if (typeof raw !== "object" || raw === null) continue;
    const rec = raw as Record<string, unknown>;
    const link = String(rec.link ?? "");
    const nodeId = nodeIdFromLink(link);
    const title = String(rec.title ?? "").trim();
    if (nodeId === null || !title) continue;
    records.push({
      nodeId,
      title,
      permalink: link.startsWith("http") ? link : `${OZB_BASE}${link}`,
      dealType: String(rec.type ?? ""),
      action: String(rec.action ?? ""),
      postedTs: toInt(rec.timestamp, timestamp),
      author: String(rec.name ?? ""),
    });
  }
  if (timestamp <= 0) {
    timestamp = records.reduce((max, r) => Math.max(max, r.postedTs), 0) || now;
  }
  return { timestamp, records };
}

export interface FetchLiveOptions {
  userAgent?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export async function fetchLive(
  baseUrl: string,
  lastTs: number,
  opts: FetchLiveOptions = {},
): Promise<LiveResponse> {
  const doFetch = opts.fetchImpl ?? fetch;
  const url = liveUrlWithLast(baseUrl, lastTs);
  let resp: Response;
  try {
    resp = await doFetch(url, {
      method: "GET",
      headers: {
        "User-Agent": opts.userAgent ?? "ozb-deals/0.1 (personal deal alerts)",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
  } catch (err) {
    throw new FeedError(
      `live API request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (resp.status !== 200) {
    throw new FeedError(`live API returned HTTP ${resp.status}`);
  }
  const contentType = resp.headers.get("content-type") ?? "";
  const text = await resp.text();
  if (contentType.toLowerCase().includes("html") || text.trimStart().startsWith("<")) {
    throw new FeedError(
      "live API returned HTML instead of JSON (Cloudflare challenge or maintenance page)",
    );
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (err) {
    throw new FeedError(
      `live API returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return parseLivePayload(payload);
}
