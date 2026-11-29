// Preact entry point for Admin UI extensions (API 2026-10): registers the s-* components.
import '@shopify/ui-extensions/preact';
import {render} from 'preact';
import {useEffect, useState} from 'preact/hooks';

interface OrderQueryResponse {
  order: {
    name: string;
    sourceName: string | null;
  } | null;
}

const ORDER_QUERY = `#graphql
  query OrderInvoiceBlock($orderId: ID!) {
    order(id: $orderId) {
      name
      sourceName
    }
  }
`;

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

  useEffect(() => {
    // Both requests are independent: a failure of one must not hide the other's result
    // or block the download (the PDF route assigns a missing number itself).
    const loadOrder = query<OrderQueryResponse, {orderId: string}>(ORDER_QUERY, {variables: {orderId}})
      .then((result) => {
        setOrderName(result?.data?.order?.name ?? '');
        setIsPos(result?.data?.order?.sourceName === 'pos');
      })
      .catch((err) => console.error('Failed to load order:', err));

    const loadInvoiceId = fetch('api/invoiceid/order', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({order_id: orderId}),
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const invoiceData = await res.json();
        setInvoiceId(invoiceData?.metafield?.value ?? null);
      })
      .catch((err) => {
        console.error('Failed to load invoice id:', err);
        setError('Die Rechnungsnummer konnte nicht geladen werden. Der Download ist trotzdem möglich.');
      });

    Promise.all([loadOrder, loadInvoiceId]).finally(() => setLoading(false));
    // Run once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
