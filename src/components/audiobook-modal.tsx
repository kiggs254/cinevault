"use client";

import { useEffect, useState } from "react";
import { X, Check, Download, Headphones, Loader2, Star } from "lucide-react";
import { jsonFetch } from "@/lib/client";
import type { Audiobook } from "@/lib/audiobooks/catalog";

export type BookState = "ready" | "adding";

/** "695" → "11h 35m". */
function runtime(min: number | null): string | null {
  if (!min) return null;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? `${h}h${m ? ` ${m}m` : ""}` : `${m}m`;
}

/** Where a finished book is played: its search page in Silo. */
export function siloLink(siloUrl: string, title: string): string {
  return `${siloUrl.replace(/\/+$/, "")}/search?q=${encodeURIComponent(title)}`;
}

export function AudiobookModal({
  book,
  state,
  siloUrl,
  onState,
  onClose,
}: {
  book: Audiobook;
  state?: BookState;
  siloUrl: string | null;
  onState: (asin: string, s: BookState) => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function request() {
    setBusy(true);
    setMsg(null);
    try {
      const r = await jsonFetch<{ state: BookState }>("/api/audiobooks/request", {
        method: "POST",
        body: JSON.stringify({ asin: book.asin }),
      });
      onState(book.asin, r.state);
      setMsg({ text: r.state === "ready" ? "It’s in your library." : "Found it. It’ll be in your library shortly." });
    } catch (e) {
      setMsg({ text: (e as Error).message, bad: true });
    } finally {
      setBusy(false);
    }
  }

  const facts = [runtime(book.runtimeMin), book.year, book.language && book.language !== "english" ? book.language : null]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className="sheet fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={book.title}
        className="sheet-card max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-2xl border border-border bg-surface"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-4 p-5">
          <div className="aspect-square w-28 flex-none overflow-hidden rounded-lg border border-border bg-surface-2 sm:w-36">
            {book.coverUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={book.coverUrl} alt="" className="h-full w-full object-cover" />
            ) : (
              <span className="flex h-full items-center justify-center text-faint">
                <Headphones size={28} />
              </span>
            )}
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-xl font-semibold leading-snug text-ink">{book.title}</h2>
            {book.subtitle && <p className="mt-0.5 text-sm text-muted">{book.subtitle}</p>}
            <p className="mt-2 text-sm text-ink">{book.authors.join(", ")}</p>
            {book.narrators.length > 0 && (
              <p className="text-xs text-muted">Read by {book.narrators.slice(0, 4).join(", ")}</p>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
              {book.rating && (
                <span className="inline-flex items-center gap-1 font-semibold text-ink">
                  <Star size={13} className="fill-accent text-accent" /> {book.rating.toFixed(1)}
                </span>
              )}
              {facts && <span>{facts}</span>}
            </div>
            {book.series && (
              <p className="mt-2 inline-block rounded-full border border-border bg-surface-2 px-2.5 py-0.5 text-[11px] text-muted">
                {book.series.name}
                {book.series.position ? ` · Book ${book.series.position}` : ""}
              </p>
            )}
          </div>
          <button onClick={onClose} aria-label="Close" className="flex-none text-faint hover:text-ink">
            <X size={18} />
          </button>
        </div>

        <div className="px-5 pb-5">
          {state === "ready" ? (
            siloUrl ? (
              <a href={siloLink(siloUrl, book.title)} target="_blank" rel="noopener noreferrer" className="btn btn-accent w-full">
                <Headphones size={16} /> Listen on Silo
              </a>
            ) : (
              <p className="flex items-center justify-center gap-2 text-sm text-success">
                <Check size={16} /> In your library
              </p>
            )
          ) : (
            <button
              className="btn btn-accent w-full"
              onClick={request}
              disabled={busy || state === "adding" || book.upcoming}
            >
              {busy ? (
                <>
                  <Loader2 size={16} className="animate-spin" /> Finding a source…
                </>
              ) : state === "adding" ? (
                <>
                  <Check size={16} /> Adding to your library
                </>
              ) : book.upcoming ? (
                `Out on ${book.releaseDate}`
              ) : (
                <>
                  <Download size={16} /> Add to library
                </>
              )}
            </button>
          )}
          {msg && (
            <p role="status" className={`mt-3 text-center text-sm ${msg.bad ? "text-danger" : "text-muted"}`}>
              {msg.text}
            </p>
          )}
          {book.overview && (
            <p className="mt-5 whitespace-pre-line text-sm leading-relaxed text-muted">{book.overview}</p>
          )}
        </div>
      </div>
    </div>
  );
}
