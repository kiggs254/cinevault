import { prisma } from "../db";
import { getConfig } from "../config";
import { ProwlarrClient, categoriesForKind } from "../indexers/prowlarr";
import { getAudiobook, type Audiobook } from "../audiobooks/catalog";
import { bookPrefix, bookQueries, pickAudiobookRelease, type BookRef } from "../audiobooks/release";
import { failedSourcesFor, excludeFailed } from "./failed-sources";
import { cloneCompletedTwin, createDownload } from "./downloads";
import { notifyActivity } from "../telegram/client";
import { logActivity } from "../activity";
import type { DownloadDTO, TorrentResult } from "../types";

export type BookState = "ready" | "adding";

const toRef = (b: Audiobook): BookRef => ({
  title: b.title,
  author: b.authors[0],
  series: b.series,
  asin: b.asin,
  runtimeMin: b.runtimeMin,
  language: b.language,
});

/** Which of these books are already in the library, or on their way. */
export async function audiobookStates(asins: string[], userId: string | null): Promise<Record<string, BookState>> {
  if (!asins.length) return {};
  const rows = await prisma.download.findMany({
    where: {
      asin: { in: asins },
      s3DeletedAt: null,
      status: { in: ["COMPLETED", "QUEUED", "SEARCHING", "DOWNLOADING", "UPLOADING"] },
      ...(userId ? { userId } : {}),
    },
    select: { asin: true, status: true },
  });
  const out: Record<string, BookState> = {};
  for (const r of rows) {
    if (!r.asin) continue;
    if (r.status === "COMPLETED") out[r.asin] = "ready";
    else out[r.asin] ??= "adding";
  }
  return out;
}

/** A request that can't be met, with a message meant for the person asking. */
export class AudiobookError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 | 503) {
    super(message);
  }
}

/**
 * Request one audiobook: find a release that really is this book and queue it.
 * Everything about the book comes from the catalogue by its id, never from the
 * caller.
 */
export async function grabAudiobook(asin: string, userId: string): Promise<DownloadDTO> {
  const book = await getAudiobook(asin);
  if (!book) throw new AudiobookError("That audiobook isn't in the catalogue any more.", 404);

  // Someone already has it, or it's on its way: share that copy.
  const twin = await cloneCompletedTwin(userId, { asin, kind: "AUDIOBOOK" });
  if (twin) return twin;
  if (book.upcoming) throw new AudiobookError(`“${book.title}” isn't out until ${book.releaseDate}.`, 409);

  const cfg = await getConfig();
  if (!cfg.prowlarr.url || !cfg.prowlarr.apiKey) {
    throw new AudiobookError("No download sources are set up yet (Settings → Prowlarr).", 503);
  }
  const prowlarr = new ProwlarrClient(cfg.prowlarr);
  const ref = toRef(book);
  void logActivity(`Searching sources for “${book.title}”…`, { kind: "search", title: book.title });

  const failed = await failedSourcesFor(asin, null, null);
  let chosen: TorrentResult | null = null;
  let query = "";
  for (query of bookQueries(ref)) {
    const results = await prowlarr.search(query, { categories: categoriesForKind("AUDIOBOOK"), limit: 100 });
    chosen = pickAudiobookRelease(excludeFailed(results, failed), ref);
    if (chosen) break;
  }
  if (!chosen) {
    void logActivity(`No good source found for “${book.title}”.`, { kind: "warn", title: book.title });
    throw new AudiobookError(`No source has “${book.title}” right now. Another edition may work, or try again later.`, 404);
  }

  void logActivity(`Queued “${book.title}” — ${chosen.seeders} seeders`, { kind: "queue", title: book.title });
  const dl = await createDownload({
    releaseName: chosen.title,
    source: chosen.magnetUrl ?? chosen.downloadUrl ?? "",
    infoHash: chosen.infoHash,
    indexer: chosen.indexer,
    size: chosen.size,
    seeders: chosen.seeders,
    kind: "AUDIOBOOK",
    title: book.title,
    year: book.year,
    asin,
    author: book.authors[0],
    narrator: book.narrators.slice(0, 3).join(", ") || null,
    s3Prefix: bookPrefix(ref),
    posterUrl: book.coverUrl,
    overview: book.overview,
    query,
    userId,
  });
  await notifyActivity(userId, `🎧 Adding “${book.title}” by ${book.authors[0]} to the library…`, {
    photo: book.coverUrl ?? undefined,
    buttons: [{ text: "📚 Open your library", path: "/library" }],
  }).catch(() => {});
  return dl;
}
