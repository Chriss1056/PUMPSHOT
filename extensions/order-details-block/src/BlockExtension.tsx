// Preact entry point for Admin UI extensions (API 2026-10): registers the s-* components.
import '@shopify/ui-extensions/preact';
import {render} from 'preact';
import {useCallback, useEffect, useState} from 'preact/hooks';

interface OrderQueryResponse {
  order: {
    name: string;
    sourceName: string | null;
    invoiceNumber: {value: string} | null;
  } | null;
}

// The invoice number is read straight from the order (Direct API), not through the app server.
const ORDER_QUERY = `#graphql
  query OrderInvoiceBlock($orderId: ID!) {
    order(id: $orderId) {
      name
      sourceName
      invoiceNumber: metafield(namespace: "pumpshot", key: "invoice_id") {
        value
      }
    }
  }
`;

/**
 * Shopify gives blocks no signal when the order page is saved, so a number edited in the
 * order's metafields is picked up by re-reading it regularly while the page is open.
 */
const REFRESH_EVERY_MS = 15_000;
/** A forgotten browser tab shouldn't keep polling for days. */
const REFRESH_FOR_MS = 30 * 60_000;

export default async () => {
  render(<Extension />, document.body);
};

function Extension() {
  const {data, query} = shopify;
  const orderId = data.selected[0].id;

  const [loading, setLoading] = useState(true);
  const [opening, setOpening] = useState(false);
  const [orderName, setOrderName] = useState('');
  const [isPos, setIsPos] = useState(false);
  const [invoiceId, setInvoiceId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await query<OrderQueryResponse, {orderId: string}>(ORDER_QUERY, {
        variables: {orderId},
      });
      const order = result?.data?.order;
      if (!order) throw new Error('order not found');
      setOrderName(order.name ?? '');
      setIsPos(order.sourceName === 'pos');
      setInvoiceId(order.invoiceNumber?.value?.trim() || null);
      setError(null);
    } catch (err) {
      console.error('Failed to load the invoice number:', err);
      // The download still works: the PDF route reads (or assigns) the number itself.
      setError('Die Rechnungsnummer konnte nicht geladen werden. Der Download ist trotzdem möglich.');
    }
  }, [orderId, query]);

  useEffect(() => {
    void load().finally(() => setLoading(false));
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started > REFRESH_FOR_MS) {
        clearInterval(timer);
        return;
      }
      void load();
    }, REFRESH_EVERY_MS);
    return () => clearInterval(timer);
  }, [load]);

  const openInvoice = () => {
    setOpening(true);
    open(`apps/pumpshot/autorechnungsgenerator?order_id=${orderId}`, '_self');
  };

  const invoiceLabel = invoiceId ?? (isPos ? 'Keine (POS-Bestellung)' : 'Wird beim Erstellen vergeben');

  return (
    <s-admin-block heading="Rechnungsdownload" collapsedSummary={invoiceId ? `Rechnung ${invoiceId}` : undefined}>
      {loading ? (
        <s-stack alignItems="center">
          <s-spinner accessibilityLabel="Rechnungsdaten werden geladen" />
        </s-stack>
      ) : (
        <s-stack gap="base">
          {error && <s-banner tone="warning">{error}</s-banner>}
          <s-grid gridTemplateColumns="1fr auto" gap="small-200">
            <s-text color="subdued">Bestellung</s-text>
            <s-text>{orderName || '–'}</s-text>
            <s-text color="subdued">Rechnungsnummer</s-text>
            <s-text type="strong">{invoiceLabel}</s-text>
          </s-grid>
          {isPos ? (
            <s-text color="subdued">Für POS-Bestellungen wird keine Rechnung erstellt.</s-text>
          ) : (
            <s-stack direction="inline" justifyContent="end">
              <s-button variant="primary" loading={opening} onClick={openInvoice}>
                Rechnung herunterladen
              </s-button>
            </s-stack>
          )}
        </s-stack>
      )}
    </s-admin-block>
  );
}
