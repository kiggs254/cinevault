import type { ResolvedConfig } from "./config";
import { notifyMediaChanged } from "./jellyfin/admin";
import { notifySiloChanged } from "./silo/scan";

/**
 * Tell every connected media server which stored files changed: Jellyfin
 * refreshes just those items, Silo rescans just those folders. Neither is
 * required; a server that isn't configured is skipped, and one failing never
 * affects the other.
 */
export async function notifyLibraries(cfg: ResolvedConfig, keys: string[]): Promise<void> {
  await Promise.allSettled([
    notifyMediaChanged(cfg.jellyfin, keys, cfg.s3.basePrefix),
    notifySiloChanged(cfg.silo, keys, cfg.s3.basePrefix),
  ]);
}
