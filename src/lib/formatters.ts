export function formatDuration(seconds: number | null): string {
  if (!seconds) return '—';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export function formatDistance(meters: number | null): string {
  if (!meters) return '—';
  return `${(meters * 0.000621371).toFixed(2)} mi`;
}

export function formatDistanceShort(meters: number | null): string {
  if (!meters) return '—';
  return (meters * 0.000621371).toFixed(2);
}

/** Swims read in yards, the unit swimmers count in. */
export function formatYards(meters: number | null): string {
  if (!meters) return '—';
  return `${Math.round(meters / 0.9144).toLocaleString('en-US')} yd`;
}

/** Miles for a paddle, yards for a swim. `short` drops the "mi" for the table. */
export function formatActivityDistance(meters: number | null, activity: string | null | undefined, short = false): string {
  if (activity && activity !== 'paddle') return formatYards(meters);
  return short ? formatDistanceShort(meters) : formatDistance(meters);
}

export function formatDistanceMiles(meters: number | null): number {
  if (!meters) return 0;
  return parseFloat((meters * 0.000621371).toFixed(2));
}

export function formatSpeed(ms: number | null): string {
  if (!ms) return '—';
  return `${(ms * 2.23694).toFixed(1)} mph`;
}

export function formatHr(bpm: number | null): string {
  return bpm ? `${bpm} bpm` : '—';
}

export function formatCalories(cal: number | null): string {
  return cal ? `${cal} cal` : '—';
}

export function formatPace(secondsPerMile: number | null): string {
  if (!secondsPerMile) return '—';
  const m = Math.floor(secondsPerMile / 60);
  const s = Math.round(secondsPerMile % 60).toString().padStart(2, '0');
  return `${m}:${s} /mi`;
}

/** Swim pace, in seconds per 100 yards. */
export function formatSwimPace(secondsPer100yd: number | null): string {
  if (!secondsPer100yd) return '—';
  const m = Math.floor(secondsPer100yd / 60);
  const s = Math.round(secondsPer100yd % 60).toString().padStart(2, '0');
  return `${m}:${s} /100yd`;
}

export const HUNDRED_YD_M = 91.44;

/** Average seconds per 100 yd: Strava's moving speed when there is one, else time over distance. */
export function swimPacePer100(w: { avg_speed_ms: number | null; duration_s?: number | null; distance_m: number | null }): number | null {
  if (w.avg_speed_ms) return HUNDRED_YD_M / w.avg_speed_ms;
  if (w.duration_s && w.distance_m) return (w.duration_s * HUNDRED_YD_M) / w.distance_m;
  return null;
}

/** Fastest 100 yd. Splits under 1:00 are GPS jumps, not swimming. */
export function fastestHundred(splits: number[] | null | undefined): number | null {
  const real = (splits ?? []).filter((s) => s >= 60);
  return real.length ? Math.min(...real) : null;
}

export function formatDate(iso: string): string {
  const [year, month, day] = iso.split('T')[0].split('-').map(Number);
  return new Date(year, month - 1, day).toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric',
  });
}

export function daysUntil(isoDate: string): number {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const race = new Date(isoDate);
  race.setHours(0, 0, 0, 0);
  return Math.round((race.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
}
