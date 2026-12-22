import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import CodexBalance from "@/app/(dashboard)/dashboard/usage/components/ProviderLimits/CodexBalance.js";

it.each([
  [0, "0.00 credits"],
  [11650.788, "11,650.79 credits"],
  ["unlimited", "Unlimited"],
  [null, "Unavailable"],
])("renders an account balance of %j separately from the reset switch", (balance, text) => {
  const markup = renderToStaticMarkup(createElement(CodexBalance, { connection: { id: "a" }, balance }));
  expect(markup).toContain("Account credit balance");
  expect(markup).toContain(text);
  expect(markup).toContain('aria-checked="false"');
  expect(markup).not.toContain("%");
});
it("allows disabling an opted-in account even while inactive", () => {
  const markup = renderToStaticMarkup(
    createElement(CodexBalance, {
      connection: { id: "a", codexAutoReset: true, isActive: false },
    }),
  );
  expect(markup).toContain('aria-checked="true"');
  expect(markup).not.toContain('disabled=""');
});
