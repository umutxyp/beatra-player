import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { ACCENTS, accentVars, backdropAccent, backdropLight, blendTint, blendVars, contrast, fromHsl, luminance, parseHex, parseStored, pickTone, pickVivid, plainTint, presetHex, toHex, toHsl, windowTint, type AccentVars, type RGB } from "../src/lib/theme-core.ts"

const hex = (h: string) => parseHex(h)!
// The surfaces accent text sits on (app.css): dark cards and panels, the light sidebar and white.
const DARK = ["#1e1e1e", "#252525", "#2a2a2a", "#2c2c2e"]
const LIGHT = ["#ffffff", "#f7f7f9", "#f0f0f3", "#ececf0"]

function readable(v: AccentVars, label: string) {
  for (const bg of DARK) assert.ok(contrast(hex(v["--accent-text-dark"]), hex(bg)) >= 4.5, `${label}: dark text on ${bg}`)
  for (const bg of LIGHT) assert.ok(contrast(hex(v["--accent-text-light"]), hex(bg)) >= 4.5, `${label}: light text on ${bg}`)
}

test("the Beatra blue is drawn exactly as before", () => {
  const v = accentVars(presetHex("beatra"))
  assert.equal(v["--accent"], "#1f72fe")
  assert.equal(v["--accent-hover"], "#3a85ff")
  assert.equal(v["--accent-text-dark"], "#5aa2ff")
  assert.equal(v["--on-accent"], "#ffffff")
  assert.equal(v["--accent-rgb"], "31, 114, 254")
  readable(v, "beatra")
})

test("every preset: text on a filled accent and accent text meet WCAG AA", () => {
  for (const a of ACCENTS) {
    const v = accentVars(a.hex)
    if (a.id !== "beatra") assert.ok(contrast(hex(v["--accent"]), hex(v["--on-accent"])) >= 4.5, `${a.id} on-accent`)
    readable(v, a.id)
  }
})

test("any cover colour becomes a readable accent", () => {
  for (const c of ["#ffee00", "#00ff00", "#7f7f7f", "#ff0000", "#0000ff", "#3a1d00", "#ff88cc", "#00b3b3", "#123456"]) {
    const v = accentVars(c)
    assert.ok(contrast(hex(v["--accent"]), hex(v["--on-accent"])) >= 4.5, `${c} on-accent`)
    readable(v, c)
  }
})

test("a cover's vivid colour is picked; grey covers give none", () => {
  const px = (rgb: number[], n: number) => Array.from({ length: n }, () => [...rgb, 255]).flat()
  // Mostly dark, a big patch of orange and a speck of blue.
  const orange = pickVivid([...px([10, 10, 10], 600), ...px([240, 120, 30], 300), ...px([20, 60, 250], 10)])
  assert.ok(orange)
  const [r, g, b] = hex(orange!)
  assert.ok(r > g && g > b, orange!)
  assert.equal(pickVivid([...px([128, 128, 128], 500), ...px([250, 250, 250], 300)]), null)
  assert.equal(pickVivid([]), null)
  // See-through pixels don't count.
  assert.equal(pickVivid(Array.from({ length: 400 }, () => [255, 0, 0, 0]).flat()), null)
})

test("gliding between two accents", () => {
  const a = accentVars("#1f72fe")
  const b = accentVars("#d92d20")
  assert.deepEqual(blendVars(a, b, 1), b)
  assert.equal(blendVars(a, b, 0)["--accent"], a["--accent"])
  const mid = blendVars(a, b, 0.5)
  assert.match(mid["--accent"], /^#[0-9a-f]{6}$/)
  assert.equal(mid["--accent-rgb"], hex(mid["--accent"]).join(", "))
})

test("what is kept in localStorage is checked before use", () => {
  assert.equal(parseStored(null), null)
  assert.equal(parseStored("{"), null)
  assert.equal(parseStored(JSON.stringify({ theme: "neon", accent: "beatra" })), null)
  const ok = parseStored(JSON.stringify({ theme: "light", accent: "green", compact: true }))
  assert.equal(ok?.theme, "light")
  assert.equal(ok?.compact, true)
  assert.equal(ok?.vars["--accent"], "#1db954")
  // A value that could break out of a CSS declaration is not used.
  const evil = parseStored(JSON.stringify({ theme: "dark", accent: "artwork", vars: { ...accentVars("#ff0000"), "--accent": "red;}body{display:none" } }))
  assert.equal(evil?.vars["--accent"], "#1f72fe")
})

/** A square cover of these colours, in equal bands from top to bottom. */
const bands = (...colours: RGB[]) => Array.from({ length: 32 }, (_, y) => Array.from({ length: 32 }, () => [...colours[Math.floor((y * colours.length) / 32)], 255]).flat()).flat()

test("a cover's main colour is that of its largest part, and black and white ones have none", () => {
  const hue = (hex: string | null) => toHsl(parseHex(hex!)!)[0]
  // A pale lavender backdrop beats the red lips on it; pickVivid takes the lips.
  const lavender = bands([214, 208, 226], [214, 208, 226], [214, 208, 226], [214, 208, 226], [214, 208, 226], [214, 208, 226], [214, 208, 226], [200, 30, 40])
  assert.ok(Math.abs(hue(pickTone(lavender)) - 260) < 15, pickTone(lavender)!)
  assert.ok(hue(pickVivid(lavender)) > 340 || hue(pickVivid(lavender)) < 15)
  assert.equal(pickTone(bands([0, 0, 0], [128, 128, 128], [255, 255, 255])), null)
  assert.equal(pickTone(bands([20, 20, 22], [240, 240, 238])), null)
  assert.equal(pickTone([]), null)
  assert.equal(pickTone(Array.from({ length: 400 }, () => [255, 0, 0, 0]).flat()), null)
})

test("the window in any cover's colour reads as it does in grey", () => {
  const rgb = (v: string) => v.split(", ").map(Number) as RGB
  const greys = { dark: { bg: "#1e1e1e", "card-hover": "#2f2f2f", sheet: "#2c2c2e" }, light: { bg: "#f5f5f5", "card-hover": "#e4e4e4", sheet: "#f4f4f4" } }
  for (const theme of ["dark", "light"] as const) {
    for (let h = 0; h < 360; h += 15) {
      for (const [s, l] of [[0.1, 0.5], [0.5, 0.2], [0.9, 0.5], [1, 0.95], [1, 0.02]]) {
        const tone = toHex(fromHsl(h, s, l))
        for (const accent of [null, tone, "#0d6efd", "#ffe600", "#101010"]) {
          const v = windowTint(tone, accent, theme)
          const at = `${theme} ${tone} ${accent}`
          for (const value of Object.values(v)) assert.ok(/^(#[0-9a-f]{6}|\d{1,3}, \d{1,3}, \d{1,3})$/i.test(value), `${at}: ${value}`)
          // As light as the grey it takes the place of (a rounded colour is a hair off).
          for (const [name, grey] of Object.entries(greys[theme])) {
            const ratio = contrast(rgb(v[`--tint-${name}`]), parseHex(grey)!)
            assert.ok(ratio < 1.04, `${at} ${name}: ${ratio}`)
          }
          // As an icon. (At its lightest with white words on it, an accent is a hair under 3:1 on a hovered card.)
          for (const name of ["bg", "raised", "sidebar", "panel", "card", "card-hover", "sheet", "pop"]) {
            assert.ok(contrast(parseHex(v["--tint-accent"])!, rgb(v[`--tint-${name}`])) >= 2.7, `${at}: accent on ${name}`)
          }
          assert.ok(contrast(parseHex(v["--tint-on-accent"])!, parseHex(v["--tint-accent"])!) >= 4.4, `${at}: text on the accent`)
          assert.ok(contrast(parseHex(v["--tint-accent-text"])!, rgb(v["--tint-top"])) >= 4.4, `${at}: accent text`)
        }
      }
    }
  }
})

test("a menu's and a sheet's faint words read whatever cover lies behind", () => {
  const css = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8")
  // The frosted values, in the first block that sets them (the others are solid).
  const alpha = (name: string) => Number(new RegExp(`--glass-a-${name}: (0\\.\\d+);`).exec(css)![1])
  const over = (top: RGB, a: number, under: RGB) => top.map((v, i) => v * a + under[i] * (1 - a)) as RGB
  // --text-2, and the brightest and the darkest thing there can be behind.
  const faint = { dark: [[235, 235, 245], 0.6], light: [[94, 94, 99], 1] } as const
  for (const theme of ["dark", "light"] as const) {
    const [ink, a] = faint[theme]
    for (let h = 0; h < 360; h += 15) {
      for (const soft of [false, true]) {
        const v = windowTint(toHex(fromHsl(h, 0.8, 0.5)), null, theme, soft)
        for (const [part, glass] of [["pop", "pop"], ["pop", "sheet"], ["sheet", "sheet"], ["toast", "sheet"]]) {
          for (const behind of [[255, 255, 255], [0, 0, 0]] as RGB[]) {
            const bg = over(v[`--tint-${part}`].split(",").map(Number) as RGB, alpha(glass), behind)
            const ratio = contrast(over(ink as unknown as RGB, a, bg), bg)
            assert.ok(ratio >= 4.5, `${theme} ${h} ${part}: ${ratio.toFixed(2)}`)
          }
        }
      }
    }
  }
})

test("the window glides from one song's colour to the next, and from the greys", () => {
  const a = windowTint("#3060c0", "#3060c0", "dark", true)
  const b = windowTint("#c07020", "#f0a040", "dark", true)
  const grey = plainTint("dark", "#1f72fe")
  // The same parts in all of them, so nothing is left behind or jumps.
  assert.deepEqual(Object.keys(a).sort(), Object.keys(grey).sort())
  assert.deepEqual(blendTint(a, b, 1), b)
  for (const from of [a, grey]) {
    assert.deepEqual(blendTint(from, b, 0), from)
    for (const value of Object.values(blendTint(from, b, 0.4))) assert.match(value, /^(#[0-9a-f]{6}|\d{1,3}, \d{1,3}, \d{1,3})$/)
  }
  // Softer than a page's own colour, as light.
  const full = windowTint("#3060c0", "#3060c0", "dark")
  const spread = (v: string) => Math.max(...v.split(",").map(Number)) - Math.min(...v.split(",").map(Number))
  assert.ok(spread(a["--tint-bg"]) < spread(full["--tint-bg"]))
})

test("white words read on any cover blurred behind Now Playing", () => {
  const WHITE: RGB = [255, 255, 255]
  const covers: [string, number[]][] = [
    ["white", bands(WHITE)],
    ["black", bands([0, 0, 0])],
    ["half white", bands([0, 0, 0], WHITE)],
    ["yellow", bands([255, 235, 0])],
    ["pastels", bands([250, 220, 230], [220, 240, 250])],
    ["mid", bands([120, 90, 160], [40, 60, 90])],
  ]
  const light: Record<string, number> = {}
  for (const [name, pixels] of covers) {
    const f = (light[name] = backdropLight(pixels))
    assert.ok(f >= 0.36 && f <= 0.92, `${name}: ${f}`)
    // The lightest part, as it is drawn (`brightness` scales the encoded values).
    for (let i = 0; i < pixels.length; i += 4) {
      const drawn = [pixels[i] * f, pixels[i + 1] * f, pixels[i + 2] * f] as RGB
      assert.ok(contrast(WHITE, drawn) >= 4.5, `${name}: ${contrast(WHITE, drawn)}`)
    }
  }
  assert.equal(light.black, 0.92)
  assert.ok(light.mid > light.pastels && light.pastels >= light.white)
  assert.ok(backdropLight([]) < 0.5)
  // Its accent stands out on the lightest backdrop there can be.
  for (const hex of ["#101010", "#0d6efd", "#ff0000", "#ffe600", "#ffffff"]) {
    const accent = luminance(parseHex(backdropAccent(hex)["--accent"])!)
    assert.ok((accent + 0.05) / (0.155 + 0.05) >= 2.9, hex)
  }
})
