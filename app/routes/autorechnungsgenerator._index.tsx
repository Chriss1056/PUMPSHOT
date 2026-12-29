import { useEffect, useRef, useState } from "react";
import {
  useLoaderData,
  type HeadersFunction,
  type LoaderFunctionArgs,
} from "react-router";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);

  const url = new URL(request.url);

  const order_id = url.searchParams.get("order_id");

  if (!order_id || order_id.trim() === "") {
    throw new Response("Missing order_id parameter.", { status: 400 });
  }

  return ({
    order_id
  });
};

type Status =
  | { state: "working" }
  | { state: "done"; invoiceId: string }
  | { state: "error"; message: string };

export default function Index() {
  const { order_id } = useLoaderData<typeof loader>();
  const [status, setStatus] = useState<Status>({ state: "working" });
  const pdf = useRef<{ url: string; fileName: string } | null>(null);
  const started = useRef(false);

  const orderNumericId = order_id.split('/').pop();
  const backToOrder = () => open('shopify://admin/orders/' + orderNumericId, '_top');

  const redirectTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancelRedirect = () => clearTimeout(redirectTimer.current);

  const download = () => {
    if (!pdf.current) return;
    const link = document.createElement('a');
    link.href = pdf.current.url;
    link.download = pdf.current.fileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  useEffect(() => {
    // Runs once in the browser (not during SSR, not on re-renders).
    if (started.current) return;
    started.current = true;

    (async () => {
      try {
        const response = await fetch("api/invoicepdf/get", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ order_id }),
        });

        if (!response.ok) {
          const body = await response.json().catch(() => null);
          throw new Error(body?.error || `HTTP ${response.status}`);
        }

        // Sent URI-encoded (header values must be Latin-1).
        const rawInvoiceId = response.headers.get("x-invoice-id") || "";
        let invoiceId = rawInvoiceId || "RE";
        try {
          invoiceId = decodeURIComponent(rawInvoiceId) || "RE";
        } catch {
          // Not encoded (older server version): use as is.
        }
        const blob = await response.blob();
        pdf.current = { url: URL.createObjectURL(blob), fileName: `Rechnung_${invoiceId}.pdf` };
        download();
        setStatus({ state: "done", invoiceId });

        // Give the browser time to start the download before leaving the page.
        redirectTimer.current = setTimeout(backToOrder, 2500);
      } catch (error) {
        console.error('Error generating invoice:', error);
        setStatus({
          state: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    })();

    return () => {
      cancelRedirect();
      if (pdf.current) URL.revokeObjectURL(pdf.current.url);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order_id]);

  return (
    <s-page heading="Rechnungsdownload">
      <s-section>
        {status.state === "working" && (
          <s-stack direction="inline" gap="base" alignItems="center">
            <s-spinner accessibilityLabel="Rechnung wird erstellt" />
            <s-text>Rechnung wird erstellt, bitte warten …</s-text>
          </s-stack>
        )}
        {status.state === "done" && (
          <s-stack gap="base">
            <s-banner heading={`Rechnung ${status.invoiceId} erstellt`} tone="success">
              Der Download wurde gestartet. Die Weiterleitung zur Bestellung erfolgt in wenigen Sekunden.
            </s-banner>
            <s-stack direction="inline" gap="small-200" justifyContent="end">
              <s-button variant="secondary" icon="download" onClick={() => { cancelRedirect(); download(); }}>Erneut herunterladen</s-button>
              <s-button variant="primary" onClick={backToOrder}>Zurück zur Bestellung</s-button>
            </s-stack>
          </s-stack>
        )}
        {status.state === "error" && (
          <s-stack gap="base">
            <s-banner heading="Rechnung konnte nicht erstellt werden" tone="critical">
              {status.message}
            </s-banner>
            <s-stack direction="inline" justifyContent="end">
              <s-button variant="primary" onClick={backToOrder}>Zurück zur Bestellung</s-button>
            </s-stack>
          </s-stack>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
