export interface OwnBlock { blockId: string; createdAt: string }
export type PrivacyCommandResponse = { family: "committed" | "already_applied"; blockId: string; durability: "pending-reconciliation" }
  | { family: "forbidden" | "invalid_request" | "idempotency_conflict" | "temporarily_unavailable" };
export interface PrivacyBlockClient {
  ownBlocks(): Promise<readonly OwnBlock[]>;
  create(commandId: string, selectionId: string, source: "history" | "current-ride" | "leader-preview"): Promise<PrivacyCommandResponse>;
  remove(commandId: string, blockId: string): Promise<PrivacyCommandResponse>;
}
export type PrivacyBlockState =
  | { kind: "unavailable" | "loading" | "signed-out" | "pending-reconciliation" }
  | { kind: "ready"; blocks: readonly OwnBlock[]; busy: boolean; durability: "pending-reconciliation" | null };
/** In-memory only. Identity/ward/logout transitions must call clear(). A late
 * prior-session response cannot revive a private screen or optimistic success. */
export function createPrivacyBlockController(client: PrivacyBlockClient, changed: (state: PrivacyBlockState) => void) {
  let state: PrivacyBlockState = { kind: "unavailable" }, generation = 0;
  const set = (next: PrivacyBlockState) => { state = next; changed(structuredClone(next)); };
  async function load(): Promise<void> {
    const current = ++generation;
    set({ kind: "loading" });
    try {
      const blocks = structuredClone(await client.ownBlocks());
      if (current === generation) set({ kind: "ready", blocks, busy: false, durability: null });
    } catch { if (current === generation) set({ kind: "unavailable" }); }
  }
  async function execute(action: "create" | "remove", commandId: string, selected: string, source: "history" | "current-ride" | "leader-preview" = "history"): Promise<void> {
    if (state.kind !== "ready" || state.busy) return;
    const current = generation;
    set({ ...state, busy: true });
    try {
      const result = await (action === "create" ? client.create(commandId, selected, source) : client.remove(commandId, selected));
      if (current !== generation) return;
      if (result.family !== "committed" && result.family !== "already_applied") { set({ kind: "unavailable" }); return; }
      // The canonical pending choice now holds disclosure. Clear old private
      // rows and show only the receipt status until a fresh verified reload.
      set({ kind: "pending-reconciliation" });
    } catch { if (current === generation) set({ kind: "unavailable" }); }
  }
  return {
    get state() { return structuredClone(state); }, load,
    create: (commandId: string, selectionId: string, source: "history" | "current-ride" | "leader-preview") => execute("create", commandId, selectionId, source),
    remove: (commandId: string, blockId: string) => execute("remove", commandId, blockId),
    clear() { generation++; set({ kind: "signed-out" }); },
  };
}
