import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { gunzipSync } from "node:zlib"
// @ts-expect-error a plain Node script, without types
import { makeBundle, makeWithdrawal, policy, signatureHolds, unknownCommands, validPath } from "../scripts/interface-bundle.mjs"
import { reportDrawn, withRevision } from "../src/lib/interface.ts"

const page = Buffer.from(`<meta http-equiv="Content-Security-Policy" content="default-src 'self'" />`)
const pages: [string, Buffer][] = ["mini.html", "index.html", "extractor.html"].map((p) => [p, page])
const about = { app: "1.2.3", serial: 2, created: "2026-12-30T00:00:00Z" }

test("a bundle unpacks to what went in, in the manifest's order", () => {
  const { archive, manifest } = makeBundle([...pages, ["assets/a.js", Buffer.from("1")]], about)
  let at = 0
  for (const f of manifest.files) {
    const bytes = gunzipSync(archive.subarray(at, at + f.packed))
    assert.equal(bytes.length, f.size)
    assert.equal(bytes.toString(), f.path === "assets/a.js" ? "1" : page.toString())
    at += f.packed
  }
  assert.equal(at, manifest.size)
})

test("nothing the app would refuse is packed", () => {
  assert.throws(() => makeBundle(pages.slice(1), about), /missing/)
  assert.throws(() => makeBundle([...pages, ["a.wasm", page]], about), /not accept/)
  assert.throws(() => makeBundle(pages, { ...about, serial: 0 }), /serial/)
  assert.throws(() => makeWithdrawal({ ...about, app: "1.2.3; rm" }), /version/)
  for (const p of ["../a.js", "/a.js", ".a.js", "a/other.html", "other.html", "a\\b.js"]) assert.equal(validPath(p), false, p)
  assert.equal(validPath("assets/index-Ab_1-x.js"), true)
})

test("the policy of a page", () => {
  assert.equal(policy(page.toString()), "default-src 'self'")
  assert.equal(policy(`<script></script>${page}`), null)
  assert.equal(policy(`${page}${page}`), null)
})

test("a signature holds for its own text and key only", () => {
  const read = (n: string) => JSON.parse(readFileSync(new URL(`../src-tauri/tests-data/interface/${n}.json`, import.meta.url), "utf8"))
  const key = /const KEY: &str = "([^"]+)"/.exec(readFileSync(new URL("../src-tauri/src/interface_tests.rs", import.meta.url), "utf8"))![1]
  const [one, two] = [read("r1"), read("r2")]
  assert.equal(signatureHolds(one.manifest, one.signature, key), true)
  assert.equal(signatureHolds(`${one.manifest} `, one.signature, key), false)
  assert.equal(signatureHolds(one.manifest, two.signature, key), false)
  const real = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8")).plugins.updater.pubkey
  assert.equal(signatureHolds(one.manifest, one.signature, real), false)
})

test("a command the program lacks, or grants to no window, is found", () => {
  const buildRs = '            "one",\n            "two_three",\n            "four",\n'
  const granted = [{ permissions: ["core:x", "allow-one", "allow-two-three"] }]
  assert.deepEqual(unknownCommands(['invoke("one"); invoke<A[]>("two_three", { x })', 'invoke<string | null>("four"); invoke("five")'], buildRs, granted), ["five", "four"])
})

test("the page reports what it shows", async () => {
  const said: string[] = []
  reportDrawn({ isConnected: true, childElementCount: 1 }, (s) => said.push(s), 0)
  reportDrawn({ isConnected: true, childElementCount: 0 }, (s) => said.push(s), 0)
  reportDrawn({ isConnected: false, childElementCount: 1 }, (s) => said.push(s), 0)
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(said, ["drawn", "failed", "failed"])
})

test("the version line", () => {
  assert.equal(withRevision("0.3.26", 2), "0.3.26 · r2")
  assert.equal(withRevision("0.3.26", null), "0.3.26")
  assert.equal(withRevision("", 2), "")
})
