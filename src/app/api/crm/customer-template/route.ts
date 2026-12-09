import { NextResponse } from "next/server";
import * as XLSX from "xlsx";
import { getSessionUserFromRequest } from "@/lib/request-auth";

export const runtime = "nodejs";

const customerHeaders = [
  "Kundentyp",
  "Vertriebseinheit",
  "Kundenname",
  "Ansprechpartner",
  "Geburtsdatum",
  "Telefon",
  "Direktwahl/Mobil",
  "Weitere Telefonnummern",
  "E-Mail",
  "Website",
  "Branche",
  "Gesamtadresse",
  "Straße und Hausnummer",
  "PLZ",
  "Ort",
  "Land",
  "Handelsregisternummer",
  "Registergericht",
  "Gründungsjahr",
  "Mitarbeiterzahl",
  "Umsatzsteuer-ID",
  "Produkte/Tarife",
  "Produktkategorie",
  "Produkt/Tarif",
  "Antragsstatus",
  "Erwartete Einheiten",
  "Erwartete Provision (EUR)",
  "Produktnotiz",
  "Notiz",
];

export async function GET(request: Request) {
  if (!getSessionUserFromRequest(request)) {
    return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  }

  const workbook = XLSX.utils.book_new();
  const customers = XLSX.utils.aoa_to_sheet([customerHeaders]);
  customers["!cols"] = customerHeaders.map((header) => ({ wch: Math.max(18, header.length + 2) }));
  XLSX.utils.book_append_sheet(workbook, customers, "Kunden");

  const instructions = XLSX.utils.aoa_to_sheet([
    ["Hinweis", "Beschreibung"],
    ["Kundentyp", "Pflichtfeld. Verwende exakt „Firma“ oder „Privatkunde“. Ungültige Werte werden abgewiesen."],
    ["Kundenname", "Pflichtfeld. Firmenname bei Firmenkunden, Vor- und Nachname bei Privatkunden."],
    ["Vertriebseinheit", "Optional: Agentur-Duic oder BarmeniaGothaer."],
    ["Produktdetails", "Produktkategorie, Produkt/Tarif, Antragsstatus, Einheiten, Provision und Produktnotiz können mehrfach und durch Semikolon getrennt angegeben werden. Die Werte werden positionsweise zugeordnet."],
    ["Antragsstatus", "Optional: Interessiert, Antrag gestellt, Aktiv / abgeschlossen oder Abgelehnt."],
    ["Mehrfachwerte", "Weitere Telefonnummern und Produkte/Tarife können durch Semikolon getrennt werden."],
    ["Geburtsdatum", "Excel-Datum oder ISO-Format JJJJ-MM-TT verwenden."],
    ["Import", "Eine Zeile entspricht einem Kunden. Kundendaten werden nur gespeichert, wenn alle Kundenzeilen gültig sind."],
  ]);
  instructions["!cols"] = [{ wch: 24 }, { wch: 100 }];
  XLSX.utils.book_append_sheet(workbook, instructions, "Hinweise");

  const file = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
  return new NextResponse(file, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": 'attachment; filename="gloria-kunden-vorlage.xlsx"',
      "Cache-Control": "private, no-store",
    },
  });
}
