import type { TorrentResult } from "../types";

/**
 * Pure rules for audiobooks: which release is really this book, which files in it
 * are the book, and where it is stored. No I/O, so every rule can be checked on
 * its own.
 */

/** What we need to know about a book to find and file it. */
export interface BookRef {
  title: string;
  author: string;
  /** "Series name" plus position ("1", "2.5"), when the book is part of one. */
  series?: { name: string; position: string | null } | null;
  asin?: string | null;
  runtimeMin?: number | null;
  language?: string | null;
}

const MB = 1024 * 1024;

/** The audio formats Silo indexes; anything else would be stored but never show up. */
export const AUDIO_EXT = /\.(m4b|m4a|mp3|flac|opus|ogg|wav|aac)$/i;
export const isAudioKey = (name: string) => AUDIO_EXT.test(name);

/* ------------------------------ text matching ------------------------------ */

const STOP = new Set(["the", "a", "an", "of", "and", "to", "in", "on", "for", "by", "with", "or", "at", "from", "is"]);

function words(s: string): string[] {
  return s
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/['’`´]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

/** "Dune: Book One in the Dune Chronicles" → "Dune"; "Title (Unabridged)" → "Title". */
export function coreTitle(title: string): string {
  const cut = title
    .replace(/\s*[([][^)\]]*[)\]]\s*/g, " ")
    .split(/\s*[:–—]\s+|\s+-\s+/)[0]
    .replace(/\s+/g, " ")
    .trim();
  return cut || title.trim();
}

/** The author's last name, ignoring "Jr.", "PhD" and the like. */
export function surname(author: string): string {
  const w = words(author).filter((x) => !/^(jr|sr|ii|iii|iv|phd|md|dr|esq)$/.test(x));
  return w[w.length - 1] ?? "";
}

/** Index of `needle` as a contiguous run inside `hay`, or -1. */
function runAt(hay: string[], needle: string[]): number {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** One numbered book of a named set: "Red Rising Trilogy, Book 1". */
const ONE_OF_SET = /\b(book|vol(ume)?|part)\.?\s*#?\d+\b|#\d+\b/i;
const SET_WORD = /\b(trilogy|saga|quartet)\b/i;
const MULTI_BOOK =
  /\b(collection|box\s*set|boxset|complete\s+(series|works|saga)|omnibus|anthology|audiobooks\s+pack|megapack|discography)\b|\bbooks?\s*#?\d+\s*(-|–|to|thru|through|&|and|,)\s*#?\d+|\b\d+\s+(audio\s*)?books\b|\bseries\s+\d+\s*-\s*\d+/i;
const FOREIGN =
  /\b(german|deutsch|h[oö]rbuch|french|fran[cç]ais|vf|spanish|espa[nñ]ol|castellano|italian|italiano|dutch|nederlands|polish|polski|russian|portugu[eê]s|swedish|svenska|norwegian|danish|dansk|czech|hindi|turkish|t[uü]rk[cç]e|japanese|korean|chinese|mandarin|arabic)\b|[\u0400-\u04FF\u0600-\u06FF\u4E00-\u9FFF]/i;
const ABRIDGED = /\babridged\b/i;
const DRAMATISED = /\b(dramati[sz](ed|ation)|full\s*cast|radio\s*(play|drama)|graphic\s*audio|bbc\s*radio)\b/i;
const EBOOK = /\b(epub|mobi|azw3?|pdf|ebook|e-book|cbr|cbz)\b/i;
const AUDIO_HINT = /\b(audio\s*book|m4b|mp3|m4a|unabridged|audible|kbps|narrat|read\s+by|librivox)\b/i;

/**
 * True when a release name is this book: the title as a run of words, plus the
 * author's surname. Both are needed. "It" or "Dune" alone match far too much,
 * and a wrong book is worse than "no source found".
 */
export function releaseIsBook(release: string, book: BookRef): boolean {
  const rel = words(release);
  const title = words(coreTitle(book.title));
  const last = surname(book.author);
  if (!title.length || !last) return false;
  if (!rel.includes(last)) return false;
  // "The Hobbit" is often listed as "Hobbit, The".
  const loose = title.filter((w, i) => !(i === 0 && STOP.has(w)));
  const needle = loose.length ? loose : title;
  const at = runAt(rel, needle);
  if (at < 0) return false;
  // A one-word title that is also (part of) the author's name proves nothing.
  if (needle.length === 1 && needle[0] === last) return rel.filter((w) => w === last).length > 1;
  return true;
}

export interface PickOptions {
  minSeeders?: number;
}

/** Why a release was ruled out, or null when it is acceptable. */
export function rejectReason(r: TorrentResult, book: BookRef): string | null {
  const name = r.title;
  if (!r.magnetUrl && !r.downloadUrl) return "no link";
  if (!releaseIsBook(name, book)) return "different book";
  // Words the book itself uses aren't a warning ("The German Wife", Tana French).
  const about = `${book.title} ${book.series?.name ?? ""} ${book.author}`;
  if (MULTI_BOOK.test(name) && !MULTI_BOOK.test(about)) return "several books in one";
  if (SET_WORD.test(name) && !ONE_OF_SET.test(name) && !SET_WORD.test(about)) return "several books in one";
  if (EBOOK.test(name) && !AUDIO_HINT.test(name)) return "ebook, not audio";
  if (FOREIGN.test(name) && (book.language ?? "english").toLowerCase() === "english" && !FOREIGN.test(about))
    return "other language";
  if (ABRIDGED.test(name)) return "abridged";
  if (DRAMATISED.test(name) && !DRAMATISED.test(book.title)) return "dramatised version";
  const hours = book.runtimeMin && book.runtimeMin > 0 ? book.runtimeMin / 60 : null;
  // 24 kbps is about 10 MB an hour, uncompressed-ish FLAC about 400.
  if (r.size < Math.max(10 * MB, hours ? hours * 8 * MB : 0)) return "too small to be the whole book";
  if (r.size > (hours ? Math.max(300, hours * 400) : 4000) * MB) return "too big for one book";
  return null;
}

/**
 * The release to fetch: healthy first, then a single chaptered .m4b, then a
 * sensible size. Audiobooks are thinly seeded, so one seeder is enough to try;
 * the worker moves on to the next source by itself if it stalls.
 */
export function pickAudiobookRelease(
  results: TorrentResult[],
  book: BookRef,
  opts: PickOptions = {},
): TorrentResult | null {
  const min = Math.max(1, opts.minSeeders ?? 1);
  const ok = results.filter((r) => (r.seeders ?? 0) >= min && !rejectReason(r, book));
  const score = (r: TorrentResult) =>
    Math.min(40, Math.log2((r.seeders ?? 0) + 1) * 8) +
    (/\bm4b\b/i.test(r.title) ? 10 : 0) +
    (/\bunabridged\b/i.test(r.title) ? 5 : 0) -
    (/\bflac\b/i.test(r.title) ? 8 : 0) -
    Math.max(0, r.size / MB - 1500) / 200;
  return ok.sort((a, b) => score(b) - score(a) || a.size - b.size)[0] ?? null;
}

/** Searches to try in order: exact first, then looser. */
export function bookQueries(book: BookRef): string[] {
  const t = coreTitle(book.title);
  const last = surname(book.author);
  return [...new Set([`${t} ${book.author}`, `${t} ${last}`, t])];
}

/* ----------------------------------- files ---------------------------------- */

export interface BookFile<T> {
  item: T;
  /** Path inside the torrent, "/"-separated. */
  path: string;
  size: number;
}

const EXTRA_DIR = /^(bonus( material)?|extras?|samples?|supplements?)$/i;
const DISC_DIR = /^(?:disc|disk|cd|part|pt)[\s._-]*(\d{1,3})(?:\s*of\s*\d{1,3})?$/i;
const natural = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

const safeName = (s: string) =>
  s
    // eslint-disable-next-line no-control-regex
    .replace(/[\\:*?"<>|\u0000-\u001f]+/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+/, "")
    .trim();

/**
 * Which of a release's files are stored, and their path below the book's folder.
 *  - Only audio is kept; samples and bonus folders go.
 *  - One format only: a release carrying both an .m4b and .mp3 chapters would
 *    otherwise play as the same book twice in a row.
 *  - Silo treats a folder's own audio plus "Disc N" subfolders as one book, and
 *    any other subfolder as a separate book. So files spread over several folders
 *    are stored as Disc 01, Disc 02… in reading order, and a single wrapper
 *    folder is dropped.
 */
export function planAudiobookFiles<T>(files: BookFile<T>[]): { item: T; name: string }[] {
  let audio = files
    .map((f) => {
      const parts = f.path.split("/").map((p) => p.trim()).filter(Boolean);
      return { ...f, file: parts[parts.length - 1] ?? "", dirs: parts.slice(0, -1) };
    })
    .filter((f) => AUDIO_EXT.test(f.file) && !f.file.startsWith("."));
  if (!audio.length) return [];

  // Drop the folders every file shares (the torrent's own folder).
  let shared = 0;
  while (audio.every((f) => f.dirs.length > shared && f.dirs[shared] === audio[0].dirs[shared])) shared++;
  audio = audio.map((f) => ({ ...f, dirs: f.dirs.slice(shared) }));

  const main = audio.filter((f) => !f.dirs.some((d) => EXTRA_DIR.test(d)) && !/\bsample\b/i.test(f.file));
  if (main.length) audio = main;

  const bytes = new Map<string, number>();
  const extOf = (n: string) => n.slice(n.lastIndexOf(".") + 1).toLowerCase();
  for (const f of audio) bytes.set(extOf(f.file), (bytes.get(extOf(f.file)) ?? 0) + f.size);
  if (bytes.size > 1) {
    const best = [...bytes.entries()].sort((a, b) => b[1] - a[1])[0][0];
    audio = audio.filter((f) => extOf(f.file) === best);
  }

  const dirs = [...new Set(audio.map((f) => f.dirs.join("/")))].sort((a, b) =>
    a === "" ? -1 : b === "" ? 1 : natural.compare(a, b),
  );
  const target = new Map<string, string>();
  if (dirs.length === 1) target.set(dirs[0], "");
  else {
    // Keep real disc numbers when every folder has its own; otherwise number them.
    const own = dirs.map((d) => (d === "" ? null : Number(d.split("/").pop()!.match(DISC_DIR)?.[1] ?? NaN)));
    const nums = own.filter((n): n is number => n !== null);
    const usable = nums.every((n) => n >= 1) && new Set(nums).size === nums.length;
    let next = 1;
    dirs.forEach((d, i) => {
      if (d === "") target.set(d, "");
      else target.set(d, `Disc ${String(usable ? own[i] : next++).padStart(2, "0")}`);
    });
  }

  const taken = new Set<string>();
  return audio
    .slice()
    .sort((a, b) => natural.compare(a.path, b.path))
    .map((f, i) => {
      const dir = target.get(f.dirs.join("/")) ?? "";
      const base = safeName(f.file) || `Part ${i + 1}.${extOf(f.file)}`;
      let name = dir ? `${dir}/${base}` : base;
      for (let n = 2; taken.has(name.toLowerCase()); n++) {
        const alt = base.replace(/(\.[^.]+)$/, ` (${n})$1`);
        name = dir ? `${dir}/${alt}` : alt;
      }
      taken.add(name.toLowerCase());
      return { item: f.item, name };
    });
}

/**
 * The book's folder: "Audiobooks/Author/Title [ASIN]", or
 * "Audiobooks/Author/Series/1 - Title [ASIN]". Silo reads the author, series,
 * position and Audible id from exactly this shape when the files' own tags
 * don't have them, and the id makes its metadata match exact.
 */
export function bookPrefix(book: BookRef): string {
  const seg = (s: string) => safeName(s.replace(/\//g, " ")).replace(/[.\s]+$/, "").slice(0, 120).trim();
  const author = seg(book.author) || "Unknown Author";
  // Brackets and braces mean "id" and "narrator" in a title folder.
  const title = seg(book.title.replace(/[[\]{}]/g, " ")) || "Untitled";
  const id = book.asin ? ` [${book.asin}]` : "";
  const series = book.series?.name ? seg(book.series.name) : "";
  const pos = book.series?.position ?? "";
  if (series && /^\d{1,3}(\.\d{1,2})?$/.test(pos)) {
    return `Audiobooks/${author}/${series}/${pos} - ${title}${id}`;
  }
  return `Audiobooks/${author}/${title}${id}`;
}
