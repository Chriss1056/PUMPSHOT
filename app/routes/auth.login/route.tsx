import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData } from "react-router";

import { login } from "../../shopify.server";
import { loginErrorMessage } from "./error.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const errors = loginErrorMessage(await login(request));

  return { errors };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const errors = loginErrorMessage(await login(request));

  return {
    errors,
  };
};

// Polaris is loaded by the AppProvider in root.tsx; since @shopify/shopify-app-react-router 2.0
// the login page must not render its own (non-embedded) AppProvider.
export default function Auth() {
  const loaderData = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const [shop, setShop] = useState("");
  const { errors } = actionData || loaderData;

  return (
    <s-page heading="PUMPSHOT" inlineSize="small">
      <Form method="post">
        <s-section heading="Anmelden">
          <s-stack gap="base">
            <s-text-field
              name="shop"
              label="Shop-Domain"
              details="z. B. mein-shop.myshopify.com"
              value={shop}
              onChange={(e) => setShop(e.currentTarget.value)}
              autocomplete="on"
              error={errors.shop}
            ></s-text-field>
            <s-stack direction="inline" justifyContent="end">
              <s-button type="submit" variant="primary">Anmelden</s-button>
            </s-stack>
          </s-stack>
        </s-section>
      </Form>
    </s-page>
  );
}
