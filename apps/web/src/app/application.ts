import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { mountAccountEntry } from "../features/account/mount.ts";
import { createAccountClient, type OwnProfile } from "../features/account/client.ts";
import { mountHouseholdFacts } from "../features/household/mount.ts";
import { mountRequesterRide } from "../features/request/mount.ts";
import { mountPersonalConfirmations } from "../features/request/personal-targets-mount.ts";
import { mountDriverOffer } from "../features/driver/mount.ts";
import { mountLeaderEvent } from "../features/events/mount.ts";
import { LeaderPublicationBoard } from "../features/leader/publication-board.tsx";
import { createLeaderPublicationClient } from "../features/leader/publication-client.ts";
import { mountJoinRequests } from "../features/leader/join-requests-mount.ts";
import { mountWardMap } from "../features/leader/ward-map-mount.ts";
import { mountPlaceStatus } from "../features/leader/place-status-mount.ts";
import { mountTextChoice } from "../features/account/texts-mount.ts";
import { csrfToken, endSession } from "../shell/api.ts";
import { currentSession, onSessionChange, sessionGeneration, signIn, signOut } from "../shell/session.ts";
import { createNavigationCoordinator, type MountedFeature } from "./navigation.ts";
import { createMembershipGate } from "./membership.ts";
import { guardPublicationActivity } from "./publication-activity.ts";
import { guardFactsActivity } from "./facts-activity.ts";
import { communityQuestion, createAppClient, validRange, type AppOccurrence } from "./client.ts";

type Activity = "household" | "requester" | "personal" | "driver" | "leader" | "events" | "joins" | "map" | "texts";
/** Actual composition: the community link names a question for the server.
 * No role, person, occurrence, vehicle or successful command is constructed. */
export function mountSeats(element: HTMLElement, url = new URL(element.ownerDocument.defaultView!.location.href)) {
  const doc = element.ownerDocument, browser = doc.defaultView, wardId = communityQuestion(url);
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => {
    const value = doc.createElement(tag); if (text !== undefined) value.textContent = text; return value;
  };
  const button = (label: string, action: () => void) => {
    const value = node("button", label); value.type = "button"; value.addEventListener("click", action); return value;
  };
  const main = node("main"), header = node("header"), navigation = node("nav"), calendar = node("section"), feature = node("section");
  const calendarChoices = node("div");
  const status = node("p"); status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite");
  navigation.setAttribute("aria-label", "Community activities"); calendar.setAttribute("aria-label", "Choose a ride date");
  header.append(node("h1", "Seats"), node("p", "Volunteer ride coordination within your community."));
  main.append(header, status, navigation, calendar, feature); element.replaceChildren(main);
  let live = true, suppressSession = false, logoutPending = false, profile: OwnProfile | null = null;
  let occurrences: AppOccurrence[] = [], selected: AppOccurrence | null = null;
  let calendarAbort: AbortController | null = null, calendarSequence = 0;
  // Date values are query inputs, never an occurrence or availability claim.
  const today = new Date().toISOString().slice(0, 10), queryFrom = url.searchParams.get("from") ?? "", queryTo = url.searchParams.get("to") ?? "";
  let from = validRange(queryFrom, queryTo) ? queryFrom : today, to = validRange(queryFrom, queryTo) ? queryTo : today;
  const coordinator = createNavigationCoordinator(() => feature.replaceChildren());
  const say = (message: string) => { if (live) status.textContent = message; };
  const memberCurrent = () => live && !logoutPending && profile !== null && currentSession().signedIn;
  function erasePrivate() {
    membership.invalidate(); calendarSequence++; calendarAbort?.abort(); calendarAbort = null;
    profile = null; occurrences = []; selected = null;
    navigation.replaceChildren(); calendar.replaceChildren(); calendar.hidden = false; coordinator.securityClear();
  }
  function accessLost() {
    if (!live || logoutPending) return;
    erasePrivate(); suppressSession = true; signOut(); suppressSession = false;
    entry("Community access needs rechecking. Private details have been cleared.");
  }
  const membership = createMembershipGate({ sessionGeneration, contextCurrent: () => live && !logoutPending && !!wardId,
    verified(value) {
      erasePrivate(); suppressSession = true; signIn(wardId!); suppressSession = false;
      profile = value; memberNavigation(); say("Community access confirmed. Choose an activity and ride date."); void loadCalendar();
    }, unavailable() { accessLost(); say("Community access could not be confirmed. Try again or ask your community coordinator."); },
  });
  function held() {
    if (!coordinator.held()) return false;
    say("Keep this screen open while the previous action is pending or its outcome is unknown. Use its existing check or retry controls."); return true;
  }
  /** Each mount owns an abort/generation/epoch lease, including CSRF waits. */
  function scoped(epoch: number, activity?: Activity) {
    const abort = new AbortController(), generation = sessionGeneration(); let mutations = 0;
    const current = () => live && !abort.signal.aborted && coordinator.isCurrent(epoch) && generation === sessionGeneration();
    const fetcher: typeof fetch = async (input, init) => {
      if (!current()) throw new DOMException("Expired screen", "AbortError");
      if (typeof input !== "string" || !input.startsWith("/v1/") || input.startsWith("/v1//")) throw new Error("Same-origin API path required");
      const mutates = (init?.method ?? "GET").toUpperCase() !== "GET"; if (mutates) mutations++;
      try {
        const response = await fetch(input, { ...init, signal: abort.signal, credentials: "same-origin", cache: "no-store", redirect: "error" });
        const audiencePermission = (activity === "events" && !mutates && input.split("?")[0] === "/v1/calendar/events/audience-candidates")
          // The join screen tells a non-leader so; its 403 is a leader-seat answer, not lost membership.
          || (activity === "joins" && (input === "/v1/join-requests" || input === "/v1/join-code" || input.startsWith("/v1/join-requests/")))
          // The ward map tells a non-leader so, the same way.
          || (activity === "map" && input === "/v1/ward/map")
          // Confirmed-place status is for super-leaders; another leader's 403 only hides that panel.
          || (activity === "leader" && !mutates && input.split("?")[0] === "/v1/places/status");
        if (current() && profile && (response.status === 401 || (response.status === 403 && !audiencePermission))) accessLost();
        if (!current()) throw new DOMException("Expired screen", "AbortError");
        return response;
      } finally { if (mutates) mutations--; }
    };
    return { abort, current, fetcher, wrap(mounted: MountedFeature): MountedFeature {
      return { clear: () => { abort.abort(); mounted.clear?.(); }, hasUncertainIntent: () => mutations > 0 || (mounted.hasUncertainIntent?.() ?? false),
        dispose: () => { abort.abort(); mounted.dispose(); } };
    } };
  }
  function navigate(factory: (epoch: number) => MountedFeature) {
    const result = coordinator.navigate(factory);
    if (result === "held") held(); else if (result === "unavailable") say("This screen could not be opened. Try again.");
  }
  function entry(message = "Use your community invitation to sign up or sign in.") {
    if (!wardId) { coordinator.securityClear(); say("Open the invitation link from your community coordinator to continue."); return; }
    if (!live || logoutPending) return;
    navigation.replaceChildren(button("Recheck community access", () => {
      if (held()) return;
      say("Checking current community access…");
      const client = createAccountClient({ wardId }); void membership.check(() => client.me());
    })); say(message);
    navigate(epoch => {
      const scope = scoped(epoch), client = createAccountClient({ wardId, fetch: scope.fetcher });
      const link = (view: Activity) => { const next = new URL(url); next.searchParams.set("view", view); return next.pathname + next.search; };
      return scope.wrap(mountAccountEntry(feature, { wardId, client, householdHref: link("household"), riderHref: link("requester"), driverHref: link("driver"),
        onMember: () => { if (scope.current()) { say("Checking current community access…"); void membership.check(async () => {
          const value = await client.me(); if (!scope.current()) throw new Error("Expired entry"); return value;
        }); } },
      }));
    });
  }
  function memberNavigation() {
    navigation.replaceChildren();
    for (const [activity, label] of [["household", "Your traveler facts"], ["requester", "Request or check a ride"], ["personal", "Your ride confirmations"], ["driver", "Offer to drive"], ["leader", "Leader coordination"], ["events", "Create a special event"], ["joins", "Join requests"], ["map", "Ward map"], ["texts", "Text messages"]] as const)
      navigation.append(button(label, () => openActivity(activity)));
    navigation.append(button("Sign out", () => { void logout(); }));
  }
  function renderCalendar() {
    calendar.replaceChildren(); if (!memberCurrent()) return;
    const form = node("form"), start = node("input"), end = node("input"); start.type = end.type = "date";
    start.value = from; end.value = to; start.required = end.required = true;
    const startLabel = node("label", "From"), endLabel = node("label", "Through"); startLabel.append(start); endLabel.append(end);
    const submit = node("button", "Check ride dates"); submit.type = "submit"; form.append(startLabel, endLabel, submit);
    form.addEventListener("submit", event => {
      event.preventDefault(); if (held()) return;
      if (!validRange(start.value, end.value)) { say("Choose a valid date range, with the end on or after the start."); return; }
      from = start.value; to = end.value; void loadCalendar();
    }); calendar.append(form, calendarChoices);
    renderCalendarChoices();
  }
  function renderCalendarChoices() {
    calendarChoices.replaceChildren();
    if (!occurrences.length) { calendarChoices.append(node("p", "No ride dates are loaded.")); return; }
    const label = node("label", "Ride date"), choice = node("select");
    choice.append(Object.assign(node("option", "Choose a ride date"), { value: "" }));
    for (const occurrence of occurrences) choice.append(Object.assign(node("option", `${occurrence.label} · ${occurrence.localDate} ${occurrence.startLocal} ${occurrence.timezone} · ${occurrence.destination} · ${occurrence.status.replace("_", " ")}`), { value: occurrence.occurrenceId }));
    choice.value = selected?.occurrenceId ?? "";
    choice.addEventListener("change", () => {
      if (held()) { choice.value = selected?.occurrenceId ?? ""; return; }
      coordinator.securityClear(); selected = occurrences.find(row => row.occurrenceId === choice.value) ?? null;
      say(selected ? "Ride date selected. Choose an activity." : "Choose a ride date.");
    }); label.append(choice); calendarChoices.append(label);
  }
  async function loadCalendar() {
    if (!wardId || !memberCurrent() || held()) return;
    coordinator.securityClear(); selected = null; occurrences = []; renderCalendar();
    const generation = sessionGeneration(), sequence = ++calendarSequence;
    calendarAbort?.abort(); const abort = calendarAbort = new AbortController();
    const current = () => memberCurrent() && sequence === calendarSequence && generation === sessionGeneration();
    const client = createAppClient({ wardId, fetcher: fetch, generation: sessionGeneration, current });
    say("Checking current ride dates…");
    const pendingEvents = client.eventOccurrences(from, to, abort.signal).then(result => {
      if (current() && result.kind === "denied") accessLost();
      return result;
    });
    const ordinary = await client.occurrences(from, to, abort.signal);
    if (!current()) return;
    if (ordinary.kind === "denied") { accessLost(); return; }
    if (ordinary.kind !== "ready") { say("Ride dates could not be checked. Try again."); return; }
    occurrences = ordinary.value;
    renderCalendarChoices();
    say(occurrences.length ? "Choose a Sunday ride date. Checking special event dates…" : "Checking special event dates…");
    const events = await pendingEvents;
    if (!current()) return;
    if (events.kind !== "ready") {
      say(occurrences.length ? "Choose a Sunday ride date. Special event dates could not be checked." : "No Sunday ride dates are loaded. Special event dates could not be checked.");
      return;
    }
    const byId = new Map(ordinary.value.map(occurrence => [occurrence.occurrenceId, occurrence]));
    for (const event of events.value) if (!byId.has(event.occurrenceId)) byId.set(event.occurrenceId, event);
    occurrences = [...byId.values()].sort((a, b) =>
      a.localDate.localeCompare(b.localDate) || a.startLocal.localeCompare(b.startLocal) || a.occurrenceId.localeCompare(b.occurrenceId));
    renderCalendarChoices();
    say(selected ? "Ride date selected. Choose an activity."
      : occurrences.length ? "Choose a ride date and an activity." : "No ride dates are available in this date range.");
  }
  function openActivity(activity: Activity) {
    if (!wardId || !memberCurrent() || held()) return;
    if (activity !== "household" && activity !== "personal" && activity !== "events" && activity !== "joins" && activity !== "map" && activity !== "texts" && !selected) { say("Choose a ride date first."); return; }
    const person = profile!, occurrence = selected;
    if (activity === "leader" && occurrence!.status !== "scheduled") { say("This date is cancelled or has no meeting. A plan cannot be started here."); return; }
    navigate(epoch => {
      const scope = scoped(epoch, activity), lost = () => { if (scope.current()) accessLost(); };
      if (activity === "events") {
        const pageNav = node("nav"), host = node("div");
        pageNav.setAttribute("aria-label", "Event audience pages");
        feature.append(host, pageNav);
        const transport = {
          currentWard: () => scope.current() ? wardId : null,
          currentSessionGeneration: () => scope.current() ? String(sessionGeneration()) : null,
          lifecycleSignal: scope.abort.signal,
          csrf: csrfToken,
          fetcher: scope.fetcher,
        };
        const onCommitted = () => { if (scope.current()) void loadCalendar(); };
        const pageKey = (cursor: string | null) => String(sessionGeneration()) + ":" + wardId + ":" + (cursor ?? "first");
        const mounted = mountLeaderEvent(host, transport, { context: {
          key: pageKey(null), access: "loading", candidatePersonIds: [],
        }, onCommitted });
        const client = createAppClient({ wardId, fetcher: scope.fetcher, generation: sessionGeneration, current: scope.current });
        let pageRequest = 0, checkingMembership = false;
        async function showPage(cursor: string | null, previous: readonly (string | null)[]) {
          if (!scope.current() || held()) return;
          const key = pageKey(cursor), page = ++pageRequest;
          pageNav.replaceChildren();
          mounted.update({ context: { key, access: "loading", candidatePersonIds: [] }, onCommitted });
          const result = await client.eventAudienceCandidates(cursor, scope.abort.signal);
          if (!scope.current() || page !== pageRequest) return;
          if (result.kind === "denied") {
            checkingMembership = true;
            calendar.hidden = true;
            host.hidden = true;
            try {
              const own = await createAccountClient({ wardId: wardId!, fetch: scope.fetcher }).me();
              if (!scope.current() || page !== pageRequest) return;
              if (own.personId !== person.personId) { lost(); return; }
              mounted.update({ context: { key, access: "denied", candidatePersonIds: [] }, onCommitted });
              calendar.hidden = false;
              host.hidden = false;
            } catch {
              lost();
            } finally { checkingMembership = false; }
            return;
          }
          if (result.kind !== "ready") {
            mounted.update({ context: { key, access: "error", candidatePersonIds: [] }, onCommitted });
            pageNav.append(button("Retry audience lookup", () => { void showPage(cursor, previous); }));
            return;
          }
          mounted.update({ context: { key, access: "allowed", candidatePersonIds: result.value.personIds }, onCommitted });
          if (previous.length) pageNav.append(button("Previous people", () => { void showPage(previous.at(-1) ?? null, previous.slice(0, -1)); }));
          if (result.value.nextAfter !== null) pageNav.append(button("More people", () => { void showPage(result.value.nextAfter, [...previous, cursor]); }));
        }
        void showPage(null, []);
        return scope.wrap({ clear: mounted.clear, dispose: mounted.dispose,
          hasUncertainIntent: () => checkingMembership || mounted.hasUncertainIntent() });
      }
      if (activity === "joins") return scope.wrap(mountJoinRequests(feature, { wardId: wardId!, fetcher: scope.fetcher, csrf: csrfToken, signal: scope.abort.signal }));
      if (activity === "map") return scope.wrap(mountWardMap(feature, { wardId: wardId!, fetcher: scope.fetcher, signal: scope.abort.signal }));
      if (activity === "texts") return scope.wrap(mountTextChoice(feature, { wardId: wardId!, fetcher: scope.fetcher, csrf: csrfToken, signal: scope.abort.signal }));
      if (activity === "personal") return scope.wrap(mountPersonalConfirmations(feature, {
        csrf: csrfToken, onReauthorize: accessLost, onAuthorityLost: lost, fetcher: scope.fetcher,
      }));
      if (activity === "household") {
        const actions = node("div"), screen = node("div"); feature.append(actions, screen);
        const renderAttempt = () => {
          if (!scope.current()) return;
          actions.replaceChildren();
          if (guarded.isUncertain()) actions.append(node("p", "The last traveler-facts change may have saved. Keep this screen open and check current facts before making another change."),
            button("Check last traveler-facts change", () => { void guarded.reconcile().then(result => {
              if (!scope.current()) return;
              say(result === "matched" ? "Current traveler facts match your requested change. This does not identify which action saved them."
                : "The previous change is still unresolved. No second change has been sent.");
              if (result === "matched") void mounted.refresh();
            }); }));
        };
        const observedFetch: typeof fetch = (input, init) => {
          if (init?.method === "PATCH" && input === `/v1/people/${encodeURIComponent(person.personId)}/facts`) guarded.markDispatched();
          return scope.fetcher(input, init);
        };
        const guarded = guardFactsActivity(createAccountClient({ wardId, fetch: observedFetch }), renderAttempt);
        const mounted = mountHouseholdFacts(screen, { client: guarded.client, personId: person.personId });
        return scope.wrap({ hasUncertainIntent: guarded.hasUncertainIntent, clear() { guarded.clear(); mounted.clear(); },
          dispose() { guarded.clear(); mounted.dispose(); } });
      }
      const picked = occurrence!, event = { id: picked.occurrenceId, label: picked.label, localDate: picked.localDate, startLocal: picked.startLocal, timezone: picked.timezone, destination: picked.destination };
      if (activity === "driver") return scope.wrap(mountDriverOffer(feature, { occurrence: event, csrf: csrfToken, onReauthorize: accessLost, onAuthorityLost: lost,
        allowNewOffer: picked.status === "scheduled" }));
      if (activity === "leader") {
        const guarded = guardPublicationActivity(createLeaderPublicationClient(wardId, picked.occurrenceId, scope.fetcher, picked.kind === "one_off" ? "leader_event" : "weekly_automatic"));
        const board = node("div"), placesHost = node("div"); feature.append(board, placesHost);
        const root = createRoot(board);
        root.render(createElement(LeaderPublicationBoard, { client: guarded.client, accessKey: `${sessionGeneration()}:${wardId}:${picked.occurrenceId}` }));
        const places = mountPlaceStatus(placesHost, { wardId: wardId!, occurrenceId: picked.occurrenceId, fetcher: scope.fetcher, signal: scope.abort.signal });
        return scope.wrap({ hasUncertainIntent: guarded.hasUncertainIntent, clear() { guarded.clear(); places.clear(); },
          dispose() { guarded.clear(); places.dispose(); root.unmount(); } });
      }
      let mounted: MountedFeature | null = null;
      const host = node("div"); feature.append(host); host.append(node("p", "Checking your current request…"));
      const mountRequest = (requestId?: string, entryNote?: string) => {
        if (!scope.current() || mounted?.hasUncertainIntent?.()) return;
        mounted?.dispose(); host.replaceChildren();
        mounted = mountRequesterRide(host, { occurrence: event, riderId: person.personId, requestId, csrf: csrfToken, allowNewRequest: picked.status === "scheduled",
          ...(entryNote === undefined ? {} : { entryNote }),
          onLeaderHelp: () => say("Ask your community coordinator for help with this ride."), onReauthorize: accessLost, onAuthorityLost: lost });
      };
      const client = createAppClient({ wardId, fetcher: scope.fetcher, generation: sessionGeneration, current: scope.current });
      void client.ownRequests(picked.occurrenceId, scope.abort.signal).then(result => {
        if (!scope.current()) return;
        if (result.kind === "denied") { lost(); return; }
        if (result.kind !== "ready") { host.replaceChildren(node("p", "Your existing requests could not be checked. Try opening this activity again.")); return; }
        const { open, withdrawn } = result.value;
        if (open.length === 0) {
          if (picked.status !== "scheduled") { host.replaceChildren(node("p", "This date is cancelled or has no meeting. New ride requests are unavailable.")); return; }
          // A request the rider cancelled does not hold the date: they may ask again. The line is
          // part of the empty form, so it goes away as soon as a new request is saved.
          mountRequest(undefined, withdrawn > 0 ? "You cancelled your earlier request for this date. You can ask for a ride again." : undefined);
          return;
        }
        if (open.length === 1) { mountRequest(open[0]); return; }
        host.replaceChildren(node("p", "Choose one of your saved requests to check."));
        open.forEach((id, index) => host.append(button(`Check saved request ${index + 1}`, () => mountRequest(id))));
      });
      return scope.wrap({ hasUncertainIntent: () => mounted?.hasUncertainIntent?.() ?? false, clear: () => mounted?.clear?.(), dispose: () => mounted?.dispose() });
    });
  }
  async function logout() {
    if (logoutPending || !live) return;
    logoutPending = true;
    // Begin revocation before erasing DOM, without advancing its generation and cancelling its POST.
    const ending = endSession(); erasePrivate(); say("Signing out. Private details have been cleared.");
    const result = await ending; if (!live) return;
    logoutPending = false;
    entry(result.status === "signed-out" ? "Signed out." : "Private details were cleared. Server sign-out could not be confirmed.");
    if (result.status !== "signed-out") navigation.append(button("Retry sign-out", () => { void logout(); }));
  }
  const unsubscribe = onSessionChange(() => { erasePrivate(); if (!suppressSession && !logoutPending) entry("Your session changed. Recheck community access."); });
  const pageClear = () => {
    erasePrivate(); suppressSession = true; signOut(); suppressSession = false;
    if (!logoutPending) entry("Private details cleared. Recheck community access.");
  };
  const restore = (event: PageTransitionEvent) => { if (event.persisted) pageClear(); };
  browser?.addEventListener("pagehide", pageClear); browser?.addEventListener("pageshow", restore);
  // Never automatically restore membership after explicit or uncertain logout.
  entry();
  return { dispose() { live = false; membership.dispose(); erasePrivate(); unsubscribe(); browser?.removeEventListener("pagehide", pageClear); browser?.removeEventListener("pageshow", restore); element.replaceChildren(); } };
}
