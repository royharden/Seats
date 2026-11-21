import assert from "node:assert/strict";
import { test } from "node:test";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { DriverOffer, type DriverOfferProps } from "./offer-form.tsx";
import type { DriverSelfView } from "./self-source.ts";
import { createDriverRefreshController } from "./refresh-controller.ts";
import { createWithdrawalController } from "./withdrawal-controller.ts";
import { DriverWithdrawal } from "./withdrawal.tsx";

// Focused node:test suite: --experimental-test-module-mocks --import tsx --test
// This imports the ACTUAL mount after replacing its host and held dependencies.
// The doubles never import/evaluate session, plan, progress or acknowledgment code.
// No DOM implementation, browser, HTTP server or production fetch is used.
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const occurrence: DriverOfferProps["occurrence"] = { id: id(1), label: "Synthetic ride", localDate: "2026-10-25",
  startLocal: "09:00", timezone: "America/New_York", destination: "Synthetic meeting place" };
type WithdrawalProps = Parameters<typeof DriverWithdrawal>[0];
type Mounted = ReturnType<typeof import("./mount.ts")["mountDriverOffer"]>;
type Listener = (event: { persisted: boolean }) => void;
class BrowserHost {
  listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, listener: Listener) {
    const listeners = this.listeners.get(type) ?? new Set<Listener>(); listeners.add(listener); this.listeners.set(type, listeners);
  }
  removeEventListener(type: string, listener: Listener) { this.listeners.get(type)?.delete(listener); }
  emit(type: string, persisted = false) { for (const listener of this.listeners.get(type) ?? []) listener({ persisted }); }
}
class ElementHost {
  children: ElementHost[] = [];
  content: ReactNode = null;
  history: ReactNode[] = [];
  unmounts = 0;
  constructor(readonly ownerDocument: DocumentHost) {}
  replaceChildren(...children: ElementHost[]) { this.children = children; }
}
class DocumentHost {
  defaultView = new BrowserHost();
  createElement() { return new ElementHost(this); }
}
function findProps<P>(node: ReactNode, type: unknown): P | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode }>(child)) continue;
    if (child.type === type) return child.props as unknown as P;
    const nested = findProps<P>(child.props.children, type); if (nested) return nested;
  }
  return undefined;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve };
}
const drain = () => new Promise<void>(resolve => setImmediate(resolve));
const ownView = (version = 41): DriverSelfView => ({ occurrenceId: occurrence.id, inputVersion: String(version), tenantVersion: version,
  readiness: "ready", vehicle: null, rideAlongPeople: [], offers: [
    { offerId: id(2), vehicleId: id(3), status: "confirmed", legs: ["outbound", "return"], rideAlongs: null },
    { offerId: id(4), vehicleId: id(3), status: "withdrawn", legs: ["return"], rideAlongs: null },
  ] });
interface Post { url: string; body: string; signal: AbortSignal | null | undefined }
class Harness {
  document = new DocumentHost(); element = this.document.createElement();
  mounted!: Mounted;
  view = ownView(); selfGets = 0; planRefreshes = 0;
  invalidations = 0; refreshDisposes = 0; withdrawalClears = 0; withdrawalDisposes = 0;
  authorityLost = 0; progressUnknown = false; ackUnknown = false;
  subscriptions = new Set<() => void>();
  posts: Post[] = []; offerPosts = 0;
  selfReply: () => Promise<Response> = async () => Response.json(this.view);
  withdrawalReply: (post: Post) => Promise<Response> = async post => {
    const command = JSON.parse(post.body) as { command_id: string; expected_version: number; payload: { offer_id: string } };
    this.view = { ...this.view, tenantVersion: command.expected_version + 1,
      offers: this.view.offers.map(offer => ({ ...offer, status: "withdrawn" as const })) };
    return Response.json({ family: "committed", commandId: command.command_id, offerId: command.payload.offer_id,
      committedVersion: command.expected_version + 1 });
  };
  fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("/v1/supply/self?")) { this.selfGets++; return this.selfReply(); }
    if (url === "/v1/supply/offers") { this.offerPosts++; throw Error("Synthetic lost new-offer reply"); }
    assert.match(url, /^\/v1\/supply\/offers\/[^/]+\/withdraw$/);
    const post = { url, body: String(init?.body), signal: init?.signal }; this.posts.push(post); return this.withdrawalReply(post);
  };
  get withdrawalHost() { const host = this.element.children[1]; assert.ok(host); return host; }
  get withdrawal() { const props = findProps<WithdrawalProps>(this.withdrawalHost.content, DriverWithdrawal); assert.ok(props); return props; }
  get offer() { const host = this.element.children[0]; assert.ok(host); const props = findProps<DriverOfferProps>(host.content, DriverOffer); assert.ok(props); return props; }
}

test("WDR-001 actual production mount owns withdrawal choices, callbacks, holds and lifecycle", { concurrency: false }, async t => {
  let active: Harness;
  const heldComponent = () => null;
  // Render capture is a React root double, not another copy of mount wiring.
  t.mock.module("react-dom/client", { namedExports: { createRoot: (host: ElementHost) => ({
    render(content: ReactElement) { host.content = content; host.history.push(content); },
    unmount() { host.unmounts++; host.content = null; },
  }) } });
  t.mock.module("react-dom", { namedExports: { flushSync: (work: () => void) => work() } });
  t.mock.module(new URL("../../shell/session.ts", import.meta.url), { namedExports: {
    currentSession: () => ({ signedIn: true, tenantId: id(5) }), sessionGeneration: () => 7,
    onSessionChange: (changed: () => void) => { const owner = active; owner.subscriptions.add(changed); return () => owner.subscriptions.delete(changed); },
  } });
  t.mock.module(new URL("./current-plan-source.ts", import.meta.url), { namedExports: { createDriverPlanSource: () => ({}) } });
  t.mock.module(new URL("./current-plan.tsx", import.meta.url), { namedExports: {
    DriverCurrentPlan: heldComponent, createDriverPlanController: () => { const owner = active; return {
      async refresh() { owner.planRefreshes++; }, clear() {}, dispose() {},
    }; },
  } });
  t.mock.module(new URL("./progress-source.ts", import.meta.url), { namedExports: {
    createDriverProgressSource: () => { const owner = active; return { hasUncertainIntent: () => owner.progressUnknown }; },
  } });
  t.mock.module(new URL("./progress-controller.ts", import.meta.url), { namedExports: {
    createDriverProgressController: () => ({ planChanged() {}, record() {}, retry() {}, refresh() {}, clear() {}, dispose() {} }),
  } });
  t.mock.module(new URL("./progress.tsx", import.meta.url), { namedExports: { DriverProgress: heldComponent } });
  t.mock.module(new URL("./ack-source.ts", import.meta.url), { namedExports: {
    createDriverAckSource: () => { const owner = active; return { hasUncertainIntent: () => owner.ackUnknown }; },
  } });
  t.mock.module(new URL("./ack.tsx", import.meta.url), { namedExports: {
    DriverAcknowledgment: heldComponent,
    createDriverAckController: () => ({ planChanged() {}, acknowledge() {}, retry() {}, refresh() {}, clear() {}, dispose() {} }),
  } });
  // Passthrough spies observe the production callbacks; real controllers still run.
  t.mock.module(new URL("./refresh-controller.ts", import.meta.url), { namedExports: {
    createDriverRefreshController: (...args: Parameters<typeof createDriverRefreshController>) => {
      const owner = active, controller = createDriverRefreshController(...args);
      return { ...controller, invalidate() { owner.invalidations++; controller.invalidate(); },
        dispose() { owner.refreshDisposes++; controller.dispose(); } };
    },
  } });
  t.mock.module(new URL("./withdrawal-controller.ts", import.meta.url), { namedExports: {
    createWithdrawalController: (...args: Parameters<typeof createWithdrawalController>) => {
      const owner = active, controller = createWithdrawalController(...args);
      return { ...controller, clear() { owner.withdrawalClears++; controller.clear(); },
        dispose() { owner.withdrawalDisposes++; controller.dispose(); } };
    },
  } });
  t.mock.method(globalThis, "fetch", ((input, init) => active.fetcher(input, init)) satisfies typeof fetch);
  // Deliberately no static import: held modules must be replaced before loading mount.
  const { mountDriverOffer } = await import("./mount.ts");
  async function mount(configure: (host: Harness) => void = () => {}) {
    const host = active = new Harness(); configure(host);
    host.mounted = mountDriverOffer(host.element as unknown as HTMLElement, { occurrence, csrf: async () => "synthetic-csrf",
      onReauthorize() {}, onAuthorityLost() { host.authorityLost++; } });
    await drain(); return host;
  }

  await t.test("only current confirmed own offers supply the exact command target/version; commit refreshes", async () => {
    const host = await mount();
    try {
      assert.equal(host.posts.length, 0);
      assert.deepEqual(host.withdrawal.choices, [{ occurrenceId: occurrence.id, offerId: id(2), expectedVersion: 41, legs: ["outbound", "return"] }]);
      host.withdrawal.withdraw(id(4)); await drain(); assert.equal(host.posts.length, 0);
      const gets = host.selfGets, plans = host.planRefreshes;
      host.withdrawal.withdraw(id(2)); await drain();
      assert.equal(host.posts.length, 1); const post = host.posts[0]; assert.ok(post);
      assert.equal(post.url, `/v1/supply/offers/${id(2)}/withdraw`);
      assert.deepEqual(JSON.parse(post.body), { command_id: JSON.parse(post.body).command_id, tenant_context: id(5), expected_version: 41,
        payload: { occurrence_id: occurrence.id, offer_id: id(2) } });
      assert.equal(host.selfGets, gets + 1); assert.equal(host.planRefreshes, plans + 1);
      assert.ok(host.withdrawalHost.history.some(node => findProps<WithdrawalProps>(node, DriverWithdrawal)?.state.kind === "saved"));
      assert.deepEqual(host.withdrawal.choices, []); assert.equal(host.withdrawal.state.kind, "idle");
    } finally { host.mounted.dispose(); }
  });

  await t.test("pending invalidates refresh; unresolved withdrawal holds refresh/navigation and retries identical command", async () => {
    const reply = deferred<Response>(); const host = await mount(host => { host.withdrawalReply = () => reply.promise; });
    try {
      host.withdrawal.withdraw(id(2));
      assert.equal(host.withdrawal.state.kind, "pending"); assert.equal(host.invalidations, 1);
      await drain(); assert.equal(host.posts.length, 1); assert.equal(host.mounted.hasUncertainIntent(), true);
      const gets = host.selfGets; await host.mounted.refresh(); assert.equal(host.selfGets, gets);
      reply.resolve(Response.json({ family: "temporarily_unavailable" }, { status: 503 })); await drain();
      assert.equal(host.withdrawal.state.kind, "uncertain");
      await host.mounted.refresh(); assert.equal(host.selfGets, gets); assert.equal(host.withdrawal.state.kind, "uncertain");
      const first = host.posts[0]; assert.ok(first);
      host.withdrawalReply = async post => { assert.equal(post.url, first.url); assert.equal(post.body, first.body);
        const command = JSON.parse(post.body) as { command_id: string }; host.view = { ...ownView(42), offers: [] };
        return Response.json({ family: "already_applied", commandId: command.command_id, offerId: id(2), committedVersion: 42 }); };
      host.withdrawal.retry(); await drain();
      assert.equal(host.posts.length, 2); assert.equal(host.invalidations, 2); assert.equal(host.selfGets, gets + 1);
      assert.equal(host.mounted.hasUncertainIntent(), false); assert.deepEqual(host.withdrawal.choices, []);
    } finally { host.mounted.dispose(); }
  });

  await t.test("uncertain new offer also holds refresh and blocks a current withdrawal; other navigation holds remain combined", async () => {
    const host = await mount(host => { host.view = { ...ownView(), offers: [] }; });
    try {
      const offerSource = host.offer.source;
      host.view = ownView(); await host.mounted.refresh();
      const result = await offerSource.submit({ occurrenceId: occurrence.id, vehicleId: id(3), outbound: true, return: false,
        startPoint: "Synthetic origin", earliestLeave: "08:30", showPhoneOnDay: false,
        rideAlongs: { outbound: { confirmed: true, personIds: [] } } }, 41);
      assert.equal(result.kind, "uncertain"); assert.equal(host.offerPosts, 1); assert.equal(host.mounted.hasUncertainIntent(), true);
      const gets = host.selfGets; await host.mounted.refresh(); assert.equal(host.selfGets, gets);
      host.withdrawal.withdraw(id(2)); await drain(); assert.equal(host.posts.length, 0); assert.equal(host.invalidations, 0);
    } finally { host.mounted.dispose(); }
    const navigation = await mount();
    try {
      assert.equal(navigation.mounted.hasUncertainIntent(), false);
      navigation.progressUnknown = true; assert.equal(navigation.mounted.hasUncertainIntent(), true);
      navigation.progressUnknown = false; navigation.ackUnknown = true; assert.equal(navigation.mounted.hasUncertainIntent(), true);
      navigation.ackUnknown = false; assert.equal(navigation.mounted.hasUncertainIntent(), false);
    } finally { navigation.mounted.dispose(); }
  });

  await t.test("security clear owns withdrawal cleanup for direct/session/page lifecycle and authority loss", async () => {
    for (const trigger of ["direct", "session", "pagehide", "persisted-pageshow", "authority"] as const) {
      const host = await mount();
      try {
        if (trigger === "direct") host.mounted.clear();
        else if (trigger === "session") { for (const changed of host.subscriptions) changed(); }
        else if (trigger === "authority") {
          host.selfReply = async () => Response.json({}, { status: 403 }); await host.mounted.refresh();
          assert.equal(host.authorityLost, 1);
        } else {
          if (trigger === "persisted-pageshow") {
            host.document.defaultView.emit("pageshow"); assert.equal(host.withdrawalClears, 0);
          }
          host.document.defaultView.emit(trigger === "pagehide" ? "pagehide" : "pageshow", true);
        }
        assert.equal(host.invalidations, 1, trigger); assert.equal(host.withdrawalClears, 1, trigger);
        assert.equal(host.withdrawal.state.kind, "denied", trigger);
        assert.deepEqual(host.withdrawal.choices, [], trigger);
        host.withdrawal.withdraw(id(2)); host.withdrawal.retry(); await drain(); assert.equal(host.posts.length, 0, trigger);
      } finally { host.mounted.dispose(); }
    }
  });

  await t.test("clear/dispose invalidate an older in-flight own read and suppress a late withdrawal receipt", async () => {
    for (const lifecycle of ["clear", "dispose"] as const) {
      const host = await mount(); const oldRead = deferred<Response>();
      try {
        host.selfReply = () => oldRead.promise; const refreshing = host.mounted.refresh();
        host.mounted[lifecycle](); const renders = host.withdrawalHost.history.length;
        oldRead.resolve(Response.json(ownView(999))); await refreshing; await drain();
        assert.equal(host.withdrawalHost.history.length, renders, lifecycle);
        if (lifecycle === "clear") { assert.equal(host.withdrawal.state.kind, "denied"); assert.deepEqual(host.withdrawal.choices, []); }
        else { assert.equal(host.withdrawalHost.unmounts, 1); assert.equal(host.withdrawalDisposes, 1); assert.equal(host.refreshDisposes, 1); }
      } finally { if (lifecycle === "clear") host.mounted.dispose(); }

      const late = deferred<Response>(); const pending = await mount(host => { host.withdrawalReply = () => late.promise; });
      try {
        const oldActions = pending.withdrawal; oldActions.withdraw(id(2)); await drain();
        const sent = pending.posts[0]; assert.ok(sent); assert.equal(sent.signal?.aborted, false);
        const gets = pending.selfGets; pending.mounted[lifecycle](); const renders = pending.withdrawalHost.history.length;
        assert.equal(sent.signal?.aborted, true);
        const command = JSON.parse(sent.body) as { command_id: string };
        late.resolve(Response.json({ family: "committed", commandId: command.command_id, offerId: id(2), committedVersion: 42 }));
        await drain(); oldActions.withdraw(id(2)); oldActions.retry(); await drain();
        assert.equal(pending.posts.length, 1); assert.equal(pending.selfGets, gets);
        assert.equal(pending.withdrawalHost.history.length, renders);
        if (lifecycle === "clear") assert.equal(pending.withdrawal.state.kind, "denied");
        else {
          assert.equal(pending.withdrawalDisposes, 1); assert.equal(pending.refreshDisposes, 1); assert.equal(pending.withdrawalHost.unmounts, 1);
          assert.ok(pending.element.children.every(host => host.unmounts === 1)); assert.equal(pending.subscriptions.size, 0);
          assert.equal(pending.document.defaultView.listeners.get("pagehide")?.size, 0);
          assert.equal(pending.document.defaultView.listeners.get("pageshow")?.size, 0);
        }
      } finally { if (lifecycle === "clear") pending.mounted.dispose(); }
    }
  });
});
