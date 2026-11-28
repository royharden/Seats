/** Persisted original ingress/prompt/accepted-command lineage. No in-memory business repository.
 * Current worker-purpose authorization is supplied by the integration step and required before every read/write.
 * Proposed SQL must be adopted; no SQL/runtime readiness is claimed by this source alone.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import { hasStopLanguage, isHelp, isOwnOptIn } from "@seats/i18n";
import { assertVerifiedInbound, type VerifiedInbound } from "../../../sms/src/synthetic-vendor.ts";
import type { MessagingPurpose } from "./worker-lease.ts";

export interface MessagingAccess {
  /** Actual persisted lease + D29 current purpose/person verification, never member/capability fallback. */
  require(tx: Tx, authorized: AuthorizedContext, purpose: MessagingPurpose, personId?: string): Promise<void>;
}
export interface PromptContext {
  prompt_id: string; revision: string; kind: "driver_confirmation" | "rider_confirmation" | "insertion_offer";
  occurrence_id: string; context_digest: string; expires_at: string; command_intent: string;
  offer_binding: Record<string,string|number> | null;
}
export interface VerifiedIngress {
  inboundId: string; tenantId: string; receiverId: string; senderPersonId: string; senderContactId: string;
  contactRevision: string; bodyDigest: string; receivedAt: string; classification: "yes" | "no";
  contexts: readonly PromptContext[];
}
interface IngressRow extends Record<string, unknown> {
  sender_token: string;
  inbound_id: string; receiver_id: string; sender_person_id: string | null; sender_contact_id: string | null;
  contact_revision: string | null; body_digest: string; received_at: string;
  classification: string; outcome: string; prompt_snapshot: PromptContext[];
}
const digest = (body: string) => createHash("sha256").update(body).digest("hex");
function classify(body: string): "stop" | "start" | "help" | "yes" | "no" | "unresolved" {
  if (hasStopLanguage(body)) return "stop";
  if (isOwnOptIn(body)) return "start";
  if (isHelp(body)) return "help";
  const word = body.trim().normalize("NFKC").toLocaleUpperCase("en-US");
  return ["YES","SI","SÍ","SIM"].includes(word) ? "yes" : ["NO","NÃO","NAO"].includes(word) ? "no" : "unresolved";
}

export function createSqlIngressRepository(access: MessagingAccess, contactToken: (tenantId: string, phone: string) => string) {
  return {
    async receive(tx: Tx, authorized: AuthorizedContext, input: VerifiedInbound) {
      assertVerifiedInbound(input);
      await access.require(tx,authorized,"messaging.ingress");
      const time = await tx.query<{ at: string }>("SELECT clock_timestamp()::text AS at");
      const receivedAt = time[0]?.at;
      if (!receivedAt || !Number.isFinite(Date.parse(receivedAt))) throw new Error("Trusted ingress clock unavailable");
      const receiver = await tx.query<{ receiver_id: string }>(
        "SELECT receiver_id::text FROM seats_lock_messaging_receiver($1::uuid,$2)",
        [authorized.tenantId,input.receiverKey],
      );
      if (receiver.length !== 1) throw new Error("Receiving endpoint unavailable");
      const receiverId = receiver[0]!.receiver_id;
      const prior = await tx.query<IngressRow>(
        "SELECT * FROM messaging_ingress WHERE tenant_id=$1::uuid AND receiver_id=$2::uuid AND provider_event_id=$3 FOR UPDATE",
        [authorized.tenantId,receiverId,input.eventId],
      );
      if (prior[0]) {
        if (prior[0].body_digest !== digest(input.body)
          || prior[0].sender_token !== contactToken(authorized.tenantId,input.senderPhone)) throw new Error("Inbound event identity conflict");
        return { inboundId: prior[0].inbound_id, outcome: prior[0].outcome, duplicate: true };
      }
      const people = await tx.query<{ person_id: string; contact_id: string; revision: string }>(
        `SELECT c.person_id::text,c.contact_id::text,c.revision::text FROM contact_point c
         JOIN membership m ON m.tenant_id=c.tenant_id AND m.person_id=c.person_id
         JOIN people_profile p ON p.tenant_id=c.tenant_id AND p.person_id=c.person_id
         WHERE c.tenant_id=$1::uuid AND c.kind='phone' AND c.value=$2 AND c.state='verified'
           AND c.sign_in AND p.account_state='claimed' FOR UPDATE OF c,m`,
        [authorized.tenantId,input.senderPhone],
      );
      const sender = people.length === 1 ? people[0]! : null;
      const token = contactToken(authorized.tenantId,input.senderPhone);
      const classification = classify(input.body);
      const suppression = await tx.query(
        `SELECT 1 FROM text_suppression WHERE tenant_id=$1::uuid AND contact_hash=$2
         AND started_at <= $3::timestamptz AND (lifted_at IS NULL OR lifted_at > $3::timestamptz)`,
        [authorized.tenantId,token,receivedAt],
      );
      // STOP never queries/executes ride prompts. Receipt-time chronology survives later START.
      const contexts = sender && !["stop","start","help"].includes(classification) && suppression.length === 0
        ? await tx.query<PromptContext & Record<string,unknown>>(
          `SELECT prompt_id::text,revision::text,kind,occurrence_id::text,context_digest,expires_at::text,command_intent,offer_binding
           FROM messaging_prompt WHERE tenant_id=$1::uuid AND person_id=$2::uuid AND contact_revision=$3::bigint
           AND closed_at IS NULL AND issued_at <= $4::timestamptz AND expires_at > $4::timestamptz
           ORDER BY issued_at,prompt_id FOR UPDATE`,
          [authorized.tenantId,sender.person_id,sender.revision,receivedAt],
        ) : [];
      const outcome = classification === "stop" || (suppression.length > 0 && classification !== "start") ? "suppressed"
        : !sender ? "neutral_unknown" : ["yes","no"].includes(classification) && contexts.length > 0 ? "pending" : "needs_human";
      const inboundId = randomUUID();
      await tx.query(
        `INSERT INTO messaging_ingress
         (tenant_id,inbound_id,receiver_id,provider_event_id,adapter_kind,sender_token,sender_person_id,sender_contact_id,
          contact_revision,body_digest,received_at,classification,outcome,prompt_snapshot)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7::uuid,$8::uuid,$9::bigint,$10,$11::timestamptz,$12,$13,$14::jsonb)`,
        [authorized.tenantId,inboundId,receiverId,input.eventId,input.adapterKind,token,sender?.person_id ?? null,
          sender?.contact_id ?? null,sender?.revision ?? null,digest(input.body),receivedAt,classification,outcome,JSON.stringify(contexts)],
      );
      if (classification === "stop") {
        await tx.query("INSERT INTO text_suppression(tenant_id,contact_hash,reason,started_at,source_message_sid) VALUES($1::uuid,$2,'carrier_opt_out',$3::timestamptz,$4)",
          [authorized.tenantId,token,receivedAt,input.eventId]);
        if (sender) await tx.query("UPDATE text_consent SET state='stopped',route='stop',recorded_at=$4::timestamptz,recorded_by=$2::uuid WHERE tenant_id=$1::uuid AND person_id=$2::uuid AND phone=$3",
          [authorized.tenantId,sender.person_id,input.senderPhone,receivedAt]);
      } else if (classification === "start") {
        await tx.query("UPDATE text_suppression SET lifted_at=$3::timestamptz WHERE tenant_id=$1::uuid AND contact_hash=$2 AND reason='carrier_opt_out' AND lifted_at IS NULL AND started_at <= $3::timestamptz",
          [authorized.tenantId,token,receivedAt]);
        if (sender) await tx.query("UPDATE text_consent SET state='given',route='reply-yes',recorded_at=$4::timestamptz,recorded_by=$2::uuid WHERE tenant_id=$1::uuid AND person_id=$2::uuid AND phone=$3 AND state='stopped'",
          [authorized.tenantId,sender.person_id,input.senderPhone,receivedAt]);
      }
      if (["stop","start"].includes(classification)) await tx.query(
        "INSERT INTO text_consent_event(tenant_id,event_id,contact_hash,person_id,kind,source_message_sid,recorded_at) VALUES($1::uuid,$2::uuid,$3,$4::uuid,$5,$6,$7::timestamptz)",
        [authorized.tenantId,randomUUID(),token,sender?.person_id ?? null,classification,input.eventId,receivedAt],
      );
      return { inboundId, outcome, duplicate: false };
    },

    /** PRE-COMMAND original binding. All actionable contexts remain visible; caller must disambiguate. */
    async verifiedIngress(tx: Tx, authorized: AuthorizedContext, inboundId: string): Promise<VerifiedIngress | null> {
      await access.require(tx,authorized,"messaging.ingress");
      const rows = await tx.query<IngressRow>(
        `SELECT inbound_id::text,receiver_id::text,sender_person_id::text,sender_contact_id::text,contact_revision::text,
         body_digest,received_at::text,classification,outcome,prompt_snapshot FROM messaging_ingress
         WHERE tenant_id=$1::uuid AND inbound_id=$2::uuid FOR UPDATE`,[authorized.tenantId,inboundId]);
      const row = rows[0];
      if (!row || row.outcome !== "pending" || !["yes","no"].includes(row.classification)
        || !row.sender_person_id || !row.sender_contact_id || !row.contact_revision) return null;
      await access.require(tx,authorized,"messaging.ingress",row.sender_person_id);
      return { inboundId,tenantId:authorized.tenantId,receiverId:row.receiver_id,senderPersonId:row.sender_person_id,
        senderContactId:row.sender_contact_id,contactRevision:row.contact_revision,bodyDigest:row.body_digest,
        receivedAt:row.received_at,classification:row.classification as "yes" | "no",contexts:row.prompt_snapshot };
    },

    /** POST-COMMAND history, in the SAME actual command transaction; never invent a receipt. */
    async recordAcceptedIntake(tx: Tx, authorized: AuthorizedContext, input: { inboundId: string; promptId: string; commandId: string; outboxId: string }) {
      await access.require(tx,authorized,"messaging.ingress");
      const accepted=await tx.query<{prompt_id:string;command_id:string;outbox_id:string}>(
        `SELECT prompt_id::text,command_id::text,outbox_id::text FROM messaging_accepted_intake
         WHERE tenant_id=$1::uuid AND inbound_id=$2::uuid`,[authorized.tenantId,input.inboundId]);
      if (accepted[0]) {
        const prior=accepted[0];
        if (prior.prompt_id!==input.promptId || prior.command_id!==input.commandId || prior.outbox_id!==input.outboxId) throw new Error("Accepted ingress identity conflict");
        return; // immutable identical post-command retry, not a new authority grant
      }
      const original = await this.verifiedIngress(tx,authorized,input.inboundId);
      const prompt = original?.contexts.find(p => p.prompt_id === input.promptId);
      if (!original || !prompt) throw new Error("Original accepted prompt binding unavailable");
      const rows = await tx.query<{ committed_version: number; committed_at: string }>(
        `SELECT r.committed_version,r.created_at::text AS committed_at FROM command_receipt r JOIN domain_outbox b
         ON b.tenant_id=r.tenant_id AND b.command_id=r.command_id
         WHERE r.tenant_id=$1::uuid AND r.actor_id=$2::uuid AND r.command_id=$3::uuid AND b.outbox_id=$4::uuid
         AND r.result->>'family'='committed' AND r.result->>'outboxId'=b.outbox_id::text
         AND r.result->>'commandId'=r.command_id::text AND r.result->>'committedVersion'=r.committed_version::text
         AND b.intent=$5 AND b.payload->'smsIntake'->>'inboundId'=$6
         AND b.payload->'smsIntake'->>'promptId'=$7 AND b.payload->'smsIntake'->>'promptRevision'=$8
         AND b.payload->'smsIntake'->>'receiverId'=$9 AND b.payload->'smsIntake'->>'bodyDigest'=$10
         AND b.payload->'smsIntake'->>'contactRevision'=$11 AND b.payload->'smsIntake'->>'occurrenceId'=$12
         AND b.payload->'smsIntake'->>'action'=$13 AND b.payload->'smsIntake'->>'classification'=$14
         AND b.payload->'smsIntake'->>'payloadDigest'=r.payload_digest`,
        [authorized.tenantId,original.senderPersonId,input.commandId,input.outboxId,prompt.command_intent,input.inboundId,
          prompt.prompt_id,prompt.revision,original.receiverId,original.bodyDigest,original.contactRevision,prompt.occurrence_id,
          prompt.kind,original.classification],
      );
      if (rows.length !== 1) throw new Error("Actual committed command/outbox unavailable");
      await tx.query(
        `INSERT INTO messaging_accepted_intake(tenant_id,inbound_id,prompt_id,prompt_revision,command_id,outbox_id,actor_id,committed_version,committed_at)
         VALUES($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::uuid,$7::uuid,$8,$9::timestamptz)`,
        [authorized.tenantId,input.inboundId,input.promptId,prompt.revision,input.commandId,input.outboxId,
          original.senderPersonId,rows[0]!.committed_version,rows[0]!.committed_at],
      );
      await tx.query("UPDATE messaging_ingress SET outcome='processed' WHERE tenant_id=$1::uuid AND inbound_id=$2::uuid",[authorized.tenantId,input.inboundId]);
    },

    /** Historical accepted lineage for D30. Later STOP cannot erase or manufacture this row. */
    async acceptedSmsIntake(tx: Tx, authorized: AuthorizedContext, command: { commandId: string; outboxId: string; committedVersion: number; committedAt: string }) {
      await access.require(tx,authorized,"messaging.ingress");
      return tx.query(
        `SELECT i.inbound_id::text,i.sender_person_id::text,i.sender_contact_id::text,i.contact_revision::text,
         i.receiver_id::text,i.received_at::text,i.body_digest,i.prompt_snapshot,a.prompt_id::text,a.prompt_revision::text
         FROM messaging_accepted_intake a JOIN messaging_ingress i USING(tenant_id,inbound_id)
         WHERE a.tenant_id=$1::uuid AND a.command_id=$2::uuid AND a.outbox_id=$3::uuid
         AND a.committed_version=$4 AND a.committed_at=$5::timestamptz`,
        [authorized.tenantId,command.commandId,command.outboxId,command.committedVersion,command.committedAt],
      );
    },
  };
}
