import atexit, base64, json, os, subprocess, tempfile, time, zipfile
from urllib.parse import quote
from pathlib import Path
cfg = json.loads(base64.b64decode("eyJyb290Ijoid2ViIiwic3RhY2siOiJub2RlIiwia2luZCI6Im5vZGUiLCJwYWdlQ2FjaGUiOnRydWUsIm91dHB1dCI6ImRpc3QiLCJpbnN0YWxsIjoiIiwiYnVpbGQiOiJ0ZXN0IFwiJEJVSUxEX01BUktFUlwiID0gYnVpbHQgJiYgdGVzdCBcIiRTSEFSRURfUEhBU0VcIiA9IHNoYXJlZCAmJiB0ZXN0IC16IFwiJHtSVU5USU1FX01BUktFUit4fVwiICYmIG5leHQgYnVpbGQgLS13ZWJwYWNrIiwic3RhcnRDb21tYW5kIjoibnBtIHN0YXJ0IiwibmV4dFJlY2lwZSI6eyJraW5kIjoibmV4dGpzIiwiZGlyZWN0b3J5IjoiLm5leHQiLCJlbnRyeSI6InNlcnZlci5qcyIsImltbXV0YWJsZUFzc2V0cyI6eyJkaXJlY3RvcnkiOiJzdGF0aWMiLCJ1cmxQYXRoIjoiL19uZXh0L3N0YXRpYyJ9LCJwcm9qZWN0RGlyIjoiLiIsInJ1bnRpbWUiOiJub2RlIiwicm9vdERpcmVjdG9yeSI6IndlYiIsImRlZmF1bHRTdGFydENvbW1hbmQiOiJuZXh0IHN0YXJ0In19"))
env = dict(os.environ)
command_ms = {}
def report_command_times():
    values = [str(command_ms.get(phase, "")) for phase in ("install", "build", "upload")]
    os.write(3, ",".join(values).encode("ascii"))
if os.environ.get("OPENSHIP_REPORT_COMMAND_TIMES") == "1":
    atexit.register(report_command_times)

import hashlib, stat, zlib
cache_errors = (OSError, ValueError, KeyError, EOFError, RuntimeError, zipfile.BadZipFile, zlib.error, subprocess.SubprocessError)

def build_cache(root, checkout, bucket, prefix, recipe, scratch, write_prefix):
    try:
        return prepare_cache(root, checkout, bucket, prefix, recipe, scratch, write_prefix)
    except cache_errors:
        print("Build cache unavailable; continuing the build", flush=True)

def prepare_cache(root, checkout, bucket, prefix, recipe, scratch, write_prefix):
    signature = hashlib.sha256()
    signature.update(subprocess.check_output(["node", "-p", "process.version + '/' + process.arch"]))

    locked = False
    npm_configured = False
    for directory in (root, *root.parents):
        npm_configured |= (directory / ".npmrc").is_file()
        for name in ("package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"):
            lock = directory / name
            if lock.is_file() and lock.resolve().is_relative_to(checkout.resolve()):
                signature.update(str(lock.relative_to(checkout)).encode() + b"\0" + hashlib.sha256(lock.read_bytes()).digest())
                locked = True
        if directory == checkout: break
    if not locked: return None
    filename = signature.hexdigest() + ".zip"
    archive = Path(scratch) / "compiler-cache.zip"
    # Keep npm's dedicated cache outside the checkout and leave user-configured caches alone.
    dirs = {}
    if not npm_configured and not any(k.lower() == "npm_config_cache" for k in env):
        env["npm_config_cache"] = str(Path(scratch).resolve() / "npm")
        dirs["npm"] = Path(env["npm_config_cache"]) / "_cacache"
    if recipe.get("kind") == "nextjs" or cfg.get("stack") == "nextjs":
        # A generic Node project may have retained an output override while Next uses .next.
        directories = dict.fromkeys([recipe.get("directory", ".next"), ".next"])
        for i, output_dir in enumerate(directories):
            for compiler in ("webpack", "swc", "turbopack"):
                dirs[str(i) + "-" + compiler] = root / output_dir / "cache" / compiler
    limit = 256 * 1024**2
    def aws(operation, *options):
        key = (write_prefix if operation == "put-object" else prefix) + "/" + filename
        return subprocess.run(["aws","s3api",operation,"--bucket",bucket,"--key",key,*options],
                              capture_output=True, timeout=45)
    try:
        get = aws("get-object", "--range", "bytes=0-285212671", str(archive))
        if get.returncode == 0:
            # Validate the whole snapshot in scratch before making it visible to the compiler.
            restored = Path(scratch) / "restored"
            with zipfile.ZipFile(archive) as z:
                infos = z.infolist()
                if len(infos) > 50000 or sum(i.file_size for i in infos) > limit:
                    raise ValueError("cache too large")
                for i in infos:
                    path = Path(i.filename)
                    if path.is_absolute() or ".." in path.parts or len(path.parts) < 2 or path.parts[0] not in dirs:
                        raise ValueError("invalid cache member")
                z.extractall(restored)
            for name, dest in dirs.items():
                if (restored/name).is_dir() and dest.resolve() == dest and not dest.exists():
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    (restored/name).rename(dest)
            print("Restored build cache", flush=True)
        else:
            print("Starting with a cold build cache", flush=True)
    except cache_errors:
        print("Build cache unavailable; continuing the build", flush=True)
    def save():
        try:
            pending, size = [], 0
            # Prefer a complete compiler cache. Large caches can be skipped without
            # spending build minutes compressing a snapshot that cannot be saved.
            for name, folder in sorted(dirs.items(), key=lambda item: item[0] == "npm"):
                if folder.resolve() != folder or not folder.is_dir(): continue
                group, group_size = [], 0
                for base, children, files in os.walk(folder, followlinks=False):
                    for filename in files:
                        p = Path(base) / filename
                        info = p.lstat()
                        if not stat.S_ISREG(info.st_mode): continue
                        group_size += info.st_size
                        group.append((p, name + "/" + str(p.relative_to(folder))))
                        if size + group_size > limit or len(pending) + len(group) > 50000: break
                    if size + group_size > limit or len(pending) + len(group) > 50000: break
                else:
                    size += group_size
                    pending.extend(group)
                    continue
                print("Skipped an oversized build cache directory", flush=True)
            if not pending: return
            with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as z:
                for path, member in pending: z.write(path, member)
            saved = aws("put-object", "--body", str(archive), "--if-none-match", "*")
            if saved.returncode == 0:
                print("Saved build cache", flush=True)
            elif b"PreconditionFailed" in saved.stderr or b"ConditionalRequestConflict" in saved.stderr:
                print("A cache snapshot is already staged for this job", flush=True)
            else:
                print("Build completed without saving a cache", flush=True)
        except cache_errors:
            print("Build completed without saving a cache", flush=True)
    return save

with tempfile.TemporaryDirectory() as scratch:
    checkout = Path(os.environ.get("OPENSHIP_CHECKOUT_DIR") or (Path(os.environ["CODEBUILD_SRC_DIR"]) / "openship-source"))
    root = (checkout / cfg["root"]).resolve()
    root.relative_to(checkout.resolve())
    os.chdir(root)
    variables = Path(scratch) / "environment.json"
    subprocess.run(["aws","s3","cp","s3://bucket/source/release/env.json",str(variables),"--only-show-errors"], check=True)
    env.update(json.loads(variables.read_text()))
    variables.unlink()
    recipe = cfg.get("recipe") or {}
    built_framework = cfg.get("stack")
    # A saved generic Node destination can still build a Next.js application.
    # Use the checked-out app's direct dependency, then verify its build manifest.
    next_recipe = cfg.get("nextRecipe")
    if next_recipe and not recipe and Path("package.json").is_file():
        pkg = json.loads(Path("package.json").read_text())
        if any("next" in (pkg.get(key) or {}) for key in ("dependencies", "devDependencies")):
            built_framework = "nextjs"
            recipe = dict(next_recipe)
            if cfg["output"] != ".":
                recipe["directory"] = cfg["output"]
    if recipe.get("kind") == "nextjs":
        env["NEXT_PRIVATE_STANDALONE"] = "1"
    save_cache = build_cache(root, checkout.resolve(), "bucket", "source/release/cache", recipe, scratch, "staging/build-cache/jobs/release")
    for phase in ["install", "build"]:
        if cfg[phase].strip():
            print("Installing dependencies" if phase == "install" else "Running the project build", flush=True)
            if phase == "build":
                env["PATH"] = os.pathsep.join([str(root/"node_modules/.bin"), str(checkout/"node_modules/.bin"), env["PATH"]])
            started = time.monotonic_ns()
            try:
                run = subprocess.run(["bash","-e","-o","pipefail","-c",cfg[phase]], env=env)
            finally:
                command_ms[phase] = (time.monotonic_ns() - started) // 1_000_000
            if run.returncode:
                raise SystemExit(f"{phase.capitalize()} command failed with exit code {run.returncode}")
    print("Preparing the Lambda package" if cfg["kind"] == "node" else "Packaging and uploading build output to S3", flush=True)
    output = (root / cfg["output"]).resolve()
    if cfg["kind"] == "node":
        if recipe.get("kind") == "nextjs" and not (Path(recipe["directory"])/"required-server-files.json").is_file():
            if (Path(next_recipe["directory"])/"required-server-files.json").is_file():
                recipe = next_recipe
            elif not cfg.get("recipe"):
                recipe = None
        cfg["recipe"] = recipe or None
        prepared = subprocess.run(
            ["node", "--input-type=commonjs", "-e", "\nconst fs = require(\"node:fs/promises\");\nconst path = require(\"node:path\");\nconst options = JSON.parse(process.argv[1]);\nasync function resolveArtifact() {\n  const root = process.cwd();\n  const fromProject = async (entry) => {\n    if (typeof entry !== \"string\" || !/\\.[cm]?js$/.test(entry) || path.isAbsolute(entry) || entry.split(\"/\").includes(\"..\")) return;\n    const file = path.resolve(root, entry);\n    try {\n      if ((await fs.stat(file)).isFile()) return { bundleDir: root, entrypoint: path.relative(root, file) };\n    } catch (error) { if (error.code !== \"ENOENT\") throw error; }\n  };\n  const recipe = options.recipe;\n  if (options.entrypoint) {\n    const explicit = await fromProject(options.entrypoint);\n    // Also prepare assets for a manually selected traced server.\n    const traced = recipe?.kind === \"nextjs\" && options.entrypoint.startsWith(recipe.directory + \"/standalone/\");\n    if (explicit && !traced) return explicit;\n    // Earlier versions saved index.js even when no entry file had been chosen.\n    if (!traced && !(recipe && options.entrypoint === \"index.js\")) throw new Error(\"Startup file is missing: \" + options.entrypoint);\n  }\n  let pkg = {};\n  try { pkg = JSON.parse(await fs.readFile(path.join(root, \"package.json\"), \"utf8\")); }\n  catch (error) { if (error.code !== \"ENOENT\") throw error; }\n  const command = options.startCommand?.trim();\n  // Resolve a package script by name without executing its shell command.\n  const script = /^(?:npm|pnpm|yarn|bun)(?: run(?:-script)?)? ([\\w:-]+)(?:\\s+--\\s+(.+))?$/.exec(command || \"\");\n  const scriptBody = script && pkg.scripts?.[script[1]];\n  const start = (scriptBody ? [scriptBody, script[2]].filter(Boolean).join(\" \") : command || pkg.scripts?.start)?.trim();\n  const nodeCommand = /^node\\s+(?:\"([^\"]+)\"|'([^']+)'|([^\\s;&|]+))$/.exec(start || \"\");\n  const nodeEntry = nodeCommand && (nodeCommand[1] || nodeCommand[2] || nodeCommand[3]);\n  // Lambda supplies the listening address. A normal Next CLI start, including\n  // host/port flags, uses the same generated server as an unqualified start.\n  const nextStart = /^(?:NODE_ENV=production\\s+)?next\\s+start(?:\\s+(?:-p|--port|-H|--hostname)(?:=|\\s+)(?:\"[\\w.$:{}-]+\"|'[\\w.$:{}-]+'|[\\w.$:{}-]+))*$/;\n  const tracedStart = recipe?.kind === \"nextjs\" && nodeEntry &&\n    path.normalize(nodeEntry).startsWith(path.normalize(recipe.directory + \"/standalone/\"));\n  const genericDefault = recipe?.kind === \"nextjs\" && options.stack === \"node\" &&\n    nodeEntry === \"index.js\" && !(await fromProject(nodeEntry)) && nextStart.test(pkg.scripts?.start || \"next start\");\n  if (recipe && (!start || start === recipe.defaultStartCommand || options.entrypoint ||\n      (recipe.kind === \"nextjs\" && nextStart.test(start)) || tracedStart || genericDefault)) {\n    const plan = await (async function prepareNodeOutput(options, fs, path) {\n  const quote = (value) => \"'\" + value.replace(/'/g, \"'\\\\''\") + \"'\";\n  const exists = async (file) => {\n    try { return (await fs.stat(file)).isFile(); }\n    catch (error) { if (error.code === \"ENOENT\") return false; throw error; }\n  };\n  const confined = (base, relative) => {\n    const resolved = path.resolve(base, relative);\n    if (resolved !== path.resolve(base) && !resolved.startsWith(path.resolve(base) + path.sep)) throw new Error(\"Build output path escapes its bundle\");\n    return resolved;\n  };\n  const projectDir = path.resolve(options.projectDir);\n  let output = confined(projectDir, options.directory);\n  let bundleDir = options.kind === \"nextjs\" ? path.join(output, \"standalone\") : output;\n  // outputDirectory may point at the standalone bundle itself\n  // (\".next/standalone\") instead of its parent (\".next\"); do not append\n  // \"standalone\" a second time and miss the bundle entirely.\n  if (options.kind === \"nextjs\" && output !== projectDir && path.basename(output) === \"standalone\") {\n    bundleDir = output;\n    output = path.dirname(output);\n  }\n  let entry = options.entry;\n  let base = \"\";\n  if (options.kind === \"nextjs\") {\n    const manifest = path.join(output, \"required-server-files.json\");\n    let appPath = options.rootDirectory ?? \"\";\n    if (await exists(manifest)) {\n      const metadata = JSON.parse(await fs.readFile(manifest, \"utf8\"));\n      // Next emits chunk URLs under assetPrefix (or basePath when no prefix is set).\n      const prefix = metadata.config?.assetPrefix || metadata.config?.basePath || \"/\";\n      base = new URL(prefix, \"https://localhost\").pathname.replace(/\\/+$/, \"\");\n      if (typeof metadata.relativeAppDir === \"string\") appPath = metadata.relativeAppDir;\n    }\n    const nested = path.join(appPath, \"server.js\");\n    // Use Next's manifest (or the selected app path), never the first server.js\n    // found in a bundle that can contain several applications and dependencies.\n    if (await exists(confined(bundleDir, nested))) entry = nested;\n    else entry = \"server.js\";\n  }\n  let plan = null;\n  let runtime = options.runtime || \"node\";\n  let auto = !options.startCommand || options.startCommand === options.defaultStartCommand;\n  if (/^(?:npm|pnpm|yarn|bun)(?: run)? start$/.test(options.startCommand ?? \"\")) {\n    const packageFile = path.join(projectDir, \"package.json\");\n    if (await exists(packageFile)) {\n      const pkg = JSON.parse(await fs.readFile(packageFile, \"utf8\"));\n      auto = pkg.scripts?.start === options.defaultStartCommand;\n    }\n  }\n  if (!auto && options.kind === \"nextjs\") {\n    const explicit = options.startCommand?.match(/^node\\s+((?:[.\\w/-]+\\/)?server\\.js)$/);\n    if (explicit && !(await exists(confined(projectDir, explicit[1])))) {\n      // A monorepo command can be relative to the traced bundle. Resolve it\n      // before staging assets so they are copied beside the actual entry.\n      const candidate = confined(bundleDir, explicit[1]);\n      if (!(await exists(candidate)))\n        throw new Error(\"The configured standalone start command points to a missing server. Clear the override to use automatic output detection.\");\n      entry = path.relative(bundleDir, candidate);\n      runtime = \"node\";\n      auto = true;\n    }\n  }\n  const server = confined(bundleDir, entry);\n  if (await exists(server)) {\n    if (options.kind === \"nextjs\") {\n      const appDir = path.dirname(server);\n      for (const [source, target] of [[path.join(output, \"static\"), confined(appDir, path.join(path.relative(projectDir, output), \"static\"))], [path.join(projectDir, \"public\"), path.join(appDir, \"public\")]]) {\n        try { await fs.cp(source, target, { recursive: true }); }\n        catch (error) { if (error.code !== \"ENOENT\") throw error; }\n      }\n    }\n    if (auto) {\n      plan = { bundleDir, entrypoint: entry, startCommand: runtime + \" \" + quote(entry) };\n      if (options.immutableAssets) plan.assets = { directory: confined(output, options.immutableAssets.directory), base };\n    }\n  }\n  if (options.writeLauncher) {\n    const command = plan\n      ? \"cd \" + quote(path.relative(projectDir, bundleDir) || \".\") + \"\\nexec \" + plan.startCommand\n      : \"exec sh -c \" + quote(options.startCommand || options.defaultStartCommand || \"npm start\");\n    await fs.writeFile(path.join(projectDir, \".openship-start.sh\"), \"#!/bin/sh\\nset -e\\n\" + command + \"\\n\", { mode: 0o755 });\n    console.log(plan ? \"Prepared self-contained application output and automatic start command.\" : \"Using the configured application start command.\");\n  }\n  return plan;\n}\n)({ ...recipe, projectDir: root }, fs, path);\n    if (!plan) throw new Error(\"Missing framework server output in \" + recipe.directory + \". For Next.js SSR use standalone output. Static exports use the static destination.\");\n    if (options.entrypoint && options.entrypoint !== \"index.js\" &&\n        path.resolve(root, options.entrypoint) !== path.resolve(plan.bundleDir, plan.entrypoint)) {\n      throw new Error(\"The selected entry file differs from the built framework server.\");\n    }\n    if (tracedStart && !options.entrypoint && path.resolve(root, nodeEntry) !== path.resolve(plan.bundleDir, plan.entrypoint))\n      throw new Error(\"The configured start command points to a different standalone server than the Next.js build.\");\n    return { bundleDir: plan.bundleDir, entrypoint: plan.entrypoint, assets: plan.assets };\n  }\n  if (start) {\n    const entry = nodeEntry && await fromProject(nodeEntry);\n    if (entry) return entry;\n    throw new Error(\"Cannot resolve the Node start command to a compiled HTTP server. Choose a Startup file in the deployment destination.\");\n  }\n  for (const candidate of [pkg.main, \"index.js\", \"server.js\"]) {\n    const artifact = await fromProject(candidate);\n    if (artifact) return artifact;\n  }\n  throw new Error(\"No compiled Node HTTP server was found. Choose a Startup file in the deployment destination.\");\n}\nresolveArtifact().then(artifact => process.stdout.write(JSON.stringify(artifact))).catch(error => {\n  console.error(error.message);\n  process.exitCode = 1;\n});\n", json.dumps(cfg)], stdout=subprocess.PIPE, text=True)
        if prepared.returncode:
            raise SystemExit(prepared.returncode)
        artifact = json.loads(prepared.stdout)
        output = Path(artifact["bundleDir"]).resolve()
        entry = artifact["entrypoint"]
        print("Prepared HTTP server: " + entry, flush=True)
    output.relative_to(root)
    if not output.is_dir():
        raise RuntimeError("Build output directory is missing")
    def upload(args):
        started = time.monotonic_ns()
        try:
            subprocess.run(args, check=True)
        finally:
            command_ms["upload"] = command_ms.get("upload", 0) + (time.monotonic_ns() - started) // 1_000_000
    def private(name):
        return name.startswith(".env") or name in (".git", ".npmrc", ".netrc", ".gitconfig")
    compiler_cache = None
    if recipe and recipe.get("kind") == "nextjs":
        compiler_cache = (root / recipe["directory"] / "cache").resolve()
    def files(folder, ancestors=()):
        lineage = (*ancestors, folder.resolve())
        for p in sorted(folder.iterdir()):
            name = p.name
            if private(name) or (cfg["kind"] == "static" and (p.is_symlink() or name == "node_modules" or (name.startswith(".") and name != ".well-known"))):
                continue
            real = p.resolve()
            if compiler_cache and real.is_relative_to(compiler_cache):
                continue
            if not real.is_relative_to(output):
                raise RuntimeError("Dependency link leaves the packaged directory: " + str(p.relative_to(output)))
            if any(private(part) for part in real.relative_to(output).parts):
                continue
            if p.is_dir():
                if real in lineage:
                    raise RuntimeError("Cyclic package link: " + str(p.relative_to(output)))
                yield from files(p, lineage)
            elif p.is_file():
                yield p, p.relative_to(output).as_posix()
    if cfg["kind"] == "node":
        archive = Path(scratch) / "app.zip"
        total = 0
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as z:
            for path, key in files(output):
                if key == "openship-bootstrap.mjs":
                    raise RuntimeError("openship-bootstrap.mjs is reserved for the Lambda bootstrap")
                total += path.stat().st_size
                if total + 4904 > 512 * 1024**2:
                    raise RuntimeError("The uncompressed Lambda Web Function package exceeds 512 MiB")
                z.write(path, key)
            if entry not in z.NameToInfo:
                raise RuntimeError("The startup file is excluded from the server package")
            next_dir = (Path(entry).parent / recipe["directory"]).as_posix() if recipe and recipe.get("kind") == "nextjs" else None
            z.writestr("openship-bootstrap.mjs",
                'const [host,port]=process.env.AWS_LAMBDA_HTTP_ENDPOINT.split(":");\n'
                'process.env.NODE_ENV ??= "production";\n'
                'Object.assign(process.env,{HOST:host,HOSTNAME:host,PORT:port});\n'
                + 'const openshipNextOutput = ' + json.dumps(next_dir) + ';\n' + "import { channel } from 'node:diagnostics_channel';\nimport { readFileSync } from 'node:fs';\nimport { join } from 'node:path';\nfunction staticPages(output) {\n  if (output === null) return null; // Plain Node applications own their HTTP cache policy.\n  const pages = new Set();\n  const read = name => JSON.parse(readFileSync(join(import.meta.dirname, output, name), 'utf8'));\n  try {\n    const manifest = read('prerender-manifest.json');\n    const routes = read('routes-manifest.json');\n    const middleware = read('server/middleware-manifest.json');\n    if (manifest.version !== 4 || Object.keys(middleware.middleware).length ||\n        Object.values(routes.rewrites || {}).some(group => !Array.isArray(group) || group.length)) return pages;\n    const functions = read('server/functions-config-manifest.json').functions;\n    if (Object.keys(functions).some(key => /^\\/(?:_?middleware|proxy)$/.test(key))) return pages;\n    for (const [path, page] of Object.entries(manifest.routes)) {\n      if (page.initialRevalidateSeconds === false && !page.experimentalPPR &&\n          (!page.renderingMode || page.renderingMode === 'STATIC')) pages.add((routes.basePath || '') + path);\n    }\n  } catch { return new Set(); } // Unknown framework output continues through Lambda.\n  return pages;\n}\nconst allowedPages = staticPages(openshipNextOutput);\nchannel('http.server.request.start').subscribe(({request, response}) => {\n  const key = request.headers['x-openship-page-key'];\n  const candidate = request.method === 'GET' && typeof key === 'string' &&\n    (!allowedPages || allowedPages.has(request.url) || (request.url?.endsWith('/') && allowedPages.has(request.url.slice(0,-1)))) &&\n    key.startsWith(\"release/\") && /^[a-f0-9]{64}$/.test(key.slice(key.indexOf('/') + 1));\n  const write = response.writeHead;\n  response.writeHead = function(status, reason, headers) {\n    if (typeof reason !== 'string') { headers ??= reason; reason = undefined; }\n    // Node allows both a header map and raw pairs, including repeated Set-Cookie.\n    if (Array.isArray(headers)) {\n      const seen = new Set();\n      for (let i = 0; i < headers.length; i += 2) {\n        const name = headers[i].toLowerCase();\n        if (seen.has(name)) this.appendHeader(name, headers[i+1]);\n        else this.setHeader(name, headers[i+1]);\n        seen.add(name);\n      }\n    } else if (headers) {\n      for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);\n    }\n    const control = String(this.getHeader('cache-control') || '');\n    const directives = control.toLowerCase().split(',').map(s => s.trim());\n    const vary = String(this.getHeader('vary') || '').toLowerCase().split(',').map(s => s.trim());\n    const ttl = directives.filter(s => /^s-maxage=\\d+$/.test(s));\n    const share = candidate && status === 200 && /^text\\/html(?:;|$)/i.test(String(this.getHeader('content-type'))) &&\n      ttl.length === 1 && Number(ttl[0].slice(9)) > 0 && !this.hasHeader('set-cookie') &&\n      !directives.some(s => /^(private|no-cache|no-store|stale-while-revalidate|stale-if-error)(=|$)/.test(s)) &&\n      vary.every(s => /^(|accept|accept-encoding|accept-language|user-agent|host|rsc|next-router-state-tree|next-router-prefetch|next-router-segment-prefetch|next-url)$/.test(s));\n    if (!share) {\n      const browser = control.split(',').map(s => s.trim()).filter(s => s && !/^(public|s-maxage|stale-while-revalidate|stale-if-error)(=|$)/i.test(s));\n      if (!browser.some(s => s.toLowerCase() === 'private')) browser.push('private');\n      this.setHeader('cache-control', browser.join(', '));\n    } else {\n      const shared = Math.min(60, Number(ttl[0].slice(9)));\n      this.setHeader('cache-control', control.replace(/s-maxage=\\d+/i, 's-maxage=' + shared) + ', stale-if-error=0');\n    }\n    return reason === undefined ? write.call(this, status) : write.call(this, status, reason);\n  };\n});\n" +
                'await import(' + json.dumps("./"+quote(entry)) + ');\n')
        if artifact.get("assets"):
            assets = Path(artifact["assets"]["directory"]).resolve()
            assets.relative_to(root)
            if assets.is_dir():
                print("Uploading immutable browser assets for CloudFront", flush=True)
                upload(["aws","s3","cp",str(assets),"s3://bucket/staging/release/browser/","--recursive","--no-follow-symlinks","--cache-control","public,max-age=31536000,immutable","--only-show-errors"])
                descriptor = Path(scratch)/"delivery.json"
                descriptor.write_text(json.dumps({"base": artifact["assets"]["base"], "framework": built_framework}))
                upload(["aws","s3","cp",str(descriptor),"s3://bucket/staging/release/delivery.json","--only-show-errors"])
        print("Uploading the Lambda package to S3", flush=True)
        upload(["aws","s3","cp",str(archive),"s3://bucket/staging/release/app.zip","--only-show-errors"])
    else:
        if not (output/"index.html").is_file():
            raise RuntimeError("Static output must contain index.html")
        public = Path(scratch)/"public"
        public.mkdir()
        import shutil
        for path, key in files(output):
            dest = public / key
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, dest)
        upload(["aws","s3","cp",str(public),"s3://bucket/staging/release/","--recursive","--only-show-errors"])
    if save_cache: save_cache()
