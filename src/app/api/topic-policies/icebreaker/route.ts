import { NextResponse } from "next/server";
import { AI_CONFIG } from "@/lib/ai-config";
import { getSessionUserFromRequest } from "@/lib/request-auth";
import { isSharedCampaignTopic } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const FALLBACKS = [
  "Als KI verspreche ich: Heute keine Weltherrschaft.",
  "Ich bin zwar eine KI, aber ich verspreche, mich kurz zu fassen.",
  "Keine Sorge, ich bin eine KI, die auch ohne Kaffee freundlich bleibt.",
  "Als KI habe ich heute nur eine Mission: Ihre Zeit nicht zu verschwenden.",
];

export async function POST(request: Request) {
  const sessionUser = getSessionUserFromRequest(request);
  if (!sessionUser) {
    return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  }

  const body = (await request.json().catch(() => ({}))) as { topic?: unknown; current?: unknown };
  const topic = typeof body.topic === "string" ? body.topic.trim().slice(0, 120) : "";
  const current = typeof body.current === "string" ? body.current.trim().slice(0, 300) : "";
  if (!topic) {
    return NextResponse.json({ error: "Thema fehlt." }, { status: 400 });
  }
  if (isSharedCampaignTopic(topic) && sessionUser.role !== "master") {
    return NextResponse.json({ error: "Diese gemeinsame Kampagne kann nur der Master bearbeiten." }, { status: 403 });
  }

  const pickFallback = () => {
    const options = FALLBACKS.filter((entry) => entry !== current);
    return options[Math.floor(Math.random() * options.length)];
  };

  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    return NextResponse.json({ icebreaker: pickFallback(), source: "fallback" });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: AI_CONFIG.chatModel,
        temperature: 0.9,
        messages: [
          {
            role: "system",
            content:
              "Du formulierst genau einen kurzen, harmlosen, sympathischen deutschen Eisbrecher-Satz für den Beginn eines Telefonats, gesprochen von Gloria, einer KI-Assistentin. Der Satz darf humorvoll auf die KI-Rolle anspielen, muss höflich und seriös sein und darf keine Kritik, Politik oder Anspielung auf Gesundheit, Alter oder Krankheit enthalten. Maximal 20 Wörter, ein Satz, keine Anführungszeichen, keine Begrüßung, keine Frage.",
          },
          {
            role: "user",
            content: `Kampagnenthema: ${topic}${current ? `\nBisheriger Satz (bitte etwas Anderes): ${current}` : ""}`,
          },
        ],
      }),
      signal: controller.signal,
    });
    const data = response.ok ? await response.json() : null;
    const text = typeof data?.choices?.[0]?.message?.content === "string"
      ? data.choices[0].message.content.replace(/\s+/g, " ").replace(/^["„“]+|["“”]+$/g, "").trim()
      : "";
    if (!text || text.length > 200) {
      return NextResponse.json({ icebreaker: pickFallback(), source: "fallback" });
    }
    return NextResponse.json({ icebreaker: text, source: "ai" });
  } catch {
    return NextResponse.json({ icebreaker: pickFallback(), source: "fallback" });
  } finally {
    clearTimeout(timeout);
  }
}
