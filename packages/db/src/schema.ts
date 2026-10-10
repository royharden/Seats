import { integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const tenantMarker = pgTable(
  "tenant_marker",
  {
    tenantId: uuid("tenant_id").notNull(),
    markerId: uuid("marker_id").notNull(),
    label: text("label").notNull(),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.markerId] })],
);

export const commandReceipt = pgTable(
  "command_receipt",
  {
    tenantId: uuid("tenant_id").notNull(),
    actorId: uuid("actor_id").notNull(),
    commandId: uuid("command_id").notNull(),
    payloadDigest: text("payload_digest").notNull(),
    result: jsonb("result").notNull(),
    committedVersion: integer("committed_version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.actorId, table.commandId] })],
);

export const domainOutbox = pgTable(
  "domain_outbox",
  {
    tenantId: uuid("tenant_id").notNull(),
    outboxId: uuid("outbox_id").notNull(),
    commandId: uuid("command_id").notNull(),
    intent: text("intent").notNull(),
    payload: jsonb("payload").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    handedOffAt: timestamp("handed_off_at", { withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.outboxId] })],
);
