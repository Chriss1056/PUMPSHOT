import { useCallback, useEffect, useState } from "react";
import type { CallbackEvent } from "@shopify/polaris-types";
import { jsPDF } from "jspdf";
import { autoTable, type RowInput } from "jspdf-autotable";
import { PAYMENT_TYPES, calcMeta, compareEntries, recalcBalances } from "../../lib/kassenbuch";
import { formatAmount, formatEuro, isoToAt, todayIso } from "../../lib/format";

const EDIT_MODAL_ID = "kassenbuch-edit";
const DELETE_MODAL_ID = "kassenbuch-delete-confirm";
const RELOAD_TOOLTIP_ID = "kassenbuch-reload-tooltip";
const PAGE_SIZES = [10, 20, 50, 100];
const TWO_COLUMNS = "@container (inline-size > 480px) 1fr 1fr, 1fr";

/** Form state of the edit dialog; amounts stay text while typing. */
type Draft = Omit<Entry, "endbalance" | "input" | "output"> & { input: string; output: string };

const emptyDraft = (): Draft => ({
  date: todayIso(),
  invoiceid: "",
  description: "",
  input: "",
  output: "",
  type: "Bar",
  invoice: false,
});

const amountText = (value: number): string => (value ? value.toFixed(2) : "");

const getYearMonth = (dateStr: string): string => dateStr.slice(0, 7);

const getAvailableMonths = (entries: Entry[]): string[] =>
  Array.from(new Set(entries.map((e) => getYearMonth(e.date)))).sort();

const formatMonthLabel = (ym: string): string => {
  const [year, month] = ym.split("-");
  const date = new Date(Number(year), Number(month) - 1, 1);
  return date.toLocaleDateString("de-AT", { month: "long", year: "numeric" });
};

const isFiltered = (range: MonthRange): boolean => range.from !== null || range.to !== null;

const inRange = (ym: string, range: MonthRange): boolean => {
  if (range.from && ym < range.from) return false;
  if (range.to && ym > range.to) return false;
  return true;
};

const parseAmount = (value: string): number => {
  const n = parseFloat(value.replace(",", "."));
  return Math.max(0, Number.isFinite(n) ? n : 0);
};

const paymentLabel = (type: string): string => (type === "SumUp" ? "SumUp (Karte)" : type);

const modal = (id: string) =>
  document.getElementById(id) as (HTMLElement & { showOverlay(): void; hideOverlay(): void }) | null;

async function postJson(url: string, body: unknown): Promise<{ ok: boolean; json: { success?: boolean; data?: { id?: number } } | null }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { ok: res.ok && Boolean(json?.success), json };
}

export default function CashBook() {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<Entry[]>([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0]);
  const [range, setRange] = useState<MonthRange>({ from: null, to: null });
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Entry | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<Entry | null>(null);
  const [reloading, setReloading] = useState(false);
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);

  // Loads all entries. If that fails, the entries already shown stay as they are.
  const loadEntries = useCallback(async () => {
    try {
      const res = await fetch("api/kassenbuch/load", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      const json = await res.json();
      if (!res.ok || !json?.success) throw new Error(`load failed (HTTP ${res.status})`);
      setData(json.data || []);
      setLoadedAt(new Date());
    } catch (err) {
      console.error("Failed to fetch data:", err);
      setError("Kassenbuch konnte nicht geladen werden.");
    }
  }, []);

  useEffect(() => {
    void loadEntries().finally(() => setLoading(false));
  }, [loadEntries]);

  const reload = async () => {
    setReloading(true);
    setError(null);
    await loadEntries();
    setReloading(false);
  };

  // ── Derived data ──

  const availableMonths = getAvailableMonths(data);
  const filtered = isFiltered(range);
  const chronologicalData = [...data].sort(compareEntries);

  const filteredEntries: Entry[] = filtered
    ? data.filter((e) => inRange(getYearMonth(e.date), range))
    : data;

  const beforeEntries: Entry[] =
    filtered && range.from ? chronologicalData.filter((e) => getYearMonth(e.date) < range.from!) : [];

  const startwertBalance = beforeEntries.length > 0 ? beforeEntries[beforeEntries.length - 1].endbalance : 0;

  const startwertEntry: Entry | null =
    filtered && range.from && beforeEntries.length > 0
      ? {
          date: `${range.from}-01`,
          invoiceid: "",
          description: "Startwert (Übertrag Vorperiode)",
          input: startwertBalance >= 0 ? startwertBalance : 0,
          output: startwertBalance < 0 ? Math.abs(startwertBalance) : 0,
          type: "-",
          endbalance: startwertBalance,
          invoice: false,
        }
      : null;

  // All entries up to and including range.to (or all entries when unfiltered).
  // This drives the Bar / SumUp / Gesamt figures shown in the summary and PDF.
  const entriesUpToEnd: Entry[] =
    filtered && range.to ? chronologicalData.filter((e) => getYearMonth(e.date) <= range.to!) : chronologicalData;

  const cumulativeMeta: Meta = calcMeta(entriesUpToEnd);
  const balanceLabel = range.to ? `Stand Ende ${formatMonthLabel(range.to)}` : "Aktueller Stand";

  const totalPages = Math.max(1, Math.ceil(filteredEntries.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const paginatedEntries = filteredEntries.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  const showStartwert = startwertEntry !== null && currentPage === totalPages;

  // ── Filters ──

  const handlePageSizeChange = (event: CallbackEvent<"s-select">) => {
    setPageSize(Number(event.currentTarget.value));
    setPage(1);
  };

  const handleFromChange = (event: CallbackEvent<"s-select">) => {
    const val = event.currentTarget.value;
    const from = val === "all" ? null : val;
    setRange((prev) => ({ from, to: from && prev.to && from > prev.to ? null : prev.to }));
    setPage(1);
  };

  const handleToChange = (event: CallbackEvent<"s-select">) => {
    const val = event.currentTarget.value;
    const to = val === "all" ? null : val;
    setRange((prev) => ({ from: to && prev.from && to < prev.from ? null : prev.from, to }));
    setPage(1);
  };

  const clearFilter = () => {
    setRange({ from: null, to: null });
    setPage(1);
  };

  // ── Create / edit ──

  const openNew = () => {
    setEditing(null);
    setDraft(emptyDraft());
    setDraftError(null);
  };

  const openEdit = (entry: Entry) => {
    setEditing(entry);
    setDraft({
      id: entry.id,
      date: entry.date,
      invoiceid: entry.invoiceid,
      description: entry.description,
      input: amountText(entry.input),
      output: amountText(entry.output),
      type: entry.type,
      invoice: entry.invoice,
    });
    setDraftError(null);
  };

  const updateDraft = <K extends keyof Draft>(field: K, value: Draft[K]) =>
    setDraft((prev) => ({ ...prev, [field]: value }));

  const saveDraft = async () => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.date)) {
      setDraftError("Bitte ein gültiges Datum wählen.");
      return;
    }
    const input = parseAmount(draft.input);
    const output = parseAmount(draft.output);
    // Older blank rows (both amounts 0) must stay editable; only new entries need an amount.
    if (!editing && input === 0 && output === 0) {
      setDraftError("Bitte eine Einnahme oder eine Ausgabe eintragen.");
      return;
    }
    setSaving(true);
    setDraftError(null);
    try {
      if (editing) {
        const updated: Entry = { ...editing, ...draft, input, output };
        const { ok } = await postJson("api/kassenbuch/update", updated);
        if (!ok) throw new Error("update failed");
        setData((prev) => recalcBalances(prev.map((e) => (e === editing ? updated : e))));
      } else {
        const fields: Entry = { ...draft, input, output, endbalance: 0 };
        const { ok, json } = await postJson("api/kassenbuch/add", fields);
        if (!ok) throw new Error("add failed");
        const created: Entry = { ...fields, id: json?.data?.id };
        setData((prev) => recalcBalances([created, ...prev]));
        setRange({ from: null, to: null });
        setPage(1);
      }
      modal(EDIT_MODAL_ID)?.hideOverlay();
      setEditing(null);
    } catch (err) {
      console.error("Failed to save entry:", err);
      setDraftError("Der Eintrag konnte nicht gespeichert werden. Bitte erneut versuchen.");
    } finally {
      setSaving(false);
    }
  };

  const confirmDelete = async () => {
    const entry = pendingDelete;
    setPendingDelete(null);
    if (!entry) return;
    try {
      if (entry.id !== undefined) {
        const { ok } = await postJson("api/kassenbuch/delete", { id: entry.id });
        if (!ok) {
          setError("Eintrag konnte nicht gelöscht werden.");
          return;
        }
      }
      setData((prev) => recalcBalances(prev.filter((e) => e !== entry)));
    } catch (err) {
      console.error("Failed to delete entry:", err);
      setError("Eintrag konnte nicht gelöscht werden.");
    }
  };

  // ── PDF export ──

  const exportTable = () => {
    const doc = new jsPDF({ unit: "pt", format: "a4" });
    const today = todayIso();
    const filename = `PUMPSHOT_Kassenbuch_${today.split("-").reverse().join("_")}.pdf`;

    const rangeLabel = (() => {
      if (!filtered) return "";
      if (range.from && range.to) return `${formatMonthLabel(range.from)} – ${formatMonthLabel(range.to)}`;
      if (range.from) return `ab ${formatMonthLabel(range.from)}`;
      if (range.to) return `bis ${formatMonthLabel(range.to)}`;
      return "";
    })();

    doc.setFont("helvetica", "bold");
    doc.setFontSize(14);
    doc.setTextColor(230, 0, 0);
    doc.text(`PUMPSHOT Kassenbuch (Bar & SumUp)${rangeLabel ? ` – ${rangeLabel}` : ""}`, 40, 50);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    doc.setTextColor(0, 0, 0);
    doc.text(`Datum: ${isoToAt(today)}`, 40, 66);

    const exportRows: RowInput[] = [...filteredEntries].sort(compareEntries).map(
      (e): RowInput => [
        isoToAt(e.date),
        e.invoiceid,
        e.description,
        formatAmount(e.input),
        formatAmount(e.output),
        e.type,
        formatAmount(e.endbalance),
        e.invoice ? "Ja" : "Nein",
      ],
    );

    if (startwertEntry) {
      exportRows.unshift([
        isoToAt(startwertEntry.date),
        "",
        startwertEntry.description,
        formatAmount(startwertEntry.input),
        formatAmount(startwertEntry.output),
        "–",
        formatAmount(startwertEntry.endbalance),
        "–",
      ]);
    }

    autoTable(doc, {
      startY: 90,
      head: [["Datum", "Belegnr.", "Beschreibung", "Einnahme (€)", "Ausgabe (€)", "Zahlungsart", "Kassenstand (€)", "Beleg"]],
      body: exportRows,
      styles: { font: "helvetica", fontSize: 9, cellPadding: 4 },
      headStyles: { fillColor: [245, 245, 245], textColor: [0, 0, 0] },
      didParseCell: (hookData) => {
        if (startwertEntry && hookData.row.index === 0 && hookData.section === "body") {
          hookData.cell.styles.fillColor = [220, 235, 255];
          hookData.cell.styles.fontStyle = "bold";
        }
      },
      columnStyles: { 3: { halign: "right" }, 4: { halign: "right" }, 6: { halign: "right" } },
    });

    const finY = (doc as jsPDF & { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 25;
    doc.setFont("helvetica", "bold");
    doc.text(`Bar: ${formatEuro(cumulativeMeta.bar)}`, 40, finY);
    doc.text(`SumUp: ${formatEuro(cumulativeMeta.sumup)}`, 40, finY + 15);
    doc.text(`Gesamt: ${formatEuro(cumulativeMeta.total)}`, 40, finY + 30);

    doc.save(filename);
  };

  // ── Render ──

  if (loading) {
    return (
      <s-section>
        <s-box padding="large">
          <s-stack alignItems="center">
            <s-spinner accessibilityLabel="Kassenbuch wird geladen" />
          </s-stack>
        </s-box>
      </s-section>
    );
  }

  const metrics = [
    { label: "Bar", value: cumulativeMeta.bar },
    { label: "SumUp", value: cumulativeMeta.sumup },
    { label: "Gesamt", value: cumulativeMeta.total },
  ];

  return (
    <s-stack gap="base">
      {error && (
        <s-banner heading="Fehler" tone="critical" dismissible onDismiss={() => setError(null)}>
          {error}
        </s-banner>
      )}

      <s-query-container>
        <s-grid gridTemplateColumns="@container (inline-size > 400px) 1fr 1fr 1fr, 1fr" gap="base">
          {metrics.map((metric) => (
            <s-section key={metric.label} accessibilityLabel={`Kassenstand ${metric.label}`}>
              <s-stack gap="small-200">
                <s-text color="subdued">{metric.label}</s-text>
                <s-heading>{formatEuro(metric.value)}</s-heading>
                <s-text color="subdued">{balanceLabel}</s-text>
              </s-stack>
            </s-section>
          ))}
        </s-grid>
      </s-query-container>

      <s-section heading="Einträge">
        <s-button slot="primary-action" variant="primary" icon="plus" commandFor={EDIT_MODAL_ID} command="--show" onClick={openNew}>
          Neuer Eintrag
        </s-button>
        <s-button slot="secondary-actions" icon="export" onClick={exportTable}>
          PDF exportieren
        </s-button>
        <s-stack gap="base">
          <s-stack direction="inline" justifyContent="space-between" alignItems="center" gap="small-200">
            <s-text color="subdued">Änderungen werden sofort im Kassenbuch gespeichert.</s-text>
            <s-stack direction="inline" alignItems="center" gap="small-200">
              {loadedAt && (
                <s-text color="subdued">
                  Stand: {loadedAt.toLocaleTimeString("de-AT", { hour: "2-digit", minute: "2-digit" })} Uhr
                </s-text>
              )}
              <s-button
                variant="tertiary"
                icon="refresh"
                accessibilityLabel="Kassenbuch neu laden"
                interestFor={RELOAD_TOOLTIP_ID}
                loading={reloading}
                onClick={reload}
              />
            </s-stack>
          </s-stack>
          <s-table
            paginate={totalPages > 1}
            hasPreviousPage={currentPage > 1}
            hasNextPage={currentPage < totalPages}
            onPreviousPage={() => setPage(currentPage - 1)}
            onNextPage={() => setPage(currentPage + 1)}
          >
            <s-query-container slot="filters">
              <s-grid
                gridTemplateColumns="@container (inline-size > 640px) 1fr 1fr 1fr auto, 1fr"
                gap="small-200"
                alignItems="end"
              >
                <s-select label="Von" value={range.from ?? "all"} onChange={handleFromChange}>
                  <s-option value="all">Alle Monate</s-option>
                  {availableMonths.map((ym) => (
                    <s-option key={ym} value={ym}>{formatMonthLabel(ym)}</s-option>
                  ))}
                </s-select>
                <s-select label="Bis" value={range.to ?? "all"} onChange={handleToChange}>
                  <s-option value="all">Alle Monate</s-option>
                  {availableMonths.map((ym) => (
                    <s-option key={ym} value={ym}>{formatMonthLabel(ym)}</s-option>
                  ))}
                </s-select>
                <s-select label="Einträge pro Seite" value={String(pageSize)} onChange={handlePageSizeChange}>
                  {PAGE_SIZES.map((size) => (
                    <s-option key={size} value={String(size)}>{size}</s-option>
                  ))}
                </s-select>
                <s-button variant="tertiary" disabled={!filtered} onClick={clearFilter}>
                  Filter zurücksetzen
                </s-button>
              </s-grid>
            </s-query-container>
            <s-table-header-row>
              <s-table-header>Datum</s-table-header>
              <s-table-header>Beleg-Nr.</s-table-header>
              <s-table-header listSlot="primary">Beschreibung</s-table-header>
              <s-table-header listSlot="inline">Zahlungsart</s-table-header>
              <s-table-header format="currency">Einnahme</s-table-header>
              <s-table-header format="currency">Ausgabe</s-table-header>
              <s-table-header listSlot="secondary" format="currency">Kassenstand</s-table-header>
              <s-table-header>Beleg</s-table-header>
              <s-table-header>
                <s-text accessibilityVisibility="exclusive">Aktionen</s-text>
              </s-table-header>
            </s-table-header-row>
            <s-table-body>
              {paginatedEntries.map((entry, index) => (
                <s-table-row key={entry.id ?? `new-${index}`}>
                  <s-table-cell>{isoToAt(entry.date)}</s-table-cell>
                  <s-table-cell>{entry.invoiceid || "–"}</s-table-cell>
                  <s-table-cell>{entry.description || "–"}</s-table-cell>
                  <s-table-cell>
                    <s-badge tone={entry.type === "SumUp" ? "info" : "auto"}>{paymentLabel(entry.type)}</s-badge>
                  </s-table-cell>
                  <s-table-cell>{entry.input ? formatEuro(entry.input) : "–"}</s-table-cell>
                  <s-table-cell>{entry.output ? formatEuro(entry.output) : "–"}</s-table-cell>
                  <s-table-cell>
                    <s-text tone={entry.endbalance < 0 ? "critical" : "auto"}>{formatEuro(entry.endbalance)}</s-text>
                  </s-table-cell>
                  <s-table-cell>
                    <s-badge tone={entry.invoice ? "success" : "warning"}>{entry.invoice ? "Ja" : "Fehlt"}</s-badge>
                  </s-table-cell>
                  <s-table-cell>
                    <s-stack direction="inline" gap="small-300" justifyContent="end">
                      <s-button
                        variant="tertiary"
                        icon="edit"
                        accessibilityLabel={`Eintrag vom ${isoToAt(entry.date)} bearbeiten`}
                        commandFor={EDIT_MODAL_ID}
                        command="--show"
                        onClick={() => openEdit(entry)}
                      />
                      <s-button
                        variant="tertiary"
                        tone="critical"
                        icon="delete"
                        accessibilityLabel={`Eintrag vom ${isoToAt(entry.date)} löschen`}
                        commandFor={DELETE_MODAL_ID}
                        command="--show"
                        onClick={() => setPendingDelete(entry)}
                      />
                    </s-stack>
                  </s-table-cell>
                </s-table-row>
              ))}
              {showStartwert && startwertEntry && (
                <s-table-row key="startwert">
                  <s-table-cell>{isoToAt(startwertEntry.date)}</s-table-cell>
                  <s-table-cell>–</s-table-cell>
                  <s-table-cell>
                    <s-text type="strong">{startwertEntry.description}</s-text>
                  </s-table-cell>
                  <s-table-cell>–</s-table-cell>
                  <s-table-cell>{startwertEntry.input ? formatEuro(startwertEntry.input) : "–"}</s-table-cell>
                  <s-table-cell>{startwertEntry.output ? formatEuro(startwertEntry.output) : "–"}</s-table-cell>
                  <s-table-cell>
                    <s-text type="strong">{formatEuro(startwertEntry.endbalance)}</s-text>
                  </s-table-cell>
                  <s-table-cell>–</s-table-cell>
                  <s-table-cell />
                </s-table-row>
              )}
            </s-table-body>
          </s-table>
          {filteredEntries.length === 0 ? (
            <s-box padding="base">
              <s-stack alignItems="center">
                <s-text color="subdued">Keine Einträge im gewählten Zeitraum.</s-text>
              </s-stack>
            </s-box>
          ) : (
            <s-text color="subdued">
              Seite {currentPage} von {totalPages} · {filteredEntries.length} Einträge
            </s-text>
          )}
        </s-stack>
      </s-section>

      <s-modal id={EDIT_MODAL_ID} heading={editing ? "Eintrag bearbeiten" : "Neuer Eintrag"}>
        <s-stack gap="base">
          {draftError && <s-banner tone="critical">{draftError}</s-banner>}
          <s-query-container>
            <s-grid gridTemplateColumns={TWO_COLUMNS} gap="base">
              <s-date-field
                label="Datum"
                value={draft.date}
                onChange={(e: CallbackEvent<"s-date-field">) => updateDraft("date", e.currentTarget.value)}
                required
              />
              <s-text-field
                label="Belegnummer"
                value={draft.invoiceid}
                onInput={(e: CallbackEvent<"s-text-field">) => updateDraft("invoiceid", e.currentTarget.value)}
                autocomplete="off"
              />
            </s-grid>
          </s-query-container>
          <s-text-field
            label="Beschreibung"
            value={draft.description}
            onInput={(e: CallbackEvent<"s-text-field">) => updateDraft("description", e.currentTarget.value)}
            autocomplete="off"
          />
          <s-query-container>
            <s-grid gridTemplateColumns={TWO_COLUMNS} gap="base">
              <s-money-field
                label="Einnahme (€)"
                value={draft.input}
                onInput={(e: CallbackEvent<"s-money-field">) => updateDraft("input", e.currentTarget.value)}
                min={0}
              />
              <s-money-field
                label="Ausgabe (€)"
                value={draft.output}
                onInput={(e: CallbackEvent<"s-money-field">) => updateDraft("output", e.currentTarget.value)}
                min={0}
              />
              <s-select
                label="Zahlungsart"
                value={draft.type}
                onChange={(e: CallbackEvent<"s-select">) => updateDraft("type", e.currentTarget.value)}
              >
                {PAYMENT_TYPES.map((type) => (
                  <s-option key={type} value={type}>{paymentLabel(type)}</s-option>
                ))}
              </s-select>
              <s-box paddingBlockStart="large">
                <s-checkbox
                  label="Beleg vorhanden"
                  checked={draft.invoice}
                  onChange={(e: CallbackEvent<"s-checkbox">) => updateDraft("invoice", e.currentTarget.checked)}
                />
              </s-box>
            </s-grid>
          </s-query-container>
        </s-stack>
        <s-button slot="primary-action" variant="primary" loading={saving} onClick={saveDraft}>
          Speichern
        </s-button>
        <s-button slot="secondary-actions" commandFor={EDIT_MODAL_ID} command="--hide">
          Abbrechen
        </s-button>
      </s-modal>

      <s-modal id={DELETE_MODAL_ID} heading="Eintrag löschen?">
        <s-paragraph>
          {pendingDelete
            ? `„${pendingDelete.description || "Ohne Beschreibung"}“ vom ${isoToAt(pendingDelete.date)} wird endgültig aus dem Kassenbuch gelöscht.`
            : "Der Eintrag wird endgültig aus dem Kassenbuch gelöscht."}
        </s-paragraph>
        <s-button slot="primary-action" variant="primary" tone="critical" commandFor={DELETE_MODAL_ID} command="--hide" onClick={confirmDelete}>
          Löschen
        </s-button>
        <s-button slot="secondary-actions" commandFor={DELETE_MODAL_ID} command="--hide" onClick={() => setPendingDelete(null)}>
          Abbrechen
        </s-button>
      </s-modal>

      {/* Tooltip of the reload button. It must not sit in the button's row: when shown it takes
          up space there, pushes the button away from the mouse and flickers. */}
      <s-tooltip id={RELOAD_TOOLTIP_ID}>Neu laden</s-tooltip>
    </s-stack>
  );
}
