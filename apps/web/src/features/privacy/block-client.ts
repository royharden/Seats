import { z } from "zod";
import type { PrivacyBlockClient, PrivacyCommandResponse, OwnBlock } from "./block-controller.ts";
// Match history wire timestamps: complete real calendar instant with an explicit zone.
const instant = z.iso.datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
export function createPrivacyBlockClient(input: { tenantId: string; csrf: () => Promise<string>; fetch: typeof fetch }): PrivacyBlockClient {
  if (!uuid.test(input.tenantId)) throw new Error("Privacy is unavailable.");
  const tenantId = input.tenantId, fetcher = input.fetch, csrf = input.csrf;
  async function request(path: string, body?: unknown): Promise<unknown> {
    const response = await fetcher(path, { method: body === undefined ? "GET" : "POST", credentials: "same-origin", cache: "no-store", redirect: "error",
      headers: { "x-seats-ward": tenantId, ...(body === undefined ? {} : { "content-type": "application/json", "x-seats-csrf": await csrf() }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) throw new Error("Privacy is unavailable.");
    return response.json();
  }
  async function command(commandId: string, payload: object): Promise<PrivacyCommandResponse> {
    if (!uuid.test(commandId)) throw new Error("Privacy is unavailable.");
    const value = await request("/v1/privacy/blocks", { command_id: commandId, tenant_context: tenantId, payload });
    // Only a successful HTTP response with this declared family is definitive.
    if (object(value) && value.family === "forbidden") return { family: "forbidden" };
    if (!object(value) || !["committed", "already_applied"].includes(String(value.family)) || typeof value.blockId !== "string"
      || !uuid.test(value.blockId) || value.durability !== "pending-reconciliation") throw new Error("Privacy is unavailable.");
    return { family: value.family as "committed" | "already_applied", blockId: value.blockId, durability: value.durability };
  }
  return {
    async ownBlocks(): Promise<readonly OwnBlock[]> {
      const value = await request("/v1/privacy/blocks");
      if (!object(value) || !Array.isArray(value.blocks)) throw new Error("Privacy is unavailable.");
      return value.blocks.map((row: unknown) => {
        if (!object(row) || typeof row.blockId !== "string" || !uuid.test(row.blockId) || typeof row.createdAt !== "string"
          || !instant.safeParse(row.createdAt).success) throw new Error("Privacy is unavailable.");
        return { blockId: row.blockId, createdAt: row.createdAt };
      });
    },
    create: (commandId, selectionId, source) => {
      if (!uuid.test(selectionId)) return Promise.reject(new Error("Privacy is unavailable."));
      if (!["history", "current-ride", "leader-preview"].includes(source)) return Promise.reject(new Error("Privacy is unavailable."));
      return command(commandId, { action: "create", selection_id: selectionId, selection_source: source });
    },
    remove: (commandId, blockId) => {
      if (!uuid.test(blockId)) return Promise.reject(new Error("Privacy is unavailable."));
      return command(commandId, { action: "remove", block_id: blockId });
    },
  };
}
