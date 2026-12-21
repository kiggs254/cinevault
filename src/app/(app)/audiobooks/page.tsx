"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Headphones, Loader2, Search as SearchIcon } from "lucide-react";
import { jsonFetch } from "@/lib/client";
import { AudiobookModal, type BookState } from "@/components/audiobook-modal";
import type { Audiobook, AudiobookRow } from "@/lib/audiobooks/catalog";

type States = Record<string, BookState>;
interface Reply {
  rows?: AudiobookRow[];
  results?: Audiobook[];
  states: States;
  siloUrl: string | null;
}

function Cover({
  book,
  state,
  onClick,
  className = "",
}: {
  book: Audiobook;
  state?: BookState;
  onClick: () => void;
  className?: string;
}) {
  return (
    <button onClick={onClick} className={`group text-left ${className}`} title={`${book.title} by ${book.authors[0]}`}>
      <div className="relative aspect-square overflow-hidden rounded-lg border border-border bg-surface-2 transition-transform group-hover:scale-[1.04] group-hover:border-accent">
        {book.coverUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={book.coverUrl} alt="" className="h-full w-full object-cover" loading="lazy" />
        ) : (
          <span className="flex h-full items-center justify-center text-faint">
            <Headphones size={24} />
          </span>
        )}
        {(state || book.upcoming) && (
          <span className="absolute bottom-1.5 left-1.5 inline-flex items-center gap-1 rounded-full bg-black/75 px-2 py-0.5 text-[10px] font-medium text-white">
            {state === "ready" ? (
              <>
                <Check size={10} /> In library
              </>
            ) : state === "adding" ? (
              <>
                <Loader2 size={10} className="animate-spin" /> Adding
              </>
            ) : (
              "Coming soon"
            )}
          </span>
        )}
      </div>
      <p className="mt-1.5 truncate text-xs text-ink">{book.title}</p>
      <p className="truncate text-[11px] text-muted">{book.authors[0]}</p>
    </button>
  );
}

export default function AudiobooksPage() {
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<AudiobookRow[] | null>(null);
  const [results, setResults] = useState<Audiobook[] | null>(null);
  const [states, setStates] = useState<States>({});
  const [siloUrl, setSiloUrl] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [err, setErr] = useState("");
  const [active, setActive] = useState<Audiobook | null>(null);
  const latest = useRef(0);

  const take = (d: Reply) => {
    setStates((s) => ({ ...s, ...d.states }));
    setSiloUrl(d.siloUrl);
  };

  useEffect(() => {
    jsonFetch<Reply>("/api/audiobooks")
      .then((d) => {
        take(d);
        setRows(d.rows ?? []);
      })
      .catch((e) => {
        setRows([]);
        setErr((e as Error).message);
      });
  }, []);

  // Search once typing pauses, and only ever show the newest answer.
  useEffect(() => {
    const term = q.trim();
    const run = ++latest.current;
    if (term.length < 2) {
      setResults(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const t = setTimeout(async () => {
      try {
        const d = await jsonFetch<Reply>(`/api/audiobooks?q=${encodeURIComponent(term)}`);
        if (run !== latest.current) return;
        take(d);
        setResults(d.results ?? []);
        setErr("");
      } catch (e) {
        if (run === latest.current) setErr((e as Error).message);
      } finally {
        if (run === latest.current) setSearching(false);
      }
    }, 350);
    return () => clearTimeout(t);
  }, [q]);

  return (
    <div className="mx-auto max-w-6xl px-5 py-6 md:px-10">
      <div className="mb-6 max-w-2xl">
        <h1 className="text-3xl text-ink sm:text-4xl" style={{ fontFamily: "var(--font-display)" }}>
          Audiobooks
        </h1>
        <p className="mt-1 text-sm text-muted">
          Find a book and add it to the library. When it’s ready, listen on Silo.
        </p>
      </div>

      <div className="relative mb-8 max-w-2xl">
        <SearchIcon size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint" />
        <input
          className="input pl-9"
          placeholder="Title, author or series…"
          aria-label="Search audiobooks"
          value={q}
          maxLength={120}
          onChange={(e) => setQ(e.target.value)}
        />
        {searching && (
          <Loader2 size={15} className="absolute right-3 top-1/2 -translate-y-1/2 animate-spin text-faint" />
        )}
      </div>

      {err && <p className="mb-6 text-sm text-danger">{err}</p>}

      {results ? (
        <section>
          <h2 className="label mb-3">Results for “{q.trim()}”</h2>
          {results.length === 0 ? (
            <p className="text-sm text-faint">No audiobooks match. Try just the title, or just the author.</p>
          ) : (
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
              {results.map((b) => (
                <Cover key={b.asin} book={b} state={states[b.asin]} onClick={() => setActive(b)} />
              ))}
            </div>
          )}
        </section>
      ) : rows === null ? (
        <p className="text-sm text-faint">Loading…</p>
      ) : (
        rows.map((row) => (
          <section key={row.key} className="mb-8">
            <h2 className="label mb-3">{row.title}</h2>
            <div className="no-scrollbar flex gap-3 overflow-x-auto pb-2">
              {row.items.map((b) => (
                <Cover
                  key={b.asin}
                  book={b}
                  state={states[b.asin]}
                  onClick={() => setActive(b)}
                  className="w-32 flex-none sm:w-36"
                />
              ))}
            </div>
          </section>
        ))
      )}

      {active && (
        <AudiobookModal
          book={active}
          state={states[active.asin]}
          siloUrl={siloUrl}
          onState={(asin, s) => setStates((cur) => ({ ...cur, [asin]: s }))}
          onClose={() => setActive(null)}
        />
      )}
    </div>
  );
}
