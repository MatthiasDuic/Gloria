import { NextResponse } from "next/server";
import { AI_CONFIG } from "@/lib/ai-config";
import { getSessionUserFromRequest } from "@/lib/request-auth";
import { isSharedCampaignTopic } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const FIELDS = {
  callObjective: {
    label: "Auftrag für Gloria",
    rules: [
      "Der Auftrag beschreibt Thema, Ziel und Vorgehen. Gloria nutzt ihn als Orientierung, nicht als Skript.",
      "Der genannte Themenname wird am Telefon als Gesprächsanlass gesprochen; er soll kurz, verständlich und für Kunden neutral sein.",
      "Gloria darf nichts versprechen oder erfinden und akzeptiert ein Nein respektvoll.",
      "Es gibt genau zwei Terminarten: Beim Kunden vor Ort und digital per Microsoft Teams. Weitere Terminarten (z. B. Büro) nur, wenn der Text sie ausdrücklich verlangt.",
      "Mehrdeutige, widersprüchliche oder zu lange Vorgaben sowie mehrere Hauptfragen gleichzeitig vermeiden.",
    ],
  },
  conversationGuardrails: {
    label: "Verbindliche Gesprächsregeln",
    rules: [
      "Die Regeln gelten für das ganze Gespräch. Sie müssen eindeutig, kurz und widerspruchsfrei sein.",
      "Sie dürfen Transparenz (Gloria ist eine KI), Datenschutz, Freiwilligkeit und das Respektieren eines Neins nicht aufheben.",
      "Gloria stellt immer nur eine Hauptfrage zur Zeit und hält Dialogzüge kurz.",
      "Inhaltliche Vorgaben des Nutzers (Themenschwerpunkt, Argumentationslinie, Tonalität, Zielgruppe) sind sein ausdrücklicher Wunsch und bleiben inhaltlich erhalten. Dazu gehört z. B. 'Fokus durchgehend auf steigende Gesundheitskosten legen'. Diese Zeilen werden nie gelöscht; höchstens präziser formuliert, damit Gloria sie besser umsetzt.",
      "Der Terminablauf ist fest im System eingebaut und läuft automatisch: Gloria bietet nur tatsächlich freie Kalendertermine an (nie erfundene), nennt immer genau zwei Terminoptionen mit unterschiedlichen Wochentagen und mindestens zwei Tagen Abstand, fragt zuerst nach Vormittag/Nachmittag, akzeptiert andere Wunschzeiträume und fragt Terminart (vor Ort oder Teams) selbst ab. Nur Zeilen, die genau das wiederholen, sind überflüssig; Zeilen, die davon abweichen (z. B. andere Terminarten, feste Uhrzeiten), werden ignoriert.",
    ],
  },
  preparationQuestions: {
    label: "Fragen nach bestätigtem Termin",
    rules: [
      "Der Worker liest jede Zeile wörtlich als Frage vor. Jede Zeile muss eine direkt sprechbare Frage sein, eine Frage pro Zeile.",
      "Anweisungen oder interne Hinweise (z. B. 'Terminart klären', 'keine erneute Terminwahl', 'nur einmal erfragen') dürfen NICHT in dieser Liste stehen, weil Gloria sie sonst laut vorliest.",
      "Fragen zu Adresse, Parken oder Anfahrt gelten nur für Termine beim Kunden vor Ort und werden bei digitalen Terminen automatisch übersprungen.",
      "Gesundheitsdaten nur nach ausdrücklicher Einwilligung erfragen; höchstens wenige, kurze Fragen.",
      "Die Fragen kommen erst nach der Terminbestätigung; die Terminart und den Termin selbst erfragt der Worker bereits.",
    ],
  },
} as const;

type FieldKey = keyof typeof FIELDS;

type Suggestion = { quote: string; problem: string; replacement: string };

export async function POST(request: Request) {
  const sessionUser = getSessionUserFromRequest(request);
  if (!sessionUser) {
    return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  }

  const body = (await request.json().catch(() => ({}))) as { topic?: unknown; field?: unknown; text?: unknown };
  const topic = typeof body.topic === "string" ? body.topic.trim().slice(0, 120) : "";
  const text = typeof body.text === "string" ? body.text.slice(0, 5000) : "";
  const field = typeof body.field === "string" && body.field in FIELDS ? (body.field as FieldKey) : null;
  if (!topic || !field) {
    return NextResponse.json({ error: "Thema oder Feld fehlt." }, { status: 400 });
  }
  if (!text.trim()) {
    return NextResponse.json({ error: "Das Textfeld ist leer." }, { status: 400 });
  }
  if (isSharedCampaignTopic(topic) && sessionUser.role !== "master") {
    return NextResponse.json({ error: "Diese gemeinsame Kampagne kann nur der Master bearbeiten." }, { status: 403 });
  }

  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    return NextResponse.json({ error: "Die KI-Prüfung ist derzeit nicht verfügbar." }, { status: 503 });
  }

  const config = FIELDS[field];
  const system = [
    "Du prüfst den Text eines Kampagnen-Einstellungsfelds für Gloria, eine deutsche KI-Telefonassistentin (Realtime-Sprachmodell mit fester Worker-Steuerung für Terminwahl, Terminart und Fragen nach dem Termin).",
    `Feld: ${config.label}.`,
    "Maßgebliche Regeln für dieses Feld:",
    ...config.rules.map((rule) => `- ${rule}`),
    "Finde nur echte, konkrete Schwachstellen (höchstens 6). Ändere nichts, was in Ordnung ist. Schreibe nicht den ganzen Text um.",
    "Der Nutzer entscheidet über Inhalt und Schwerpunkt seiner Kampagne. Stelle seine inhaltlichen Wünsche nie in Frage und streiche sie nicht. Melde nur Stellen, bei denen Gloria den Wunsch so wahrscheinlich falsch oder gar nicht umsetzt (unklar, widersprüchlich, nicht sprechbar, doppelt, nicht erfüllbar). Spekulative Bedenken wie 'könnte kollidieren' oder 'könnte den Dialog einschränken' sind verboten.",
    "Bevorzuge immer eine Umformulierung, die den Wunsch erhält und besser umsetzbar macht. Ein leerer 'replacement' ist nur erlaubt, wenn die Passage sachlich überflüssig ist, weil das System es ohnehin automatisch tut, oder wenn sie nachweislich nicht funktionieren kann; das muss in 'problem' genau so benannt werden.",
    "Für jede Schwachstelle gib an: 'quote' = eine wörtlich im Text vorkommende Passage (exakt kopiert, möglichst kurz, höchstens eine Zeile oder ein Satz), 'problem' = Begründung auf Deutsch in ein bis zwei Sätzen: genau erklären, WARUM die Stelle im Gespräch nicht gut funktioniert und WAS die Änderung bewirkt (nicht nur dass etwas 'kollidiert'), 'replacement' = Ersatztext für genau diese Passage. Ist die Passage zu löschen, ist 'replacement' ein leerer String.",
    "Die 'problem'-Begründung richtet sich an Vertriebsmitarbeiter ohne technisches Wissen. Verwende nie Begriffe wie 'Worker' oder 'Worker-Steuerung'. Erkläre konkret, was Gloria an dieser Stelle von sich aus tut (z. B. 'Gloria bietet automatisch immer zwei freie Termine an – diese Zeile ist daher überflüssig und kann entfallen') oder warum die Formulierung im Gespräch Probleme macht (z. B. 'würde wörtlich vorgelesen').",
    "Ist der Text in Ordnung, gib eine leere Liste zurück.",
  ].join("\n");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 40000);
  try {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: AI_CONFIG.chatModel,
        temperature: 0.2,
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "field_review",
            strict: true,
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["suggestions"],
              properties: {
                suggestions: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["quote", "problem", "replacement"],
                    properties: {
                      quote: { type: "string" },
                      problem: { type: "string" },
                      replacement: { type: "string" },
                    },
                  },
                },
              },
            },
          },
        },
        messages: [
          { role: "system", content: system },
          { role: "user", content: `Kampagne: ${topic}\n\nText:\n${text}` },
        ],
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      return NextResponse.json({ error: "Die KI-Prüfung ist fehlgeschlagen. Bitte später erneut versuchen." }, { status: 502 });
    }
    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    const parsed = typeof content === "string" ? (JSON.parse(content) as { suggestions?: Suggestion[] }) : {};
    const seen = new Set<string>();
    const suggestions = (parsed.suggestions || [])
      .filter((entry) =>
        typeof entry?.quote === "string"
        && entry.quote.length > 0
        && text.includes(entry.quote)
        && typeof entry.problem === "string"
        && typeof entry.replacement === "string"
        && entry.replacement !== entry.quote
        && !seen.has(entry.quote)
        && seen.add(entry.quote),
      )
      .slice(0, 6);
    return NextResponse.json({ suggestions });
  } catch {
    return NextResponse.json({ error: "Die KI-Prüfung ist fehlgeschlagen. Bitte später erneut versuchen." }, { status: 502 });
  } finally {
    clearTimeout(timeout);
  }
}
