/** A span as a person reads it: "45s", "12m", "5h", "3d" (negative reads as 0s). */
export function durationLabel(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 172_800) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86_400)}d`;
}

/** How long ago `since` was, as a person reads it: "45s", "12m", "5h", "3d". */
export function ageLabel(now: number, since: number): string {
  return durationLabel(now - since);
}
