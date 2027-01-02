import { useEffect, useLayoutEffect, useState, type RefObject } from "react"
import { markRanges, rowsFound, searchWords } from "../lib/settings-search-core"
import { useT } from "../lib/i18n"
import { detectPlatform } from "../lib/platform"
import { Close, Search } from "./icons"

/**
 * The search of Settings: what is typed leaves only the settings it fits, in
 * place, with their switches ready to use. It reads the rows as they are on
 * the page, so a new setting is found without being listed anywhere, in the
 * language the app is in.
 *
 * In the markup of a row:
 *   data-part   it belongs to the row before it (they are found together)
 *   data-find   more words it is found by, not written on it (a list's choices)
 */

const MARKS = "settings-find"

export function SettingsSearch({ value, onChange, onEnter }: { value: string; onChange: (v: string) => void; onEnter: () => void }) {
  const t = useT()
  return (
    <div className="settings-search" role="search">
      <Search size={14} />
      <input
        value={value}
        maxLength={80}
        spellCheck={false}
        autoComplete="off"
        placeholder={t.searchSettings}
        aria-label={t.searchSettings}
        aria-keyshortcuts={detectPlatform() === "macos" ? "Meta+F" : "Control+F"}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          // While a word is being composed (Japanese, Chinese, Korean), the keys are the keyboard's own.
          if (e.nativeEvent.isComposing) return
          if (e.key === "Escape" && value) {
            e.preventDefault()
            e.stopPropagation()
            onChange("")
          } else if (e.key === "Enter" && value.trim()) {
            e.preventDefault()
            onEnter()
          }
        }}
      />
      {value && (
        <button
          type="button"
          className="clear"
          aria-label={t.clearFilter}
          title={t.clearFilter}
          onClick={(e) => {
            onChange("")
            e.currentTarget.parentElement?.querySelector("input")?.focus()
          }}
        >
          <Close size={12} />
        </button>
      )}
    </div>
  )
}

/** The text nodes of a row that count: not a log, nor what is only drawn. */
function textNodes(el: Element): Text[] {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (n) => {
    if (n instanceof Element) return n.matches("pre, [aria-hidden=true]") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP
    return n.nodeValue?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
  })
  const out: Text[] = []
  while (walker.nextNode()) out.push(walker.currentNode as Text)
  return out
}

function rowText(el: HTMLElement): string {
  return [el.dataset.find ?? "", ...textNodes(el).map((n) => n.data)].join("\n")
}

/**
 * Hides what the query leaves out, under `ref`, and marks the words found.
 * Returns the sections that stay, or null while nothing is looked for.
 */
export function useSettingsFind(ref: RefObject<HTMLElement | null>, query: string): string[] | null {
  const [found, setFound] = useState<string | null>(null)
  const key = searchWords(query).join(" ")

  useLayoutEffect(() => {
    const root = ref.current
    if (!root || !key) {
      setFound(null)
      return
    }
    const words = key.split(" ")
    // A row found stays until the query changes: one being used ("Off" becoming "3 s") doesn't vanish under the pointer.
    const kept = new Set<Element>()

    const apply = () => {
      const sections: string[] = []
      const ranges: Range[] = []
      const mark = (el: Element | null) => {
        if (!el) return
        for (const node of textNodes(el))
          for (const [start, end] of markRanges(node.data, words)) {
            const range = document.createRange()
            range.setStart(node, start)
            range.setEnd(node, end)
            ranges.push(range)
          }
      }
      const all = [...root.querySelectorAll<HTMLElement>("[data-section]")].map((section) => {
        const title = section.querySelector("h2")
        const rows = [...(section.querySelector(".settings-card")?.children ?? [])] as HTMLElement[]
        const texts = rows.map((el) => ({ text: rowText(el), part: "part" in el.dataset }))
        return { section, title, rows, texts, hits: rowsFound(title?.textContent ?? "", texts, words) }
      })
      // Nothing at all: perhaps a slip of the finger.
      if (!all.some((x) => x.hits.includes(true))) for (const x of all) x.hits = rowsFound(x.title?.textContent ?? "", x.texts, words, true)
      for (const { section, title, rows, hits } of all) {
        let first = true
        rows.forEach((el, i) => {
          const show = hits[i] || kept.has(el)
          el.toggleAttribute("data-out", !show)
          el.toggleAttribute("data-first", show && first)
          if (!show) return
          first = false
          kept.add(el)
          mark(el)
        })
        section.toggleAttribute("data-out", first)
        if (first) continue
        sections.push(section.dataset.section ?? "")
        mark(title)
      }
      // Older web views have no custom highlights: the rows are found there all the same, only not marked.
      if (typeof Highlight === "function" && CSS.highlights) CSS.highlights.set(MARKS, new Highlight(...ranges))
      setFound(sections.join(" "))
    }
    apply()
    // Rows that come, go or change meanwhile (a switch that opens more, a status that arrives).
    const watch = new MutationObserver(apply)
    watch.observe(root, { childList: true, subtree: true, characterData: true })
    return () => {
      watch.disconnect()
      CSS.highlights?.delete(MARKS)
      for (const el of root.querySelectorAll("[data-out], [data-first]")) {
        el.removeAttribute("data-out")
        el.removeAttribute("data-first")
      }
    }
  }, [ref, key])

  // Each new query is read from the top.
  useEffect(() => {
    ref.current?.closest(".settings-scroll")?.scrollTo({ top: 0 })
  }, [ref, key])

  return key && found != null ? found.split(" ").filter(Boolean) : null
}

/** The first control of the first setting found takes the keyboard. */
export function focusFirstFound(root: HTMLElement | null) {
  const usable = "button, input, select, [tabindex='0']"
  for (const row of root?.querySelectorAll<HTMLElement>(".settings-card > :not([data-out])") ?? []) {
    if (row.closest("section[data-out]")) continue
    const el = [...row.querySelectorAll<HTMLElement>(usable)].find((c) => c.tabIndex >= 0 && !(c as HTMLButtonElement).disabled && c.getClientRects().length > 0)
    if (el) return el.focus()
  }
}
