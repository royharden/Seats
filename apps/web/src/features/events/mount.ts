import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { createApprovedPersonSelection, useApprovedPersonSelection, type SelectionContext, type SelectionSource } from "../leader/approved-person-selector.tsx";
import { EventForm, type EventFormProps } from "./event-form.tsx";
import { createEventSource, type EventTransportOptions } from "./event-source.ts";

type EventScreen = Pick<EventFormProps, "existing" | "onCommitted"> & { context: SelectionContext };

function selectionSource(transport: EventTransportOptions): SelectionSource {
  const fetcher = transport.fetcher ?? fetch;
  return { async load(personIds, signal) {
    const ward = transport.currentWard(), generation = transport.currentSessionGeneration();
    const lifetime = AbortSignal.any([signal, transport.lifecycleSignal]);
    const current = () => !lifetime.aborted && ward === transport.currentWard() && generation === transport.currentSessionGeneration();
    if (!ward || !generation || !current()) return { status: "denied" };
    const csrf = await transport.csrf(lifetime);
    if (!csrf || !current()) return { status: "denied" };
    const response = await fetcher("/v1/calendar/events/audience", {
      method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", signal: lifetime,
      headers: { "content-type": "application/json", "x-seats-ward": ward, "x-seats-csrf": csrf },
      body: JSON.stringify({ command_id: crypto.randomUUID(), tenant_context: ward, expected_version: 0, payload: { personIds } }),
    });
    if (!response.ok || !current()) return { status: response.status === 409 ? "stale" : [401,403].includes(response.status) ? "denied" : "error" };
    const reply = await response.json();
    return current() && reply?.family === "ready" ? { status: "ready", value: reply.value } : { status: "error" };
  }};
}

/** The shell passes candidate IDs from its authorized selection context. */
export function mountLeaderEvent(element: HTMLElement, transport: EventTransportOptions, screen: EventScreen) {
  const root = createRoot(element);
  const source = createEventSource(transport);
  const controller = createApprovedPersonSelection(selectionSource(transport));
  let mounted = true;
  function Screen(props: EventScreen) {
    const selection = useApprovedPersonSelection(controller, props.context);
    return createElement(EventForm, { source, selection, access: props.context.access,
      ...(props.existing ? { existing: props.existing } : {}), onCommitted: props.onCommitted });
  }
  function update(current: EventScreen) {
    if (mounted && !transport.lifecycleSignal.aborted) root.render(createElement(Screen, current));
  }
  function dispose() {
    if (!mounted) return;
    mounted = false;
    transport.lifecycleSignal.removeEventListener("abort", dispose);
    root.unmount();
  }
  if (transport.lifecycleSignal.aborted) dispose();
  else {
    transport.lifecycleSignal.addEventListener("abort", dispose, { once: true });
    update(screen);
  }
  return { update, clear: dispose, dispose, hasUncertainIntent: source.hasUncertainIntent };
}
