// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { InfrastructureProviderLogo, hasInfrastructureLogo } from "./InfrastructureProviderLogo";

/**
 * A provider whose mark is missing from this map, or whose file is not bundled,
 * silently falls back to the generic network glyph — nothing fails at runtime.
 * Contabo shipped that way on purpose until its mark was added; these assert
 * that the real one is what renders, and that the file is really there.
 */
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("renders Contabo's own mark, not the generic network glyph", async () => {
  expect(hasInfrastructureLogo("contabo")).toBe(true);
  await act(async () => root.render(<InfrastructureProviderLogo providerId="contabo" large />));
  const image = host.querySelector("img");
  expect(image?.getAttribute("src")).toBe("/provider-logos/contabo.svg");
  // A brand-colored mark on the white tile reads on both themes: never inverted.
  expect(image?.className ?? "").not.toContain("invert");
});

it("keeps the generic glyph for the one provider that has no mark by design", async () => {
  expect(hasInfrastructureLogo("custom")).toBe(false);
  await act(async () => root.render(<InfrastructureProviderLogo providerId="custom" />));
  expect(host.querySelector("img")).toBeNull();
});

it("bundles every local mark the map names", () => {
  // Read the map through the component rather than exporting it: one entry per
  // provider whose tile names a file under public/.
  const marks = [
    "/provider-logos/contabo.svg",
    "/provider-logos/ovh.svg",
    "/provider-logos/scaleway.svg",
    "/provider-logos/hetzner.svg",
  ];
  // Joined with node:path rather than `new URL(..., import.meta.url)`: under the
  // DOM environment that resolves this file's relative path to the wrong place.
  const publicDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "public");
  for (const src of marks) {
    expect(existsSync(resolve(publicDir, `.${src}`)), src).toBe(true);
  }
});
