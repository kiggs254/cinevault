import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/session";
import { rateLimit } from "@/lib/ratelimit";
import { ASIN_RE } from "@/lib/audiobooks/catalog";
import { AudiobookError, grabAudiobook } from "@/lib/service/audiobooks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Request one audiobook by its catalogue id. */
export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!(await rateLimit(`audiobook-request:${user.id}`, 20, 600))) {
    return NextResponse.json({ error: "That's a lot of requests at once. Try again in a few minutes." }, { status: 429 });
  }
  const b = (await req.json().catch(() => ({}))) as { asin?: unknown };
  if (typeof b.asin !== "string" || !ASIN_RE.test(b.asin)) {
    return NextResponse.json({ error: "Pick an audiobook first." }, { status: 400 });
  }
  try {
    const dl = await grabAudiobook(b.asin, user.id);
    return NextResponse.json({ id: dl.id, title: dl.title, state: dl.status === "COMPLETED" ? "ready" : "adding" });
  } catch (e) {
    if (e instanceof AudiobookError) return NextResponse.json({ error: e.message }, { status: e.status });
    console.error("[audiobooks] request:", (e as Error).message);
    return NextResponse.json({ error: "Couldn't add that audiobook just now. Try again in a moment." }, { status: 500 });
  }
}
