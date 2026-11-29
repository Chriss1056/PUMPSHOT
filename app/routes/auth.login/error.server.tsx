import type { LoginError } from "@shopify/shopify-app-react-router/server";
import { LoginErrorType } from "@shopify/shopify-app-react-router/server";

interface LoginErrorMessage {
  shop?: string;
}

export function loginErrorMessage(loginErrors: LoginError): LoginErrorMessage {
  if (loginErrors?.shop === LoginErrorType.MissingShop) {
    return { shop: "Bitte die Shop-Domain eingeben." };
  } else if (loginErrors?.shop === LoginErrorType.InvalidShop) {
    return { shop: "Bitte eine gültige Shop-Domain eingeben (z. B. mein-shop.myshopify.com)." };
  }

  return {};
}
