import type { ResolvedConfig } from "./config";
import { notifyMediaChanged } from "./jellyfin/admin";
import { enqueueSiloScan } from "./queue";

/**
 * Tell every connected media server which stored files changed: Jellyfin
 * refreshes just those items, Silo rescans just those folders (a minute later,
 * see enqueueSiloScan). Neither is required; a server that isn't configured is
 * skipped, and one failing never affects the other.
 */
export async function notifyLibraries(cfg: ResolvedConfig, keys: string[]): Promise<void> {
  if (!keys.length) return;
  // Audiobooks live in Silo only. Jellyfin has no library for that folder, and
  // an unknown path makes it rescan everything, cancelling any scan in progress.
  const base = cfg.s3.basePrefix.replace(/^\/+|\/+$/g, "");
  const books = `${base ? `${base}/` : ""}Audiobooks/`;
  const video = keys.filter((k) => !k.startsWith(books));
  await Promise.allSettled([
    video.length ? notifyMediaChanged(cfg.jellyfin, video, cfg.s3.basePrefix) : undefined,
    cfg.silo.url && cfg.silo.apiKey ? enqueueSiloScan(keys) : undefined,
  ]);
}
