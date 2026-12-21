/**
 * Audiobook catalogue: Audible's public product listing (the same one
 * Audiobookshelf and Silo's metadata plugin read). Needs no key. Only used to
 * find and describe books; downloads come from the configured indexers.
 */
const API = "https://api.audible.com/1.0/catalog";
const GROUPS = "contributors,media,product_attrs,product_desc,product_extended_attrs,series,rating";

export interface Audiobook {
  asin: string;
  title: string;
  subtitle: string | null;
  authors: string[];
  narrators: string[];
  series: { name: string; position: string | null } | null;
  runtimeMin: number | null;
  releaseDate: string | null; // YYYY-MM-DD
  year: number | null;
  language: string | null;
  coverUrl: string | null;
  overview: string | null;
  rating: number | null;
  ratings: number;
  /** Not out yet: can be shown, can't be requested. */
  upcoming: boolean;
}

export const ASIN_RE = /^[A-Z0-9]{10}$/;

interface RawProduct {
  asin?: string;
  title?: string;
  subtitle?: string | null;
  authors?: { name?: string }[] | null;
  narrators?: { name?: string }[] | null;
  series?: { title?: string; sequence?: string }[] | null;
  runtime_length_min?: number;
  release_date?: string;
  language?: string;
  format_type?: string;
  content_type?: string;
  content_delivery_type?: string;
  product_images?: Record<string, string> | null;
  publisher_summary?: string | null;
  merchandising_summary?: string | null;
  is_adult_product?: boolean;
  rating?: { overall_distribution?: { average_rating?: number; num_ratings?: number } } | null;
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“",
};

/** Audible descriptions are HTML; keep the text only. */
export function htmlToText(html: string): string {
  return html
    .replace(/<\s*(br|\/p|\/li)\s*\/?\s*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n\n")
    .trim();
}

function cover(p: RawProduct): string | null {
  const url = p.product_images?.["500"] ?? Object.values(p.product_images ?? {})[0];
  // The page's CSP allows covers from this host only.
  return url && url.startsWith("https://m.media-amazon.com/") ? url : null;
}

export function toAudiobook(p: RawProduct, now = Date.now()): Audiobook | null {
  const authors = (p.authors ?? []).map((a) => a.name?.trim() ?? "").filter(Boolean);
  if (!p.asin || !ASIN_RE.test(p.asin) || !p.title || !authors.length) return null;
  if (p.content_type && p.content_type !== "Product") return null; // podcasts, shows
  if (p.content_delivery_type && !/^(Single|Multi)PartBook$/.test(p.content_delivery_type)) return null;
  const date = p.release_date && /^\d{4}-\d{2}-\d{2}$/.test(p.release_date) ? p.release_date : null;
  const s = (p.series ?? []).find((x) => x.title && x.sequence) ?? null;
  const dist = p.rating?.overall_distribution;
  const text = p.publisher_summary || p.merchandising_summary;
  return {
    asin: p.asin,
    title: p.title.trim(),
    subtitle: p.subtitle?.trim() || null,
    authors,
    narrators: (p.narrators ?? []).map((n) => n.name?.trim() ?? "").filter(Boolean),
    series: s ? { name: s.title!.trim(), position: s.sequence?.trim() || null } : null,
    runtimeMin: p.runtime_length_min && p.runtime_length_min > 0 ? p.runtime_length_min : null,
    releaseDate: date,
    year: date ? Number(date.slice(0, 4)) : null,
    language: p.language ?? null,
    coverUrl: cover(p),
    overview: text ? htmlToText(text) : null,
    rating: dist?.average_rating ? Math.round(dist.average_rating * 10) / 10 : null,
    ratings: dist?.num_ratings ?? 0,
    upcoming: !!date && Date.parse(`${date}T00:00:00Z`) > now,
  };
}

const cache = new Map<string, { at: number; data: unknown }>();
const CACHE_MAX = 300;

async function get<T>(path: string, params: Record<string, string>, ttlMs: number): Promise<T> {
  const url = `${API}${path}?${new URLSearchParams(params)}`;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data as T;
  const r = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(12_000),
    redirect: "error",
  });
  if (!r.ok) throw new Error(`The audiobook catalogue answered ${r.status}. Try again in a moment.`);
  const data = (await r.json()) as T;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(url, { at: Date.now(), data });
  return data;
}

const MIN = 60_000;

/** Books matching a title, author or series. Released English editions come first. */
export async function searchAudiobooks(query: string): Promise<Audiobook[]> {
  const d = await get<{ products?: RawProduct[] }>(
    "/products",
    { keywords: query, num_results: "40", products_sort_by: "Relevance", response_groups: GROUPS, image_sizes: "500" },
    30 * MIN,
  );
  const books = (d.products ?? []).map((p) => toAudiobook(p)).filter((b): b is Audiobook => b !== null);
  const late = (b: Audiobook) => Number(b.upcoming) + Number(b.language !== null && b.language !== "english");
  return books.map((b, i) => ({ b, i })).sort((x, y) => late(x.b) - late(y.b) || x.i - y.i).map((x) => x.b);
}

export async function getAudiobook(asin: string): Promise<Audiobook | null> {
  if (!ASIN_RE.test(asin)) return null;
  const d = await get<{ product?: RawProduct }>(
    `/products/${asin}`,
    { response_groups: GROUPS, image_sizes: "500" },
    6 * 60 * MIN,
  );
  return d.product ? toAudiobook(d.product) : null;
}

const ROWS: { key: string; title: string; category: string }[] = [
  { key: "mystery", title: "Mystery & thriller", category: "18574597011" },
  { key: "scifi", title: "Science fiction & fantasy", category: "18580606011" },
  { key: "memoir", title: "Biographies & memoirs", category: "18571951011" },
  { key: "growth", title: "Personal development", category: "18574784011" },
  { key: "history", title: "History", category: "18573518011" },
];

export interface AudiobookRow {
  key: string;
  title: string;
  items: Audiobook[];
}

/** Rows for the page before anything is typed. A row that fails is left out. */
export async function browseAudiobooks(): Promise<AudiobookRow[]> {
  const rows = await Promise.all(
    ROWS.map(async (row) => {
      try {
        const d = await get<{ products?: RawProduct[] }>(
          "/products",
          {
            num_results: "50",
            products_sort_by: "BestSellers",
            response_groups: GROUPS,
            image_sizes: "500",
            category_id: row.category,
          },
          6 * 60 * MIN,
        );
        const items = (d.products ?? [])
          .filter((p) => !p.is_adult_product)
          .map((p) => toAudiobook(p))
          // The raw list is full of pre-orders and books nobody has rated yet.
          .filter((b): b is Audiobook => !!b && !b.upcoming && b.language === "english" && !!b.coverUrl && b.ratings >= 50)
          .sort((a, b) => b.ratings - a.ratings);
        return { key: row.key, title: row.title, items };
      } catch {
        return { key: row.key, title: row.title, items: [] };
      }
    }),
  );
  // The most-rated books of every row lead the page; no book is shown twice.
  const all = new Map(rows.flatMap((r) => r.items).map((b) => [b.asin, b]));
  const popular = [...all.values()].sort((a, b) => b.ratings - a.ratings).slice(0, 14);
  const seen = new Set(popular.map((b) => b.asin));
  return [
    { key: "popular", title: "Popular", items: popular },
    ...rows.map((r) => ({ ...r, items: r.items.filter((b) => !seen.has(b.asin) && seen.add(b.asin)).slice(0, 20) })),
  ].filter((r) => r.items.length >= 3);
}
