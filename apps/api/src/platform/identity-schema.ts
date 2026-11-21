// PROPOSED Drizzle mapping of existing migration 0002. No new tables/migration.
// Keys intentionally match createAuth's modelName/fields maps, including snake_case.
import { pgTable, uuid, text, boolean, timestamp } from "drizzle-orm/pg-core";
const date = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
export const identity_user = pgTable("identity_user", {
  id: uuid("id").defaultRandom().primaryKey(), name: text("name").notNull(), email: text("email").notNull(),
  email_verified: boolean("email_verified").notNull(), image: text("image"),
  created_at: date("created_at").notNull(), updated_at: date("updated_at").notNull(),
  phone_number: text("phone_number"), phone_number_verified: boolean("phone_number_verified"),
});
export const identity_session = pgTable("identity_session", {
  id: uuid("id").defaultRandom().primaryKey(), expires_at: date("expires_at").notNull(), token: text("token").notNull(),
  created_at: date("created_at").notNull(), updated_at: date("updated_at").notNull(),
  ip_address: text("ip_address"), user_agent: text("user_agent"), user_id: uuid("user_id").notNull(),
});
export const identity_account = pgTable("identity_account", {
  id: uuid("id").defaultRandom().primaryKey(), account_id: text("account_id").notNull(), provider_id: text("provider_id").notNull(),
  user_id: uuid("user_id").notNull(), access_token: text("access_token"), refresh_token: text("refresh_token"),
  id_token: text("id_token"), access_token_expires_at: date("access_token_expires_at"),
  refresh_token_expires_at: date("refresh_token_expires_at"), scope: text("scope"), password: text("password"),
  created_at: date("created_at").notNull(), updated_at: date("updated_at").notNull(),
});
export const identity_verification = pgTable("identity_verification", {
  id: uuid("id").defaultRandom().primaryKey(), identifier: text("identifier").notNull(), value: text("value").notNull(),
  expires_at: date("expires_at").notNull(), created_at: date("created_at").notNull(), updated_at: date("updated_at").notNull(),
});
export const identitySchema = { identity_user, identity_session, identity_account, identity_verification };
