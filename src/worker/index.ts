import "dotenv/config";
import { notifyLibraries } from "../lib/media-servers";
import { statfs } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { Worker, type Job } from "bullmq";
import { createRedis, getRedisPub } from "../lib/redis";
import { Semaphore } from "../lib/concurrency";
import {
  DOWNLOAD_QUEUE,
  GRAB_QUEUE,
  enqueueDownload,
  enqueueJob,
  enqueueSubtitleFetch,
  schedulePeriodicJobs,
} from "../lib/queue";
import { scanWatches } from "../lib/service/watches";
import { scanFollowedShows, autoFollowFromJellyfin, advanceSeasons, backfillIncompleteSeasons } from "../lib/service/follows";
import { refreshRecommendations } from "../lib/service/recommendations";
import { scanWantedMovies } from "../lib/service/wanted";
import { ensureBootstrapAdmin } from "../lib/service/users";
import { runRetention } from "../lib/service/retention";
import { startTelegramBot } from "../lib/telegram/bot";
import { notifyActivity } from "../lib/telegram/client";
import { prisma } from "../lib/db";
import { getConfig, type ResolvedConfig } from "../lib/config";
import { QbClient, parseInfoHash, isHeldByQbittorrent, type QbTorrentInfo } from "../lib/torrent/qbittorrent";
import { resolveExtraTrackers } from "../lib/torrent/trackers";
import { TorboxClient, type TorboxAddResult, type TorboxTorrent } from "../lib/torbox/client";
import {
  reSource,
  grabSeason,
  recoverStuckDownloads,
  runEpisodeGrab,
  retryFailed,
  recordDownloadFailure,
} from "../lib/service/downloads";
import {
  makeS3,
  uploadContent,
  uploadStream,
  classifyUploadName,
  selectOneFilePerEpisode,
  planTvUploads,
  deleteObject,
  type TvTarget,
} from "../lib/storage/s3";
import { releaseTitleMatches } from "../lib/scoring/scorer";
import {
  fetchSubtitlesForDownload,
  subtitleCooldownMs,
  sweepSubtitles,
} from "../lib/subtitles/service";
import { fulfilTmdbRequest, syncSeerrUsers } from "../lib/seerr/service";
import { organize } from "../lib/llm/organizer";
import { planAudiobookFiles, bookPrefix } from "../lib/audiobooks/release";
import { notifySiloChanged } from "../lib/silo/scan";
import { enrich } from "../lib/metadata/tmdb";
import { publishProgress } from "../lib/events";
import { logActivity } from "../lib/activity";
import type { DownloadJobData, DownloadStatus, MediaKind, OrganizeResult } from "../lib/types";

/** " S02E05" / " Season 2" / "" from a download row's season/episode. */
function epTag(season: number | null, episode: number | null): string {
  if (season == null) return "";
  const s = `S${String(season).padStart(2, "0")}`;
  return episode != null ? ` ${s}E${String(episode).padStart(2, "0")}` : ` Season ${season}`;
}

const CATEGORY = "moviehub";
const POLL_MS = 2000;
const REGISTER_TIMEOUT_MS = 90_000;
const TORBOX_WAIT_MS = 20 * 60 * 1000; // max wait for TorBox to fetch an uncached torrent
const TORBOX_POLL_MS = 5000;
const TORBOX_FILE_ATTEMPTS = 4; // per file, each with a fresh download link
const STALL_MS = 10 * 60 * 1000; // grace for a connected-but-slow torrent
const DEAD_MS = 2 * 60 * 1000; // grace when qBittorrent reports no seeders at all
const MISSING_MS = 60 * 1000; // grace before treating a vanished torrent as a stall
// A download must pull data at least this fast (bytes/s) to count as "moving
// considerably". If it crawls below it — and isn't gaining real progress — for
// STALL_MS, proactively switch to a working source. Tune with MIN_DL_SPEED.
const MIN_DL_SPEED = Math.max(0, Math.floor(Number(process.env.MIN_DL_SPEED)) || 40 * 1024);
const PROGRESS_STEP = 3; // % gained within the window that still counts as movement
const RESOURCE_MAX_PROGRESS = 45; // don't swap a slow (but not dead) download past this %
const MAX_RESOURCE_ATTEMPTS = 5; // source swaps before giving up (retry-failed keeps going after)

const envInt = (name: string): number => Math.floor(Number(process.env[name]));
// Downloads and uploads are limited separately. A download mostly waits on a
// torrent swarm or on TorBox, which costs almost nothing, so many run at once
// and one slow torrent can't hold up the rest. Uploads to S3 compete for the
// same bandwidth, so only a few run at a time and the rest wait their turn.
// MAX_DOWNLOADS replaces DOWNLOAD_CONCURRENCY, which bounded both at once (the
// old value is honoured only if it's higher). qBittorrent's own queue is turned
// off at startup, so it downloads everything the worker adds.
const MAX_DOWNLOADS = Math.max(1, envInt("MAX_DOWNLOADS") || Math.max(16, envInt("DOWNLOAD_CONCURRENCY") || 0));
const MAX_UPLOADS = Math.max(1, envInt("MAX_UPLOADS") || 2);
// TorBox only runs this many downloads at once on the current plan (Essential
// = 3). Past that it parks new adds in its own queue rather than refusing them.
const TORBOX_SLOTS = Math.max(1, envInt("TORBOX_SLOTS") || 3);
// qBittorrent downloads to the server's own disk, and a full disk once took the
// whole box down. New torrents wait while free space, minus what running
// torrents still need, would drop below this.
const DISK_RESERVE_BYTES = Math.max(1, envInt("DISK_RESERVE_GB") || 15) * 1024 ** 3;
const DISK_POLL_MS = 30_000;
const DISK_WAIT_MAX_MS = 6 * 60 * 60 * 1000;
// Search/grab work runs on its own pool so it never waits behind long transfers.
const GRAB_CONCURRENCY = Math.max(1, envInt("GRAB_CONCURRENCY") || 4);

const uploadSlots = new Semaphore(MAX_UPLOADS);
const torboxSlots = new Semaphore(TORBOX_SLOTS);
// One qBittorrent add at a time, so each disk check sees the torrents added before it.
const diskGate = new Semaphore(1);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// A subtitle fetch deferred by a spent provider quota retries after the reset,
// at most this many times (≈ this many days on a daily quota).
const SUBTITLE_MAX_RETRIES = 3;

const UP_STATES = new Set([
  "uploading",
  "stalledUP",
  "pausedUP",
  "queuedUP",
  "forcedUP",
  "checkingUP",
]);

function isComplete(info: QbTorrentInfo): boolean {
  return info.progress >= 0.999 || UP_STATES.has(info.state);
}
function isErrored(info: QbTorrentInfo): boolean {
  return info.state === "error" || info.state === "missingFiles";
}
function clampEta(eta: number): number | null {
  return eta == null || eta < 0 || eta >= 8_640_000 ? null : eta;
}

function throttle<T extends (...a: never[]) => void>(fn: T, ms: number): T {
  let last = 0;
  return ((...args: never[]) => {
    const now = Date.now();
    if (now - last >= ms) {
      last = now;
      fn(...args);
    }
  }) as T;
}

async function setStatus(id: string, status: DownloadStatus, progress?: number) {
  await prisma.download
    .update({ where: { id }, data: { status, ...(progress != null ? { progress } : {}) } })
    .catch(() => {});
  await publishProgress({ type: "status", downloadId: id, status, progress });
}

const normName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** True when a qBittorrent torrent name plausibly IS this release (not a sibling). */
function torrentMatchesRelease(torrentName: string, releaseName: string): boolean {
  const a = normName(torrentName);
  const b = normName(releaseName);
  if (a.length < 12 || b.length < 12) return true; // too short to judge — don't block
  return a === b || a.includes(b) || b.includes(a);
}

/**
 * Wait for an added torrent to appear. Beyond hash/tag, this handles the case
 * where qBittorrent DEDUPED the add — keeping a pre-existing torrent under an old
 * tag, so ours never applied (common for .torrent sources, where we have no
 * info-hash to search by) — or simply hasn't tagged it yet: it matches the
 * release name or a newly-appeared torrent, then applies our download id as a tag
 * so later lookups (and stall re-sourcing) can find it.
 */
async function waitForTorrent(
  qb: QbClient,
  id: string,
  hash: string | undefined,
  releaseName: string,
  beforeHashes: Set<string>,
  timeoutMs: number,
): Promise<QbTorrentInfo | undefined> {
  const deadline = Date.now() + timeoutMs;
  const canName = normName(releaseName).length >= 12;
  const named = (t: QbTorrentInfo) => torrentMatchesRelease(t.name, releaseName);
  while (Date.now() < deadline) {
    // 1. Exact info-hash — ground truth, survives qBittorrent's dedup.
    let info = hash ? await qb.getByHash(hash) : undefined;
    if (!info) {
      const all = await qb.list(CATEGORY).catch(() => [] as QbTorrentInfo[]);
      const fresh = all.filter((t) => !beforeHashes.has(t.hash.toLowerCase()));
      const tagged = await qb.getByTag(id);
      info =
        // 2. A newly-appeared torrent whose name matches this release — unique
        //    even when several similar adds run concurrently.
        (canName ? fresh.find(named) : undefined) ??
        // 3. Our unique tag, but only if its name fits (a mis-tagged sibling
        //    from an earlier racy lookup must not win).
        (tagged && (!canName || named(tagged)) ? tagged : undefined) ??
        // 4. A lone new torrent, or any category torrent matching by name.
        (fresh.length === 1 ? fresh[0] : undefined) ??
        (canName ? all.find(named) : undefined);
      if (info) await qb.addTags([info.hash], id).catch(() => {});
    }
    if (info) return info;
    await sleep(2000);
  }
  return undefined;
}

/** Snapshot the current torrent hashes in our category (to detect a new add). */
async function categoryHashes(qb: QbClient): Promise<Set<string>> {
  const all = await qb.list(CATEGORY).catch(() => [] as QbTorrentInfo[]);
  return new Set(all.map((t) => t.hash.toLowerCase()));
}

/** A torrent went dead enough to switch source — recoverable, not a hard fail. */
class StalledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StalledError";
  }
}

async function pollUntilComplete(
  qb: QbClient,
  id: string,
  hash: string,
): Promise<QbTorrentInfo> {
  let lastProgress = 0;
  let stalledSince = Date.now();
  let missingSince = 0;

  for (;;) {
    await sleep(POLL_MS);
    const info = (await qb.getByHash(hash)) ?? (await qb.getByTag(id));
    if (!info) {
      // The torrent vanished from qBittorrent (a swap race, a manual delete, or a
      // lost session). Brief gaps are fine; if it stays gone, re-source instead of
      // spinning here forever on stale progress (the app-vs-qBit desync).
      if (!missingSince) missingSince = Date.now();
      else if (Date.now() - missingSince > MISSING_MS) {
        throw new StalledError("torrent vanished from qBittorrent");
      }
      continue;
    }
    missingSince = 0;
    if (isErrored(info)) throw new StalledError(`qBittorrent reported "${info.state}"`);

    const pct = Math.min(100, info.progress * 100);
    await prisma.download
      .update({
        where: { id },
        data: {
          progress: pct,
          dlSpeed: info.dlspeed,
          upSpeed: info.upspeed,
          etaSeconds: clampEta(info.eta),
          seeders: info.num_seeds,
          downloadedBytes: BigInt(Math.max(0, Math.round(info.completed))),
          sizeBytes: BigInt(Math.max(0, Math.round(info.size))),
        },
      })
      .catch(() => {});
    await publishProgress({
      type: "progress",
      downloadId: id,
      status: "DOWNLOADING",
      progress: pct,
      dlSpeed: info.dlspeed,
      upSpeed: info.upspeed,
      etaSeconds: clampEta(info.eta),
      seeders: info.num_seeds,
    });

    if (isComplete(info)) return info;

    // "Moving considerably" = pulling data at a healthy rate OR gaining real progress
    // this window; also reset while qBit is holding the torrent (queue/hash-check).
    // Otherwise, once the grace window elapses, proactively switch to a working
    // source. A no-seeders/metaDL torrent is dead → switch fast (DEAD_MS) at any
    // progress; a merely-slow one waits STALL_MS and is only swapped while still
    // early (don't throw away a mostly-done download). Errored states re-source above.
    const movingWell =
      info.dlspeed >= MIN_DL_SPEED || pct >= lastProgress + PROGRESS_STEP || isHeldByQbittorrent(info);
    if (movingWell) {
      lastProgress = pct;
      stalledSince = Date.now();
    } else {
      const swarmSeeds = info.num_complete ?? info.num_seeds ?? 0;
      const dead = info.state === "metaDL" || swarmSeeds <= 0;
      const grace = dead ? DEAD_MS : STALL_MS;
      if (Date.now() - stalledSince > grace) {
        if (dead || pct < RESOURCE_MAX_PROGRESS) {
          throw new StalledError(
            info.state === "metaDL"
              ? "couldn't fetch torrent metadata (dead magnet)"
              : swarmSeeds <= 0
                ? `no seeders — qBittorrent state "${info.state}"`
                : `too slow — under ${Math.round(MIN_DL_SPEED / 1024)} KB/s for 10 min`,
          );
        }
        // Slow but already well underway — let it finish; just reset the window.
        lastProgress = pct;
        stalledSince = Date.now();
      }
    }
  }
}

type StallOutcome = QbTorrentInfo | "gave-up" | "superseded";

function readResourceMeta(metadata: unknown): { triedInfoHashes: string[]; resourceAttempts: number } {
  const m =
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)
      : {};
  const tried = Array.isArray(m.triedInfoHashes)
    ? m.triedInfoHashes.filter((x): x is string => typeof x === "string")
    : [];
  const attempts = typeof m.resourceAttempts === "number" ? m.resourceAttempts : 0;
  return { triedInfoHashes: tried, resourceAttempts: attempts };
}

/** Poll to completion; on a stall, switch to another source and keep polling. */
async function downloadWithReSource(
  qb: QbClient,
  id: string,
  start: QbTorrentInfo,
  cfg: Awaited<ReturnType<typeof getConfig>>,
): Promise<QbTorrentInfo> {
  let current = start;
  for (;;) {
    try {
      return await pollUntilComplete(qb, id, current.hash);
    } catch (e) {
      if (!(e instanceof StalledError)) throw e;
      const next = await handleStall(qb, id, current, cfg);
      if (next === "gave-up") {
        // Exhausted source swaps — say so plainly (usually means no seeders).
        throw new Error(
          `No working source — every release stalled (likely no seeders). Last: ${e.message}`,
        );
      }
      if (next === "superseded") {
        // Another worker (restart-recovery) already swapped — reload and continue.
        const dl = await prisma.download.findUnique({ where: { id }, select: { qbitHash: true } });
        const info =
          (dl?.qbitHash ? await qb.getByHash(dl.qbitHash) : undefined) ?? (await qb.getByTag(id));
        if (info) current = info;
        continue;
      }
      current = next;
    }
  }
}

/**
 * Handle a stalled torrent: find a fresh source, atomically claim the swap via a
 * compare-and-swap on qbitHash (so an overlapping worker can't double-add), then
 * replace the torrent. Tried hashes + attempt count persist in `metadata`.
 */
async function handleStall(
  qb: QbClient,
  id: string,
  current: QbTorrentInfo,
  cfg: Awaited<ReturnType<typeof getConfig>>,
): Promise<StallOutcome> {
  const dl = await prisma.download.findUnique({ where: { id } });
  if (!dl) return "gave-up";
  const meta = readResourceMeta(dl.metadata);
  if (meta.resourceAttempts >= MAX_RESOURCE_ATTEMPTS) return "gave-up";

  const currentHash = (dl.infoHash ?? current.hash).toLowerCase();
  const chosen = await reSource(
    {
      kind: dl.kind as MediaKind,
      query: dl.query,
      title: dl.title,
      author: dl.author,
      year: dl.year,
      season: dl.season,
      episode: dl.episode,
      infoHash: dl.infoHash,
    },
    [...meta.triedInfoHashes, currentHash],
  );
  if (!chosen) return "gave-up";

  const isMagnet = !!chosen.magnetUrl;
  const newSource = chosen.magnetUrl ?? chosen.downloadUrl;
  if (!newSource) return "gave-up";
  const newHash =
    (chosen.infoHash ?? (chosen.magnetUrl ? parseInfoHash(chosen.magnetUrl) : undefined))?.toLowerCase() ??
    null;

  // CAS: only the worker still holding `current.hash` wins the swap.
  const claim = await prisma.download.updateMany({
    where: { id, qbitHash: current.hash },
    data: {
      magnet: newSource,
      infoHash: newHash,
      indexer: chosen.indexer ?? null,
      seeders: chosen.seeders ?? null,
      releaseName: chosen.title,
      progress: 0,
      dlSpeed: 0,
      metadata: {
        triedInfoHashes: [...meta.triedInfoHashes, currentHash, ...(newHash ? [newHash] : [])],
        resourceAttempts: meta.resourceAttempts + 1,
      },
    },
  });
  if (claim.count === 0) return "superseded";

  const beforeHashes = await categoryHashes(qb);
  await qb.delete([current.hash], true).catch(() => {});
  await qb.addTorrent({
    magnet: isMagnet ? newSource : undefined,
    torrentUrl: isMagnet ? undefined : newSource,
    savePath: cfg.prefs.downloadDir,
    category: CATEGORY,
    tag: id,
  });
  const info = await waitForTorrent(qb, id, newHash ?? undefined, chosen.title, beforeHashes, REGISTER_TIMEOUT_MS);
  if (!info) return "gave-up";
  await prisma.download.update({ where: { id }, data: { qbitHash: info.hash } });
  await publishProgress({
    type: "status",
    downloadId: id,
    status: "DOWNLOADING",
    message: `Stalled — switched source (${meta.resourceAttempts + 1}/${MAX_RESOURCE_ATTEMPTS})`,
  });
  return info;
}

/**
 * Run an S3 upload once one of the MAX_UPLOADS upload slots is free. While it
 * waits the row shows UPLOADING at 0% ("waiting to upload" in the app), so the
 * download itself is finished and other downloads keep going meanwhile.
 */
async function withUploadSlot<T>(id: string, fn: () => Promise<T>): Promise<T> {
  let release = uploadSlots.tryAcquire();
  if (!release) {
    await prisma.download.update({ where: { id }, data: { status: "UPLOADING", progress: 0 } }).catch(() => {});
    await publishProgress({
      type: "status",
      downloadId: id,
      status: "UPLOADING",
      progress: 0,
      message: `Downloaded — waiting to upload (${uploadSlots.waiting + 1} in line)`,
    });
    release = await uploadSlots.acquire();
  }
  try {
    return await fn();
  } finally {
    release();
  }
}

// TorBox torrents this process is using right now; the janitor never touches them.
const torboxInUse = new Set<number>();
const TORBOX_OWNED_KEY = "torbox:owned"; // every TorBox torrent id Cinevault added
const TORBOX_JANITOR_MS = 30 * 60 * 1000;
const TORBOX_STALE_MS = 30 * 60 * 1000;

/** Add a release to TorBox, resolving indexer .torrent URLs that redirect to a magnet. */
async function addToTorbox(tb: TorboxClient, source: string, title: string): Promise<TorboxAddResult | null> {
  if (source.startsWith("magnet:")) return tb.addMagnet(source);
  // Indexer .torrent URLs commonly 302-redirect to EITHER a .torrent file OR a
  // magnet link. Resolve the redirect manually: hand a magnet to addMagnet,
  // otherwise fetch the .torrent bytes. (Following the redirect blindly lands on
  // a magnet: URL, which fetch() rejects — that was the "network" failure.)
  const first = await fetch(source, { redirect: "manual" }).catch(() => null);
  if (!first) {
    console.log(`[torbox] .torrent fetch failed for ${title}: network`);
    return null;
  }
  const loc = first.headers.get("location");
  if (loc && loc.startsWith("magnet:")) return tb.addMagnet(loc);
  const tor = loc ? await fetch(loc).catch(() => null) : first;
  if (!tor || !tor.ok) {
    console.log(`[torbox] .torrent fetch failed for ${title}: ${tor?.status ?? "network"}`);
    return null;
  }
  return tb.addTorrentFile(await tor.arrayBuffer());
}

/**
 * Fetch a release via TorBox (debrid) and stream its files DIRECTLY into S3 —
 * the bytes never touch the local disk, so a large or stuck download can't fill
 * the host (that took the whole box down once). Add the magnet, wait until TorBox
 * has the files on its cloud, then pipe each file's HTTP body into a multipart S3
 * upload at its final key. Returns the uploaded keys, or null to fall back to
 * qBittorrent (no free TorBox slot, refused, errored, or too slow).
 */
async function streamTorboxToS3(
  id: string,
  dl: { magnet: string; infoHash: string | null; title: string; season: number | null; episode: number | null },
  cfg: ResolvedConfig,
  dest: {
    s3: ReturnType<typeof makeS3>;
    bucket: string;
    keyPrefix: string;
    tv?: TvTarget;
    audiobook?: boolean;
    onProgress: (uploaded: number, total: number) => void;
  },
): Promise<{ keys: string[]; bytes: number; primaryKey: string } | null> {
  const tb = new TorboxClient(cfg.torbox);
  const hash = (dl.infoHash ?? (dl.magnet.startsWith("magnet:") ? parseInfoHash(dl.magnet) : undefined))?.toLowerCase();

  // A cached release is ready at once and needs no TorBox slot. Anything else
  // makes TorBox fetch it from the swarm, which takes one of the plan's few
  // slots. With none free, use qBittorrent now instead of letting TorBox park it.
  let slot = torboxSlots.tryAcquire();
  if (!slot && !(hash && (await tb.isCached(hash).catch(() => false)))) {
    console.log(`[torbox] all ${TORBOX_SLOTS} TorBox slots busy and ${dl.title} isn't cached — using qBittorrent`);
    return null;
  }

  let torrentId: number | null = null;
  try {
    let added = await addToTorbox(tb, dl.magnet, dl.title);
    if (!added) return null;
    if (!added.ok && added.error === "DUPLICATE_ITEM" && hash) {
      // Still on the account from before a restart: carry on with that one.
      const existing = (await tb.listTorrents().catch(() => [])).find((t) => t.hash === hash);
      if (existing) added = { ok: true, torrentId: existing.id, hash };
    }
    if (!added.ok) {
      // A parked add would start later on its own and take a slot nobody uses.
      const parkedHash = added.hash?.toLowerCase() ?? hash;
      if (added.queuedId != null) await tb.removeQueued(added.queuedId);
      else if (parkedHash) {
        for (const q of await tb.listQueued().catch(() => [])) if (q.hash === parkedHash) await tb.removeQueued(q.id);
      }
      console.log(
        `[torbox] add refused for ${dl.title} (${added.error}${added.detail ? `: ${added.detail}` : ""}) — using qBittorrent`,
      );
      return null;
    }
    torrentId = added.torrentId;
    torboxInUse.add(torrentId);
    void getRedisPub().sadd(TORBOX_OWNED_KEY, String(torrentId)).catch(() => {});
    console.log(`[torbox] queued ${dl.title} (torrent ${torrentId})`);
    void logActivity(`TorBox: fetching ${dl.title}${epTag(dl.season, dl.episode)}…`, {
      kind: "download",
      title: dl.title,
    });

    // Phase 1 — wait until TorBox has the files (its cloud does the torrenting).
    let info: TorboxTorrent | null = null;
    const deadline = Date.now() + TORBOX_WAIT_MS;
    while (Date.now() < deadline) {
      info = await tb.get(torrentId);
      if (info && (info.download_finished || info.download_present) && info.files.length) break;
      if (info?.download_state && /error|fail|dead|stall/i.test(info.download_state)) {
        info = null;
        break;
      }
      const pct = Math.min(99, Math.round((info?.progress ?? 0) * 100));
      // Also a heartbeat: retry-failed treats a 0% row untouched for 20 min as dead.
      await prisma.download.update({ where: { id }, data: { progress: pct } }).catch(() => {});
      await publishProgress({ type: "progress", downloadId: id, status: "DOWNLOADING", progress: pct });
      await sleep(TORBOX_POLL_MS);
    }
    if (!info || !(info.download_finished || info.download_present) || !info.files.length) {
      return null; // fall back to qBittorrent
    }
    // Done on TorBox's side, so it no longer counts against the plan's limit.
    slot?.();
    slot = null;

    // Keep only real media (drop promo/junk; coerce a bogus video extension); a
    // large file behind a ".exe" is the video, a tiny ".jpg/.txt" is a torrent ad.
    const candidates = info.files
      .map((f) => {
        const n = classifyUploadName(
          (f.short_name || path.basename(f.name) || `file-${f.id}`).replace(/[/\\]/g, "_"),
          f.size || 0,
        );
        return n ? { item: f, name: n, size: f.size || 0, path: f.name || f.short_name || "" } : null;
      })
      .filter(
        (x): x is { item: TorboxTorrent["files"][number]; name: string; size: number; path: string } =>
          x !== null,
      );
    // One best file per episode (skip extras) so a multi-version pack can't create
    // duplicate episodes in Jellyfin.
    let accepted = selectOneFilePerEpisode(candidates).map(({ item, name }) => ({ f: item, name }));
    if (dest.tv) {
      const plan = planTvUploads(
        accepted.map(({ f, name }) => ({ item: f, name, size: f.size || 0, path: f.name || f.short_name || "" })),
        dest.tv,
      );
      for (const d of plan.dropped) console.log(`[torbox] skipped ${d.name}: ${d.reason}`);
      accepted = plan.keep.map(({ item, name }) => ({ f: item, name }));
    }
    if (dest.audiobook) {
      accepted = planAudiobookFiles(
        info.files.map((f) => ({ item: f, path: f.name || f.short_name || "", size: f.size || 0 })),
      ).map(({ item, name }) => ({ f: item, name }));
    }
    if (accepted.length === 0) return null; // nothing but junk — fall back to qBittorrent
    const tid = torrentId;

    // Phase 2 — stream each file's HTTP body straight into S3 (no local disk).
    return await withUploadSlot(id, async () => {
      await setStatus(id, "UPLOADING", 0);
      void logActivity(`Uploading ${dl.title}${epTag(dl.season, dl.episode)} to S3…`, {
        kind: "upload",
        title: dl.title,
      });
      const prefix = dest.keyPrefix.replace(/^\/+|\/+$/g, "");
      const total = accepted.reduce((a, x) => a + (x.f.size || 0), 0);
      let doneBytes = 0;
      const keys: string[] = [];
      let primaryKey = "";
      let primarySize = -1;
      for (const { f, name } of accepted) {
        const key = `${prefix}/${name}`;
        // TorBox refuses a link now and then (400) when a pack is fetched file after
        // file. A fresh link a little later works, so retry before giving up — a
        // skipped file is an episode missing from the season.
        let res: Response | null = null;
        for (let attempt = 1; attempt <= TORBOX_FILE_ATTEMPTS; attempt++) {
          const link = await tb.requestDownloadLink(tid, f.id);
          res = link ? await fetch(link).catch(() => null) : null;
          if (res?.ok && res.body) break;
          await res?.body?.cancel().catch(() => {});
          if (attempt < TORBOX_FILE_ATTEMPTS) await sleep(attempt * 10_000);
        }
        if (!res?.ok || !res.body) {
          console.error(`[torbox] file fetch failed for ${name}: ${res?.status ?? "no link"} (gave up after ${TORBOX_FILE_ATTEMPTS} tries)`);
          continue;
        }
        const body = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
        let fileLoaded = 0;
        try {
          await uploadStream({
            s3: dest.s3,
            bucket: dest.bucket,
            key,
            body,
            onProgress: (loaded) => {
              doneBytes += loaded - fileLoaded;
              fileLoaded = loaded;
              dest.onProgress(doneBytes, total);
            },
          });
          keys.push(key);
          if ((f.size || 0) > primarySize) {
            primarySize = f.size || 0;
            primaryKey = key;
          }
        } catch (e) {
          console.error(`[torbox] stream→S3 failed for ${name}:`, (e as Error).message);
        }
      }
      // Half a book is worse than none: it would sit in Silo with chapters missing.
      if (dest.audiobook && keys.length < accepted.length) {
        for (const k of keys) await deleteObject(dest.s3, dest.bucket, k).catch(() => {});
        return null; // fall back to qBittorrent
      }
      return keys.length ? { keys, bytes: total, primaryKey } : null;
    });
  } finally {
    slot?.();
    if (torrentId != null) {
      torboxInUse.delete(torrentId);
      await tb.remove(torrentId); // files are in S3 (or we gave up) — free it on TorBox
      void getRedisPub().srem(TORBOX_OWNED_KEY, String(torrentId)).catch(() => {});
    }
  }
}

/**
 * Remove TorBox torrents Cinevault added but no longer uses: ones left behind by
 * a restart mid-fetch, or parked adds that started later on their own. Left
 * there they take the plan's few active slots, so every new add gets parked too
 * and falls back to the slower qBittorrent. Only touches items Cinevault added
 * (tracked ids, or a hash/release name from its own downloads), never anything
 * in use, and nothing younger than 30 minutes.
 */
async function cleanTorbox(): Promise<void> {
  const cfg = await getConfig();
  if (!cfg.torbox.apiKey) return;
  const tb = new TorboxClient(cfg.torbox);
  const [torrents, queued] = await Promise.all([tb.listTorrents(), tb.listQueued()]);
  const owned = new Set(await getRedisPub().smembers(TORBOX_OWNED_KEY).catch(() => [] as string[]));
  // Before ids were tracked, the only clue is the release: its hash, or a show
  // or film Cinevault has downloads for (a re-source changes the stored release
  // name, so the exact name alone misses most leftovers).
  const rows = await prisma.download.findMany({ select: { infoHash: true, releaseName: true, title: true } });
  const hashes = new Set(rows.map((r) => r.infoHash?.toLowerCase()).filter(Boolean));
  const names = new Set(rows.map((r) => normName(r.releaseName)).filter((n) => n.length >= 12));
  const titles = [...new Set(rows.map((r) => r.title))];
  const ours = (t: { id: number; hash?: string; name: string }, tracked: boolean) =>
    tracked ||
    (t.hash != null && hashes.has(t.hash)) ||
    names.has(normName(t.name)) ||
    titles.some((title) => releaseTitleMatches(t.name, title));
  const old = (t: { createdAt: number }) => t.createdAt > 0 && Date.now() - t.createdAt > TORBOX_STALE_MS;

  let removed = 0;
  for (const t of torrents) {
    if (torboxInUse.has(t.id) || !old(t) || !ours(t, owned.has(String(t.id)))) continue;
    await tb.remove(t.id);
    await getRedisPub().srem(TORBOX_OWNED_KEY, String(t.id)).catch(() => {});
    removed++;
  }
  for (const q of queued) {
    if (!old(q) || !ours(q, false)) continue;
    await tb.removeQueued(q.id);
    removed++;
  }
  if (removed) console.log(`[torbox] cleaned up ${removed} leftover TorBox item(s)`);
}

/**
 * Wait until the server's disk has room for one more qBittorrent download. Room
 * = free space, minus what running torrents still have to write, minus this
 * download, staying above DISK_RESERVE_BYTES. Returns a release to call once the
 * torrent is added, so the next check counts it. Gives up after DISK_WAIT_MAX_MS.
 */
async function admitToDisk(id: string, qb: QbClient, dir: string, needBytes: number, title: string): Promise<() => void> {
  const started = Date.now();
  let told = false;
  for (;;) {
    const release = await diskGate.acquire();
    let room: { free: number; pending: number } | null = null;
    try {
      const st = await statfs(dir);
      const free = Number(st.bavail) * Number(st.bsize);
      const torrents = await qb.list(CATEGORY);
      const pending = torrents
        .filter((t) => !isComplete(t))
        .reduce((a, t) => a + Math.max(0, (t.size || 0) - (t.completed || 0)), 0);
      room = { free, pending };
    } catch (e) {
      console.error("[disk] couldn't check free space:", (e as Error).message);
    }
    // Can't tell (statfs/qBit hiccup)? Don't block downloads on it.
    if (!room || room.free - room.pending - needBytes >= DISK_RESERVE_BYTES) return release;
    release();

    const gb = (n: number) => (n / 1024 ** 3).toFixed(1);
    if (Date.now() - started > DISK_WAIT_MAX_MS) {
      throw new Error(
        `Not enough disk space for ${title} (${gb(needBytes)} GB) — ${gb(room.free)} GB free, ${gb(room.pending)} GB still downloading`,
      );
    }
    if (!told) {
      told = true;
      console.log(`[disk] ${title} waiting for space: ${gb(room.free)} GB free, ${gb(room.pending)} GB pending, needs ${gb(needBytes)} GB`);
    }
    // Keep the row fresh, or retry-failed takes a 0% row untouched for 20 min as
    // a dead source and swaps it out from under this wait.
    await prisma.download.update({ where: { id }, data: { status: "DOWNLOADING", progress: 0 } }).catch(() => {});
    await publishProgress({
      type: "status",
      downloadId: id,
      status: "DOWNLOADING",
      progress: 0,
      message: `Waiting for disk space on the server (${gb(room.free)} GB free)`,
    });
    await sleep(DISK_POLL_MS);
  }
}

async function processDownload(id: string): Promise<void> {
  const dl = await prisma.download.findUnique({ where: { id } });
  if (!dl) return;
  if (!dl.magnet) throw new Error("Download has no torrent source");

  const cfg = await getConfig();
  if (!cfg.s3.endpoint || !cfg.s3.bucket) {
    throw new Error("S3 storage is not fully configured (see Settings)");
  }

  await setStatus(id, "DOWNLOADING", dl.progress);
  void logActivity(`Downloading ${dl.title}${epTag(dl.season, dl.episode)}…`, {
    kind: "download",
    title: dl.title,
  });

  // qBittorrent client — the fallback provider, and used for sibling cleanup.
  const qb = cfg.qbit.url ? new QbClient(cfg.qbit) : null;

  // Resolve the target S3 layout up front (metadata-only) so the TorBox path can
  // stream files straight to their final keys with no local-disk hop.
  const isBook = dl.kind === "AUDIOBOOK";
  const organized: Omit<OrganizeResult, "kind"> & { kind: MediaKind } = isBook
    ? {
        // The catalogue already said exactly what this is and where it goes.
        kind: "AUDIOBOOK",
        cleanTitle: dl.title,
        year: dl.year,
        s3Prefix: dl.s3Prefix ?? bookPrefix({ title: dl.title, author: dl.author ?? "", asin: dl.asin }),
      }
    : await organize({
        releaseName: dl.releaseName,
        kind: dl.kind as Exclude<MediaKind, "AUDIOBOOK">,
        title: dl.title,
        year: dl.year,
        season: dl.season,
        episode: dl.episode,
      });
  const keyPrefix = [cfg.s3.basePrefix, organized.s3Prefix].filter(Boolean).join("/");
  const tvSeason = organized.season ?? dl.season;
  const tvTarget: TvTarget | undefined =
    organized.kind === "TV" && tvSeason != null
      ? { show: organized.cleanTitle, season: tvSeason, episode: organized.episode ?? dl.episode ?? null }
      : undefined;
  const s3 = makeS3(cfg.s3);
  const emitUpload = throttle((uploadedBytes: number, total: number) => {
    const pct = total > 0 ? (uploadedBytes / total) * 100 : 0;
    void prisma.download.update({ where: { id }, data: { progress: pct } }).catch(() => {});
    void publishProgress({ type: "progress", downloadId: id, status: "UPLOADING", progress: pct });
  }, 1000);

  let uploaded: { keys: string[]; bytes: number; primaryKey: string } | null = null;
  let cleanup: () => Promise<void> = async () => {};

  // Provider: TorBox first — stream its HTTP files DIRECTLY into S3 (no local
  // disk, so a big or stuck download can never fill the host). Then qBittorrent.
  if (cfg.torbox.apiKey && /^(magnet:|https?:)/i.test(dl.magnet)) {
    uploaded = await streamTorboxToS3(
      id,
      { magnet: dl.magnet, infoHash: dl.infoHash, title: dl.title, season: dl.season, episode: dl.episode },
      cfg,
      { s3, bucket: cfg.s3.bucket, keyPrefix, tv: tvTarget, audiobook: isBook, onProgress: emitUpload },
    ).catch((e) => {
      console.error("[torbox]", (e as Error).message);
      return null;
    });
  }

  // Fallback: qBittorrent → local staging dir → uploadContent → delete local.
  if (!uploaded) {
    if (!qb) throw new Error("qBittorrent is not configured (see Settings)");
    await qb.ensureCategory(CATEGORY);

    // Find the torrent by info-hash (survives qBittorrent's dedup, which keeps the
    // original tag) or by tag; add it only if genuinely absent.
    const expectedHash =
      dl.infoHash ?? (dl.magnet.startsWith("magnet:") ? parseInfoHash(dl.magnet) : undefined);
    // The info-hash is identity (trust it). A tag lookup is only trusted when the
    // torrent it returns really is this release — prevents binding to a sibling
    // under concurrent adds and self-heals a row cross-linked to the wrong hash.
    let info = expectedHash ? await qb.getByHash(expectedHash) : undefined;
    if (!info) {
      const tagged = await qb.getByTag(id);
      if (tagged && torrentMatchesRelease(tagged.name, dl.releaseName)) info = tagged;
    }
    if (!info) {
      // Only add once the disk has room for it (see admitToDisk).
      const admitted = await admitToDisk(id, qb, cfg.prefs.downloadDir, Number(dl.sizeBytes ?? 0), dl.title);
      try {
        const isMagnet = dl.magnet.startsWith("magnet:");
        const beforeHashes = await categoryHashes(qb);
        await qb.addTorrent({
          magnet: isMagnet ? dl.magnet : undefined,
          torrentUrl: isMagnet ? undefined : dl.magnet,
          savePath: cfg.prefs.downloadDir,
          category: CATEGORY,
          tag: id,
        });
        info = await waitForTorrent(qb, id, expectedHash, dl.releaseName, beforeHashes, REGISTER_TIMEOUT_MS);
      } finally {
        admitted();
      }
    }
    if (!info) throw new Error("Torrent failed to register in qBittorrent");

    await prisma.download.update({ where: { id }, data: { qbitHash: info.hash } });

    // Download, auto-switching source if a torrent stalls for STALL_MS.
    info = await downloadWithReSource(qb, id, info, cfg);
    const contentPath = info.content_path || path.join(info.save_path, info.name);
    const hash = info.hash;
    cleanup = async () => {
      if (cfg.prefs.deleteAfterUpload) await qb.delete([hash], true).catch(() => {});
    };

    const bucket = cfg.s3.bucket; // checked above; a closure loses that narrowing
    uploaded = await withUploadSlot(id, async () => {
      await setStatus(id, "UPLOADING", 0);
      void logActivity(`Uploading ${dl.title}${epTag(dl.season, dl.episode)} to S3…`, {
        kind: "upload",
        title: dl.title,
      });
      return uploadContent({
        s3,
        bucket,
        contentPath,
        keyPrefix,
        tv: tvTarget,
        audiobook: isBook,
        onProgress: emitUpload,
      });
    });
  }

  if (!uploaded || !uploaded.keys.length) throw new Error("Download produced no files");
  // TMDB only knows films and shows; a book would come back as its film version.
  const meta = isBook
    ? null
    : await enrich(cfg.tmdb.apiKey, organized.kind, organized.cleanTitle, organized.year ?? dl.year);
  const { primaryKey, bytes, keys } = uploaded;

  await prisma.download.update({
    where: { id },
    data: {
      status: "COMPLETED",
      progress: 100,
      s3Bucket: cfg.s3.bucket,
      s3Key: primaryKey,
      s3Prefix: organized.s3Prefix,
      metadata: { s3Keys: keys }, // exact objects to delete if this download is removed
      kind: organized.kind,
      title: organized.cleanTitle,
      year: organized.year ?? dl.year,
      season: organized.season ?? dl.season,
      episode: organized.episode ?? dl.episode,
      posterUrl: meta?.posterUrl ?? dl.posterUrl,
      overview: meta?.overview ?? dl.overview,
      tmdbId: meta?.tmdbId ?? dl.tmdbId,
      sizeBytes: BigInt(Math.max(0, Math.round(bytes || Number(dl.sizeBytes)))),
      completedAt: new Date(),
    },
  });
  await publishProgress({ type: "status", downloadId: id, status: "COMPLETED", progress: 100 });
  // Index just the new files in Jellyfin (Jellyfin batches these itself).
  void notifyLibraries(cfg, keys).catch(() => {});
  // Subtitles run on the grab pool so they never hold a transfer slot. One fetch
  // covers every member riding on this same S3 object. With automatic fetching
  // switched off, subtitles only ever arrive when someone asks for them.
  if (!isBook && cfg.subtitles.enabled && cfg.subtitles.autoNew) {
    await enqueueSubtitleFetch(id).catch(() => {});
  }
  const readyLine = isBook ? "🎧 Ready to listen" : "🍿 Ready to watch";
  const seLabel =
    organized.season != null
      ? ` S${String(organized.season).padStart(2, "0")}${organized.episode != null ? `E${String(organized.episode).padStart(2, "0")}` : ""}`
      : "";
  {
    const doneText = `${readyLine}\n${organized.cleanTitle}${seLabel}`;
    const doneOpts = {
      photo: meta?.posterUrl ?? dl.posterUrl ?? undefined,
      buttons: [{ text: "▶️ Open your library", path: "/library" }],
    };
    // Notify the member AND mirror to the admin's activity feed.
    await notifyActivity(dl.userId, doneText, doneOpts);
  }
  void logActivity(`✓ ${organized.cleanTitle}${seLabel} added to your library`, {
    kind: "done",
    title: organized.cleanTitle,
  });

  // Fan this ONE file out to any waiters (other members who rode along on this
  // download instead of starting their own) — they all share the same S3 object,
  // so Jellyfin holds a single copy.
  if (dl.tmdbId || dl.asin) {
    const waiters = await prisma.download.findMany({
      where: {
        id: { not: id },
        ...(dl.tmdbId ? { tmdbId: dl.tmdbId } : { asin: dl.asin }),
        kind: organized.kind,
        season: organized.season ?? dl.season,
        episode: organized.episode ?? dl.episode,
        status: { notIn: ["COMPLETED", "FAILED", "CANCELLED"] },
        s3Key: null,
      },
      select: { id: true, userId: true },
    });
    if (waiters.length) {
      await prisma.download.updateMany({
        where: { id: { in: waiters.map((w) => w.id) } },
        data: {
          status: "COMPLETED",
          progress: 100,
          s3Bucket: cfg.s3.bucket,
          s3Key: primaryKey,
          s3Prefix: organized.s3Prefix,
          metadata: { s3Keys: keys },
          kind: organized.kind,
          title: organized.cleanTitle,
          year: organized.year ?? dl.year,
          season: organized.season ?? dl.season,
          episode: organized.episode ?? dl.episode,
          posterUrl: meta?.posterUrl ?? dl.posterUrl,
          overview: meta?.overview ?? dl.overview,
          tmdbId: meta?.tmdbId ?? dl.tmdbId,
          sizeBytes: BigInt(Math.max(0, Math.round(bytes || Number(dl.sizeBytes)))),
          completedAt: new Date(),
        },
      });
      for (const w of waiters) {
        await publishProgress({ type: "status", downloadId: w.id, status: "COMPLETED", progress: 100 });
        await notifyActivity(w.userId, `${readyLine}\n${organized.cleanTitle}${seLabel}`, {
          photo: meta?.posterUrl ?? dl.posterUrl ?? undefined,
          buttons: [{ text: "▶️ Open your library", path: "/library" }],
        }).catch(() => {});
      }
    }
  }

  if (qb) await dedupeCompletedEpisode(qb, id);
  await cleanup();
}

/**
 * Once an episode completes, remove any leftover FAILED/CANCELLED sibling rows for
 * the same episode (and their dead torrents). Fixes the case where a duplicate had
 * failed in the UI while another copy actually finished — leaving a stale "failed"
 * row that, if retried, just re-queued a download of something already downloaded.
 */
async function dedupeCompletedEpisode(qb: QbClient, completedId: string): Promise<void> {
  try {
    const done = await prisma.download.findUnique({ where: { id: completedId } });
    if (!done || done.season == null || done.episode == null) return;
    const sibs = await prisma.download.findMany({
      where: {
        id: { not: completedId },
        season: done.season,
        episode: done.episode,
        status: { in: ["FAILED", "CANCELLED"] },
        OR: [
          ...(done.tmdbId ? [{ tmdbId: done.tmdbId }] : []),
          { title: { equals: done.title, mode: "insensitive" as const } },
        ],
      },
      select: { id: true, qbitHash: true },
    });
    if (sibs.length === 0) return;
    for (const s of sibs) {
      if (s.qbitHash) await qb.delete([s.qbitHash], true).catch(() => {});
      await publishProgress({ type: "deleted", downloadId: s.id });
    }
    await prisma.download.deleteMany({ where: { id: { in: sibs.map((s) => s.id) } } });
  } catch {
    /* best-effort */
  }
}

const MAINTENANCE: Record<string, () => Promise<unknown>> = {
  "recover-stuck": recoverStuckDownloads,
  "retry-failed": retryFailed,
  "watch-scan": scanWatches,
  "follow-scan": scanFollowedShows,
  "season-progress": advanceSeasons,
  "season-backfill": backfillIncompleteSeasons,
  "reco-refresh": refreshRecommendations,
  "auto-follow": autoFollowFromJellyfin,
  "wanted-scan": scanWantedMovies,
  retention: runRetention,
  "subtitle-sweep": sweepSubtitles,
  "subtitle-backfill": () => sweepSubtitles({ manual: true }),
  "seerr-user-sync": syncSeerrUsers,
};

// Transfer worker: the actual downloads (TorBox or qBittorrent → S3), up to
// MAX_DOWNLOADS at once, each queuing for one of MAX_UPLOADS upload slots when its
// download is done. Kept on its own pool so a burst of these long jobs can't
// starve searches/new grabs.
const worker = new Worker<DownloadJobData>(
  DOWNLOAD_QUEUE,
  async (job: Job<DownloadJobData>) => {
    const { downloadId } = job.data;
    try {
      await processDownload(downloadId);
    } catch (e) {
      const message = (e as Error).message ?? "Unknown error";
      console.error(`[worker] download ${downloadId} failed:`, message);
      await prisma.download
        .update({ where: { id: downloadId }, data: { status: "FAILED", error: message } })
        .catch(() => {});
      await publishProgress({ type: "status", downloadId, status: "FAILED", message });
      // Remember this source failed so no future grab re-picks it (survives deletion).
      await recordDownloadFailure(downloadId).catch(() => {});
      // Free any waiters that were riding on this now-failed download so the next
      // scan re-attempts for those members instead of leaving them stuck.
      try {
        const f = await prisma.download.findUnique({
          where: { id: downloadId },
          select: { tmdbId: true, asin: true, kind: true, season: true, episode: true },
        });
        if (f?.tmdbId || f?.asin) {
          await prisma.download.deleteMany({
            where: {
              ...(f.tmdbId ? { tmdbId: f.tmdbId } : { asin: f.asin }),
              kind: f.kind,
              season: f.season,
              episode: f.episode,
              status: "QUEUED",
              s3Key: null,
              magnet: null,
              qbitHash: null,
            },
          });
        }
      } catch {
        /* best-effort */
      }
      // Remove the dead torrent from qBittorrent so its state matches the app.
      try {
        const row = await prisma.download.findUnique({
          where: { id: downloadId },
          select: { qbitHash: true },
        });
        const cfg = await getConfig();
        if (row?.qbitHash && cfg.qbit.url) {
          await new QbClient(cfg.qbit).delete([row.qbitHash], true).catch(() => {});
        }
      } catch {
        /* best-effort */
      }
      // Swallow so BullMQ does not auto-retry config errors; user retries via UI.
    }
  },
  {
    connection: createRedis(),
    concurrency: MAX_DOWNLOADS,
    // A killed worker's in-flight jobs stall and are re-run on restart; allow
    // several stalls so repeated redeploys mid-download don't fail the job.
    stalledInterval: 30_000,
    maxStalledCount: 5,
  },
);

// Grab worker: season/episode searches + maintenance. Short jobs on a separate
// pool, so the agent is always ready to queue more even while downloads run.
const grabWorker = new Worker<DownloadJobData>(
  GRAB_QUEUE,
  async (job: Job<DownloadJobData>) => {
    const maintenance = MAINTENANCE[job.name];
    if (maintenance) {
      try {
        const s = await maintenance();
        console.log(`[grab] ${job.name}: ${JSON.stringify(s)}`);
        // The subtitle sweep works in bounded batches so it can never hammer a
        // provider. While a backlog remains (first run over an existing library),
        // chain the next batch instead of waiting for the next scheduled tick.
        if (job.name === "subtitle-sweep" || job.name === "subtitle-backfill") {
          const r = s as { remaining?: number; deferred?: number } | undefined;
          // Chaining only helps while we can still spend quota. If a provider's
          // daily cap stopped the pass, the 2-hourly schedule picks it up once
          // the cooldown has expired.
          if ((r?.remaining ?? 0) > 0 && !(r?.deferred ?? 0)) {
            await enqueueJob(job.name as "subtitle-sweep" | "subtitle-backfill", {
              delayMs: 60_000,
            });
          }
        }
      } catch (e) {
        console.error(`[grab] ${job.name} error:`, (e as Error).message);
      }
      return;
    }
    // A title a member ♥'d in Jellyfin (JellyBridge → Seerr → webhook).
    if (job.name === "tmdb-request" && job.data.tmdbRequest) {
      const r = job.data.tmdbRequest;
      try {
        await fulfilTmdbRequest(r);
        console.log(`[grab] tmdb-request ${r.mediaType} ${r.title} (seerr #${r.seerrRequestId ?? "-"}) handled`);
      } catch (e) {
        console.error(`[grab] tmdb-request ${r.title} failed:`, (e as Error).message);
      }
      return;
    }
    // Rescan changed folders in Silo. Errors go to BullMQ, which retries.
    if (job.name === "silo-scan" && job.data.siloKeys?.length) {
      const cfg = await getConfig();
      try {
        await notifySiloChanged(cfg.silo, job.data.siloKeys, cfg.s3.basePrefix);
      } catch (e) {
        console.error("[silo]", (e as Error).message);
        throw e;
      }
      return;
    }
    // Subtitles for one freshly-completed download.
    if (job.name === "subtitle-fetch" && job.data.downloadId) {
      try {
        const r = await fetchSubtitlesForDownload(job.data.downloadId);
        if (r.touched.length) {
          const cfg = await getConfig();
          await notifyLibraries(cfg, r.touched).catch(() => {});
        }
        // Every provider was out of quota, so nothing was actually tried. Come
        // back once it resets — with the automatic sweep switched off, nothing
        // else would, and a member's request would quietly vanish. Bounded so a
        // permanently refused key can't reschedule itself forever.
        if (r.deferred && !r.complete) {
          const retry = (job.data.subtitleRetry ?? 0) + 1;
          if (retry <= SUBTITLE_MAX_RETRIES) {
            const wait = Math.min(await subtitleCooldownMs(), 25 * 60 * 60 * 1000);
            await enqueueSubtitleFetch(job.data.downloadId, { delayMs: wait + 60_000, retry });
          }
        }
      } catch (e) {
        console.error(`[grab] subtitle-fetch ${job.data.downloadId} failed:`, (e as Error).message);
      }
      return;
    }
    // Season grab: plan the season and fan out one short episode-grab job each,
    // so this job returns fast and never holds a slot for the whole season.
    if (job.name === "season-grab" && job.data.seasonGrab) {
      const g = job.data.seasonGrab;
      void logActivity(`Grabbing Season ${g.season} of ${g.title}`, { kind: "info", title: g.title });
      try {
        const r = await grabSeason({
          tmdbId: g.tmdbId,
          title: g.title,
          season: g.season,
          year: g.year,
          indexerIds: g.indexerIds,
          notify: g.notify,
          userId: g.userId,
        });
        console.log(`[grab] season-grab ${g.title} S${g.season}: ${JSON.stringify(r)}`);
        if (r.queued > 0) {
          const what = r.mode === "pack" ? "the full season" : `${r.queued} episode${r.queued === 1 ? "" : "s"}`;
          const text = `📥 Adding ${g.title} — Season ${g.season} to your library (${what}).`;
          const opts = { buttons: [{ text: "📚 Open your library", path: "/library" }] };
          await notifyActivity(g.userId, text, opts);
        }
      } catch (e) {
        console.error(`[grab] season-grab ${g.title} S${g.season} failed:`, (e as Error).message);
      }
      return;
    }
    if (job.name === "episode-grab" && job.data.episodeGrab) {
      const ep = job.data.episodeGrab;
      try {
        await runEpisodeGrab(ep);
      } catch (e) {
        console.error(`[grab] episode-grab ${ep.title} S${ep.season}E${ep.episode} failed:`, (e as Error).message);
      }
      return;
    }
  },
  {
    connection: createRedis(),
    concurrency: GRAB_CONCURRENCY,
    stalledInterval: 30_000,
    maxStalledCount: 5,
  },
);

/**
 * On startup, re-queue any downloads the DB still thinks are in progress. A
 * deploy/restart kills the worker mid-download or mid-upload, leaving them
 * stranded; this resumes them (idempotent — the torrent is found by hash/tag).
 */
async function recoverInterrupted(): Promise<void> {
  try {
    const rows = await prisma.download.findMany({
      where: { status: { in: ["QUEUED", "SEARCHING", "DOWNLOADING", "UPLOADING"] } },
      select: { id: true, magnet: true, qbitHash: true },
    });
    // Skip source-less "waiter" rows — they ride on another member's download and
    // are filled by the completion fan-out, never by a torrent of their own.
    const stuck = rows.filter((r) => r.magnet || r.qbitHash);
    for (const d of stuck) await enqueueDownload(d.id);
    if (stuck.length) {
      console.log(`[worker] re-queued ${stuck.length} interrupted download(s) after restart`);
    }
  } catch (e) {
    console.error("[worker] recovery failed:", (e as Error).message);
  }
}

/**
 * Disable qBittorrent's own download queue so it downloads everything we add — the
 * worker (MAX_DOWNLOADS) is the single limiter. Otherwise qBit parks extra
 * torrents as "queued" (0 speed), which the stall detector would mistake for dead
 * sources and fail — the cause of a big overnight batch all failing.
 */
async function configureQbittorrent(): Promise<void> {
  try {
    const cfg = await getConfig();
    if (!cfg.qbit.url) return;
    const qb = new QbClient(cfg.qbit);
    await qb.ensureCategory(CATEGORY);
    const trackers = resolveExtraTrackers();
    await qb.setPreferences({
      queueing_enabled: false,
      add_trackers_enabled: trackers.length > 0,
      add_trackers: trackers.join("\n"),
    });
    console.log(
      `[worker] qBittorrent: queueing off; ${trackers.length} public trackers appended to new torrents`,
    );
  } catch (e) {
    console.error("[worker] qBittorrent prefs setup failed:", (e as Error).message);
  }
}

worker.on("ready", () => {
  console.log(
    `[worker] ready — downloads×${MAX_DOWNLOADS}, uploads×${MAX_UPLOADS}, TorBox slots×${TORBOX_SLOTS}, grabs×${GRAB_CONCURRENCY}`,
  );
  // Seed the bootstrap admin + adopt any legacy ownerless rows before scans run.
  void ensureBootstrapAdmin()
    .then(() => console.log("[worker] bootstrap admin ensured"))
    .catch((e) => console.error("[worker] bootstrap admin failed:", (e as Error).message));
  void configureQbittorrent();
  void recoverInterrupted();
  // Clear TorBox leftovers now and then, so they never sit on the plan's slots.
  const sweepTorbox = () =>
    void cleanTorbox().catch((e) => console.error("[torbox] cleanup failed:", (e as Error).message));
  setTimeout(sweepTorbox, 2 * 60 * 1000);
  setInterval(sweepTorbox, TORBOX_JANITOR_MS);
  void schedulePeriodicJobs()
    .then(() => console.log("[worker] periodic jobs scheduled (scan, follows, reco, retention)"))
    .catch(() => {});
  startTelegramBot();
  console.log("[worker] telegram bot poller started");
});
worker.on("error", (err) => console.error("[worker] error:", err));
grabWorker.on("error", (err) => console.error("[grab] error:", err));

async function shutdown() {
  console.log("[worker] shutting down…");
  await Promise.allSettled([worker.close(), grabWorker.close()]);
  await prisma.$disconnect();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
