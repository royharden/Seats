export interface Clock {
  now(): Date;
}

export function systemClock(): Clock {
  return { now: () => new Date() };
}

export function fixedClock(isoInstant: string): Clock {
  const pinned = new Date(isoInstant);
  if (Number.isNaN(pinned.getTime())) {
    throw new Error(`Invalid fixture clock: ${isoInstant}`);
  }
  return { now: () => new Date(pinned.getTime()) };
}
