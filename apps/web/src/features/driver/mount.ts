import { createFirstVehicleSource } from "./first-vehicle-source.ts";
import { DriverStatus, FirstVehicle } from "./first-vehicle.tsx";
import { createElement as h, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { currentSession, onSessionChange, sessionGeneration } from "../../shell/session.ts";
import { DriverOffer, type DriverOfferProps } from "./offer-form.tsx";
import { createOfferSource } from "./offer-source.ts";
import { createDriverSelfSource, driverFormFacts, type DriverSelfView } from "./self-source.ts";
import { createDriverRefreshController } from "./refresh-controller.ts";
import { createDriverPlanSource } from "./current-plan-source.ts";
import { DriverCurrentPlan, createDriverPlanController } from "./current-plan.tsx";
import { createDriverProgressSource } from "./progress-source.ts";
import { createDriverProgressController } from "./progress-controller.ts";
import { DriverProgress } from "./progress.tsx";
import { createDriverAckSource } from "./ack-source.ts";
import { createDriverAckController, DriverAcknowledgment } from "./ack.tsx";
import { createWithdrawalSource } from "./withdrawal-source.ts";
import { createWithdrawalController, type WithdrawalChoice, type WithdrawalState } from "./withdrawal-controller.ts";
import { DriverWithdrawal } from "./withdrawal.tsx";
import { PlaceCheck } from "../places/place-check.tsx";
import { createPlaceCheckSource } from "../places/place-check-source.ts";

/** Shared by the offer and plan consumers. Retryable reads never invalidate
 * membership; only current-generation authority responses cross this boundary. */
export function createDriverFetchBoundary(options: {
  signal: AbortSignal; active(): boolean; clear(): void; onAuthorityLost?(): void; fetcher?: typeof fetch;
}): typeof fetch {
  const send = options.fetcher ?? fetch;
  return async (input, init) => {
    const askedIn = sessionGeneration();
    const response = await send(input, init);
    if (!options.signal.aborted && options.active() && askedIn === sessionGeneration() && [401, 403].includes(response.status)) {
      options.clear(); options.onAuthorityLost?.();
    }
    return response;
  };
}

/** Foundation root owns actual route choice/current occurrence and CSRF helper.
 * Data comes from D50's current self endpoint; nothing initializes affirmative
 * occupancy or grants from fixtures, saved defaults or an empty query result. */
export function mountDriverOffer(element: HTMLElement, options: {
  occurrence: DriverOfferProps["occurrence"]; csrf(signal: AbortSignal): Promise<string | null>;
  onReauthorize(): void;
  onAuthorityLost?(): void;
  /** A known cancelled/no-meeting date may show existing records, never a new offer form. */
  allowNewOffer?: boolean;
}) {
  const offerHost = element.ownerDocument.createElement("div"), planHost = element.ownerDocument.createElement("div"), progressHost = element.ownerDocument.createElement("div"), ackHost = element.ownerDocument.createElement("div");
  const withdrawalHost = element.ownerDocument.createElement("div");
  element.replaceChildren(offerHost, withdrawalHost, planHost, ackHost, progressHost);
  const withdrawalRoot = createRoot(withdrawalHost);
  let withdrawalChoices: WithdrawalChoice[] = [];
  let withdrawalState: WithdrawalState = { kind: "idle" };
  const root = createRoot(offerHost), planRoot = createRoot(planHost), progressRoot = createRoot(progressHost), ackRoot = createRoot(ackHost), abort = new AbortController();
  let disposed = false, renderVersion = 0, lastSaved = false;
  const ward = () => { const value = currentSession(); return value.signedIn ? value.tenantId : null; };
  const generation = () => currentSession().signedIn ? String(sessionGeneration()) : null;
  const render = (content: ReactElement) => { if (!disposed) flushSync(() => root.render(content)); };
  const neutral = (denied: boolean) => render(h("section", { "aria-label": "Your driver offer" }, h("h2", null, "Your driver offer"),
    h("p", { role: "status" }, denied ? "This offer is not available. Recheck community access."
      : lastSaved ? "Your offer saved, but its current details could not be checked." : "Your current offer could not be checked. Try again."),
    h("button", { type: "button", onClick: denied ? options.onReauthorize : () => { void refresh(); } }, denied ? "Recheck access" : "Check again")));
  const clear = () => { controller.invalidate(); withdrawalChoices = []; withdrawalController.clear(); planController.clear(); progressController.clear(); ackController.clear(); lastSaved = false; abort.abort(); neutral(true); };
  const fetcher = createDriverFetchBoundary({ signal: abort.signal, active: () => !disposed, clear, onAuthorityLost: options.onAuthorityLost });
  const transport = { currentWard: ward, currentSessionGeneration: generation, lifecycleSignal: abort.signal, fetcher };
  const own = createDriverSelfSource(transport), source = createOfferSource({ ...transport, csrf: options.csrf });
  const places = createPlaceCheckSource({ ...transport, csrf: options.csrf });
  const firstVehicle = createFirstVehicleSource({ ...transport, csrf: options.csrf });
  const withdrawalSource = createWithdrawalSource({ ...transport, csrf: options.csrf });
  const renderWithdrawal = () => {
    if (!disposed) flushSync(() => withdrawalRoot.render(h(DriverWithdrawal, { state: withdrawalState, choices: withdrawalChoices,
      withdraw: offerId => { void withdrawalController.withdraw(offerId); },
      retry: () => { void withdrawalController.retry(); }, refresh: () => { void refresh(); } })));
  };
  const withdrawalController = createWithdrawalController(withdrawalSource, state => {
    if (state.kind === "pending") controller.invalidate();
    withdrawalState = state; renderWithdrawal();
  }, () => { void refresh(); }, () => !source.hasUncertainIntent());
  const planSource = createDriverPlanSource(transport);
  const progressSource = createDriverProgressSource({ ...transport, csrf: options.csrf });
  const progressController = createDriverProgressController(progressSource, state => {
    if (!disposed) flushSync(() => progressRoot.render(h(DriverProgress, { state,
      record: (selected, action) => { void progressController.record(selected, action); },
      retry: () => { void progressController.retry(); }, reload: () => { void progressController.refresh(); } })));
  });
  const ackSource = createDriverAckSource({ ...transport, csrf: options.csrf });
  const ackController = createDriverAckController(ackSource, state => {
    if (!disposed) flushSync(() => ackRoot.render(h(DriverAcknowledgment, { state,
      acknowledge: selected => { void ackController.acknowledge(selected); },
      retry: () => { void ackController.retry(); }, reload: () => { void ackController.refresh(); } })));
  }, () => { void planController.refresh(); });
  const planController = createDriverPlanController(signal => planSource.load(options.occurrence.id, signal), state => {
    if (!disposed) flushSync(() => planRoot.render(h(DriverCurrentPlan, { state, reload: () => { void planController.refresh(); } })));
    void progressController.planChanged(state);
    void ackController.planChanged(state);
  });
  function existingOffers(view: DriverSelfView) {
    const names = new Map(view.rideAlongPeople?.map(p => [p.personId, p.displayName]) ?? []);
    return h("section", { "aria-label": "Your saved offers" }, h("h2", null, "Your saved offers"),
      driverFormFacts(view).readiness.kind !== "ready" ? h("p", { role: "status" }, "Your saved offer needs rechecking before it can be used.") : null,
      ...view.offers.map(offer => h("section", { key: offer.offerId }, h("h3", null, offer.status === "confirmed" ? "Saved availability offer" : "Withdrawn offer"),
        ...(["outbound", "return"] as const).map(leg => {
          if (!offer.legs.includes(leg)) return h("p", { key: leg }, leg === "return" ? "Return: Not offered." : "Outbound: Not offered.");
          const declared = offer.rideAlongs?.[leg];
          const people = declared?.personIds.map(id => names.get(id));
          const description = !declared?.confirmed || people?.some(name => !name) ? "Ride-alongs need rechecking."
            : people?.length ? `Declared ride-alongs: ${people.join(", ")}.` : "You explicitly declared no ride-alongs.";
          return h("p", { key: leg }, `${leg === "outbound" ? "Outbound" : "Return"}: ${description}`);
        }),
        // The driver's own saved start point; the server reads the stored text.
        offer.status === "confirmed" ? h(PlaceCheck, { source: places, target: { ownerKind: "driver_start", refId: offer.offerId } }) : null)),
      h("p", null, "A saved availability offer is separate from an assignment, delivery notice and driver acknowledgement."),
      h("button", { type: "button", onClick: () => { void refresh(); } }, "Refresh current offer"));
  }
  const controller = createDriverRefreshController({ hasUncertainIntent: () => firstVehicle.hasIntent() || source.hasUncertainIntent() || withdrawalSource.hasUncertainIntent() }, {
    loading: () => { withdrawalChoices = []; withdrawalController.setChoices([]); render(h("p", { role: "status" }, "Checking your current driver offer…")); },
    load: () => own.load(options.occurrence.id),
    apply(result) {
      if (result.kind !== "ready") { withdrawalChoices = []; withdrawalController.setChoices([]); if (result.kind === "denied") lastSaved = false; neutral(result.kind === "denied"); return; }
      withdrawalChoices = result.view.offers.filter(offer => offer.status === "confirmed").map(offer => ({
        occurrenceId: result.view.occurrenceId, offerId: offer.offerId, expectedVersion: result.view.tenantVersion, legs: [...offer.legs],
      }));
      withdrawalController.setChoices(withdrawalChoices);
      const facts = driverFormFacts(result.view);
      if (result.view.offers.some(o => o.status === "confirmed") || options.allowNewOffer === false) render(h("div", null,
        options.allowNewOffer === false ? h("p", { role: "status" }, "This ride date is cancelled or has no meeting. New offers are unavailable.") : null,
        existingOffers(result.view)));
      else if (Number.isSafeInteger(result.view.driverFactRevision) && result.view.driverFactRevision! > 0)
        render(h(DriverStatus, { key: ++renderVersion, revision: result.view.driverFactRevision!,
          transport: { ...transport, csrf: options.csrf }, onReload: () => { void refresh(); } }));
      else if (result.view.canDeclareFirstVehicle === true && !result.view.vehicle) render(h(FirstVehicle,
        { needsLanguage: result.view.firstVehicleNeedsLanguage === true, needsHousehold: result.view.firstVehicleNeedsHousehold === true, occurrenceId: options.occurrence.id, expectedVersion: result.view.tenantVersion, source: firstVehicle, onSaved: () => { void refresh(); } }));
      else render(h("div", null, result.view.offers.length ? existingOffers(result.view) : null,
        h(DriverOffer, { key: ++renderVersion, occurrence: options.occurrence, ...facts, source,
          onSaved: () => { lastSaved = true; void refresh(); } })));
    },
  });
  async function refresh() {
    if (disposed || abort.signal.aborted) return;
    await Promise.all([controller.refresh(), planController.refresh()]);
  }
  const unsubscribe = onSessionChange(clear), browser = element.ownerDocument.defaultView;
  browser?.addEventListener("pagehide", clear);
  const restore = (event: PageTransitionEvent) => { if (event.persisted) clear(); };
  browser?.addEventListener("pageshow", restore);
  if (!ward()) clear(); else void refresh();
  return { refresh, clear, hasUncertainIntent: () => firstVehicle.hasIntent() || source.hasUncertainIntent() || withdrawalSource.hasUncertainIntent() || progressSource.hasUncertainIntent() || ackSource.hasUncertainIntent(), dispose() {
    disposed = true; controller.dispose(); withdrawalController.dispose(); planController.dispose(); progressController.dispose(); ackController.dispose(); abort.abort(); unsubscribe();
    browser?.removeEventListener("pagehide", clear); browser?.removeEventListener("pageshow", restore); root.unmount(); withdrawalRoot.unmount(); planRoot.unmount(); progressRoot.unmount(); ackRoot.unmount();
  } };
}
