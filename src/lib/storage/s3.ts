import {
  S3Client,
  ListObjectsV2Command,
  DeleteObjectCommand,
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { ResolvedConfig } from "../config";
import { releaseTitleMatches } from "../scoring/scorer";
import { isAudioKey, planAudiobookFiles } from "../audiobooks/release";

export type S3Config = ResolvedConfig["s3"];

// iDrive e2 caps each connection well below 1 MB/s, so an upload's speed grows
// with the parts in flight. Measured from the server on 2026-12-19: 4 x 16 MB
// managed ~3 MB/s, 32 x 8 MB ~14 MB/s. Each upload buffers about
// parts x part size in memory (256 MB here). Tune with S3_UPLOAD_PARALLEL.
const UPLOAD_PART_BYTES = 8 * 1024 * 1024;
const UPLOAD_PARTS_IN_FLIGHT = Math.max(1, Math.floor(Number(process.env.S3_UPLOAD_PARALLEL)) || 32);

/** Build an S3 client for Contabo / any S3-compatible endpoint. */
export function makeS3(cfg: S3Config): S3Client {
  if (!cfg.endpoint || !cfg.accessKeyId || !cfg.secretAccessKey) {
    throw new Error("S3 storage is not fully configured (endpoint + credentials)");
  }
  return new S3Client({
    region: cfg.region || "default",
    endpoint: cfg.endpoint,
    forcePathStyle: true, // Contabo (Ceph) requires path-style addressing
    disableS3ExpressSessionAuth: true,
    credentials: {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    },
  });
}

const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".m4b": "audio/mp4",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".aac": "audio/aac",
  ".wav": "audio/wav",
  ".srt": "application/x-subrip",
  ".vtt": "text/vtt",
  ".ass": "text/x-ssa",
  ".ssa": "text/x-ssa",
  ".sub": "text/plain",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".nfo": "text/plain",
};

function guessType(file: string): string {
  return MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

interface LocalFile {
  abs: string;
  rel: string;
  size: number;
}

async function collectFiles(target: string): Promise<LocalFile[]> {
  const stat = await fs.promises.stat(target);
  if (stat.isFile()) {
    return [{ abs: target, rel: path.basename(target), size: stat.size }];
  }
  const out: LocalFile[] = [];
  async function walk(dir: string, base: string): Promise<void> {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = base ? `${base}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(full, rel);
      else if (e.isFile()) {
        const s = await fs.promises.stat(full);
        out.push({ abs: full, rel, size: s.size });
      }
    }
  }
  await walk(target, "");
  return out;
}

/**
 * Upload a local file or directory tree to S3 under `keyPrefix`, using
 * multipart uploads. Reports cumulative byte progress. Skips junk files.
 */
export async function uploadContent(opts: {
  s3: S3Client;
  bucket: string;
  contentPath: string;
  keyPrefix: string;
  /** TV: drop other seasons/shows and give every episode an SxxEyy name. */
  tv?: TvTarget;
  /** Audiobook: keep the audio (not video) and lay it out as one book. */
  audiobook?: boolean;
  onProgress?: (uploadedBytes: number, totalBytes: number) => void;
}): Promise<{ keys: string[]; bytes: number; primaryKey: string }> {
  const files = await collectFiles(opts.contentPath);
  const prefix = opts.keyPrefix.replace(/^\/+|\/+$/g, "");

  // Only upload real media; drop promo/junk, coerce bogus video extensions, then
  // keep one best file per episode (skip extras) so a pack never yields duplicates.
  const candidates = files
    .map((f) => ({ item: f, name: classifyUploadName(f.rel.split("/").pop() ?? "", f.size), size: f.size, path: f.rel }))
    .filter((x): x is { item: (typeof files)[number]; name: string; size: number; path: string } => x.name !== null);
  let uploadable = selectOneFilePerEpisode(candidates).map(({ item, name }) => ({ f: item, name }));
  if (opts.tv) {
    const plan = planTvUploads(
      uploadable.map(({ f, name }) => ({ item: f, name, size: f.size, path: f.rel })),
      opts.tv,
    );
    for (const d of plan.dropped) console.log(`[upload] skipped ${d.name}: ${d.reason}`);
    uploadable = plan.keep.map(({ item, name }) => ({ f: item, name }));
  }
  if (opts.audiobook) {
    uploadable = planAudiobookFiles(files.map((f) => ({ item: f, path: f.rel, size: f.size }))).map(
      ({ item, name }) => ({ f: item, name }),
    );
  }
  const uploadTotal = uploadable.reduce((a, x) => a + x.f.size, 0);

  let doneBytes = 0;
  const keys: string[] = [];
  let primaryKey = "";
  let primarySize = -1;

  for (const { f, name } of uploadable) {
    const seg = f.rel.split("/");
    seg[seg.length - 1] = name;
    // A TV season folder holds its episodes directly, and an audiobook's plan
    // already names the folder; other kinds keep the layout.
    const key = opts.tv || opts.audiobook ? `${prefix}/${name}` : `${prefix}/${seg.join("/")}`;
    let fileLoaded = 0;
    const upload = new Upload({
      client: opts.s3,
      params: {
        Bucket: opts.bucket,
        Key: key,
        Body: fs.createReadStream(f.abs),
        ContentType: guessType(f.abs),
      },
      queueSize: UPLOAD_PARTS_IN_FLIGHT,
      partSize: UPLOAD_PART_BYTES,
    });
    upload.on("httpUploadProgress", (p) => {
      const loaded = p.loaded ?? 0;
      doneBytes += loaded - fileLoaded;
      fileLoaded = loaded;
      opts.onProgress?.(doneBytes, uploadTotal);
    });
    await upload.done();
    keys.push(key);
    if (f.size > primarySize) {
      primarySize = f.size;
      primaryKey = key;
    }
  }
  return { keys, bytes: uploadTotal, primaryKey };
}

/**
 * Stream an arbitrary readable (e.g. a remote HTTP body from TorBox) straight to
 * one S3 key via multipart upload — the bytes never touch local disk, only a
 * bounded in-flight buffer (partSize × queueSize). Reports cumulative bytes.
 */
export async function uploadStream(opts: {
  s3: S3Client;
  bucket: string;
  key: string;
  body: Readable;
  contentType?: string;
  onProgress?: (uploadedBytes: number) => void;
}): Promise<void> {
  const upload = new Upload({
    client: opts.s3,
    params: {
      Bucket: opts.bucket,
      Key: opts.key,
      Body: opts.body,
      ContentType: opts.contentType ?? guessType(opts.key),
    },
    queueSize: UPLOAD_PARTS_IN_FLIGHT,
    partSize: UPLOAD_PART_BYTES,
  });
  if (opts.onProgress) {
    upload.on("httpUploadProgress", (p) => opts.onProgress!(p.loaded ?? 0));
  }
  await upload.done();
}

export interface S3Entry {
  key: string;
  size: number;
  lastModified?: string;
  isFolder: boolean;
}

/** List one "folder" level under a prefix (delimiter-based). */
export async function listObjects(
  s3: S3Client,
  bucket: string,
  prefix = "",
): Promise<S3Entry[]> {
  const res = await s3.send(
    new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      Delimiter: "/",
    }),
  );
  const folders: S3Entry[] = (res.CommonPrefixes ?? []).map((p) => ({
    key: p.Prefix ?? "",
    size: 0,
    isFolder: true,
  }));
  const files: S3Entry[] = (res.Contents ?? [])
    .filter((o) => (o.Key ?? "") !== prefix)
    .map((o) => ({
      key: o.Key ?? "",
      size: o.Size ?? 0,
      lastModified: o.LastModified?.toISOString(),
      isFolder: false,
    }));
  return [...folders, ...files];
}

/** Presigned GET URL (for streaming/downloading from the Library UI). */
export async function presignGet(
  s3: S3Client,
  bucket: string,
  key: string,
  expiresIn = 3600,
): Promise<string> {
  return getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), {
    expiresIn,
  });
}

/** Write a small in-memory object (used for subtitle sidecars). */
export async function putObject(opts: {
  s3: S3Client;
  bucket: string;
  key: string;
  body: Buffer | string;
  contentType?: string;
}): Promise<void> {
  await opts.s3.send(
    new PutObjectCommand({
      Bucket: opts.bucket,
      Key: opts.key,
      Body: opts.body,
      ContentType: opts.contentType ?? guessType(opts.key),
    }),
  );
}

export async function deleteObject(
  s3: S3Client,
  bucket: string,
  key: string,
): Promise<void> {
  await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

/** Object size in bytes (HEAD), or null if it doesn't exist / can't be read. */
export async function headObjectSize(
  s3: S3Client,
  bucket: string,
  key: string,
): Promise<number | null> {
  try {
    const r = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return typeof r.ContentLength === "number" ? r.ContentLength : null;
  } catch {
    return null;
  }
}

/** Rename an object in place (server-side copy + delete). No-op if from === to. */
export async function renameObject(
  s3: S3Client,
  bucket: string,
  from: string,
  to: string,
): Promise<void> {
  if (from === to) return;
  await s3.send(
    new CopyObjectCommand({ Bucket: bucket, CopySource: `${bucket}/${encodeURI(from)}`, Key: to }),
  );
  await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: from }));
}

/** Video containers Jellyfin indexes as movies/episodes. */
const VIDEO_EXT = /\.(mkv|mp4|m4v|avi|mov|ts|m2ts|webm|mpg|mpeg|wmv|flv|3gp|ogv)$/i;
/** Subtitle sidecars Jellyfin picks up (kept regardless of size). */
const SUBTITLE_EXT = /\.(srt|ass|ssa|sub|idx|vtt)$/i;
/** Obvious junk bundled in torrents — never worth storing. */
const JUNK_EXT = /\.(txt|nfo|jpg|jpeg|png|gif|webp|bmp|url|html?|md|sfv|diz|srr|par2|rar|zip|7z|ini|db|torrent|parts|aria2)$/i;
/** Below this a "video" is really a promo/sample clip, not the feature. */
const MIN_VIDEO_BYTES = 20 * 1024 * 1024;

const isMedia = (name: string) => VIDEO_EXT.test(name) || SUBTITLE_EXT.test(name);

/** True when this key/filename is a video container Jellyfin treats as media. */
export const isVideoKey = (name: string) => VIDEO_EXT.test(name);
/** True when this key/filename is a subtitle sidecar. */
export const isSubtitleKey = (name: string) => SUBTITLE_EXT.test(name);

/** Coerce a bogus/executable/missing extension to ".mkv" (leaves media as-is). */
export function mediaSafeName(name: string): string {
  const trimmed = name.trim();
  if (isMedia(trimmed)) return trimmed;
  return trimmed.replace(/\s*\.[^.\s/\\]{1,5}$/i, "").trimEnd() + ".mkv";
}

/**
 * Decide how a torrent file should be stored, so Jellyfin only ever sees real
 * media. Returns the S3-safe filename, or `null` to skip the file entirely.
 *  - real media/subtitles → kept as-is;
 *  - a LARGE file with a bogus/executable/missing extension (scene releases hide
 *    the video behind ".exe" etc.) → coerced to ".mkv";
 *  - everything else (promo .txt/.jpg, tiny "sample" clips, archives) → skipped.
 */
export function classifyUploadName(name: string, sizeBytes: number): string | null {
  const base = name.trim();
  if (isMedia(base)) return base;
  if (JUNK_EXT.test(base)) return null;
  if (sizeBytes >= MIN_VIDEO_BYTES) return mediaSafeName(base);
  return null;
}

/** Season-folder subtrees that are extras, not episodes — even if named SxxEyy. */
const EXTRAS_PATH =
  /(^|[/\\])(extras?|featurettes?|specials?|samples?|bonus|interviews?|deleted[ ._-]?scenes|behind[ ._-]?the[ ._-]?scenes|bloopers?|making[ ._-]?of)([/\\]|$)/i;
/**
 * An episode tag anywhere in a filename: "S02E07", "s02.e07", "S02E07E08", or the
 * "2x07" style some packs use. Every check that asks "which episode is this
 * file?" goes through here, so a pack named one way can't look missing to the
 * code that reads names the other way (Futurama season 2, 2026-11-13).
 */
const EPISODE_TAG_RE = /s(\d{1,2})[\s._-]*e(\d{1,3})(?:[\s._-]*e(\d{1,3}))?|\b(\d{1,2})x(\d{2,3})\b/i;

export interface EpisodeTag {
  season: number;
  episode: number;
  /** Second episode of a double ("S01E01E02"). */
  episode2?: number;
  /** The matched text, e.g. "2x07". */
  text: string;
  /** True for the "2x07" style. */
  nxn: boolean;
}

/** The season/episode a filename names, or null. */
export function parseEpisodeTag(name: string): EpisodeTag | null {
  const m = EPISODE_TAG_RE.exec(name);
  if (!m) return null;
  if (m[4] != null) return { season: Number(m[4]), episode: Number(m[5]), text: m[0], nxn: true };
  return {
    season: Number(m[1]),
    episode: Number(m[2]),
    ...(m[3] != null ? { episode2: Number(m[3]) } : {}),
    text: m[0],
    nxn: false,
  };
}
/** Foreign-language / dual-audio markers — de-prioritised so the English file wins. */
const FOREIGN_TAG = /\b(ita|spa|esp|fre|fra|vf|ger|deu|rus|multi|dual|vostfr|hindi|tam|tel|kor|jpn|jap|por|dan|swe|nor|nl|pl|cz|hun)\b/i;

/** Rank a candidate pack file: prefer non-foreign, higher-res; size breaks ties. */
export function packFileScore(name: string, size: number): number {
  const l = name.toLowerCase();
  let s = 0;
  if (FOREIGN_TAG.test(l)) s -= 1000;
  if (/2160p|\b4k\b/.test(l)) s += 40;
  else if (/1080p/.test(l)) s += 20;
  else if (/720p/.test(l)) s += 10;
  if (/x265|hevc/.test(l)) s += 2;
  return s * 1e13 + size; // score dominates; byte size is the tiebreak
}

/** Parsed "season x episode" key for a filename, or null if it isn't an episode. */
export function episodeKeyOf(name: string): string | null {
  const t = parseEpisodeTag(name);
  return t ? `${t.season}x${t.episode}` : null;
}

/** True if a file's full path lives under an extras/featurettes/sample subtree. */
export function isExtrasPath(fullPath: string): boolean {
  return EXTRAS_PATH.test(fullPath);
}

/**
 * From a pack's candidate files, keep exactly ONE file per episode so Jellyfin
 * never shows duplicates: drop anything under an extras/featurettes/sample subtree,
 * then for each SxxEyy keep the best-scoring release (English / highest-res /
 * largest). Files with no episode number (a movie, a whole-season single file, or
 * subtitles) all pass through. `path` is the file's full path in the torrent (used
 * for the extras check); `name` is the storage-safe filename.
 */
export function selectOneFilePerEpisode<T>(
  files: { item: T; name: string; size: number; path: string }[],
): { item: T; name: string }[] {
  const best = new Map<string, { item: T; name: string; size: number }>();
  const passthrough: { item: T; name: string }[] = [];
  for (const f of files) {
    if (isExtrasPath(f.path)) continue;
    // Only videos compete for an episode; a subtitle named for the episode used
    // to lose to its own (bigger) video and be dropped.
    const key = SUBTITLE_EXT.test(f.name) ? null : episodeKeyOf(f.name);
    if (!key) {
      passthrough.push({ item: f.item, name: f.name });
      continue;
    }
    const cur = best.get(key);
    if (!cur || packFileScore(f.name, f.size) > packFileScore(cur.name, cur.size)) {
      best.set(key, { item: f.item, name: f.name, size: f.size });
    }
  }
  for (const f of best.values()) passthrough.push({ item: f.item, name: f.name });
  return passthrough;
}

/** What a TV download was asked for — the season folder its files land in. */
export interface TvTarget {
  show: string;
  season: number;
  /** Set for a single-episode download, null for a season pack. */
  episode: number | null;
}

/** "S05M01", "S07X01", "S03" — a season with no (standard) episode number. */
const SEASON_ONLY_RE = /\bs(\d{1,2})(?!\d)/i;
const PATH_SEASON_RE = /(?:^|\/)(?:season|series|s)[\s._-]*0*(\d{1,2})(?=\/|$|[\s._-])/i;
/** "Episode 1 - Pilot", "Ep.01 Pilot". */
const EPISODE_WORD_RE = /\b(?:episode|ep)[\s._-]*0*(\d{1,3})(?!\d)/i;
/** "01 - Pilot", "1. Pilot", "01 Pilot" — a leading number followed by a title. */
const LEADING_NUMBER_RE = /^0*(\d{1,3})(?:\s*[-.)]\s*|\s+)(?=[a-z])/i;
/** The tail a renamed file keeps: video extension, or a subtitle's ".en.srt". */
const NAME_SUFFIX_RE = /(?:\.[a-z]{2,3}(?:[._-](?:forced|sdh|cc|hi))?)?\.(?:srt|ass|ssa|sub|idx|vtt)$|\.[a-z0-9]{2,4}$/i;

function fileNameSafe(s: string): string {
  return s.replace(/[/\\:*?"<>|]+/g, "").replace(/\s+/g, " ").trim();
}

/**
 * TV only: decide which of a download's files are stored and under what name, so
 * Jellyfin — and Cinevault's own missing-episode checks — always see SxxEyy.
 *  - A file from another season, or another show, is dropped: a "Season 1"
 *    request can come back as a whole-series pack, and a mislabelled torrent can
 *    carry episodes of something else entirely.
 *  - An episode named without SxxEyy ("Episode 1 - Pilot.mkv", "01 - Pilot.mkv")
 *    is renamed "<Show> S01E01 - Pilot.mkv"; its subtitles get the same stem.
 *  - In a season pack, a loose video with no episode number is an extra and is
 *    dropped, like files under an Extras/ folder already are.
 *  - In a single-episode download where no video is numbered, the largest one is
 *    the episode; any other unnumbered video is dropped.
 * Files are flattened into the season folder. Nothing here touches the bytes.
 */
export function planTvUploads<T>(
  files: { item: T; name: string; size: number; path: string }[],
  target: TvTarget,
): { keep: { item: T; name: string }[]; dropped: { name: string; reason: string }[] } {
  const show = fileNameSafe(target.show);
  const pad = (n: number) => String(n).padStart(2, "0");
  const parsed = files.map((f) => {
    const sub = SUBTITLE_EXT.test(f.name);
    const suffix = f.name.match(NAME_SUFFIX_RE)?.[0] ?? "";
    const stem = f.name.slice(0, f.name.length - suffix.length);
    const tag = parseEpisodeTag(stem);
    let season: number | null = null;
    let episode: number | null = null;
    let token: RegExpExecArray | null = null;
    if (tag) {
      season = tag.season;
      episode = tag.episode;
    } else {
      const so = SEASON_ONLY_RE.exec(stem);
      const dir = path.posix.dirname(f.path.replace(/\\/g, "/"));
      const ps = PATH_SEASON_RE.exec(dir === "." ? "" : dir);
      season = so ? Number(so[1]) : ps ? Number(ps[1]) : null;
      token = EPISODE_WORD_RE.exec(stem) ?? LEADING_NUMBER_RE.exec(stem);
      if (token) episode = Number(token[1]);
    }
    // Text before an SxxEyy names the show, when there is any.
    const lead = tag ? stem.slice(0, stem.indexOf(tag.text)).replace(/[\s._\-[(]+$/, "") : "";
    const otherShow = /[a-z]{2}/i.test(lead) && !releaseTitleMatches(stem, target.show);
    return { f, sub, suffix, stem, sxe: !!tag, tag, season, episode, token, otherShow };
  });

  // Only filter by show when the pack does contain ours — a release named in
  // another language must not lose every file.
  const hasOurShow = parsed.some((p) => p.sxe && !p.otherShow);
  const numberedVideo = parsed.some(
    (p) => !p.sub && p.episode != null && (p.season ?? target.season) === target.season,
  );
  // Single episode, nothing numbered: the biggest video is the episode.
  const loneEpisode =
    target.episode != null && !numberedVideo
      ? parsed.filter((p) => !p.sub).sort((a, b) => b.f.size - a.f.size)[0]
      : undefined;

  const keep: { item: T; name: string }[] = [];
  const dropped: { name: string; reason: string }[] = [];
  const renamedStems = new Map<string, string>();
  const used = new Set<string>();
  const add = (item: T, name: string) => {
    if (used.has(name.toLowerCase())) return;
    used.add(name.toLowerCase());
    keep.push({ item, name });
  };

  for (const p of parsed.filter((x) => !x.sub)) {
    if (target.season > 0 && p.season != null && p.season !== target.season) {
      dropped.push({ name: p.f.name, reason: `season ${p.season}, not ${target.season}` });
      continue;
    }
    if (hasOurShow && p.otherShow) {
      dropped.push({ name: p.f.name, reason: `not ${target.show}` });
      continue;
    }
    let episode = p.episode;
    if (episode == null && p === loneEpisode) episode = target.episode;
    if (episode == null) {
      if (numberedVideo || target.episode != null) {
        dropped.push({ name: p.f.name, reason: "no episode number (extra)" });
        continue;
      }
      add(p.f.item, p.f.name); // nothing in this pack is numbered — keep as is
      continue;
    }
    if (p.tag && !p.tag.nxn) {
      add(p.f.item, p.f.name);
      continue;
    }
    if (p.tag) {
      // "Futurama [2x07] A Head in the Polls" → "Futurama [S02E07] A Head in the Polls",
      // so every stored episode reads the same way.
      const stem = p.stem.replace(p.tag.text, `S${pad(p.tag.season)}E${pad(p.tag.episode)}`);
      renamedStems.set(p.stem, stem);
      add(p.f.item, `${stem}${p.suffix}`);
      continue;
    }
    const rest = (p.token ? p.stem.replace(p.token[0], " ") : "")
      .replace(/^[\s._-]+|[\s._-]+$/g, "")
      .replace(/\s{2,}/g, " ");
    const stem = `${show} S${pad(target.season)}E${pad(episode)}${rest ? ` - ${fileNameSafe(rest)}` : ""}`;
    renamedStems.set(p.stem, stem);
    add(p.f.item, `${stem}${p.suffix}`);
  }

  for (const p of parsed.filter((x) => x.sub)) {
    if (target.season > 0 && p.season != null && p.season !== target.season) continue;
    if (hasOurShow && p.otherShow) continue;
    // A subtitle follows its video's new name; ".en.srt" etc. stays.
    const match = [...renamedStems.keys()].find((s) => p.f.name.startsWith(s));
    add(p.f.item, match ? `${renamedStems.get(match)}${p.f.name.slice(match.length)}` : p.f.name);
  }
  return { keep, dropped };
}

/**
 * Verdict for an ALREADY-stored object (used by the repair sweep, which knows the
 * real byte size from a HEAD). Catches promo files that a previous bug coerced to
 * ".mkv" — they carry a video extension but are far too small to be a feature.
 */
export function classifyStoredFile(
  name: string,
  sizeBytes: number,
): "keep" | "delete" | { rename: string } {
  const base = name.trim();
  // Audiobook chapters are small and are not video; neither makes them junk.
  if (SUBTITLE_EXT.test(base) || isAudioKey(base)) return "keep";
  if (VIDEO_EXT.test(base)) return sizeBytes < MIN_VIDEO_BYTES ? "delete" : "keep";
  if (JUNK_EXT.test(base)) return "delete";
  return sizeBytes >= MIN_VIDEO_BYTES ? { rename: mediaSafeName(base) } : "delete";
}

export async function bucketReachable(
  s3: S3Client,
  bucket: string,
): Promise<boolean> {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
    return true;
  } catch {
    return false;
  }
}
