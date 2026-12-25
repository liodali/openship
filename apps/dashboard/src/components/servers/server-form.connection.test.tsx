// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/components/i18n-provider";
import { PlatformProvider } from "@/context/PlatformContext";
import { ServerForm } from "./server-form";

/**
 * The Connection selector is one choice for two stored fields. These tests pin
 * what each choice saves, because the pair is where a form and the API could
 * quietly disagree: Tailscale is direct SSH over the tailnet, Cloudflare Access
 * has no tailnet, and a plain SSH server must never save as either.
 */
const api = vi.hoisted(() => ({
  create: vi.fn(),
  test: vi.fn(),
  devices: vi.fn(),
  device: vi.fn(),
  role: vi.fn(),
}));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock("@/lib/api/system", () => ({
  systemApi: {
    createServerEntry: api.create,
    testConnection: api.test,
    listTailscaleDevices: api.devices,
    getTailscaleDevice: api.device,
    hasNativeFilePicker: () => false,
  },
}));
vi.mock("@/lib/api/credentials", () => ({
  credentialsApi: { providers: async () => ({ data: [] }) },
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { organization: { getActiveMemberRole: api.role } },
  useSession: () => ({ data: null }),
}));
vi.mock("@/components/credentials/CredentialForm", () => ({
  CredentialForm: () => <p>account-form</p>,
}));

let root: Root;
let host: HTMLDivElement;

async function render() {
  await act(async () =>
    root.render(
      <PlatformProvider deployMode="docker">
        <I18nProvider>
          <ServerForm onSaved={() => {}} />
        </I18nProvider>
      </PlatformProvider>,
    ),
  );
}
async function chooseConnection(label: string) {
  await act(async () =>
    host.querySelector<HTMLButtonElement>('button[aria-label="Connection"]')!.click(),
  );
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((node) =>
    node.textContent?.includes(label),
  );
  expect(option, `connection option "${label}"`).toBeTruthy();
  await act(async () => option!.click());
}
async function typeHost(value: string) {
  const input = host.querySelector<HTMLInputElement>(
    'input[placeholder="100.100.x.x or host.tailnet.ts.net"], input[placeholder="123.45.67.89"]',
  );
  expect(input, "host input").toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function chooseAuth(label: string) {
  const segment = [...host.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === label,
  );
  expect(segment, `authentication "${label}"`).toBeTruthy();
  await act(async () => segment!.click());
}
/** A new password-auth server needs its password before the form will save or test. */
async function typePassword(value: string) {
  const input = host.querySelector<HTMLInputElement>('input[placeholder="Enter server password"]');
  expect(input, "password input").toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function save() {
  const button = [...host.querySelectorAll("button")].find((node) =>
    node.textContent?.includes("Save"),
  );
  expect(button, "save button").toBeTruthy();
  await act(async () => button!.click());
}
const savedConnection = () => {
  const body = api.create.mock.calls.at(-1)?.[0] as Record<string, unknown>;
  return {
    sshTransport: body?.sshTransport,
    connectionNetwork: body?.connectionNetwork,
    sshHost: body?.sshHost,
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  api.create.mockResolvedValue({ id: "server-new" });
  api.role.mockResolvedValue({ data: { role: "admin" } });
  api.devices.mockResolvedValue({ data: { connected: false } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("offers Tailscale beside SSH and Cloudflare Access, and offers nothing tailnet-related in the pre-account wizard", async () => {
  await render();
  // Plain SSH is the default: no machine picker, no tailnet copy.
  expect(host.textContent).not.toContain("Connect your Tailscale account");
  await act(async () =>
    host.querySelector<HTMLButtonElement>('button[aria-label="Connection"]')!.click(),
  );
  const offered = [...document.querySelectorAll<HTMLElement>('[role="option"]')].map(
    (node) => node.textContent,
  );
  expect(offered.some((text) => text?.includes("Direct SSH"))).toBe(true);
  expect(offered.some((text) => text?.includes("Tailscale"))).toBe(true);
  expect(offered.some((text) => text?.includes("Cloudflare Access"))).toBe(true);
});

it("saves Tailscale as direct SSH over the tailnet and offers the machine picker", async () => {
  await render();
  await chooseConnection("Tailscale");
  await typeHost("ovh-ai.example.ts.net");
  await chooseAuth("Password");
  await typePassword("fixture-password");
  expect(host.textContent).toContain("Connect your Tailscale account");
  expect(api.devices).toHaveBeenCalledTimes(1);
  await save();
  expect(savedConnection()).toEqual({
    sshTransport: "direct",
    connectionNetwork: "tailscale",
    sshHost: "ovh-ai.example.ts.net",
  });
});

it("saves plain SSH with the default network", async () => {
  await render();
  await typeHost("192.0.2.44");
  await typePassword("fixture-password");
  await save();
  expect(savedConnection()).toEqual({
    sshTransport: "direct",
    connectionNetwork: "default",
    sshHost: "192.0.2.44",
  });
});

it("drops the tailnet when the operator switches to Cloudflare Access", async () => {
  await render();
  await typeHost("ssh.example.com");
  await chooseConnection("Tailscale");
  expect(host.textContent).toContain("Connect your Tailscale account");
  await chooseConnection("Cloudflare Access");
  await typePassword("fixture-password");
  await save();
  expect(savedConnection()).toEqual({
    sshTransport: "cloudflare",
    connectionNetwork: "default",
    sshHost: "ssh.example.com",
  });
  expect(host.textContent).not.toContain("Connect your Tailscale account");
});

it("tests a connection with the same pair it will save", async () => {
  await render();
  await chooseConnection("Tailscale");
  await typeHost("ovh-ai.example.ts.net");
  await chooseAuth("Password");
  await typePassword("fixture-password");
  const test = [...host.querySelectorAll("button")].find((node) =>
    node.textContent?.includes("Test"),
  );
  await act(async () => test!.click());
  const body = api.test.mock.calls.at(-1)?.[0] as Record<string, unknown>;
  expect(body).toMatchObject({
    sshTransport: "direct",
    connectionNetwork: "tailscale",
    sshHost: "ovh-ai.example.ts.net",
  });
});

it("opens an existing Tailscale server on the Tailscale choice", async () => {
  vi.clearAllMocks();
  await act(async () =>
    root.render(
      <PlatformProvider deployMode="docker">
        <I18nProvider>
          <ServerForm
            onSaved={() => {}}
            server={
              {
                id: "srv-1",
                name: "ovh-ai",
                sshHost: "ovh-ai.example.ts.net",
                sshPort: 1234,
                sshUser: "rocky",
                sshAuthMethod: "key",
                sshKeyPath: null,
                hasStoredKeyMaterial: true,
                sshJumpHost: null,
                sshArgs: null,
                sshTransport: "direct",
                connectionNetwork: "tailscale",
                isLocal: false,
                createdAt: "2026-12-25T00:00:00.000Z",
                country: null,
              } as never
            }
          />
        </I18nProvider>
      </PlatformProvider>,
    ),
  );
  expect(
    host.querySelector<HTMLButtonElement>('button[aria-label="Connection"]')?.textContent,
  ).toContain("Tailscale");
  expect(api.devices).toHaveBeenCalledTimes(1);
});

/** One machine of the tailnet, as the picker lists and then reads it. */
const machine = (over: Record<string, unknown> = {}) => ({
  id: "n1",
  name: "ovh-ai.example.ts.net",
  hostname: "ovh-ai",
  addresses: ["100.64.81.53"],
  v4: "100.64.81.53",
  os: "linux",
  online: true,
  lastSeen: null,
  tags: [],
  authorized: true,
  blocksIncomingConnections: false,
  isExternal: false,
  ...over,
});
const label = (text: string) =>
  [...host.querySelectorAll("label")].find((node) => node.textContent?.trim() === text);
const passwordInput = () =>
  host.querySelector<HTMLInputElement>('input[placeholder="Enter server password"]');

describe("Tailscale SSH — sign-in by tailnet identity", () => {
  it("is the default on a Tailscale connection: no key, no password, no port to choose", async () => {
    await render();
    await chooseConnection("Tailscale");
    await typeHost("ovh-ai.example.ts.net");
    // It is the selected authentication, and the ordinary credential fields are gone.
    expect(
      [...host.querySelectorAll("button")].find(
        (node) => node.textContent?.trim() === "Tailscale SSH",
      ),
    ).toBeTruthy();
    expect(passwordInput()).toBeNull();
    expect(host.textContent).not.toContain("Paste a private key");
    expect(host.textContent).toContain("No SSH key or password");
    // Tailscale SSH listens on 22 of the tailnet address only, so there is no port field.
    expect(label("Port")).toBeUndefined();
  });

  it("saves and tests with no credential, on port 22, even if a port was typed before", async () => {
    await render();
    await typeHost("100.64.81.53");
    await act(async () => {
      const port = host.querySelector<HTMLInputElement>('input[placeholder="e.g. 22"]');
      expect(port, "port field before switching to Tailscale").toBeTruthy();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(port, "1234");
      port!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await chooseConnection("Tailscale");
    await save();
    const body = api.create.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(body).toMatchObject({
      sshAuthMethod: "tailscale",
      sshPort: 22,
      sshTransport: "direct",
      connectionNetwork: "tailscale",
    });
    // No credential of any kind is sent. The key fields go as null on purpose:
    // they clear a key kept from an earlier method that nothing would dial with.
    expect(body.sshPassword).toBeUndefined();
    expect(body.sshPrivateKey ?? null).toBeNull();
    expect(body.sshKeyPath ?? null).toBeNull();
    const test = [...host.querySelectorAll("button")].find((node) =>
      node.textContent?.includes("Test"),
    );
    await act(async () => test!.click());
    expect(api.test.mock.calls.at(-1)?.[0]).toMatchObject({
      sshAuthMethod: "tailscale",
      sshPort: 22,
    });
  });

  it("still allows an ordinary key or password over the tailnet", async () => {
    await render();
    await chooseConnection("Tailscale");
    await typeHost("ovh-ai.example.ts.net");
    await chooseAuth("Password");
    expect(passwordInput()).toBeTruthy();
    expect(label("Port")).toBeTruthy();
  });

  it("steps off Tailscale SSH when the connection stops being Tailscale", async () => {
    await render();
    await typeHost("ssh.example.com");
    await chooseConnection("Tailscale");
    await chooseConnection("Direct SSH");
    expect(passwordInput()).toBeTruthy();
    await typePassword("fixture-password");
    await save();
    expect(savedConnection()).toEqual({
      sshTransport: "direct",
      connectionNetwork: "default",
      sshHost: "ssh.example.com",
    });
    expect((api.create.mock.calls.at(-1)?.[0] as Record<string, unknown>).sshAuthMethod).toBe(
      "password",
    );
  });

  it("does not offer it for a machine the tailnet says has Tailscale SSH switched off", async () => {
    api.devices.mockResolvedValue({
      data: { connected: true, credentialId: "cred-1", tailnet: "-", devices: [machine()] },
    });
    api.device.mockResolvedValue({ data: machine({ sshEnabled: false }) });
    await render();
    await chooseConnection("Tailscale");
    await typeHost("ovh-ai.example.ts.net");
    expect(host.textContent).toContain("Tailscale SSH is not enabled on this machine");
    expect(
      [...host.querySelectorAll("button")].find(
        (node) => node.textContent?.trim() === "Tailscale SSH",
      ),
    ).toBeUndefined();
    expect(passwordInput()).toBeTruthy();
  });

  it("stays on it for a machine the tailnet confirms", async () => {
    api.devices.mockResolvedValue({
      data: { connected: true, credentialId: "cred-1", tailnet: "-", devices: [machine()] },
    });
    api.device.mockResolvedValue({ data: machine({ sshEnabled: true }) });
    await render();
    await chooseConnection("Tailscale");
    await typeHost("ovh-ai.example.ts.net");
    expect(host.textContent).toContain("Tailscale SSH is enabled on this machine");
    expect(passwordInput()).toBeNull();
  });

  it("reopens a saved Tailscale SSH server on it", async () => {
    await act(async () =>
      root.render(
        <PlatformProvider deployMode="docker">
          <I18nProvider>
            <ServerForm
              onSaved={() => {}}
              server={
                {
                  id: "srv-ts",
                  name: "ovh-ai",
                  sshHost: "ovh-ai.example.ts.net",
                  sshPort: 22,
                  sshUser: "rocky",
                  sshAuthMethod: "tailscale",
                  sshKeyPath: null,
                  hasStoredKeyMaterial: false,
                  sshJumpHost: null,
                  sshArgs: null,
                  sshTransport: "direct",
                  connectionNetwork: "tailscale",
                  isLocal: false,
                  createdAt: "2026-12-25T00:00:00.000Z",
                  country: null,
                } as never
              }
            />
          </I18nProvider>
        </PlatformProvider>,
      ),
    );
    expect(passwordInput()).toBeNull();
    expect(host.textContent).toContain("No SSH key or password");
    expect(label("Port")).toBeUndefined();
  });
});
