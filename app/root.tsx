import { Links, Meta, Outlet, Scripts, ScrollRestoration, useLoaderData, useRouteError } from "react-router";
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";

import { authenticate } from "./shopify.server";
import { POLARIS_URL } from "./lib/polaris";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  // The login page must not call authenticate.admin(): the library rejects that with a 500.
  if (!new URL(request.url).pathname.startsWith("/auth/login")) {
    await authenticate.admin(request);
  }

  // eslint-disable-next-line no-undef
  return { apiKey: process.env.SHOPIFY_API_KEY || "" };
};

export default function App() {
  const { apiKey } = useLoaderData<typeof loader>();

  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <link rel="preconnect" href="https://cdn.shopify.com/" />
        <link
          rel="stylesheet"
          href="https://cdn.shopify.com/static/fonts/inter/v4/styles.css"
        />
        {/* Always keep room for the scrollbar, so switching between short and long tabs
            doesn't shift the page sideways. Browsers without scrollbar-gutter always show it. */}
        <style>
          {"html { scrollbar-gutter: stable; }" +
            " @supports not (scrollbar-gutter: stable) { html { overflow-y: scroll; } }"}
        </style>
        <Meta />
        <Links />
      </head>
      <body>
        <AppProvider apiKey={apiKey} polarisUrl={POLARIS_URL}>
          <s-app-nav>
            {/* rel="home" is required by App Bridge's s-app-nav but missing from the
                s-link typings in @shopify/polaris-types, hence the spread. */}
            <s-link href="/" {...{ rel: "home" }}>Home</s-link>
          </s-app-nav>
          <Outlet />
        </AppProvider>
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

// Shopify needs React Router to catch some thrown responses, so that their headers are included in the response.
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
