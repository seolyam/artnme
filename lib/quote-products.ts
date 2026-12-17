// Kept free of zod and the DB schema so the public quote form can import it
// without shipping the validator bundle to the browser.
export const QUOTE_PRODUCTS = [
  { value: "T-Shirt", label: "T-shirt", productType: "T-Shirt" },
  { value: "Jersey Upper", label: "Jersey upper", productType: "Jersey Upper" },
  { value: "Jersey Set", label: "Jersey set", productType: "Jersey Set" },
  { value: "Polo", label: "Polo", productType: "Polo" },
  { value: "Chinese Collar", label: "Chinese collar", productType: "Chinese Collar" },
  { value: "Mug", label: "Mug", productType: "Mug" },
  { value: "Button Pins", label: "Button pins", productType: "Button Pins" },
  { value: "Tarpaulin", label: "Tarpaulin", productType: "Tarpaulin" },
  { value: "Other", label: "Other", productType: "Other" },
] as const;

export type QuoteProduct = (typeof QUOTE_PRODUCTS)[number]["value"];
