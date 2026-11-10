/**
 * Minimal TorBox debrid client. TorBox fetches a torrent on ITS servers and
 * serves the files over direct HTTP — instant when cached, and no seeders /
 * stalls / re-sourcing on our side either way. Docs: https://api.torbox.app (v1).
 * Auth: `Authorization: Bearer <api key>` (requestdl also takes it as `token`).
 */
export interface TorboxConfig {
  apiKey?: string;
}

export interface TorboxFile {
  id: number;
  name: string;
  size: number;
  short_name?: string;
}

export interface TorboxTorrent {
  id: number;
  hash?: string;
  name?: string;
  download_state?: string;
  download_finished: boolean;
  download_present: boolean;
  progress: number; // 0..1
  files: TorboxFile[];
}

export type TorboxAddResult =
  | { ok: true; torrentId: number; hash?: string }
  /** `error` is TorBox's code (ACTIVE_LIMIT, COOLDOWN_LIMIT, MONTHLY_LIMIT…), or QUEUED. */
  | { ok: false; queuedId?: number; hash?: string; error: string; detail?: string };

export interface TorboxListItem {
  id: number;
  hash?: string;
  name: string;
  state?: string;
  active: boolean;
  createdAt: number; // epoch ms, 0 when unknown
}

const BASE = "https://api.torbox.app/v1/api";

export class TorboxClient {
  constructor(private cfg: TorboxConfig) {
    if (!cfg.apiKey) throw new Error("TorBox API key not configured");
  }

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.cfg.apiKey}` };
  }

  /** Queue a magnet on TorBox. */
  async addMagnet(magnet: string): Promise<TorboxAddResult> {
    const form = new FormData();
    form.set("magnet", magnet);
    form.set("seed", "3"); // 3 = don't seed — we only want the files
    return this.create(form);
  }

  /** Queue a .torrent file's bytes on TorBox — for indexers that hand out .torrent URLs, not magnets. */
  async addTorrentFile(bytes: ArrayBuffer, name = "upload.torrent"): Promise<TorboxAddResult> {
    const form = new FormData();
    form.set("file", new Blob([bytes], { type: "application/x-bittorrent" }), name);
    form.set("seed", "3");
    return this.create(form);
  }

  /**
   * POST createtorrent. With every active slot in use TorBox doesn't refuse the
   * add, it parks it in its own queue (a queued_id, no torrent_id). That parked
   * item starts later on its own and takes a slot nobody is using, so the caller
   * must delete it straight away (see removeQueued).
   */
  private async create(form: FormData): Promise<TorboxAddResult> {
    const res = await fetch(`${BASE}/torrents/createtorrent`, {
      method: "POST",
      headers: this.headers(),
      body: form,
    }).catch(() => null);
    const j = (await res?.json().catch(() => null)) as
      | {
          success?: boolean;
          error?: string | null;
          detail?: string;
          data?: { torrent_id?: number; queued_id?: number; hash?: string } | null;
        }
      | null;
    const d = j?.data ?? undefined;
    if (j?.success && typeof d?.torrent_id === "number") return { ok: true, torrentId: d.torrent_id, hash: d.hash };
    return {
      ok: false,
      queuedId: typeof d?.queued_id === "number" ? d.queued_id : undefined,
      hash: d?.hash,
      error: j?.error ?? (j?.success ? "QUEUED" : res ? `HTTP_${res.status}` : "NETWORK"),
      detail: j?.detail,
    };
  }

  /** True when TorBox already has this info-hash cached, so it's ready at once and needs no slot. */
  async isCached(hash: string): Promise<boolean> {
    const res = await fetch(
      `${BASE}/torrents/checkcached?hash=${encodeURIComponent(hash)}&format=list&list_files=false`,
      { headers: this.headers() },
    ).catch(() => null);
    const j = (await res?.json().catch(() => null)) as { success?: boolean; data?: unknown } | null;
    return !!j?.success && Array.isArray(j.data) && j.data.length > 0;
  }

  /** Every torrent on the account (id, hash, name, state, when added). */
  async listTorrents(): Promise<TorboxListItem[]> {
    return this.listFrom(`${BASE}/torrents/mylist?bypass_cache=true`);
  }

  /** Items TorBox parked in its queue because every active slot was taken. */
  async listQueued(): Promise<TorboxListItem[]> {
    return this.listFrom(`${BASE}/queued/getqueued?type=torrent&bypass_cache=true`);
  }

  private async listFrom(url: string): Promise<TorboxListItem[]> {
    const res = await fetch(url, { headers: this.headers() }).catch(() => null);
    const j = (await res?.json().catch(() => null)) as { success?: boolean; data?: unknown } | null;
    if (!j?.success) throw new Error(`TorBox list failed (${res?.status ?? "network"})`);
    const rows = Array.isArray(j.data) ? (j.data as Record<string, unknown>[]) : [];
    return rows.map((r) => ({
      id: Number(r.id),
      hash: typeof r.hash === "string" ? r.hash.toLowerCase() : undefined,
      name: typeof r.name === "string" ? r.name : "",
      state: typeof r.download_state === "string" ? r.download_state : undefined,
      active: r.active === true,
      createdAt: typeof r.created_at === "string" ? Date.parse(r.created_at) || 0 : 0,
    }));
  }

  /** Delete an item from TorBox's queue (one that never started). */
  async removeQueued(queuedId: number): Promise<void> {
    await fetch(`${BASE}/queued/controlqueued`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({ queued_id: queuedId, operation: "delete", type: "torrent" }),
    }).catch(() => {});
  }

  /** Status + file list for one torrent (bypasses TorBox's ~10-min status cache). */
  async get(torrentId: number): Promise<TorboxTorrent | null> {
    const res = await fetch(`${BASE}/torrents/mylist?id=${torrentId}&bypass_cache=true`, {
      headers: this.headers(),
    });
    const j = (await res.json().catch(() => null)) as { success?: boolean; data?: unknown } | null;
    if (!j?.success || !j.data) return null;
    const raw = Array.isArray(j.data) ? j.data[0] : j.data;
    if (!raw || typeof raw !== "object") return null;
    const d = raw as Record<string, unknown>;
    const files = Array.isArray(d.files)
      ? (d.files as Record<string, unknown>[]).map((f) => ({
          id: Number(f.id),
          name: String(f.name ?? ""),
          size: Number(f.size ?? 0),
          short_name: typeof f.short_name === "string" ? f.short_name : undefined,
        }))
      : [];
    return {
      id: Number(d.id),
      hash: typeof d.hash === "string" ? d.hash : undefined,
      name: typeof d.name === "string" ? d.name : undefined,
      download_state: typeof d.download_state === "string" ? d.download_state : undefined,
      download_finished: d.download_finished === true,
      download_present: d.download_present === true,
      progress: typeof d.progress === "number" ? d.progress : 0,
      files,
    };
  }

  /** Direct HTTP download URL for one file (valid ~3h to start). */
  async requestDownloadLink(torrentId: number, fileId: number): Promise<string | null> {
    const url =
      `${BASE}/torrents/requestdl?token=${encodeURIComponent(this.cfg.apiKey ?? "")}` +
      `&torrent_id=${torrentId}&file_id=${fileId}`;
    const res = await fetch(url, { headers: this.headers() });
    const j = (await res.json().catch(() => null)) as { success?: boolean; data?: unknown } | null;
    return j?.success && typeof j.data === "string" ? j.data : null;
  }

  /** Remove a torrent from the TorBox account (free the slot once we have the files). */
  async remove(torrentId: number): Promise<void> {
    await fetch(`${BASE}/torrents/controltorrent`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({ torrent_id: torrentId, operation: "delete" }),
    }).catch(() => {});
  }
}
