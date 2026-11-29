/** Single source of truth for PUMPSHOT's company details (invoices, QR code, UI footer). */
export const COMPANY = {
  name: "PUMPSHOT GmbH",
  addressLines: ["Sallet 6", "4762 St. Willibald", "Österreich"],
  uid: "ATU82402026",
  contactPerson: "Fabian Flotzinger",
  email: "office@pumpshot.at",
  phone: "06503903663",
  phoneIntl: "+436503903663",
  phoneDisplay: "+43 650 3903663",
  website: "pumpshotenergy.com",
  court: "Landesgericht Ried",
  registerNumber: "FN658945M",
  taxNumber: "41356/4923",
  bank: "Raiffeisenbank",
  iban: "AT123445500005032271",
  bic: "RZOOAT2L455",
} as const;

export const COMPANY_ADDRESS = COMPANY.addressLines.join("\n");

/** "AT123445500005032271" → "AT12 3445 5000 0503 2271" */
export const formatIban = (iban: string): string => iban.replace(/(.{4})(?=.)/g, "$1 ");

export const PDF_FOOTER_LINES: readonly string[] = [
  `${COMPANY.name} · ${COMPANY.website} · ${COMPANY.addressLines.join(" · ")}`,
  `Tel: ${COMPANY.phone} · E-Mail: ${COMPANY.email} · Web: www.${COMPANY.website}`,
  `Amtsgericht: ${COMPANY.court} · FN-Nr.: ${COMPANY.registerNumber} · USt-ID: ${COMPANY.uid} · St-Nr.: ${COMPANY.taxNumber}`,
  `Bank: ${COMPANY.bank} · IBAN: ${formatIban(COMPANY.iban)} · BIC: ${COMPANY.bic}`,
];
