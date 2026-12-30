// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getCredentialProvider } from "@repo/core";
import { deviceHost, TailscaleDevicePicker } from "./TailscaleDevicePicker";

const h = vi.hoisted(() => ({
  list: vi.fn(),
  detail: vi.fn(),
  role: vi.fn(),
  accountSaved: vi.fn(),
}));
vi.mock("@/lib/api/system", () => ({
  systemApi: { listTailscaleDevices: h.list, getTailscaleDevice: h.detail },
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { organization: { getActiveMemberRole: h.role } },
}));
vi.mock("@/lib/api/credentials", () => ({
  credentialsApi: { providers: async () => ({ data: [getCredentialProvider("tailscale")] }) },
}));
// The account form has its own suite; here it only needs to announce a save.
vi.mock("@/components/credentials/CredentialForm", () => ({
  CredentialForm: ({ onSaved }: { onSaved: (credential: { id: string }) => void }) => (
    <button
      type="button"
      onClick={() => {
        h.accountSaved();
        onSaved({ id: "cred-new" });
      }}
    >
      account-form
    </button>
  ),
}));

const machine = (over: Record<string, unknown> = {}) => ({
  id: "n1",
  name: "ovh-ai.example.ts.net",
  hostname: "ovh-ai",
  addresses: ["100.64.81.53"],
  v4: "100.64.81.53",
  os: "linux",
  online: true,
  lastSeen: null,
  tags: ["tag:server"],
  authorized: true,
  blocksIncomingConnections: false,
  isExternal: false,
  ...over,
});
const connected = (devices: unknown[]) => ({
  data: { connected: true, credentialId: "cred-1", tailnet: "tail.example.ts.net", devices },
});

let root: Root;
let host: HTMLDivElement;

async function render(props: Partial<Parameters<typeof TailscaleDevicePicker>[0]> = {}) {
  const onChange = vi.fn();
  await act(async () =>
    root.render(<TailscaleDevicePicker host="" onChange={onChange} {...props} />),
  );
  return onChange;
}
async function openMachines() {
  await act(async () =>
    host.querySelector<HTMLButtonElement>('button[aria-label="Machine"]')!.click(),
  );
}
async function choose(text: string) {
  await openMachines();
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((node) =>
    node.textContent?.includes(text),
  );
  expect(option, `option containing "${text}"`).toBeTruthy();
  await act(async () => option!.click());
}
const button = (name: string) =>
  [...host.querySelectorAll("button")].find((node) => node.textContent === name);

beforeEach(() => {
  vi.clearAllMocks();
  h.role.mockResolvedValue({ data: { role: "admin" } });
  h.detail.mockResolvedValue({ data: null });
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

it("prefers the MagicDNS name and falls back to the tailnet IP", () => {
  expect(deviceHost(machine())).toBe("ovh-ai.example.ts.net");
  expect(deviceHost(machine({ name: "" }))).toBe("100.64.81.53");
  expect(deviceHost(machine({ name: "", v4: null }))).toBe("");
});

it("lists the tailnet's machines and fills the address when one is chosen", async () => {
  h.list.mockResolvedValue(
    connected([
      machine({ id: "n1", hostname: "ovh-ai" }),
      machine({
        id: "n2",
        hostname: "db",
        name: "db.example.ts.net",
        v4: "100.64.1.2",
        addresses: ["100.64.1.2"],
        online: false,
        registeredServerId: "srv-db",
      }),
    ]),
  );
  const onChange = await render();
  expect(h.list).toHaveBeenCalledTimes(1);
  await choose("db");
  expect(onChange).toHaveBeenCalledWith("db.example.ts.net");
  // The form stores that address in its host field, which the picker is controlled by.
  await act(async () =>
    root.render(<TailscaleDevicePicker host="db.example.ts.net" onChange={onChange} />),
  );
  // The notes under the list now say what the operator should know before
  // testing: it is already a server here, and it is currently offline.
  expect(host.textContent).toContain("already connected as a server");
  expect(host.textContent).toContain("This machine is offline");
  expect(host.querySelector('button[aria-label="Machine"]')?.textContent).toContain("db");
});

it("reads the chosen machine's full record and warns when Tailscale SSH owns port 22", async () => {
  h.list.mockResolvedValue(connected([machine()]));
  h.detail.mockResolvedValue({ data: machine({ sshEnabled: true }) });
  await render({ host: "ovh-ai.example.ts.net." });
  expect(h.detail).toHaveBeenCalledWith("n1");
  expect(host.textContent).toContain("Tailscale SSH is enabled");
});

it("does not invent the port-22 warning when the record does not carry it", async () => {
  h.list.mockResolvedValue(connected([machine()]));
  h.detail.mockResolvedValue({ data: machine() });
  await render({ host: "ovh-ai.example.ts.net" });
  expect(host.textContent).not.toContain("Tailscale SSH is enabled");
});

it("names a machine that blocks incoming connections", async () => {
  h.list.mockResolvedValue(connected([machine({ blocksIncomingConnections: true })]));
  await render({ host: "ovh-ai.example.ts.net" });
  expect(host.textContent).toContain("blocks incoming Tailscale connections");
});

it("offers to connect the account when none is, then reloads the machines after a save", async () => {
  h.list
    .mockResolvedValueOnce({ data: { connected: false } })
    .mockResolvedValue(connected([machine()]));
  await render();
  expect(host.textContent).toContain("Connect your Tailscale account");
  expect(button("Connect Tailscale account")).toBeTruthy();
  await act(async () => button("Connect Tailscale account")!.click());
  expect(button("account-form")).toBeTruthy();
  await act(async () => button("account-form")!.click());
  expect(h.accountSaved).toHaveBeenCalledTimes(1);
  expect(h.list).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain("Connect your Tailscale account");
  expect(host.querySelector('button[aria-label="Machine"]')).toBeTruthy();
});

it("tells a member without the right to connect an account what to do instead", async () => {
  h.role.mockResolvedValue({ data: { role: "member" } });
  h.list.mockResolvedValue({ data: { connected: false } });
  await render();
  expect(button("Connect Tailscale account")).toBeUndefined();
  expect(host.textContent).toContain("Ask an organization administrator");
});

it("shows a load failure with a retry that asks again", async () => {
  h.list.mockRejectedValueOnce(new Error("down")).mockResolvedValue(connected([machine()]));
  await render();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "Could not load the machines",
  );
  await act(async () => button("Retry")!.click());
  expect(h.list).toHaveBeenCalledTimes(2);
  expect(host.querySelector('button[aria-label="Machine"]')).toBeTruthy();
});

it("says so when the tailnet has no machines", async () => {
  h.list.mockResolvedValue(connected([]));
  await render();
  expect(host.textContent).toContain("This tailnet has no machines yet.");
  expect(host.textContent).toContain("enter the tailnet address");
});

it("says so when the machine has Tailscale SSH switched off, and reports that upward", async () => {
  h.list.mockResolvedValue(connected([machine()]));
  h.detail.mockResolvedValue({ data: machine({ sshEnabled: false }) });
  const onDevice = vi.fn();
  await render({ host: "ovh-ai.example.ts.net", onDevice });
  expect(host.textContent).toContain("Tailscale SSH is not enabled on this machine");
  expect(host.textContent).not.toContain("Tailscale SSH is enabled on this machine");
  // The form hides its sign-in-by-identity option for this machine.
  expect(onDevice).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: "n1", sshEnabled: false }),
  );
});

it("reports what the tailnet confirms, and nothing for a typed address", async () => {
  h.list.mockResolvedValue(connected([machine()]));
  h.detail.mockResolvedValue({ data: machine({ sshEnabled: true }) });
  const onDevice = vi.fn();
  await render({ host: "ovh-ai.example.ts.net", onDevice });
  expect(onDevice).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: "n1", sshEnabled: true }),
  );
  expect(host.textContent).toContain("you can sign in with your tailnet identity");
  const typed = vi.fn();
  await act(async () =>
    root.render(<TailscaleDevicePicker host="100.64.9.9" onChange={vi.fn()} onDevice={typed} />),
  );
  expect(typed).toHaveBeenLastCalledWith(null);
});

it("shows the controller itself as current and not selectable", async () => {
  h.list.mockResolvedValue(
    connected([
      machine({ id: "n1", hostname: "ovh-ai" }),
      machine({
        id: "nc",
        hostname: "contabo",
        name: "contabo.example.ts.net",
        v4: "100.123.76.106",
        addresses: ["100.123.76.106"],
        isController: true,
      }),
    ]),
  );
  const onChange = await render();
  await openMachines();
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((node) =>
    node.textContent?.includes("contabo"),
  );
  expect(option?.getAttribute("aria-disabled")).toBe("true");
  expect(option?.textContent).toContain("Current");
  expect(option?.textContent).toContain("This machine");
  await act(async () => option!.click());
  expect(onChange).not.toHaveBeenCalled();
});

it("hands the form what it knows about the controller machine too", async () => {
  h.list.mockResolvedValue(
    connected([
      machine({
        id: "nc",
        hostname: "contabo",
        name: "contabo.example.ts.net",
        v4: "100.123.76.106",
        addresses: ["100.123.76.106"],
        isController: true,
      }),
    ]),
  );
  const onDevice = vi.fn();
  await render({ host: "contabo.example.ts.net", onDevice });
  expect(onDevice).toHaveBeenLastCalledWith(
    expect.objectContaining({ id: "nc", isController: true }),
  );
});
