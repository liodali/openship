#!/usr/bin/env node
// Run in a SEPARATE process, never through an inspector on the running API:
//   node --import tsx scripts/diagnostics/nginx-context-retention.mjs
// Deployed Node 22 comparison, without editing installed application files:
//   node --import tsx <this-file> --overlay-stdin < patched-nginx.ts
// The cwd must be the workspace root (/app inside the API container).
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { register, createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { queryObjects } from "node:v8";

const root = process.cwd();
const nginxUrl = pathToFileURL(resolve(root, "packages/adapters/src/infra/nginx.ts")).href;
if (process.argv.includes("--overlay-stdin")) {
  // Substitute only this child's module source. All relative imports keep
  // resolving against the installed provider; no application files change.
  const require = createRequire(resolve(root, "package.json"));
  const tsxRequire = createRequire(require.resolve("tsx"));
  const { transform } = tsxRequire("esbuild");
  const { code } = await transform(readFileSync(0, "utf8"), {
    loader: "ts", format: "esm", target: "es2022",
  });
  const loader = `
    let data;
    export function initialize(input) { data = input; }
    export async function load(url, context, next) {
      if (url.split('?')[0] === data.url)
        return { format: 'module', source: data.code, shortCircuit: true };
      return next(url, context);
    }
  `;
  register(`data:text/javascript;base64,${Buffer.from(loader).toString("base64")}`, {
    parentURL: pathToFileURL(`${root}/`).href,
    data: { url: nginxUrl, code },
  });
}

const { NginxProvider } = await import(nginxUrl);
const { OPENRESTY_DEFAULT_PATHS } = await import(
  pathToFileURL(resolve(root, "packages/adapters/src/infra/openresty-lua.ts")).href
);
const count = () => queryObjects(AsyncLocalStorage, { format: "count" });
const before = count();
async function exercise() {
  for (let i = 0; i < 500; i++) {
    const provider = new NginxProvider({
      paths: OPENRESTY_DEFAULT_PATHS, executor: {}, pinPaths: true,
    });
    // Exercise the real transaction scope with a no-op body: no filesystem,
    // Docker, SSH, TLS, credentials or application process state is touched.
    await provider.withConfigLock(async () => {});
  }
}
await exercise();
await new Promise(resolve => setImmediate(resolve));
const after = count();
const retained = after - before;
console.log(JSON.stringify({ node: process.version, transactions: 500, before, after, retained,
  passed: retained <= 2, overlay: process.argv.includes("--overlay-stdin") }));
if (retained > 2) process.exitCode = 1;
