import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CallbackEvent } from "@shopify/polaris-types";
import { buildInvoicePdf } from "../../lib/invoice-pdf";
import { COMPANY, COMPANY_ADDRESS, PDF_FOOTER_LINES } from "../../lib/company";
import {
  PAYMENT_TYPES,
  buildHint,
  formatInvoiceDate,
  type PaymentType,
} from "../../lib/invoice-hints";
import { atToIso, formatEuro, isoToAt } from "../../lib/format";

/** Two columns when there is room, one column in narrow windows. */
const TWO_COLUMNS = "@container (inline-size > 560px) 1fr 1fr, 1fr";

const PAYMENT_LABELS: Record<PaymentType, string> = {
  Onlinezahlung: "Onlinezahlung (bereits beglichen)",
  Bar: "Barzahlung",
  SumUp: "Kartenzahlung (SumUp)",
  Überweisung: "Überweisung",
  Offen: "Offen (noch zu zahlen)",
};

type InputMode = "net" | "gross" | "lineTotalGross";
type ItemTemplate = "product" | "deposit" | "shipping";

const ITEM_TEMPLATES: Record<ItemTemplate, Omit<Item, "uid">> = {
  product: { description: "Produkt", quantity: 1, net: 0, gross: 2.19, tax: 20, allowDiscount: true, discount: 0, lineTotalGross: 0, inputMode: "gross" },
  deposit: { description: "Pfand", quantity: 1, net: 0.25, gross: 0, tax: 0, allowDiscount: false, discount: 0, lineTotalGross: 0, inputMode: "net" },
  shipping: { description: "Versand", quantity: 1, net: 0, gross: 4.9, tax: 20, allowDiscount: true, discount: 0, lineTotalGross: 0, inputMode: "gross" },
};

/** Fields that must be filled before an invoice can be created. */
const REQUIRED_FIELDS: Partial<Record<keyof Data, string>> = {
  invoiceDate: "Rechnungsdatum",
  deliveryDate: "Lieferdatum",
  customerName: "Name / Firma",
  customerAddress: "Adresse des Empfängers",
  contactPerson: "Ansprechpartner",
  email: "E-Mail des Ansprechpartners",
  company: "Firma",
  companyAddress: "Adresse des Absenders",
  companyUID: "UID Firma",
};

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

let nextUid = 1;

/** Derives the dependent amounts of a position from the field chosen as input. */
function recalculateItem(item: Item): Item {
  const updated: Item = { ...item };
  const quantity = Math.max(1, updated.quantity);
  const taxFactor = 1 + updated.tax / 100;
  const discountFactor = 1 - updated.discount / 100;

  switch (updated.inputMode as InputMode) {
    case "net":
      updated.gross = updated.net * taxFactor;
      updated.lineTotalGross = updated.gross * quantity * discountFactor;
      break;
    case "gross":
      updated.net = updated.gross / taxFactor;
      updated.lineTotalGross = updated.gross * quantity * discountFactor;
      break;
    case "lineTotalGross":
      // With a 100 % discount the unit price can't be derived from the total; keep it.
      if (discountFactor > 0) {
        updated.gross = updated.lineTotalGross / quantity / discountFactor;
        updated.net = updated.gross / taxFactor;
      }
      break;
  }
  return updated;
}

function calculateTotals(items: Item[]): Total {
  const totals: Total = { totalNet: 0, discount: 0, with20: 0, with0: 0, totalGross: 0 };
  for (const item of items) {
    const net = item.lineTotalGross / (1 + item.tax / 100);
    const tax = Math.max(0, item.lineTotalGross - net);
    totals.totalNet += Math.max(0, net);
    totals.totalGross += item.lineTotalGross;
    if (Math.abs(item.tax) < 1e-9) totals.with0 += tax;
    else totals.with20 += tax;
  }
  return totals;
}

/** 20 → "20", 7.5 → "7.5" (number fields expect a dot). */
const formatPercent = (value: number): string => String(Number(value.toFixed(2)));

const parseNumber = (value: string): number => {
  const n = parseFloat(value.replace(",", "."));
  return Number.isFinite(n) ? n : 0;
};

interface InvoiceGeneratorProps {
  /** True while this tab is shown. */
  active?: boolean;
}

export default function InvoiceGenerator({ active = true }: InvoiceGeneratorProps) {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [showBetaNotice, setShowBetaNotice] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<keyof Data, string>>>({});
  const [logo, setLogo] = useState<HTMLImageElement | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [nextInvoiceId, setNextInvoiceId] = useState("");
  const [invoiceIdError, setInvoiceIdError] = useState<string | null>(null);
  const invoiceIdRequest = useRef(0);
  const invoiceIdFetchedAt = useRef(0);
  const [data, setData] = useState<Data>({
    orderNumber: "",
    invoiceDate: formatInvoiceDate(),
    deliveryDate: formatInvoiceDate(),
    paymenttype: "Onlinezahlung",
    customerNumber: "",
    refrence: "",
    contactPerson: COMPANY.contactPerson,
    email: COMPANY.email,
    customerEmail: "",
    customerName: "",
    customerAddress: "",
    customerUID: "",
    company: COMPANY.name,
    companyAddress: COMPANY_ADDRESS,
    companyUID: COMPANY.uid,
    hint: buildHint("Onlinezahlung"),
  });

  const totals = useMemo(() => calculateTotals(items), [items]);

  /** Shows the number the next invoice will receive. The server assigns it on creation. */
  const refreshNextInvoiceId = useCallback(async (): Promise<void> => {
    const request = ++invoiceIdRequest.current;
    invoiceIdFetchedAt.current = Date.now();
    let message: string;
    try {
      const res = await fetch("api/invoiceid/get", { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (request !== invoiceIdRequest.current) return; // a newer request is under way
      if (res.ok && json?.nextInvoiceId) {
        setNextInvoiceId(json.nextInvoiceId);
        setInvoiceIdError(null);
        return;
      }
      message = json?.error || `Rechnungsnummer konnte nicht geladen werden (HTTP ${res.status}).`;
    } catch (err) {
      if (request !== invoiceIdRequest.current) return;
      console.error("Failed to fetch invoice_id:", err);
      message = "Rechnungsnummer konnte nicht geladen werden.";
    }
    // Never keep showing an outdated number.
    setNextInvoiceId("");
    setInvoiceIdError(message);
  }, []);

  // The counter can be changed elsewhere at any time (Shopify admin, another tab or device), so
  // re-read it whenever this tab is shown and whenever the user comes back to the window.
  useEffect(() => {
    if (!active) return;
    void refreshNextInvoiceId();
    const onReturn = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - invoiceIdFetchedAt.current < 1000) return; // focus + visibilitychange fire together
      void refreshNextInvoiceId();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [active, refreshNextInvoiceId]);

  useEffect(() => {
    (async () => {
      try {
        const image = new Image();
        image.src = "logo.png";
        await image.decode();
        setLogo(image);
      } catch (err) {
        console.error("Failed to load logo:", err);
      }
      setLoading(false);
    })();
  }, []);

  // ── Form data ──

  const setField = (field: keyof Data, value: string) => {
    setData((prev) => ({ ...prev, [field]: value }));
    if (fieldErrors[field]) setFieldErrors((prev) => ({ ...prev, [field]: undefined }));
  };

  const handleDataChange =
    (field: keyof Data) =>
    (event: CallbackEvent<"s-text-field" | "s-text-area" | "s-email-field">) =>
      setField(field, event.currentTarget.value);

  const handleDateChange = (field: "invoiceDate" | "deliveryDate") => (event: CallbackEvent<"s-date-field">) => {
    const iso = event.currentTarget.value;
    setField(field, iso ? isoToAt(iso) : "");
  };

  const handlePaymentTypeChange = (event: CallbackEvent<"s-select">) => {
    const paymentType = event.currentTarget.value as PaymentType;
    setData((prev) => ({ ...prev, paymenttype: paymentType, hint: buildHint(paymentType) }));
  };

  // ── Positions ──

  const addItem = (template: ItemTemplate) => {
    setItems((prev) => [...prev, recalculateItem({ ...ITEM_TEMPLATES[template], uid: nextUid++ })]);
  };

  const removeItem = (uid: number | undefined) => {
    setItems((prev) => prev.filter((item) => item.uid !== uid));
  };

  const updateItem = (uid: number | undefined, change: (item: Item) => Item) => {
    setItems((prev) => prev.map((item) => (item.uid === uid ? recalculateItem(change(item)) : item)));
  };

  const handleItemField =
    (uid: number | undefined, field: keyof Item) =>
    (event: CallbackEvent<"s-text-field" | "s-money-field" | "s-number-field">) => {
      const value = event.currentTarget.value;
      updateItem(uid, (item) => {
        switch (field) {
          case "description":
            return { ...item, description: value };
          case "quantity":
            return { ...item, quantity: Math.max(1, Math.round(parseNumber(value))) };
          case "tax":
          case "discount":
            return { ...item, [field]: clamp(parseNumber(value), 0, 100) };
          case "net":
          case "gross":
          case "lineTotalGross": {
            const amount = Math.max(0, parseNumber(value));
            // Leaving a field without changing it must not re-derive the others (rounding drift).
            if (Math.abs(amount - Number(item[field].toFixed(2))) < 0.005) return item;
            // The price field edited last is the one the others are derived from.
            return { ...item, [field]: amount, inputMode: field };
          }
          default:
            return item;
        }
      });
    };

  // ── Create invoice ──

  const validate = (): boolean => {
    const errors: Partial<Record<keyof Data, string>> = {};
    for (const [field, label] of Object.entries(REQUIRED_FIELDS) as [keyof Data, string][]) {
      if (!String(data[field] ?? "").trim()) errors[field] = `${label} ist erforderlich.`;
    }
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      setError("Bitte alle Pflichtfelder ausfüllen.");
      return false;
    }
    if (items.length === 0) {
      setError("Bitte mindestens eine Position hinzufügen.");
      return false;
    }
    return true;
  };

  /** Creates the Shopify order; returns the invoice number the server assigned to it. */
  const createShopifyOrder = async (): Promise<string> => {
    const res = await fetch("api/order/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items, totals, data }),
    });
    const result = await res.json().catch(() => null);

    if (!res.ok || !result?.success || !result.invoiceId) {
      console.error("Shopify order creation failed:", result?.errors);
      const messages: string[] = (result?.errors ?? []).map((e: { message: string }) => e.message);
      throw new Error(messages.join("; ") || `Bestellung konnte nicht angelegt werden (HTTP ${res.status}).`);
    }
    return result.invoiceId;
  };

  const createInvoice = async () => {
    if (busy) return;
    setError(null);
    setNotice(null);
    if (!validate()) return;
    setBusy(true);

    let invoiceId: string | null = null;
    try {
      invoiceId = await createShopifyOrder();
      const doc = await buildInvoicePdf({
        invoiceId,
        data,
        items,
        totals,
        logo: logo ? { data: logo, width: logo.width, height: logo.height } : null,
        includePaymentQr: true,
      });
      doc.save(`Rechnung_${invoiceId}.pdf`);
      setNotice(`Bestellung angelegt und Rechnung ${invoiceId} erstellt. Das Formular wurde für die nächste Rechnung geleert.`);
      // Clear the sale-specific fields so a second click can't create a duplicate order.
      setItems([]);
      setData((prev) => ({
        ...prev,
        orderNumber: "",
        refrence: "",
        customerName: "",
        customerAddress: "",
        customerUID: "",
        customerEmail: "",
      }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(
        invoiceId
          ? `Die Bestellung wurde mit Rechnungsnummer ${invoiceId} angelegt, aber das PDF konnte nicht erstellt werden (${message}). Das PDF kann über die Bestellung erneut erzeugt werden.`
          : message,
      );
    } finally {
      await refreshNextInvoiceId();
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <s-section>
        <s-box padding="large">
          <s-stack alignItems="center">
            <s-spinner accessibilityLabel="Rechnungsgenerator wird geladen" />
          </s-stack>
        </s-box>
      </s-section>
    );
  }

  return (
    <s-stack gap="base">
      {showBetaNotice && (
        <s-banner heading="Beta" tone="info" dismissible onDismiss={() => setShowBetaNotice(false)}>
          Die automatische Bestellanlage befindet sich noch in der Testphase. Bitte angelegte Bestellungen kurz prüfen.
        </s-banner>
      )}
      {error && (
        <s-banner heading="Rechnung konnte nicht erstellt werden" tone="critical" dismissible onDismiss={() => setError(null)}>
          {error}
        </s-banner>
      )}
      {notice && (
        <s-banner heading="Erledigt" tone="success" dismissible onDismiss={() => setNotice(null)}>
          {notice}
        </s-banner>
      )}

      <s-section heading="Rechnungsdaten">
        <s-query-container>
          <s-grid gridTemplateColumns={TWO_COLUMNS} gap="base">
            <s-text-field label="Bestellnummer" value={data.orderNumber} onBlur={handleDataChange("orderNumber")} placeholder="z. B. 1001" autocomplete="off" />
            <s-text-field label="Rechnungsnummer" value={nextInvoiceId} details="Nächste freie Nummer, wird beim Erstellen vergeben" error={invoiceIdError ?? undefined} readOnly />
            <s-date-field label="Rechnungsdatum" value={atToIso(data.invoiceDate)} onChange={handleDateChange("invoiceDate")} error={fieldErrors.invoiceDate} required />
            <s-date-field label="Lieferdatum" value={atToIso(data.deliveryDate)} onChange={handleDateChange("deliveryDate")} error={fieldErrors.deliveryDate} required />
            <s-select label="Zahlungsart" value={data.paymenttype} onChange={handlePaymentTypeChange} required>
              {PAYMENT_TYPES.map((type) => (
                <s-option key={type} value={type}>{PAYMENT_LABELS[type]}</s-option>
              ))}
            </s-select>
            <s-text-field label="Referenz" value={data.refrence} onBlur={handleDataChange("refrence")} autocomplete="off" />
            <s-text-field label="Ansprechpartner" value={data.contactPerson} onBlur={handleDataChange("contactPerson")} error={fieldErrors.contactPerson} autocomplete="off" required />
            <s-email-field label="E-Mail Ansprechpartner" value={data.email} onBlur={handleDataChange("email")} error={fieldErrors.email} autocomplete="off" required />
          </s-grid>
        </s-query-container>
      </s-section>

      <s-section accessibilityLabel="Adressen">
        <s-query-container>
          <s-grid gridTemplateColumns={TWO_COLUMNS} gap="large">
            <s-stack gap="base">
              <s-heading>Rechnungsempfänger</s-heading>
              <s-text-field label="Name / Firma" value={data.customerName} onBlur={handleDataChange("customerName")} error={fieldErrors.customerName} placeholder="Max Mustermann / Muster GmbH" autocomplete="off" required />
              <s-text-area label="Adresse" value={data.customerAddress} onBlur={handleDataChange("customerAddress")} error={fieldErrors.customerAddress} rows={3} placeholder={"Straße Hausnummer\nPLZ Ort\nLand"} autocomplete="off" required />
              <s-text-field label="UID" value={data.customerUID} onBlur={handleDataChange("customerUID")} placeholder="z. B. DE123456789" autocomplete="off" />
              <s-email-field label="E-Mail" value={data.customerEmail} onBlur={handleDataChange("customerEmail")} details="Wird für die Shopify-Bestellung verwendet" placeholder="kunde@example.com" autocomplete="off" />
            </s-stack>
            <s-stack gap="base">
              <s-heading>Absender</s-heading>
              <s-text-field label="Firma" value={data.company} onBlur={handleDataChange("company")} error={fieldErrors.company} autocomplete="off" required />
              <s-text-area label="Adresse" value={data.companyAddress} onBlur={handleDataChange("companyAddress")} error={fieldErrors.companyAddress} rows={3} autocomplete="off" required />
              <s-text-field label="UID" value={data.companyUID} onBlur={handleDataChange("companyUID")} error={fieldErrors.companyUID} autocomplete="off" required />
            </s-stack>
          </s-grid>
        </s-query-container>
      </s-section>

      <s-section heading="Positionen">
        <s-stack gap="base">
        <s-stack direction="inline" gap="small-200">
          <s-button icon="plus" onClick={() => addItem("product")}>Produkt</s-button>
          <s-button icon="plus" onClick={() => addItem("deposit")}>Pfand</s-button>
          <s-button icon="plus" onClick={() => addItem("shipping")}>Versand</s-button>
        </s-stack>
        {items.length === 0 ? (
          <s-box padding="large">
            <s-stack alignItems="center" gap="small-200">
              <s-text type="strong">Noch keine Positionen</s-text>
              <s-text color="subdued">Über die Schaltflächen oben ein Produkt, Pfand oder Versand hinzufügen.</s-text>
            </s-stack>
          </s-box>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Beschreibung</s-table-header>
              <s-table-header format="numeric">Menge</s-table-header>
              <s-table-header format="currency">Netto (€)</s-table-header>
              <s-table-header format="currency">Brutto (€)</s-table-header>
              <s-table-header format="numeric">USt. (%)</s-table-header>
              <s-table-header format="numeric">Rabatt (%)</s-table-header>
              <s-table-header listSlot="secondary" format="currency">Gesamt (€)</s-table-header>
              <s-table-header>
                <s-text accessibilityVisibility="exclusive">Aktionen</s-text>
              </s-table-header>
            </s-table-header-row>
            <s-table-body>
              {items.map((item) => (
                <s-table-row key={item.uid}>
                  <s-table-cell>
                    <s-box minInlineSize="200px">
                      <s-text-field label="Beschreibung" labelAccessibilityVisibility="exclusive" value={item.description} onBlur={handleItemField(item.uid, "description")} />
                    </s-box>
                  </s-table-cell>
                  <s-table-cell>
                    <s-number-field label="Menge" labelAccessibilityVisibility="exclusive" value={String(item.quantity)} onBlur={handleItemField(item.uid, "quantity")} min={1} step={1} />
                  </s-table-cell>
                  <s-table-cell>
                    <s-money-field label="Netto" labelAccessibilityVisibility="exclusive" value={item.net.toFixed(2)} onBlur={handleItemField(item.uid, "net")} min={0} />
                  </s-table-cell>
                  <s-table-cell>
                    <s-money-field label="Brutto" labelAccessibilityVisibility="exclusive" value={item.gross.toFixed(2)} onBlur={handleItemField(item.uid, "gross")} min={0} />
                  </s-table-cell>
                  <s-table-cell>
                    <s-number-field label="Umsatzsteuer" labelAccessibilityVisibility="exclusive" value={formatPercent(item.tax)} onBlur={handleItemField(item.uid, "tax")} min={0} max={100} />
                  </s-table-cell>
                  <s-table-cell>
                    <s-number-field label="Rabatt" labelAccessibilityVisibility="exclusive" value={formatPercent(item.discount)} onBlur={handleItemField(item.uid, "discount")} min={0} max={100} readOnly={!item.allowDiscount} />
                  </s-table-cell>
                  <s-table-cell>
                    <s-money-field label="Gesamt brutto" labelAccessibilityVisibility="exclusive" value={item.lineTotalGross.toFixed(2)} onBlur={handleItemField(item.uid, "lineTotalGross")} min={0} />
                  </s-table-cell>
                  <s-table-cell>
                    <s-button variant="tertiary" tone="critical" icon="delete" accessibilityLabel={`Position ${item.description} entfernen`} onClick={() => removeItem(item.uid)} />
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
        </s-stack>
      </s-section>

      <s-section heading="Abschluss">
        <s-query-container>
          <s-grid gridTemplateColumns={TWO_COLUMNS} gap="large">
            <s-text-area label="Hinweis auf der Rechnung" value={data.hint} onBlur={handleDataChange("hint")} rows={8} />
            <s-stack gap="base">
              <s-box padding="base" background="subdued" borderRadius="base">
                <s-stack gap="small-200">
                  <s-grid gridTemplateColumns="1fr auto" gap="base">
                    <s-text>Gesamtbetrag netto</s-text>
                    <s-text>{formatEuro(totals.totalNet)}</s-text>
                  </s-grid>
                  <s-grid gridTemplateColumns="1fr auto" gap="base">
                    <s-text>zzgl. Umsatzsteuer 20 %</s-text>
                    <s-text>{formatEuro(totals.with20)}</s-text>
                  </s-grid>
                  <s-grid gridTemplateColumns="1fr auto" gap="base">
                    <s-text>zzgl. Umsatzsteuer 0 %</s-text>
                    <s-text>{formatEuro(totals.with0)}</s-text>
                  </s-grid>
                  <s-divider />
                  <s-grid gridTemplateColumns="1fr auto" gap="base">
                    <s-text type="strong">Gesamtbetrag brutto</s-text>
                    <s-text type="strong">{formatEuro(totals.totalGross)}</s-text>
                  </s-grid>
                </s-stack>
              </s-box>
              <s-stack direction="inline" justifyContent="end">
                <s-button variant="primary" icon="note" loading={busy} disabled={busy} onClick={createInvoice}>
                  Rechnung erstellen
                </s-button>
              </s-stack>
            </s-stack>
          </s-grid>
        </s-query-container>
      </s-section>

      <s-box padding="base">
        <s-stack alignItems="center" gap="small-300">
          {PDF_FOOTER_LINES.map((line) => (
            <s-text key={line} color="subdued">{line}</s-text>
          ))}
        </s-stack>
      </s-box>
    </s-stack>
  );
}
