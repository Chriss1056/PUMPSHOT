import type {
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { useState, Suspense } from "react";
import { lazyWithFallback, SectionNotFound } from "../components/common/404";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);

  return null;
};

interface TabProps {
  /** True while the tab is shown (tabs stay mounted when hidden). */
  active: boolean;
}

const TABS = [
  {
    label: "Rechnungsgenerator",
    Component: lazyWithFallback<TabProps>(
      () => import("../components/_index/InvoiceGenerator"),
      () => <SectionNotFound tab="Rechnungsgenerator" />,
    ),
  },
  {
    label: "Kassenbuch",
    Component: lazyWithFallback<TabProps>(
      () => import("../components/_index/CashBook"),
      () => <SectionNotFound tab="Kassenbuch" />,
    ),
  },
] as const;

export default function Index() {
  const [activeTabIndex, setActiveTabIndex] = useState(0);
  // Tabs stay mounted once opened (just hidden), so switching keeps unsaved form input.
  const [openedTabs, setOpenedTabs] = useState<number[]>([0]);

  const selectTab = (index: number) => {
    setActiveTabIndex(index);
    setOpenedTabs((prev) => (prev.includes(index) ? prev : [...prev, index]));
  };

  return (
    <s-page heading="PUMPSHOT">
      <s-stack gap="base">
        <s-stack direction="inline" gap="small-200">
          {TABS.map((tab, index) => (
            <s-button
              key={tab.label}
              variant={index === activeTabIndex ? "secondary" : "tertiary"}
              onClick={() => selectTab(index)}
            >
              {tab.label}
            </s-button>
          ))}
        </s-stack>
        {TABS.map(({ label, Component }, index) =>
          openedTabs.includes(index) ? (
            <div key={label} hidden={index !== activeTabIndex}>
              <Suspense
                fallback={
                  <s-section>
                    <s-box padding="large">
                      <s-stack alignItems="center">
                        <s-spinner accessibilityLabel={`${label} wird geladen`} />
                      </s-stack>
                    </s-box>
                  </s-section>
                }
              >
                <Component active={index === activeTabIndex} />
              </Suspense>
            </div>
          ) : null,
        )}
      </s-stack>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
