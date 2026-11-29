export const PAYMENT_TYPES = ["Onlinezahlung", "Bar", "SumUp", "Überweisung", "Offen"] as const;
export type PaymentType = (typeof PAYMENT_TYPES)[number];

const PAYMENT_HINTS: Record<PaymentType, string> = {
  Onlinezahlung:
    "Die Zahlung wurde bereits per Onlinezahlung beglichen. Bitte keinen weiteren Betrag überweisen.",
  Bar: "Die Zahlung wurde bar entgegengenommen.",
  SumUp: "Die Zahlung wurde per Kartenzahlung (SumUp) abgewickelt.",
  Überweisung:
    "Bitte überweisen Sie den Gesamtbetrag innerhalb von 7 Tagen auf das unten angegebene Konto.",
  Offen:
    "Der Betrag ist noch offen. Bitte begleichen Sie die Rechnung innerhalb der angegebenen Frist.",
};

const COMMON_HINT =
  "Sofern nicht anders angegeben, entspricht das Lieferdatum dem Rechnungsdatum.\n" +
  "Es gelten unsere Allgemeinen Geschäftsbedingungen (AGB).\n" +
  "Mit Entgegennahme der Ware erkennen Sie den Eigentumsvorbehalt bis zur vollständigen Bezahlung an.";

export function buildHint(paymentType: string): string {
  const special = PAYMENT_HINTS[paymentType as PaymentType] ?? "";
  return `${special}\n\n${COMMON_HINT}`;
}

/** Today's date as shown on invoices (d.m.yyyy, Austrian time). */
export function formatInvoiceDate(date: Date = new Date()): string {
  return date.toLocaleDateString("de-AT", { timeZone: "Europe/Vienna" });
}
