import { jsPDF } from "jspdf";
import { autoTable } from "jspdf-autotable";
import QRCode from "qrcode";
import { COMPANY, PDF_FOOTER_LINES } from "./company";
import { formatAmount, formatEuro } from "./format";
import { formatRate } from "./invoice-math";

/**
 * Invoice PDF layout, shared by the manual generator (browser) and the automatic
 * generator for Shopify orders (server), so both produce the same document.
 */

export interface PdfImage {
  /** Data URL (server) or a decoded <img> (browser). */
  data: string | HTMLImageElement;
  width: number;
  height: number;
}

export interface InvoicePdfInput {
  invoiceId: string;
  data: Data;
  items: Item[];
  totals: Total;
  logo: PdfImage | null;
  /** Adds an EPC/GiroCode payment QR code for the gross total. */
  includePaymentQr: boolean;
}

const MARGIN_X = 40;
const FOOTER_Y = 770;
const CONTENT_BOTTOM = FOOTER_Y - 30;
const LINE_HEIGHT = 11.5;


/** EPC069-12 ("GiroCode") payload for a SEPA credit transfer. */
export function buildEpcQrPayload(opts: {
  name: string;
  iban: string;
  bic?: string;
  amount: number;
  reference: string;
}): string {
  const amount =
    Number.isFinite(opts.amount) && opts.amount >= 0.01 && opts.amount <= 999999999.99
      ? `EUR${opts.amount.toFixed(2)}`
      : "";
  const lines = [
    "BCD", // service tag
    "002", // version
    "1", // character set: UTF-8
    "SCT", // SEPA credit transfer
    opts.bic ?? "",
    opts.name.slice(0, 70),
    opts.iban.replace(/\s+/g, ""),
    amount,
    "GDDS", // purpose: purchase/sale of goods
    "", // structured creditor reference (none)
    opts.reference.slice(0, 140), // unstructured remittance information
  ];
  // The last populated element must not be followed by a separator.
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
}

export async function buildInvoicePdf(input: InvoicePdfInput): Promise<jsPDF> {
  const { invoiceId, data, items, totals, logo, includePaymentQr } = input;

  const doc = new jsPDF({ unit: "pt", format: "a4" });
  const width = doc.internal.pageSize.getWidth();
  const height = doc.internal.pageSize.getHeight();

  // ── Header ──
  doc.setFont("helvetica", "bold");
  doc.setFontSize(14);
  doc.setTextColor(230, 0, 0);
  doc.text(`Rechnung zur Bestellung ${data.orderNumber}`, MARGIN_X, 50);

  if (logo && logo.width > 0 && logo.height > 0) {
    let imgW = logo.width;
    let imgH = logo.height;
    if (imgW > 170) {
      imgH *= 170 / imgW;
      imgW = 170;
    }
    // Without compression jsPDF embeds raw pixels: the 6400×1600 logo alone made ~40 MB PDFs.
    doc.addImage(logo.data, "PNG", width - imgW - 50, 50 - imgH / 2, imgW, imgH, "logo", "SLOW");
  }

  doc.setTextColor(0, 0, 0);
  doc.setFontSize(10);

  let y = 84;
  doc.setFont("helvetica", "bold");
  doc.text("Rechnungsdaten", MARGIN_X, y);
  doc.setFont("helvetica", "normal");
  y += 16;
  doc.text(`RECHNUNGS-NR.: ${invoiceId}`, MARGIN_X, y);
  y += 14;
  doc.text(`RECHNUNGSDATUM: ${data.invoiceDate || ""}`, MARGIN_X, y);
  y += 14;
  doc.text(`LIEFERDATUM: ${data.deliveryDate || ""}`, MARGIN_X, y);
  y += 14;
  doc.text(`ZAHLUNGSART: ${data.paymenttype || ""}`, MARGIN_X, y);

  let ry = 84;
  if (data.customerNumber) {
    doc.text(`IHRE KUNDENNUMMER: ${data.customerNumber}`, 340, ry);
  }
  ry += 16;
  if (data.refrence) {
    doc.text(`REFERENZ: ${data.refrence}`, 340, ry);
  }
  ry += 14;
  doc.text(`IHR ANSPRECHPARTNER: ${data.contactPerson || ""}`, 340, ry);
  ry += 14;
  doc.text(`E-MAIL: ${data.email || ""}`, 340, ry);

  // ── Addresses ──
  y += 28;
  doc.setFont("helvetica", "bold");
  doc.text("Rechnung an", MARGIN_X, y);
  doc.text("Von", 340, y);
  doc.setFont("helvetica", "normal");
  y += 16;

  let yLeft = y;
  doc.text(data.customerName || "", MARGIN_X, yLeft);
  yLeft += 14;
  for (const line of (data.customerAddress || "").split("\n")) {
    if (line.trim()) {
      doc.text(line, MARGIN_X, yLeft);
      yLeft += 14;
    }
  }
  if (data.customerUID) {
    doc.text(`UID: ${data.customerUID}`, MARGIN_X, yLeft);
    yLeft += 14;
  }

  let yRight = y;
  doc.text(data.company || "", 340, yRight);
  yRight += 14;
  for (const line of (data.companyAddress || "").split("\n")) {
    if (line.trim()) {
      doc.text(line, 340, yRight);
      yRight += 14;
    }
  }
  if (data.companyUID) {
    doc.text(`UID: ${data.companyUID}`, 340, yRight);
    yRight += 14;
  }

  // ── Line items ──
  autoTable(doc, {
    startY: Math.max(yLeft, yRight) + 16,
    head: [["Beschreibung", "Menge", "Netto", "Steuer", "Brutto", "Rabatt", "Gesamtpreis"]],
    body: items.map((item) => [
      item.description,
      formatAmount(item.quantity),
      formatEuro(item.net),
      `${formatAmount(item.tax)} %`,
      formatEuro(item.gross),
      `${formatAmount(item.discount)} %`,
      formatEuro(item.lineTotalGross),
    ]),
    styles: { font: "helvetica", fontSize: 9, cellPadding: 4 },
    headStyles: { fillColor: [245, 245, 245], textColor: [0, 0, 0] },
    // Keep rows clear of the footer on every page.
    margin: { top: 40, right: MARGIN_X, bottom: height - CONTENT_BOTTOM, left: MARGIN_X },
  });

  // ── Totals box, tax note and hint (moved to a new page if they don't fit) ──
  // Line totals already include discounts, so the box is: net + VAT per rate = gross.
  const taxRows = totals.byRate.length > 0 ? totals.byRate : [{ rate: 0, tax: 0 }];
  const taxZero = Math.abs(totals.totalTax) < 0.005;
  const showTaxNote = (data.customerUID || "").trim().length > 0 && taxZero;
  const note = (data.hint || "").trim();

  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  const noteLines: string[] = note ? doc.splitTextToSize(note, 480) : [];

  const boxW = 240;
  const boxH = 53 + 16 * taxRows.length;
  const boxX = width - boxW - MARGIN_X;
  const blockHeight = boxH + (note ? 46 + noteLines.length * LINE_HEIGHT : 20);

  let boxY = (doc as jsPDF & { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 30;
  if (boxY + blockHeight > CONTENT_BOTTOM) {
    doc.addPage();
    boxY = 50;
  }

  doc.setFillColor(245, 245, 245);
  doc.roundedRect(boxX, boxY, boxW, boxH, 6, 6, "F");

  let ty = boxY + 20;
  const row = (label: string, value: string) => {
    doc.text(label, boxX + 10, ty);
    doc.text(value, boxX + boxW - 10, ty, { align: "right" });
  };

  row("Gesamtbetrag netto", formatEuro(totals.totalNet));
  for (const { rate, tax } of taxRows) {
    ty += 16;
    row(`zzgl. Umsatzsteuer ${formatRate(rate)}%`, formatEuro(tax));
  }
  ty += 20;

  doc.setFont("helvetica", "bold");
  doc.setFontSize(12);
  row("Gesamtbetrag brutto", formatEuro(totals.totalGross));

  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);

  if (showTaxNote) {
    doc.setTextColor(100);
    doc.text(
      "Steuerfreie innergemeinschaftliche Lieferung gemäß § 7 UStG i. V. m. Art. 138 MwStSystRL.",
      MARGIN_X,
      ty + 26,
    );
    doc.setTextColor(0);
  }

  if (note) {
    doc.setFont("helvetica", "bold");
    doc.text("Hinweis", MARGIN_X, ty + 42);
    doc.setFont("helvetica", "normal");
    doc.text(noteLines, MARGIN_X, ty + 58);
  }

  // ── Payment QR code (last page, bottom right) ──
  if (includePaymentQr) {
    const qrDataUrl = await QRCode.toDataURL(
      buildEpcQrPayload({
        name: COMPANY.name,
        iban: COMPANY.iban,
        bic: COMPANY.bic,
        amount: totals.totalGross,
        reference: invoiceId,
      }),
      { errorCorrectionLevel: "M", width: 370, margin: 2 },
    );
    const qrSize = 70;
    doc.addImage(qrDataUrl, "PNG", width - qrSize - 20, height - qrSize - 10, qrSize, qrSize, "qr", "FAST");
  }

  // ── Footer on every page ──
  const pages = doc.getNumberOfPages();
  for (let page = 1; page <= pages; page++) {
    doc.setPage(page);
    doc.setDrawColor(220);
    doc.line(MARGIN_X, FOOTER_Y - 18, width - MARGIN_X, FOOTER_Y - 18);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(9);
    doc.setTextColor(90);
    PDF_FOOTER_LINES.forEach((line, i) => doc.text(line, MARGIN_X, FOOTER_Y + i * 12));
    if (pages > 1) {
      doc.text(`Seite ${page} von ${pages}`, width - MARGIN_X, FOOTER_Y - 24, { align: "right" });
    }
    doc.setTextColor(0);
  }
  doc.setPage(pages);

  return doc;
}
