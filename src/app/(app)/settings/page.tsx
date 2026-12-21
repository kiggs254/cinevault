"use client";

import { useEffect, useState } from "react";
import { Save, Plug, Loader2, Check, X, Sparkles, DownloadCloud, HardDrive, Clapperboard, Bell, Link2 } from "lucide-react";
import { jsonFetch } from "@/lib/client";

type Settings = Record<string, string | number | boolean>;
type SecretsSet = Record<string, boolean>;

type Field =
  | { k: string; label: string; type: "text" | "url" | "number"; placeholder?: string }
  | { k: string; label: string; type: "secret"; placeholder?: string }
  | { k: string; label: string; type: "select"; options: string[] }
  | { k: string; label: string; type: "toggle" };

type TabKey = "ai" | "downloads" | "storage" | "media" | "notifications";

interface Section {
  group: TabKey;
  title: string;
  desc: string;
  test?: string;
  /** Extra one-shot buttons rendered beside "Test" (same POST /api/settings targets). */
  actions?: { key: string; label: string }[];
  fields: Field[];
}

const SECTIONS: Section[] = [
  {
    group: "ai",
    title: "AI Providers",
    desc: "Moonshot (Kimi) handles reasoning; MiMo handles cheap classification. Both are OpenAI-compatible.",
    test: "ai",
    fields: [
      { k: "moonshotApiKey", label: "Moonshot API key", type: "secret" },
      { k: "moonshotBaseUrl", label: "Moonshot base URL", type: "url" },
      { k: "moonshotModel", label: "Moonshot model", type: "text", placeholder: "kimi-k2.5" },
      { k: "mimoApiKey", label: "MiMo API key", type: "secret" },
      { k: "mimoBaseUrl", label: "MiMo base URL", type: "url" },
      { k: "mimoModel", label: "MiMo model", type: "text", placeholder: "mimo-v2.5-pro" },
      { k: "aiPrimary", label: "Primary provider (auto / moonshot / mimo)", type: "select", options: ["auto", "moonshot", "mimo"] },
    ],
  },
  {
    group: "downloads",
    title: "Torrent Engine",
    desc: "qBittorrent Web API. On the same Docker network use http://qbittorrent:8080.",
    test: "qbit",
    fields: [
      { k: "qbitUrl", label: "qBittorrent URL", type: "url", placeholder: "http://qbittorrent:8080" },
      { k: "qbitUser", label: "Username", type: "text", placeholder: "admin" },
      { k: "qbitPassword", label: "Password", type: "secret" },
    ],
  },
  {
    group: "downloads",
    title: "Indexers",
    desc: "Prowlarr aggregates your torrent indexers. Use http://prowlarr:9696 on the Docker network.",
    test: "prowlarr",
    fields: [
      { k: "prowlarrUrl", label: "Prowlarr URL", type: "url", placeholder: "http://prowlarr:9696" },
      { k: "prowlarrApiKey", label: "Prowlarr API key", type: "secret" },
    ],
  },
  {
    group: "storage",
    title: "Storage (Contabo S3)",
    desc: "S3-compatible object storage. Path-style addressing is used automatically.",
    test: "s3",
    fields: [
      { k: "s3Endpoint", label: "Endpoint", type: "url", placeholder: "https://eu2.contabostorage.com" },
      { k: "s3Region", label: "Region", type: "text", placeholder: "default" },
      { k: "s3Bucket", label: "Bucket", type: "text", placeholder: "media" },
      { k: "s3AccessKeyId", label: "Access key ID", type: "text" },
      { k: "s3SecretAccessKey", label: "Secret access key", type: "secret" },
      { k: "s3PublicUrl", label: "Public base URL (optional)", type: "url" },
      { k: "s3BasePrefix", label: "Base folder (all downloads go here)", type: "text" },
      { k: "tmdbApiKey", label: "TMDB API key (posters + recommendations)", type: "secret" },
    ],
  },
  {
    group: "media",
    title: "Jellyfin (watch history)",
    desc: "Reads what you watch to power recommendations, auto-follow, and retention. On the same Docker network use http://jellyfin:8096.",
    test: "jellyfin",
    actions: [
      { key: "repairMedia", label: "Fix missing episodes" },
      { key: "rescan", label: "Rescan library" },
      { key: "jellyfinLink", label: "Add request link" },
    ],
    fields: [
      { k: "jellyfinUrl", label: "Jellyfin URL (internal)", type: "url", placeholder: "http://jellyfin:8096" },
      { k: "jellyfinPublicUrl", label: "Jellyfin public URL (shown to members, Play links)", type: "url", placeholder: "https://jellyfin.example.com" },
      { k: "jellyfinApiKey", label: "Jellyfin API key", type: "secret" },
      { k: "jellyfinUserId", label: "User ID (optional — first user if blank)", type: "text" },
      { k: "autoFollowFromJellyfin", label: "Auto-follow shows I'm watching", type: "toggle" },
    ],
  },
  {
    group: "media",
    title: "Silo (audiobooks + rescan on download)",
    desc: "When a download finishes, is removed or gets subtitles, Silo rescans just that season or movie folder, so new titles appear within a couple of minutes. Audiobooks are played there. Needs a Silo admin API key (sa_…). On the same Docker network use http://silo:8080.",
    test: "silo",
    fields: [
      { k: "siloUrl", label: "Silo URL (internal)", type: "url", placeholder: "http://silo:8080" },
      { k: "siloPublicUrl", label: "Silo public URL (Listen links)", type: "url", placeholder: "https://silo.example.com" },
      { k: "siloApiKey", label: "Silo admin API key", type: "secret" },
      { k: "siloMediaRoot", label: "Media folder as Silo sees it", type: "text", placeholder: "/mnt/media" },
    ],
  },
  {
    group: "media",
    title: "Requests from Moonfin (Seerr)",
    desc: "Members request from the Moonfin app: its search reaches Seerr through the Moonbase plugin in Jellyfin, and Seerr's webhook hands each request to Cinevault to download into that member's library. Seerr runs privately beside Jellyfin with no Radarr/Sonarr (use http://seerr:5055). Point Seerr's Webhook notification at /api/integrations/seerr on this app, with the Authorization header set to \"Bearer <webhook secret>\".",
    test: "seerr",
    actions: [{ key: "seerrSync", label: "Sync members to Seerr" }],
    fields: [
      { k: "seerrUrl", label: "Seerr URL (internal)", type: "url", placeholder: "http://seerr:5055" },
      { k: "seerrApiKey", label: "Seerr API key", type: "secret" },
      { k: "seerrWebhookSecret", label: "Webhook secret (Seerr sends it as the Authorization header)", type: "secret" },
    ],
  },
  {
    group: "media",
    title: "Subtitles",
    desc: "Members can request subtitles for a movie, a whole show, or a single season from its Library page. Optionally, finished downloads also get them automatically, and a background sweep backfills everything already in your library — switch those off to spend the providers' small daily quotas only on what people actually ask for. Subtitles are stored beside each video in S3 as \"<file>.en.srt\", which Jellyfin picks up with no plugin. Subtitles bundled inside a release are matched and renamed first (free); anything missing is fetched from SubDL and OpenSubtitles. A free SubDL key (subdl.com → account) carries the bulk work; OpenSubtitles is an optional second source with a small daily quota unless you add your username + password.",
    test: "subtitles",
    actions: [{ key: "fetchSubtitles", label: "Backfill now" }],
    fields: [
      { k: "subtitlesEnabled", label: "Subtitles (master switch — off disables requests too)", type: "toggle" },
      { k: "subtitlesAutoNew", label: "Automatically fetch subtitles for new downloads", type: "toggle" },
      { k: "subtitlesAutoSweep", label: "Automatically backfill the existing library in the background", type: "toggle" },
      { k: "subtitleLanguages", label: "Languages (comma-separated, e.g. en,sw)", type: "text", placeholder: "en" },
      { k: "subtitlesHearingImpaired", label: "Prefer hearing-impaired (SDH) subtitles", type: "toggle" },
      { k: "subdlApiKey", label: "SubDL API key", type: "secret" },
      { k: "opensubtitlesApiKey", label: "OpenSubtitles API key (optional)", type: "secret" },
      { k: "opensubtitlesUsername", label: "OpenSubtitles username (raises the daily quota)", type: "text" },
      { k: "opensubtitlesPassword", label: "OpenSubtitles password", type: "secret" },
    ],
  },
  {
    group: "downloads",
    title: "TorBox (debrid)",
    desc: "Optional but recommended. With a TorBox API key, downloads go through TorBox first — instant when the release is cached, and no seeders/stalls/re-sourcing either way. Falls back to qBittorrent automatically when TorBox can't fetch a release. Get your key at torbox.app → Settings → API.",
    fields: [
      { k: "torboxApiKey", label: "TorBox API key", type: "secret" },
    ],
  },
  {
    group: "notifications",
    title: "Telegram bot",
    desc: "Chat with the agent and get push notifications for new episodes, discoveries, and completed downloads. Create a bot with @BotFather, then message it to link. Share with family by adding their IDs to the allow-list — they message the bot once and it replies with their ID.",
    test: "telegram",
    fields: [
      { k: "telegramBotToken", label: "Bot token", type: "secret" },
      { k: "telegramChatId", label: "Owner chat ID (auto-set on first message)", type: "text" },
      { k: "telegramAllowedIds", label: "Family access — allowed chat IDs (comma-separated)", type: "text" },
    ],
  },
  {
    group: "storage",
    title: "Storage lifecycle",
    desc: "Two safety nets — both re-downloadable on request and reference-counted (a shared file only leaves when its last holder does). Idle purge removes titles nobody has watched after the window below. The storage budget is a backstop: if usage still reaches it, the least-recently-used titles (watched ones first) are freed to make room. Budget 0 = backstop off.",
    fields: [
      { k: "autoDeleteIdle", label: "Auto-delete titles nobody has watched", type: "toggle" },
      { k: "idleDays", label: "Remove this many days after adding if still unwatched", type: "number" },
      { k: "maxStorageGB", label: "Storage budget (GB) — backstop; free the oldest when reached (0 = off)", type: "number" },
    ],
  },
  {
    group: "downloads",
    title: "Preferences",
    desc: "Defaults the AI uses when ranking and selecting releases.",
    fields: [
      { k: "preferredQuality", label: "Preferred quality", type: "select", options: ["2160p", "1080p", "720p", "480p", "any"] },
      { k: "minSeeders", label: "Minimum seeders", type: "number" },
      { k: "maxSizeGB", label: "Max size (GB)", type: "number" },
      { k: "deleteAfterUpload", label: "Delete local + torrent after S3 upload", type: "toggle" },
    ],
  },
];

const TABS: { key: TabKey; label: string; icon: typeof Sparkles }[] = [
  { key: "ai", label: "AI", icon: Sparkles },
  { key: "downloads", label: "Downloads", icon: DownloadCloud },
  { key: "storage", label: "Storage", icon: HardDrive },
  { key: "media", label: "Media", icon: Clapperboard },
  { key: "notifications", label: "Notifications", icon: Bell },
];

const DEFAULTS: Settings = {
  moonshotBaseUrl: "https://api.moonshot.ai/v1",
  moonshotModel: "kimi-k2.5",
  mimoBaseUrl: "https://api.xiaomimimo.com/v1",
  mimoModel: "mimo-v2.5-pro",
  s3Region: "default",
  s3BasePrefix: "moviehub",
  aiPrimary: "auto",
  preferredQuality: "1080p",
  minSeeders: 3,
  maxSizeGB: 25,
  deleteAfterUpload: true,
  autoFollowFromJellyfin: true,
  autoDeleteIdle: true,
  idleDays: 60,
  maxStorageGB: 0,
  subtitlesEnabled: true,
  subtitlesAutoNew: true,
  subtitlesAutoSweep: true,
  subtitleLanguages: "en",
  subtitlesHearingImpaired: false,
};

export default function SettingsPage() {
  const [settings, setSettings] = useState<Settings>(DEFAULTS);
  const [secretsSet, setSecretsSet] = useState<SecretsSet>({});
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState("");
  const [tests, setTests] = useState<Record<string, { ok?: boolean; msg?: string; busy?: boolean }>>({});
  const [tab, setTab] = useState<TabKey>("ai");

  useEffect(() => {
    (async () => {
      try {
        const d = await jsonFetch<{ settings: Settings; secretsSet: SecretsSet }>("/api/settings");
        setSettings({ ...DEFAULTS, ...d.settings });
        setSecretsSet(d.secretsSet);
      } catch {
        /* keep defaults */
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const set = (k: string, v: string | number | boolean) => {
    setSettings((s) => ({ ...s, [k]: v }));
    setSaved(false);
  };
  const setSecret = (k: string, v: string) => {
    setSecretInputs((s) => ({ ...s, [k]: v }));
    setSaved(false);
  };

  async function save() {
    setSaving(true);
    setSaved(false);
    setErr("");
    const payload: Record<string, unknown> = { ...settings };
    for (const [k, v] of Object.entries(secretInputs)) if (v.trim()) payload[k] = v.trim();
    try {
      const d = await jsonFetch<{ settings: Settings; secretsSet: SecretsSet }>("/api/settings", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      setSecretsSet(d.secretsSet);
      setSecretInputs({});
      setSaved(true);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function runTest(target: string) {
    setTests((t) => ({ ...t, [target]: { busy: true } }));
    try {
      const d = await jsonFetch<{ ok: boolean; message: string }>("/api/settings", {
        method: "POST",
        body: JSON.stringify({ target }),
      });
      setTests((t) => ({ ...t, [target]: { ok: d.ok, msg: d.message } }));
    } catch (e) {
      setTests((t) => ({ ...t, [target]: { ok: false, msg: (e as Error).message } }));
    }
  }

  function renderField(f: Field) {
    if (f.type === "secret") {
      const configured = secretsSet[f.k];
      return (
        <input
          type="password"
          className="input mono"
          autoComplete="new-password"
          placeholder={configured ? "•••••••••• configured" : "Not set"}
          value={secretInputs[f.k] ?? ""}
          onChange={(e) => setSecret(f.k, e.target.value)}
        />
      );
    }
    if (f.type === "select") {
      return (
        <select
          className="input"
          value={String(settings[f.k] ?? f.options[0])}
          onChange={(e) => set(f.k, e.target.value)}
        >
          {f.options.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      );
    }
    if (f.type === "toggle") {
      const on = !!settings[f.k];
      return (
        <button
          type="button"
          role="switch"
          aria-checked={on}
          onClick={() => set(f.k, !on)}
          className="flex items-center gap-2 text-sm text-ink"
        >
          <span
            className="relative inline-block h-6 w-11 shrink-0 rounded-full border border-border transition-colors"
            style={{ background: on ? "var(--color-accent)" : "var(--color-surface-2)" }}
          >
            <span
              className="absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform"
              style={{ transform: on ? "translateX(20px)" : "translateX(0)" }}
            />
          </span>
          {on ? "Enabled" : "Disabled"}
        </button>
      );
    }
    return (
      <input
        type={f.type === "number" ? "number" : "text"}
        className={`input ${f.type === "number" ? "mono" : ""}`}
        placeholder={f.placeholder}
        value={String(settings[f.k] ?? "")}
        onChange={(e) => set(f.k, f.type === "number" ? Number(e.target.value) : e.target.value)}
      />
    );
  }

  return (
    <div className="mx-auto max-w-4xl px-5 py-8 md:px-10">
      <header className="mb-8 flex items-end justify-between gap-4">
        <div>
          <p className="label">Configuration</p>
          <h1 className="text-5xl text-ink" style={{ fontFamily: "var(--font-display)" }}>
            Settings
          </h1>
        </div>
        <div className="flex items-center gap-3">
          {saved && <span className="text-sm text-success">Saved</span>}
          {err && <span className="text-sm text-danger">{err}</span>}
          <button className="btn btn-accent" onClick={save} disabled={saving || loading}>
            {saving ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />} Save
          </button>
        </div>
      </header>

      {loading ? (
        <p className="text-sm text-faint">Loading configuration…</p>
      ) : (
        <>
          <div className="mb-6 flex flex-wrap gap-2">
            {TABS.map(({ key, label, icon: Icon }) => (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={`inline-flex items-center gap-2 rounded-full border px-4 py-2 text-sm transition-colors ${
                  tab === key
                    ? "border-accent bg-accent/10 text-ink"
                    : "border-border text-muted hover:border-faint hover:text-ink"
                }`}
              >
                <Icon size={15} /> {label}
              </button>
            ))}
          </div>
          <div className="space-y-6">
            {SECTIONS.filter((s) => s.group === tab).map((section) => {
            const t = section.test ? tests[section.test] : undefined;
            // Results get a full-width line of their own below the header: these
            // messages carry detail worth reading (provider quota, backfill
            // progress) that a truncated chip beside the button used to hide.
            const results = [section.test, ...(section.actions ?? []).map((a) => a.key)]
              .filter((k): k is string => !!k)
              .map((k) => ({ key: k, r: tests[k] }))
              .filter((x) => x.r && !x.r.busy);
            return (
              <div key={section.title} className="panel p-6">
                <div className="mb-5 flex items-start justify-between gap-4">
                  <div>
                    <h2 className="text-lg font-semibold text-ink">{section.title}</h2>
                    <p className="mt-1 max-w-xl text-xs text-muted">{section.desc}</p>
                  </div>
                  {section.test && (
                    <div className="flex flex-none items-center gap-2">
                      <button
                        className="btn btn-ghost"
                        onClick={() => runTest(section.test!)}
                        disabled={t?.busy}
                      >
                        {t?.busy ? <Loader2 size={14} className="animate-spin" /> : <Plug size={14} />}
                        Test
                      </button>
                      {(section.actions ?? []).map((a) => {
                        const ta = tests[a.key];
                        return (
                          <button
                            key={a.key}
                            className="btn btn-ghost"
                            onClick={() => runTest(a.key)}
                            disabled={ta?.busy}
                          >
                            {ta?.busy ? <Loader2 size={14} className="animate-spin" /> : <Link2 size={14} />}
                            {a.label}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {results.length > 0 && (
                  <div className="mb-5 space-y-1.5">
                    {results.map(({ key, r }) => (
                      <p
                        key={key}
                        className="flex items-start gap-1.5 text-xs"
                        style={{ color: r!.ok ? "var(--color-success)" : "var(--color-danger)" }}
                      >
                        {r!.ok ? (
                          <Check size={13} className="mt-0.5 flex-none" />
                        ) : (
                          <X size={13} className="mt-0.5 flex-none" />
                        )}
                        <span className="break-words">{r!.msg}</span>
                      </p>
                    ))}
                  </div>
                )}

                <div className="grid gap-4 sm:grid-cols-2">
                  {section.fields.map((f) => (
                    <div key={f.k} className={f.type === "toggle" ? "sm:col-span-2" : ""}>
                      <label className="label mb-1.5 block">{f.label}</label>
                      {renderField(f)}
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
            <p className="pb-10 text-xs text-faint">
              Tip: “Test” checks the currently <span className="text-muted">saved</span> configuration —
              save first, then test. Save applies to every tab.
            </p>
          </div>
        </>
      )}
    </div>
  );
}
