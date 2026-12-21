"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { RefreshCw, X, Play, FolderOpen, Tv, Film, HardDrive, Headphones, Loader2, Trash2, Search as SearchIcon } from "lucide-react";
import { overallProgress } from "@/lib/progress";
import { jsonFetch } from "@/lib/client";
import { formatBytes } from "@/lib/util";
import { EpisodeBrowser } from "@/components/episode-browser";
import { SubtitlesPanel } from "@/components/subtitles-panel";
import { siloLink } from "@/components/audiobook-modal";
import { useConfirm } from "@/components/confirm-dialog";
import { useLiveRefresh } from "@/components/use-live-refresh";

interface Item {
  id: string;
  releaseName: string;
  season: number | null;
  episode: number | null;
  status: string;
  progress: number;
  sizeBytes: number;
  s3Key: string | null;
  subs: string | null;
  subsChecked: boolean;
}
interface TitleGroup {
  key: string;
  title: string;
  posterUrl: string | null;
  year: number | null;
  kind: string;
  tmdbId: number | null;
  author: string | null;
  narrator: string | null;
  genres: string[];
  count: number;
  downloading: boolean;
  sizeBytes: number;
  subsReady: number;
  items: Item[];
}

const isBook = (t: TitleGroup) => t.kind === "AUDIOBOOK";

const ACTIVE_ST = ["QUEUED", "SEARCHING", "DOWNLOADING", "UPLOADING"];

function epLabel(i: Item): string {
  if (i.season != null && i.episode != null) return `S${String(i.season).padStart(2, "0")}E${String(i.episode).padStart(2, "0")}`;
  if (i.season != null) return `Season ${i.season}`;
  return i.releaseName;
}

/** Group a title's library items by season (0 = movie / specials) for per-season removal. */
function itemsBySeason(t: TitleGroup): { season: number; ids: string[] }[] {
  const m = new Map<number, string[]>();
  for (const i of t.items) {
    const s = i.season ?? 0;
    const arr = m.get(s) ?? [];
    arr.push(i.id);
    m.set(s, arr);
  }
  return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([season, ids]) => ({ season, ids }));
}

/** A group's overall "adding" progress (0-100) — the furthest-along active file,
 * on a single forward-only scale across search/download/upload. */
function addingPct(t: TitleGroup): number {
  const act = t.items.filter((i) => ACTIVE_ST.includes(i.status));
  if (!act.length) return 0;
  return Math.round(Math.max(...act.map((i) => overallProgress(i.status, i.progress || 0))));
}

/** Human phase for the poster overlay ("Finding a source" / "Adding 45%" / "Finishing up 92%"). */
function addingLabel(t: TitleGroup): string {
  const act = t.items.filter((i) => ACTIVE_ST.includes(i.status));
  if (!act.length) return "Adding…";
  const lead = act.reduce((a, b) =>
    overallProgress(b.status, b.progress || 0) > overallProgress(a.status, a.progress || 0) ? b : a,
  );
  const pct = addingPct(t);
  if (lead.status === "QUEUED" || lead.status === "SEARCHING") return "Finding a source…";
  if (lead.status === "UPLOADING") return `Finishing up ${pct}%`;
  return `Adding ${pct}%`;
}

export default function LibraryPage() {
  const [titles, setTitles] = useState<TitleGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [active, setActive] = useState<TitleGroup | null>(null);
  const [type, setType] = useState<"all" | "movie" | "tv" | "audiobook">("all");
  const [siloUrl, setSiloUrl] = useState<string | null>(null);
  const [genre, setGenre] = useState("");
  const [query, setQuery] = useState("");
  const [isAdmin, setIsAdmin] = useState(false);
  const [removing, setRemoving] = useState(false);
  const confirm = useConfirm();

  // Only the admin sees raw filenames / sizes / open-raw; members watch via Jellyfin.
  useEffect(() => {
    fetch("/api/me", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setIsAdmin(d?.role === "admin"))
      .catch(() => {});
  }, []);

  const allGenres = useMemo(
    () => [...new Set(titles.flatMap((t) => t.genres ?? []))].sort((a, b) => a.localeCompare(b)),
    [titles],
  );
  const shown = useMemo(
    () =>
      titles.filter((t) => {
        if (type === "movie" && t.kind !== "MOVIE") return false;
        if (type === "tv" && t.kind !== "TV") return false;
        if (type === "audiobook" && !isBook(t)) return false;
        if (genre && !(t.genres ?? []).includes(genre)) return false;
        if (query.trim() && !`${t.title} ${t.author ?? ""}`.toLowerCase().includes(query.trim().toLowerCase())) return false;
        return true;
      }),
    [titles, type, genre, query],
  );

  // `silent` refreshes (the progress poll) don't toggle the loading state, so the
  // grid updates in place instead of blinking on every tick.
  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setErr("");
    try {
      const d = await jsonFetch<{ titles: TitleGroup[]; siloUrl: string | null }>("/api/library/titles");
      setTitles(d.titles);
      setSiloUrl(d.siloUrl);
    } catch (e) {
      if (!silent) setErr((e as Error).message);
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Keep the grid live while the screen is open: refetch the moment the tab is
  // foregrounded / focused / back online, plus a light poll while anything is
  // still being added — so progress advances and completions land on their own,
  // even after the PWA was backgrounded (which pauses timers). No flicker: these
  // are all `silent` loads.
  const anyDownloading = titles.some((t) => t.downloading);
  useLiveRefresh(() => void load(true), { active: anyDownloading, intervalMs: 5000 });

  async function open(key: string) {
    try {
      const { url } = await jsonFetch<{ url: string }>(`/api/library?presign=${encodeURIComponent(key)}`);
      window.open(url, "_blank", "noopener");
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function openJellyfin(g: TitleGroup) {
    if (!g.tmdbId) return;
    try {
      const { url } = await jsonFetch<{ url: string }>(
        `/api/jellyfin/resolve?tmdbId=${g.tmdbId}&type=${g.kind === "TV" ? "tv" : "movie"}`,
      );
      window.open(url, "_blank", "noopener");
    } catch {
      setErr("Not on Jellyfin yet — give the library a minute to catch up.");
    }
  }

  /** Refetch the library and keep the open title in sync with it. */
  const refreshActive = useCallback(async () => {
    try {
      const d = await jsonFetch<{ titles: TitleGroup[] }>("/api/library/titles");
      setTitles(d.titles);
      setActive((cur) => (cur ? d.titles.find((t) => t.key === cur.key) ?? cur : null));
    } catch {
      /* the next poll catches up */
    }
  }, []);

  /** Subtitles arrive from a background job — look again once it's had time to run. */
  function afterSubtitleRequest() {
    void refreshActive();
    setTimeout(() => void refreshActive(), 25_000);
  }

  /** Remove the given download rows from the library (confirmed), then refresh in place. */
  async function removeAndRefresh(
    ids: string[],
    opts: { title: string; message: string; confirmLabel?: string },
  ) {
    if (!ids.length || removing) return;
    if (!(await confirm({ title: opts.title, message: opts.message, confirmLabel: opts.confirmLabel ?? "Remove" }))) return;
    setRemoving(true);
    setErr("");
    try {
      const oks = await Promise.all(
        ids.map((id) => fetch(`/api/downloads/${id}`, { method: "DELETE" }).then((r) => r.ok).catch(() => false)),
      );
      if (oks.some((ok) => !ok)) setErr("Some items couldn’t be removed.");
      const d = await jsonFetch<{ titles: TitleGroup[] }>("/api/library/titles");
      setTitles(d.titles);
      setActive((cur) => (cur ? d.titles.find((t) => t.key === cur.key) ?? null : null));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setRemoving(false);
    }
  }

  return (
    <div className="mx-auto max-w-6xl px-5 py-6 sm:py-8 md:px-10">
      <header className="mb-6 flex items-end justify-between gap-4">
        <div>
          <p className="label">Storage</p>
          <h1 className="text-4xl text-ink sm:text-5xl" style={{ fontFamily: "var(--font-display)" }}>
            Library
          </h1>
        </div>
        <button className="btn btn-ghost" onClick={() => load()}>
          <RefreshCw size={15} /> Refresh
        </button>
      </header>

      {err && <p className="mb-4 text-sm text-danger">{err}</p>}

      {loading ? (
        <p className="text-sm text-faint">Loading…</p>
      ) : titles.length === 0 ? (
        <p className="rounded-lg border border-border bg-surface p-6 text-center text-sm text-faint">
          Your library is empty. Add a film or show from Discover or Search and it&apos;ll appear here, ready to
          watch.
        </p>
      ) : (
        <>
          <div className="mb-5 flex flex-wrap items-center gap-2">
            {(
              [
                ["all", "All"],
                ["movie", "Movies"],
                ["tv", "TV"],
                ["audiobook", "Audiobooks"],
              ] as const
            ).map(([v, label]) => (
              <button
                key={v}
                onClick={() => {
                  setType(v);
                  if (v === "audiobook") setGenre(""); // books have no film genres
                }}
                className={`rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
                  type === v ? "border-accent bg-accent/10 text-ink" : "border-border text-muted hover:text-ink"
                }`}
              >
                {label}
              </button>
            ))}
            {type === "audiobook" && (
              <Link href="/audiobooks" className="inline-flex items-center gap-1 px-1 text-xs font-medium text-accent hover:underline">
                <SearchIcon size={12} /> Find more
              </Link>
            )}
            {allGenres.length > 0 && type !== "audiobook" && (
              <select
                value={genre}
                onChange={(e) => setGenre(e.target.value)}
                className="input w-auto py-1.5 text-xs"
                aria-label="Filter by genre"
              >
                <option value="">All genres</option>
                {allGenres.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
              </select>
            )}
            <div className="relative ml-auto">
              <SearchIcon size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" />
              <input
                className="input w-40 py-1.5 pl-8 text-xs"
                placeholder="Filter titles…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          </div>

          {shown.length === 0 ? (
            <p className="rounded-lg border border-border bg-surface p-6 text-center text-sm text-faint">
              {type === "audiobook" && !query.trim() ? (
                <>
                  No audiobooks yet.{" "}
                  <Link href="/audiobooks" className="text-accent hover:underline">
                    Find one to add
                  </Link>
                </>
              ) : (
                "No titles match these filters."
              )}
            </p>
          ) : (
            <div className="grid grid-cols-3 gap-4 sm:grid-cols-4 md:grid-cols-6">
              {shown.map((t) => (
                <button key={t.key} onClick={() => setActive(t)} className="group text-left" title={t.title}>
                  <div className="relative aspect-[2/3] overflow-hidden rounded-lg border border-border bg-surface-2 transition-transform group-hover:scale-[1.04] group-hover:border-accent">
                    {t.posterUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={t.posterUrl} alt={t.title} className="h-full w-full object-cover" loading="lazy" />
                    ) : (
                      <div className="flex h-full items-center justify-center text-faint">
                        {isBook(t) ? <Headphones size={22} /> : t.kind === "TV" ? <Tv size={22} /> : <Film size={22} />}
                      </div>
                    )}
                    {isBook(t) && (
                      <span className="absolute right-1 top-1 rounded-full bg-black/70 p-1 text-white" title="Audiobook">
                        <Headphones size={11} />
                      </span>
                    )}
                    {t.count > 0 && !isBook(t) && (
                      <span className="absolute right-1 top-1 rounded-full bg-black/70 px-1.5 py-0.5 text-[10px] text-white">{t.count}</span>
                    )}
                    {t.downloading && (
                      <div className="absolute inset-x-0 bottom-0">
                        <div className="flex items-center justify-center gap-1 bg-black/80 px-1.5 py-1 text-[10px] font-medium text-accent">
                          <Loader2 size={10} className="animate-spin" /> {addingLabel(t)}
                        </div>
                        <div className="h-1 w-full bg-black/70">
                          <div
                            className="h-full bg-accent transition-all duration-500"
                            style={{ width: `${Math.max(4, addingPct(t))}%` }}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                  <p className="mt-1.5 truncate text-xs text-ink">{t.title}</p>
                  {t.author && <p className="truncate text-[11px] text-muted">{t.author}</p>}
                  {(t.downloading || isAdmin) && (
                    <p className="mono truncate text-[11px] text-faint">
                      {t.downloading ? "Adding to your library…" : formatBytes(t.sizeBytes)}
                    </p>
                  )}
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {/* Detail modal */}
      {active && (
        <div className="sheet fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4" onClick={() => setActive(null)}>
          <div className="sheet-card max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-border bg-surface" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start gap-4 border-b border-border p-5">
              <div className={`w-20 flex-none overflow-hidden rounded-lg bg-surface-2 ${isBook(active) ? "h-20" : "h-28"}`}>
                {active.posterUrl && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={active.posterUrl} alt="" className="h-full w-full object-cover" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <h2 className="text-lg font-semibold text-ink">{active.title}</h2>
                <p className="text-xs text-muted">
                  {isBook(active) ? `Audiobook${active.author ? ` · ${active.author}` : ""}` : active.kind === "TV" ? "TV series" : "Movie"}
                  {active.year ? ` · ${active.year}` : ""}
                  {isAdmin
                    ? `${isBook(active) ? "" : ` · ${active.count} file${active.count === 1 ? "" : "s"}`} · ${formatBytes(active.sizeBytes)}`
                    : ""}
                </p>
                {active.narrator && <p className="mt-0.5 text-xs text-faint">Read by {active.narrator}</p>}
              </div>
              <button onClick={() => setActive(null)} className="flex-none text-faint hover:text-ink">
                <X size={18} />
              </button>
            </div>
            {active.downloading && (
              <div className="border-b border-border p-4">
                <p className="mb-2 flex items-center gap-2 text-sm font-medium text-accent">
                  <Loader2 size={15} className="animate-spin" /> {addingLabel(active)}
                </p>
                <div className="h-1.5 overflow-hidden rounded-full bg-surface-2">
                  <div
                    className="h-full bg-accent transition-all duration-500"
                    style={{ width: `${Math.max(4, addingPct(active))}%` }}
                  />
                </div>
                <p className="mt-2 text-[11px] text-faint">Hang tight — it&apos;ll be ready to {isBook(active) ? "listen to" : "watch"} shortly.</p>
              </div>
            )}
            {active.tmdbId && active.count > 0 && (
              <div className="border-b border-border p-4">
                <button className="btn btn-accent w-full" onClick={() => openJellyfin(active)}>
                  <Play size={15} /> Play on Jellyfin
                </button>
                <p className="mt-2 text-center text-[11px] text-faint">Opens in the Jellyfin app / web player.</p>
              </div>
            )}
            {isBook(active) && active.count > 0 && siloUrl && (
              <div className="border-b border-border p-4">
                <a
                  href={siloLink(siloUrl, active.title)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-accent w-full"
                >
                  <Headphones size={15} /> Listen on Silo
                </a>
                <p className="mt-2 text-center text-[11px] text-faint">
                  New books take a couple of minutes to show up there.
                </p>
              </div>
            )}
            {active.count > 0 && !isBook(active) && (
              <SubtitlesPanel
                kind={active.kind}
                tmdbId={active.tmdbId}
                items={active.items}
                onRequested={afterSubtitleRequest}
              />
            )}
            {active.kind === "TV" && active.tmdbId ? (
              <div className="p-4">
                <EpisodeBrowser
                  tmdbId={active.tmdbId}
                  mode="library"
                  initialSeason={active.items.reduce((m, i) => Math.max(m, i.season ?? 0), 0) || undefined}
                  onOpen={open}
                  allowOpen={isAdmin}
                  onDownloadEpisode={(season, episode) =>
                    jsonFetch("/api/download/tmdb", {
                      method: "POST",
                      body: JSON.stringify({
                        tmdbId: active.tmdbId,
                        mediaType: "tv",
                        title: active.title,
                        year: active.year,
                        season,
                        episode,
                      }),
                    }).then(() => {})
                  }
                  onDownloadSeason={(season) =>
                    jsonFetch("/api/download/tmdb", {
                      method: "POST",
                      body: JSON.stringify({
                        tmdbId: active.tmdbId,
                        mediaType: "tv",
                        title: active.title,
                        year: active.year,
                        seasons: [season],
                      }),
                    }).then(() => {})
                  }
                />
              </div>
            ) : isAdmin ? (
              <div className="divide-y divide-[color:var(--color-border)]">
                {active.items
                  .slice()
                  .sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0))
                  .map((i) => (
                    <div key={i.id} className="flex items-center gap-3 p-3">
                      <FolderOpen size={15} className="flex-none text-faint" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm text-ink">{epLabel(i)}</p>
                        <p className="mono truncate text-[11px] text-faint">
                          {formatBytes(i.sizeBytes)}
                          {i.s3Key &&
                            !isBook(active) &&
                            (i.subs
                              ? ` · subs: ${i.subs.toUpperCase()}`
                              : i.subsChecked
                                ? " · no subs found"
                                : " · subs pending")}
                        </p>
                      </div>
                      {i.s3Key && (
                        <button className="btn btn-ghost px-2 py-1 text-xs" onClick={() => open(i.s3Key!)} title="Open / stream">
                          <Play size={13} /> Open
                        </button>
                      )}
                    </div>
                  ))}
              </div>
            ) : active.count > 0 ? (
              <p className="p-5 text-center text-sm text-faint">
                It&apos;s in your library — press{" "}
                <span className="text-ink">{isBook(active) ? "Listen on Silo" : "Play on Jellyfin"}</span> above to{" "}
                {isBook(active) ? "listen" : "watch"}.
              </p>
            ) : null}

            {active.items.length > 0 && (
              <div className="border-t border-border p-4">
                <p className="label mb-2 flex items-center gap-1.5">
                  <Trash2 size={12} /> Remove from your library
                </p>
                {active.kind === "TV" && itemsBySeason(active).length > 1 ? (
                  <div className="space-y-2">
                    {itemsBySeason(active).map(({ season, ids }) => (
                      <div
                        key={season}
                        className="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface-2 px-3 py-2"
                      >
                        <span className="text-sm text-ink">{season > 0 ? `Season ${season}` : "Specials"}</span>
                        <button
                          disabled={removing}
                          onClick={() =>
                            removeAndRefresh(ids, {
                              title: `Remove Season ${season}?`,
                              message: `“${active.title}” Season ${season} will be removed from your library. If no one else has it, it’s cleared from storage too — you can add it again anytime.`,
                            })
                          }
                          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-danger hover:bg-surface disabled:opacity-50"
                        >
                          <Trash2 size={13} /> Remove
                        </button>
                      </div>
                    ))}
                    <button
                      disabled={removing}
                      onClick={() =>
                        removeAndRefresh(
                          active.items.map((i) => i.id),
                          {
                            title: `Remove all of “${active.title}”?`,
                            message:
                              "Every season you’ve added will be removed from your library. Storage is freed for any part no one else has.",
                            confirmLabel: "Remove all",
                          },
                        )
                      }
                      className="btn btn-ghost w-full text-danger"
                    >
                      {removing ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />} Remove entire show
                    </button>
                  </div>
                ) : (
                  <button
                    disabled={removing}
                    onClick={() =>
                      removeAndRefresh(
                        active.items.map((i) => i.id),
                        {
                          title: `Remove “${active.title}” from your library?`,
                          message:
                            "If no one else has it, it’s cleared from storage too — you can always add it again later.",
                        },
                      )
                    }
                    className="btn btn-ghost w-full text-danger"
                  >
                    {removing ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />} Remove from my library
                  </button>
                )}
                <p className="mt-2 text-[11px] text-faint">
                  Finished {isBook(active) ? "listening" : "watching"}? Removing frees shared space — you can add it again anytime.
                </p>
              </div>
            )}
            {isAdmin && (
              <p className="flex items-center gap-1.5 border-t border-border p-3 text-[11px] text-faint">
                <HardDrive size={12} /> Admin: “Open” streams the raw file. Members {isBook(active) ? "listen on Silo" : "watch on Jellyfin"}.
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
