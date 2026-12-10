/** R1: the adapter's list of incoming texts. Injected fake transports only: no provider/account
 * request and no real credential. */
import assert from "node:assert/strict";
import test from "node:test";
import { createTwilioProvider, type TwilioHttpRequest, type TwilioHttpTransport,
  type TwilioProviderConfig } from "../src/twilio-provider.ts";

const account = `AC${"a".repeat(32)}`;
const listPath = `/2010-04-01/Accounts/${account}/Messages.json`;
const member = "+15555550123";
const sid = (n: number) => `SM${n.toString(16).padStart(32, "0")}`;
function config(): TwilioProviderConfig {
  return { accountSid: account, credentials: { kind: "auth-token", authToken: "f".repeat(32) },
    sender: { kind: "messaging-service", messagingServiceSid: `MG${"b".repeat(32)}` }, timeoutMs: 1000 };
}
const at = (iso: string) => new Date(iso).toUTCString().replace("GMT", "+0000");
const inbound = (n: number, iso: string, body: string, changes: Record<string, unknown> = {}) =>
  ({ sid: sid(n), account_sid: account, direction: "inbound", from: member, to: "+15555550199", body, date_sent: at(iso), ...changes });
const outbound = (n: number, iso: string | null) =>
  ({ sid: sid(n), account_sid: account, direction: "outbound-api", from: "+15555550199", to: member, body: "Ride text", date_sent: iso ? at(iso) : null });
function fake(pages: (url: string) => { status?: number; value: unknown }) {
  const calls: { url: string; request: TwilioHttpRequest }[] = [];
  const transport: TwilioHttpTransport = async (url, request) => {
    calls.push({ url, request });
    const page = pages(url);
    return new Response(JSON.stringify(page.value), { status: page.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return { calls, provider: createTwilioProvider(config(), transport) };
}
const since = new Date("2026-12-13T15:00:00Z");

test("listInbound asks for the UTC day with one bounded GET and keeps incoming texts at or after `since`, oldest first", async () => {
  const f = fake(() => ({ value: { next_page_uri: null, messages: [
    outbound(1, "2026-12-13T16:00:00Z"),
    inbound(2, "2026-12-13T15:30:00Z", "START"),
    inbound(3, "2026-12-13T15:00:00Z", "Stop"), // the same second as `since` is included
    inbound(4, "2026-12-13T14:59:59Z", "STOP"), // before `since`
    outbound(5, null), // queued, never sent
  ] } }));
  const listed = await f.provider.listInbound({ since });
  assert.deepEqual(listed, { unusable: 0, newestSentAt: new Date("2026-12-13T16:00:00Z"), messages: [
    { sid: sid(3), from: member, body: "Stop", sentAt: new Date("2026-12-13T15:00:00Z") },
    { sid: sid(2), from: member, body: "START", sentAt: new Date("2026-12-13T15:30:00Z") }] });
  assert.equal(f.calls.length, 1);
  const { url, request } = f.calls[0]!;
  assert.equal(url, `https://api.twilio.com${listPath}?DateSent%3E=2026-12-13&PageSize=1000`);
  assert.equal(request.method, "GET");
  assert.equal(request.redirect, "error");
  assert.equal(request.body, undefined);
  assert.match(request.headers.Authorization!, /^Basic /);
});

test("what_bug_this_catches: a busy day of sent texts hides the STOP behind the first page", async () => {
  const next = `${listPath}?DateSent%3E=2026-12-13&PageSize=1000&Page=1&PageToken=PAabc`;
  const first = Array.from({ length: 1000 }, (_, i) => outbound(1000 + i, "2026-12-13T16:00:00Z"));
  const f = fake(url => url.includes("Page=1")
    ? { value: { next_page_uri: null, messages: [inbound(7, "2026-12-13T15:10:00Z", "STOP")] } }
    : { value: { next_page_uri: next, messages: first } });
  const listed = await f.provider.listInbound({ since });
  assert.deepEqual(listed?.messages.map(m => m.sid), [sid(7)]);
  assert.deepEqual(f.calls.map(c => c.url), [`https://api.twilio.com${listPath}?DateSent%3E=2026-12-13&PageSize=1000`, `https://api.twilio.com${next}`]);
});

test("paging stops at the first page wholly older than `since`", async () => {
  const f = fake(() => ({ value: { next_page_uri: `${listPath}?Page=1&PageToken=PAolder`,
    messages: [outbound(1, "2026-12-13T09:00:00Z"), inbound(2, "2026-12-13T08:00:00Z", "STOP")] } }));
  assert.deepEqual(await f.provider.listInbound({ since }), { messages: [], unusable: 0, newestSentAt: new Date("2026-12-13T09:00:00Z") });
  const empty = fake(() => ({ value: { next_page_uri: null, messages: [] } }));
  assert.deepEqual(await empty.provider.listInbound({ since }), { messages: [], unusable: 0, newestSentAt: null }, "an empty list has no Twilio time");
  assert.equal(f.calls.length, 1);
});

test("all or nothing: a failed, malformed, foreign-account, foreign-page or endless list is null", async () => {
  const good = inbound(2, "2026-12-13T15:30:00Z", "STOP");
  const cases: Record<string, (url: string) => { status?: number; value: unknown }> = {
    "http 500": () => ({ status: 500, value: { messages: [good], next_page_uri: null } }),
    "no messages array": () => ({ value: { next_page_uri: null } }),
    "another account's row": () => ({ value: { next_page_uri: null, messages: [{ ...good, account_sid: `AC${"9".repeat(32)}` }] } }),
    "incoming text without a sent time": () => ({ value: { next_page_uri: null, messages: [{ ...good, date_sent: null }] } }),
    "next page on another host": () => ({ value: { next_page_uri: "https://example.com/steal", messages: [good] } }),
    "next page on another path": () => ({ value: { next_page_uri: `/2010-04-01/Accounts/AC${"9".repeat(32)}/Messages.json?Page=1`, messages: [good] } }),
    "second page fails": url => url.includes("Page=1") ? { status: 503, value: {} } : { value: { next_page_uri: `${listPath}?Page=1`, messages: [good] } },
    "more pages than the bound": () => ({ value: { next_page_uri: `${listPath}?Page=1`, messages: [good] } }),
  };
  for (const [name, pages] of Object.entries(cases)) {
    const f = fake(pages);
    assert.equal(await f.provider.listInbound({ since }), null, name);
    if (name === "more pages than the bound") assert.equal(f.calls.length, 20, "the page bound is 20");
  }
});

test("an incoming text Seats cannot record against is counted, never silently dropped", async () => {
  const f = fake(() => ({ value: { next_page_uri: null, messages: [
    inbound(2, "2026-12-13T15:30:00Z", "STOP", { sid: `SM${"A".repeat(32)}` }), // uppercase id: the stored function refuses it
    inbound(3, "2026-12-13T15:31:00Z", "STOP", { from: "12345" }), // a short code is not a member's phone
    inbound(4, "2026-12-13T15:32:00Z", "STOP"),
  ] } }));
  const listed = await f.provider.listInbound({ since });
  assert.equal(listed?.unusable, 2);
  assert.deepEqual(listed?.messages.map(m => m.sid), [sid(4)]);
});
