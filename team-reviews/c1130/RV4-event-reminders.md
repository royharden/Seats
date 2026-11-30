# RV4 independent review — event reminders and cancellation

**PASS for the focused local timer package.** Product `3663503dcd1b2e6663b306ad9fdb8c620e4543e8`, accepted base `27696b71ec9cb34049b071942695734a7c83cdc7`, donor overlay base `fcef924bd73c0390ba154cbac1ea003a81cf0a34`. Review ran in a clean detached checkout of the exact pushed product. The delta is three DL4 paths, the byte-identical INT binding from `bfca97f`, and the byte-identical DL3 fence migration from `1644a0b`. Include both dependencies once. No parked ladder added.

## Independent execution

Fresh `seats-c1130-rv4`, DB `seats_c1130_rv4`, volume `seats-c1130-rv4-pg`, PostgreSQL 17.11 at loopback port 20957, local mock admitted, 40 migrations including 0065/0072/0074, pg-boss schema 45. Node 24.18.0 and pnpm 11.9.0. Host sink and real normal-entry worker launched by the journey. All commands below exited 0 independently.

- `pnpm typecheck`.
- `node --import tsx --test apps/worker/src/jobs/calendar-event-timers.test.ts packages/domain/calendar/src/committed-event-timers.test.ts` — 10/10, including the ordinary Sunday Friday schedule, no failures/skips.
- `node --import tsx --test infra/local/journeys/event-reminders.journey.ts` — 1/1, no failures/skips.
- `node --import tsx --test apps/worker/src/bootstrap/local-publication-binding.test.ts` — 10/10, including absent opt-in and production refusal. The shared binding starts a separate single-flight reminder loop and leaves the publication notice tick unchanged. Author's reciprocal injected-query isolation run was not independently rerun.

## Expected and observed

| Case | Expected | Observed |
| --- | --- | --- |
| Live event `a60a5a88-150e-46a6-b656-2294702c9240`, rev 1 | Hold at 06:00 UTC, release at 07:30 UTC | Timer completed, one durable sent row and one matching witnessed mock message to synthetic +12025550148. Notice `d531f014-c7b7-4a1a-8fe3-bd2961391654`. |
| Cancelled event `f44abd06-cdc3-4676-9ea3-0a1727b192a8`, rev 2 | Cancellation before claim suppresses old timer | True calendar cancellation, rev 2 cancellation fence persisted, old timer superseded, zero recipients and zero sends. |
| Expired and elapsed | No sends; no job for elapsed deadline | `15c53c50-10fa-41d4-b276-b8f5e93d49b4` rev 1 expired, `b1afd389-c9cc-4b3c-b813-c619809ff0ed` rev 1 had no row. Every scheduled row was created before its deadline. |
| STOP, lost membership, withdrawn request | Zero sends for all three | Three distinct suppressed recipient rows, no witnesses or mock deliveries for them. |
| Offline sink `0e742830-6a1e-435f-8136-770c6f0fe682`, rev 1 | One ambiguous terminal result, no replay | One witnessed uncertain row; zero deliveries. Worker restart and repeat due/claim returned zero and the sink remained at one overall. |

A separate database read confirmed the clock constraint, cancel fence, recipient outcomes and app/worker claim privilege distinction. The stack was stopped and the reviewer volume retained.

## Boundaries

This run exercises real calendar commands with a seeded leader identity/session and SQL fixture rider/request inputs, not browser sign-up, offer/publish/ack, or a joined event edition. The author's earlier same-pin audience grant refusal did not recur in this run; its cause was not resolved. Keep it visible in the integrated journey. The tested transport failure reached `uncertain`; process death or DB loss between durable claim and finalization can leave `claimed` with unknown delivery and no retry. The quiet-time suppression check covers changes committed before the claim, not revocation during in-flight provider I/O. No assertion of exactly-once or guaranteed delivery across a crash. No local-readiness verdict.
