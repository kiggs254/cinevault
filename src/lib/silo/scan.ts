import type { ResolvedConfig } from "../config";

/**
 * Tell a Silo media server which folders changed, so new downloads (and
 * removals) show up there in a minute or two instead of at its next scheduled
 * scan. Runs from the delayed "silo-scan" job, never straight after an upload.
 * The Silo counterpart of Jellyfin's notifyMediaChanged.
 *
 * Uses Silo's scan API (POST /api/v2/scan with an admin `sa_` API key). Each
 * stored key ("<base>/TV/Show/Season 01/x.mkv") maps to the folder Silo sees
 * ("<mediaRoot>/TV/Show/Season 01"); Silo rescans just that subtree, and
 * coalesces a request for a folder it is already scanning. When the folder is
 * gone (the last episode was deleted), the file path itself is sent instead,
 * which makes Silo drop the missing item.
 */
export type SiloConfig = ResolvedConfig["silo"];

export async function notifySiloChanged(cfg: SiloConfig, keys: string[], basePrefix: string): Promise<void> {
  if (!keys.length || !cfg.url || !cfg.apiKey) return;
  const base = basePrefix.replace(/^\/+|\/+$/g, "");
  const root = cfg.mediaRoot.replace(/\/+$/, "");
  const folders = new Map<string, string>(); // folder → one file in it
  const failed: string[] = [];
  for (const key of keys) {
    const rel = base && key.startsWith(`${base}/`) ? key.slice(base.length + 1) : key;
    const cut = rel.lastIndexOf("/");
    if (cut <= 0) continue;
    // An audiobook's "Disc 02" is part of the book in the folder above it.
    const folder = `${root}/${rel.slice(0, cut).replace(/\/Disc \d+$/, "")}`;
    if (!folders.has(folder)) folders.set(folder, `${root}/${rel}`);
  }
  for (const [folder, file] of folders) {
    const res = await scan(cfg, folder);
    // 400: the folder no longer exists. Reconcile the single file instead.
    const last = res === 400 ? await scan(cfg, file) : res;
    if (last < 200 || last >= 300) failed.push(folder);
  }
  // Say so and let the job retry: a refused scan used to vanish without a trace.
  if (failed.length) throw new Error(`Silo didn't accept a rescan of: ${failed.join("; ")}`);
}

async function scan(cfg: SiloConfig, path: string): Promise<number> {
  try {
    const r = await fetch(`${cfg.url!.replace(/\/+$/, "")}/api/v2/scan`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ path }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok && r.status !== 400) {
      console.error(`[silo] scan of ${path} failed: ${r.status} ${(await r.text()).slice(0, 200)}`);
    }
    return r.status;
  } catch (e) {
    console.error(`[silo] scan of ${path} failed:`, (e as Error).message);
    return 0;
  }
}

/** Silo's scan-capability document, for the Settings "Test" button. */
export async function siloScanStatus(cfg: SiloConfig): Promise<{ ok: boolean; message: string }> {
  if (!cfg.url || !cfg.apiKey) return { ok: false, message: "Silo URL + API key required" };
  const r = await fetch(`${cfg.url.replace(/\/+$/, "")}/api/v2/scan/capabilities`, {
    headers: { Authorization: `Bearer ${cfg.apiKey}`, Accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) return { ok: false, message: `Silo returned ${r.status}` };
  const d = (await r.json()) as { state?: string };
  return d.state === "available"
    ? { ok: true, message: "Silo connected — scans will run as downloads finish" }
    : { ok: false, message: `Silo scanning is ${d.state ?? "unavailable"}` };
}
