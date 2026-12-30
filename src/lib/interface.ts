import { invoke } from "@tauri-apps/api/core"

/**
 * The pages can be updated on their own, between releases
 * (src-tauri/src/interface.rs, docs/ota.md). The app then has to know that the
 * new ones work, or it goes back to the ones before: each start says how far
 * it got. "running": all its code is there and ran. "drawn": the window shows
 * something. "failed": it cannot.
 */
export type InterfaceStage = "running" | "drawn" | "failed"

export function interfaceStage(stage: InterfaceStage): void {
  void invoke("interface_stage", { stage }).catch(() => {})
}

/** A moment after the first drawing: what breaks right after it (React then empties the root) still counts. */
export function reportDrawn(root: Pick<Element, "childElementCount" | "isConnected">, report: (stage: InterfaceStage) => void = interfaceStage, after = 1500): void {
  setTimeout(() => report(root.isConnected && root.childElementCount > 0 ? "drawn" : "failed"), after)
}

/** "0.3.26", or "0.3.26 · r2" with updated pages. */
export const withRevision = (version: string, revision?: number | null) => (version && revision ? `${version} · r${revision}` : version)
