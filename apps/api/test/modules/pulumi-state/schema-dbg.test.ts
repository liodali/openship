import { Value } from "@sinclair/typebox/value";
import { CreatePulumiStateCredentialBody } from "@repo/contracts";
import { it, expect } from "vitest";

it("schema debug", () => {
  const cases = [
    { name: "x", expiresInDays: "7" },
    { name: "x", expiresInDays: 30 },
    { name: 42 },
    { name: "" },
    {},
  ];
  for (const c of cases) {
    console.log(JSON.stringify(c), "→ check:", Value.Check(CreatePulumiStateCredentialBody, c));
  }
  expect(true).toBe(true);
});
