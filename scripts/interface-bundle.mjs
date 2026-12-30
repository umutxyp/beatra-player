/**
 * Makes and checks an update of the interface alone (docs/ota.md; the app's
 * side is src-tauri/src/interface.rs). Node only, no packages: it also runs in
 * the job that signs. The signing itself is the Tauri CLI's; no key comes here.
 *
 *   check    --app 0.3.26                                   may this commit go out for that version?
 *   next     --app 0.3.26 --published interface.json        the next serial (1 when the file is not there)
 *   pack     --app 0.3.26 --serial 2 --dist dist --out out [--notes "…"]
 *   withdraw --app 0.3.26 --serial 3 --out out [--notes "…"]
 *   seal     --out out                                      manifest.json + manifest.json.sig → interface.json
 */
import { createHash, createPublicKey, verify } from "node:crypto"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { gzipSync } from "node:zlib"

export const FORMAT = "beatra-interface/1"
export const PAGES = ["index.html", "mini.html", "extractor.html"]
const KINDS = ["html", "js", "css", "json", "woff2", "png", "webp", "jpg", "svg", "ico"]
const MAX_ARCHIVE = 16 * 1024 * 1024
const MAX_UNPACKED = 64 * 1024 * 1024
const MAX_FILES = 1000
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")

export function validPath(path) {
  const kind = path.includes(".") ? path.slice(path.lastIndexOf(".") + 1) : ""
  return (
    path.length <= 200 &&
    path.split("/").every((part) => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part)) &&
    KINDS.includes(kind) &&
    (kind !== "html" || PAGES.includes(path))
  )
}

/** A page's Content-Security-Policy: said once, and before any script (as interface.rs reads it). */
export function policy(html) {
  const tag = '<meta http-equiv="Content-Security-Policy" content="'
  const [before, rest, more] = html.split(tag)
  if (rest === undefined || more !== undefined || /<script/i.test(before) || before.lastIndexOf("<!--") > before.lastIndexOf("-->")) return null
  return rest.includes('"') ? rest.slice(0, rest.indexOf('"')) : null
}

/** The archive and its manifest. `files`: [path, bytes] pairs. */
export function makeBundle(files, { app, serial, created, notes = "" }) {
  const sorted = [...files].sort(([a], [b]) => (a < b ? -1 : 1))
  const parts = []
  const entries = sorted.map(([path, bytes]) => {
    if (!validPath(path)) throw new Error(`${path}: a file the app would not accept`)
    const packed = gzipSync(bytes, { level: 9 })
    parts.push(packed)
    return { path, packed: packed.length, size: bytes.length, sha256: sha256(bytes) }
  })
  for (const page of PAGES) if (!entries.some((e) => e.path === page)) throw new Error(`${page} is missing`)
  const archive = Buffer.concat(parts)
  const unpacked = entries.reduce((sum, e) => sum + e.size, 0)
  if (archive.length > MAX_ARCHIVE || unpacked > MAX_UNPACKED || entries.length > MAX_FILES) throw new Error("larger than the app accepts")
  return { archive, manifest: { ...head(app, serial, created, notes), use: "bundle", size: archive.length, sha256: sha256(archive), files: entries } }
}

/** "Use the pages of the release": withdraws whatever was published before. */
export const makeWithdrawal = ({ app, serial, created, notes = "" }) => ({ ...head(app, serial, created, notes), use: "embedded" })

function head(app, serial, created, notes) {
  if (!VERSION.test(app)) throw new Error(`not a version: ${app}`)
  if (!Number.isSafeInteger(serial) || serial < 1 || serial > 0xffffffff) throw new Error(`not a serial: ${serial}`)
  if (Buffer.byteLength(notes) > 200) throw new Error("the note is longer than 200 bytes")
  return { format: FORMAT, app, serial, created, notes }
}

/** Checks a Tauri/minisign signature (both sides base64 of minisign's text) the way the app does. */
export function signatureHolds(text, signature, key) {
  const lines = (b64) => Buffer.from(b64.trim(), "base64").toString("utf8").split("\n")
  const pub = Buffer.from(lines(key)[1] ?? "", "base64")
  const [, sigLine = "", trusted = "", globalLine = ""] = lines(signature)
  const sig = Buffer.from(sigLine, "base64")
  if (pub.length !== 42 || sig.length !== 74 || !pub.subarray(2, 10).equals(sig.subarray(2, 10))) return false
  if (sig.subarray(0, 2).toString() !== "ED") return false
  const ed25519 = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pub.subarray(10)]),
    format: "der",
    type: "spki",
  })
  const hash = createHash("blake2b512").update(text).digest()
  const comment = Buffer.from(trusted.replace(/^trusted comment: /, ""))
  return verify(null, hash, ed25519, sig.subarray(10)) && verify(null, Buffer.concat([sig.subarray(10), comment]), ed25519, Buffer.from(globalLine, "base64"))
}

/** The commands the pages call, and those the program has and grants. */
export function unknownCommands(sources, buildRs, capabilities) {
  const has = new Set([...buildRs.matchAll(/^\s*"([a-z_0-9]+)",$/gm)].map((m) => m[1]))
  const granted = new Set(capabilities.flatMap((c) => c.permissions.map((p) => (typeof p === "string" ? p : p.identifier))))
  const called = new Set(sources.flatMap((s) => [...s.matchAll(/\binvoke\b(?:<[^()"]*>)?\(\s*["'`]([a-z_0-9]+)["'`]/g)].map((m) => m[1])))
  return [...called].filter((c) => !has.has(c) || !granted.has(`allow-${c.replaceAll("_", "-")}`)).sort()
}

function walk(dir, base = "") {
  return readdirSync(join(dir, base), { withFileTypes: true }).flatMap((e) => {
    const path = base ? `${base}/${e.name}` : e.name
    if (e.isDirectory()) return walk(dir, path)
    if (!e.isFile()) throw new Error(`${path}: neither a file nor a folder`)
    return [path]
  })
}

const conf = () => JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"))
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })

function check(app) {
  const tag = `v${app}`
  const problems = []
  if (!VERSION.test(app)) throw new Error(`not a version: ${app}`)
  if (conf().version !== app) problems.push(`this commit is version ${conf().version}, not ${app}`)
  const native = git("diff", "--name-only", `refs/tags/${tag}`, "HEAD", "--", "src-tauri").trim()
  if (native) problems.push(`the program itself changed since ${tag}, which needs a release:\n    ${native.replaceAll("\n", "\n    ")}`)
  // The JavaScript side of Tauri has to fit the program it talks to.
  const tauri = (lock) =>
    JSON.stringify(Object.entries(JSON.parse(lock).packages).flatMap(([name, p]) => (/node_modules\/@tauri-apps\/(?!cli)/.test(name) ? [[name, p.version]] : [])))
  if (tauri(git("show", `refs/tags/${tag}:package-lock.json`)) !== tauri(readFileSync("package-lock.json", "utf8"))) problems.push("another version of @tauri-apps/api")
  for (const page of PAGES) {
    const now = policy(readFileSync(page, "utf8"))
    if (!now || now !== policy(git("show", `refs/tags/${tag}:${page}`))) problems.push(`${page}: its Content-Security-Policy changed, the app would refuse it`)
  }
  const sources = walk("src").filter((f) => /\.tsx?$/.test(f) && !f.startsWith("dev/")).map((f) => readFileSync(join("src", f), "utf8"))
  const capabilities = readdirSync("src-tauri/capabilities").map((f) => JSON.parse(readFileSync(join("src-tauri/capabilities", f), "utf8")))
  const unknown = unknownCommands(sources, readFileSync("src-tauri/build.rs", "utf8"), capabilities)
  if (unknown.length) problems.push(`commands ${tag} does not have: ${unknown.join(", ")}`)
  if (problems.length) throw new Error(problems.map((p) => `\n  - ${p}`).join(""))
}

function main([command, ...rest]) {
  const args = {}
  for (let i = 0; i < rest.length; i += 2) args[rest[i].replace(/^--/, "")] = rest[i + 1]
  const key = () => conf().plugins.updater.pubkey
  const stamp = () => ({ app: args.app, serial: Number(args.serial), created: new Date().toISOString(), notes: args.notes ?? "" })
  const write = (name, bytes) => {
    mkdirSync(args.out, { recursive: true })
    writeFileSync(join(args.out, name), bytes)
  }
  switch (command) {
    case "check":
      check(args.app)
      return console.log(`An update of the interface of ${args.app} can be made from this commit.`)
    case "next": {
      if (!existsSync(args.published)) return console.log(1)
      const { manifest, signature } = JSON.parse(readFileSync(args.published, "utf8"))
      const now = JSON.parse(manifest)
      if (!signatureHolds(manifest, signature, key()) || now.app !== args.app) throw new Error("the published manifest is not one of ours")
      return console.log(now.serial + 1)
    }
    case "pack": {
      const files = walk(args.dist).map((path) => [path, readFileSync(join(args.dist, path))])
      const { archive, manifest } = makeBundle(files, stamp())
      write(`interface-${manifest.serial}.bin`, archive)
      write("manifest.json", JSON.stringify(manifest))
      return console.log(`r${manifest.serial} for ${manifest.app}: ${files.length} files, ${Math.round(archive.length / 1024)} KB`)
    }
    case "withdraw":
      write("manifest.json", JSON.stringify(makeWithdrawal(stamp())))
      return console.log(`r${args.serial} for ${args.app}: back to the pages of the release`)
    case "seal": {
      const manifest = readFileSync(join(args.out, "manifest.json"), "utf8")
      const signature = readFileSync(join(args.out, "manifest.json.sig"), "utf8").trim()
      if (!signatureHolds(manifest, signature, key())) throw new Error("the signature does not match the key in tauri.conf.json: the app would refuse it")
      return write("interface.json", JSON.stringify({ manifest, signature }))
    }
    default:
      throw new Error("check, next, pack, withdraw or seal")
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main(process.argv.slice(2))
  } catch (e) {
    console.error(`interface-bundle: ${e.message}`)
    process.exitCode = 1
  }
}
