/** Pure projection/audit DATA shapes. These are not a private grant or current
 * request/seat/policy authority. Operational consumers require their real source. */

export type Capability =
  | "site-admin"
  | "super-leader"
  | "coordinator"
  | "member"
  | "guardian"
  | "driver"
  | "leader";

export type Principal = {
  id: string;
  /** Ward ids where this principal currently holds a seat. Vacant seats are omitted. */
  wardSeats: readonly string[];
  capabilities: readonly Capability[];
  /** Display only. Authorization must not read this. */
  label?: string;
  /** Ward-configured or launch acceptance seat. A calling label does not set this. */
  acceptanceAuthority?: boolean;
};

export type AuditEvent = {
  actorId: string;
  action: string;
  at: string;
  outcome: "allowed" | "refused";
  oldValue?: string;
  newValue?: string;
};

export type Decision<T> =
  | { outcome: "allowed"; value: T; audit: AuditEvent }
  | { outcome: "refused"; audit: AuditEvent };

