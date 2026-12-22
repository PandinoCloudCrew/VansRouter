import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import ProviderTopology from "@/app/(dashboard)/dashboard/usage/components/ProviderTopology.js";

it("renders the provider diagram and its measurement guard with connected accounts", () => {
  const html = renderToStaticMarkup(createElement(ProviderTopology, { providers: [{ provider: "codex" }] }));
  expect(html).toContain("react-flow");
});
