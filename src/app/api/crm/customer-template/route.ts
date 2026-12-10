import { NextResponse } from "next/server";
import * as XLSX from "xlsx";
import { getSessionUserFromRequest } from "@/lib/request-auth";

export const runtime = "nodejs";

const commonHeaders = [
  "Kundentyp",
  "Vertriebseinheit",
  "Kundenname",
  "Telefon",
  "Direktwahl/Mobil",
  "Weitere Telefonnummern",
  "E-Mail",
  "Straße und Hausnummer",
  "PLZ",
  "Ort",
  "Land",
  "Notiz",
];

export async function GET(request: Request) {
  const sessionUser = getSessionUserFromRequest(request);
  if (!sessionUser) {
    return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  }

  const type = new URL(request.url).searchParams.get("type") || "firma";
  if (type !== "firma" && type !== "privat") {
    return NextResponse.json({ error: "Ungültiger Vorlagentyp." }, { status: 400 });
  }
  const isCompany = type === "firma";
  const customerHeaders = [
    ...commonHeaders.slice(0, 3),
    ...(isCompany ? ["Ansprechpartner"] : ["Geburtsdatum"]),
    ...commonHeaders.slice(3, 7),
    ...(isCompany ? ["Website", "Branche"] : []),
    ...commonHeaders.slice(7, -1),
    ...(isCompany ? ["Handelsregisternummer", "Registergericht", "Gründungsjahr", "Mitarbeiterzahl", "Umsatzsteuer-ID"] : []),
    "Notiz",
  ];

  const workbook = XLSX.utils.book_new();
  const customers = XLSX.utils.aoa_to_sheet([customerHeaders]);
  customers["!cols"] = customerHeaders.map((header) => ({ wch: Math.max(18, header.length + 2) }));
  XLSX.utils.book_append_sheet(workbook, customers, "Kunden");

  const instructions = XLSX.utils.aoa_to_sheet([
    ["Hinweis", "Beschreibung"],
    ["Kundentyp", `Pflichtfeld. Trage in jeder Kundenzeile „${isCompany ? "Firma" : "Privatkunde"}“ ein.`],
    ["Kundenname", `Pflichtfeld. ${isCompany ? "Firmenname" : "Vor- und Nachname"} des Kunden.`],
    ["Vertriebseinheit", sessionUser.role === "master" ? "Optional: Agentur-Duic oder BarmeniaGothaer." : "Optional: EIGENE. Kunden werden dem eigenen Benutzer zugeordnet."],
    ["Weitere Telefonnummern", "Mehrere Telefonnummern können durch Semikolon getrennt werden."],
    ...(!isCompany ? [["Geburtsdatum", "Als Excel-Datum oder als Text im Format TT.MM.JJJJ bzw. JJJJ-MM-TT eingeben."]] : []),
    ["Telefon und PLZ", "Als Text eingeben, damit führende Nullen erhalten bleiben."],
    ["Import", "Eine Zeile entspricht einem Kunden. Kundendaten werden nur gespeichert, wenn alle Kundenzeilen gültig sind."],
  ]);
  instructions["!cols"] = [{ wch: 24 }, { wch: 100 }];
  XLSX.utils.book_append_sheet(workbook, instructions, "Hinweise");

  const file = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
  return new NextResponse(file, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="gloria-${isCompany ? "firmenkunden" : "privatkunden"}-vorlage.xlsx"`,
      "Cache-Control": "private, no-store",
    },
  });
}
