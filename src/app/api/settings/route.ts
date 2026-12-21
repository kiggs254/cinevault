import { NextResponse } from "next/server";
import { getConfig, getMaskedConfig, saveConfig } from "@/lib/config";
import { QbClient } from "@/lib/torrent/qbittorrent";
import { ProwlarrClient } from "@/lib/indexers/prowlarr";
import { bucketReachable, makeS3 } from "@/lib/storage/s3";
import { providerFor } from "@/lib/llm/providers";
import { tgApi, sendMessage } from "@/lib/telegram/client";
import { siloScanStatus } from "@/lib/silo/scan";
import { setJellyfinRequestLink, triggerLibraryScan } from "@/lib/jellyfin/admin";
import { repairMislabeledMedia } from "@/lib/service/downloads";
import { checkSubtitleProviders, pendingSubtitleCount } from "@/lib/subtitles/service";
import { enqueueJob } from "@/lib/queue";
import { seerrReady, seerrStatus } from "@/lib/seerr/client";
import { syncSeerrUsers } from "@/lib/seerr/service";
import { getSessionUser, isAdmin } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED_SETTINGS = new Set([
  "aiPrimary",
  "moonshotBaseUrl", "moonshotModel", "mimoBaseUrl", "mimoModel",
  "qbitUrl", "qbitUser",
  "prowlarrUrl",
  "s3Endpoint", "s3Region", "s3Bucket", "s3AccessKeyId", "s3PublicUrl", "s3BasePrefix",
  "preferredQuality", "minSeeders", "maxSizeGB", "deleteAfterUpload",
  "jellyfinUrl", "jellyfinPublicUrl", "jellyfinUserId", "telegramChatId", "telegramAllowedIds",
  "autoDeleteWatched", "retentionDays", "autoDeleteIdle", "idleDays", "maxStorageGB", "autoFollowFromJellyfin",
  "registrationEnabled", "registrationCode",
  "subtitlesEnabled", "subtitlesAutoNew", "subtitlesAutoSweep",
  "subtitleLanguages", "subtitlesHearingImpaired", "opensubtitlesUsername",
  "seerrUrl",
  "siloUrl", "siloPublicUrl", "siloMediaRoot",
]);
const ALLOWED_SECRETS = new Set([
  "moonshotApiKey", "mimoApiKey", "qbitPassword", "prowlarrApiKey", "s3SecretAccessKey", "tmdbApiKey",
  "jellyfinApiKey", "telegramBotToken", "torboxApiKey",
  "subdlApiKey", "opensubtitlesApiKey", "opensubtitlesPassword",
  "seerrApiKey", "seerrWebhookSecret",
  "siloApiKey",
]);

/** Settings are admin-only. */
async function guardAdmin(): Promise<NextResponse | null> {
  const user = await getSessionUser();
  if (!isAdmin(user)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  return null;
}

export async function GET() {
  const denied = await guardAdmin();
  if (denied) return denied;
  const config = await getMaskedConfig();
  return NextResponse.json(config, { headers: { "Cache-Control": "no-store" } });
}

export async function PUT(req: Request) {
  const denied = await guardAdmin();
  if (denied) return denied;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (ALLOWED_SECRETS.has(k) || ALLOWED_SETTINGS.has(k)) patch[k] = v;
  }
  if ("minSeeders" in patch) patch.minSeeders = Number(patch.minSeeders) || 0;
  if ("maxSizeGB" in patch) patch.maxSizeGB = Number(patch.maxSizeGB) || 0;
  if ("deleteAfterUpload" in patch) patch.deleteAfterUpload = Boolean(patch.deleteAfterUpload);
  if ("autoDeleteWatched" in patch) patch.autoDeleteWatched = Boolean(patch.autoDeleteWatched);
  if ("autoFollowFromJellyfin" in patch) patch.autoFollowFromJellyfin = Boolean(patch.autoFollowFromJellyfin);
  if ("registrationEnabled" in patch) patch.registrationEnabled = Boolean(patch.registrationEnabled);
  if ("retentionDays" in patch) patch.retentionDays = Math.max(1, Number(patch.retentionDays) || 30);
  if ("autoDeleteIdle" in patch) patch.autoDeleteIdle = Boolean(patch.autoDeleteIdle);
  if ("idleDays" in patch) patch.idleDays = Math.max(1, Number(patch.idleDays) || 60);
  if ("maxStorageGB" in patch) patch.maxStorageGB = Math.max(0, Number(patch.maxStorageGB) || 0);
  if ("subtitlesEnabled" in patch) patch.subtitlesEnabled = Boolean(patch.subtitlesEnabled);
  if ("subtitlesAutoNew" in patch) patch.subtitlesAutoNew = Boolean(patch.subtitlesAutoNew);
  if ("subtitlesAutoSweep" in patch) patch.subtitlesAutoSweep = Boolean(patch.subtitlesAutoSweep);
  if ("subtitlesHearingImpaired" in patch) {
    patch.subtitlesHearingImpaired = Boolean(patch.subtitlesHearingImpaired);
  }

  await saveConfig(patch);
  const config = await getMaskedConfig();
  return NextResponse.json(config);
}

export async function POST(req: Request) {
  const denied = await guardAdmin();
  if (denied) return denied;
  const body = (await req.json().catch(() => ({}))) as { target?: string };
  const cfg = await getConfig();

  try {
    switch (body.target) {
      case "qbit": {
        const version = await new QbClient(cfg.qbit).version();
        return NextResponse.json({ ok: true, message: `qBittorrent ${version}` });
      }
      case "prowlarr": {
        const ok = await new ProwlarrClient(cfg.prowlarr).health();
        return NextResponse.json({ ok, message: ok ? "Prowlarr healthy" : "Prowlarr unhealthy" });
      }
      case "s3": {
        if (!cfg.s3.bucket) throw new Error("Bucket not set");
        const ok = await bucketReachable(makeS3(cfg.s3), cfg.s3.bucket);
        return NextResponse.json({
          ok,
          message: ok ? `Bucket "${cfg.s3.bucket}" reachable` : "Bucket unreachable",
        });
      }
      case "ai": {
        const p = await providerFor("reason");
        await p.client.chat.completions.create({
          model: p.model,
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 1,
        });
        return NextResponse.json({ ok: true, message: `${p.name} (${p.model}) reachable` });
      }
      case "jellyfin": {
        if (!cfg.jellyfin.url || !cfg.jellyfin.apiKey) throw new Error("Jellyfin URL + API key required");
        const base = cfg.jellyfin.url.replace(/\/+$/, "");
        const res = await fetch(`${base}/System/Info?api_key=${cfg.jellyfin.apiKey}`);
        if (!res.ok) throw new Error(`Jellyfin returned ${res.status}`);
        const info = (await res.json()) as { Version?: string; ServerName?: string };
        return NextResponse.json({ ok: true, message: `${info.ServerName ?? "Jellyfin"} ${info.Version ?? ""}`.trim() });
      }
      case "silo": {
        return NextResponse.json(await siloScanStatus(cfg.silo));
      }
      case "telegram": {
        if (!cfg.telegram.botToken) throw new Error("Bot token required");
        const me = await tgApi<{ username?: string }>(cfg.telegram.botToken, "getMe");
        if (!me) throw new Error("Invalid bot token");
        if (cfg.telegram.chatId) {
          await sendMessage(cfg.telegram.botToken, cfg.telegram.chatId, "✅ Cinevault is connected to this chat.");
        }
        return NextResponse.json({
          ok: true,
          message: `Bot @${me.username}${cfg.telegram.chatId ? " — test message sent" : " — now message the bot to link your chat"}`,
        });
      }
      case "repairMedia": {
        const { fixed, removed } = await repairMislabeledMedia();
        const parts: string[] = [];
        if (fixed) parts.push(`renamed ${fixed} video(s)`);
        if (removed) parts.push(`removed ${removed} junk file(s)`);
        return NextResponse.json({
          ok: true,
          message: parts.length
            ? `${parts.join(" + ")} + triggered a Jellyfin scan`
            : "Library looks clean — nothing to fix",
        });
      }
      case "subtitles": {
        return NextResponse.json(await checkSubtitleProviders());
      }
      case "fetchSubtitles": {
        if (!cfg.subtitles.enabled) {
          return NextResponse.json({ ok: false, message: "Auto-subtitles are switched off" });
        }
        const { pending, total } = await pendingSubtitleCount();
        if (pending === 0) {
          return NextResponse.json({
            ok: true,
            message: `All ${total} title(s) already have ${cfg.subtitles.languages.join(", ")}`,
          });
        }
        // The sweep runs on the worker in bounded batches and chains itself until
        // the backlog is clear, so this just kicks off the first one.
        await enqueueJob("subtitle-backfill");
        return NextResponse.json({
          ok: true,
          message: `Backfilling ${pending} of ${total} title(s) — runs in the background`,
        });
      }
      case "seerr": {
        if (!seerrReady(cfg.seerr)) throw new Error("Seerr URL + API key required");
        const st = await seerrStatus(cfg.seerr);
        const hook = cfg.seerr.webhookSecret ? "webhook secret set" : "⚠ no webhook secret — Seerr can't reach Cinevault";
        return NextResponse.json({ ok: !!cfg.seerr.webhookSecret, message: `Seerr ${st.version ?? ""} reachable · ${hook}` });
      }
      case "seerrSync": {
        if (!seerrReady(cfg.seerr)) throw new Error("Seerr URL + API key required");
        const { imported, latestHiddenFor } = await syncSeerrUsers();
        const parts = [imported ? `added ${imported} member(s) to Seerr` : "every member is already in Seerr"];
        if (latestHiddenFor) parts.push(`hid the Request library from "Recently added" for ${latestHiddenFor}`);
        return NextResponse.json({ ok: true, message: parts.join("; ") });
      }
      case "rescan": {
        if (!cfg.jellyfin.url || !cfg.jellyfin.apiKey) throw new Error("Jellyfin URL + API key required");
        const scan = await triggerLibraryScan(cfg.jellyfin);
        return NextResponse.json({
          ok: true,
          message: scan.started
            ? "Jellyfin library scan started"
            : `A Jellyfin scan is already running${scan.progress != null ? ` (${scan.progress}%)` : ""} — left it going rather than restarting it`,
        });
      }
      case "jellyfinLink": {
        if (!cfg.jellyfin.url || !cfg.jellyfin.apiKey) throw new Error("Jellyfin URL + API key required");
        const base = (cfg.appUrl ?? "").replace(/\/$/, "");
        if (!/^https?:\/\//i.test(base)) throw new Error("Set the app's public URL (APP_URL) first");
        const ok = await setJellyfinRequestLink(cfg.jellyfin, `${base}/search?from=jellyfin`);
        return NextResponse.json({
          ok,
          message: ok
            ? "Added “Request on Cinevault” to the Jellyfin login screen"
            : "Jellyfin didn't accept the change",
        });
      }
      default:
        return NextResponse.json({ error: "Unknown target" }, { status: 400 });
    }
  } catch (e) {
    return NextResponse.json({ ok: false, message: (e as Error).message }, { status: 200 });
  }
}
