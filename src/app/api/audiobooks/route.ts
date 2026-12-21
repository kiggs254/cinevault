import { NextResponse } from "next/server";
import { getSessionUser, isAdmin } from "@/lib/session";
import { getConfig } from "@/lib/config";
import { rateLimit } from "@/lib/ratelimit";
import { browseAudiobooks, searchAudiobooks } from "@/lib/audiobooks/catalog";
import { audiobookStates } from "@/lib/service/audiobooks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Search the audiobook catalogue (`?q=`), or browse rows when there's no query. */
export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!(await rateLimit(`audiobooks:${user.id}`, 60, 60))) {
    return NextResponse.json({ error: "Too many searches. Wait a moment and try again." }, { status: 429 });
  }
  const q = (new URL(req.url).searchParams.get("q") ?? "").trim().slice(0, 120);
  const mine = isAdmin(user) ? null : user.id; // the admin's library is everyone's
  const headers = { "Cache-Control": "no-store" };
  try {
    const siloUrl = (await getConfig()).silo.publicUrl ?? null;
    if (q) {
      const results = await searchAudiobooks(q);
      return NextResponse.json({ results, states: await audiobookStates(results.map((b) => b.asin), mine), siloUrl }, { headers });
    }
    const rows = await browseAudiobooks();
    const asins = rows.flatMap((r) => r.items.map((b) => b.asin));
    return NextResponse.json({ rows, states: await audiobookStates(asins, mine), siloUrl }, { headers });
  } catch (e) {
    console.error("[audiobooks] catalogue:", (e as Error).message);
    return NextResponse.json({ error: "The audiobook catalogue isn't answering. Try again in a moment." }, { status: 502, headers });
  }
}
