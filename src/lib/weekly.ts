import { TEAMMATES } from './teammates';

/** One point per finished week: each person's paddle miles and their 3-week average. */
export type WeeklyPoint = {
  /** Monday of the week, YYYY-MM-DD */
  week: string;
  /** name -> 3-week trailing average of paddle miles */
  avg: Record<string, number>;
  /** name -> that week's paddle miles */
  miles: Record<string, number>;
};

const DAY = 86_400_000;
const WINDOW = 3;

const toDay = (iso: string) => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
const fromDay = (t: number) => new Date(t).toISOString().slice(0, 10);
/** Monday on or before the date (UTC day arithmetic, no time zones involved). */
const mondayOf = (t: number) => t - ((new Date(t).getUTCDay() + 6) % 7) * DAY;

/** Today's date in Manhattan Beach, so a week ends when the team's Sunday does. */
function todayLA(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
}

/**
 * Weekly paddle miles across a season, Monday to Sunday, finished weeks only:
 * a week still under way would read as everyone slowing down. The average
 * covers the week and the two before it (fewer at the start of the season).
 */
export function weeklyPaddleMiles(
  workouts: { name: string; workout_date: string; distance_m: number | null; activity: string; hide_from_chart: boolean }[],
  roster: string[],
  season: { start: string; end: string },
): WeeklyPoint[] {
  const first = mondayOf(toDay(season.start));
  const thisMonday = mondayOf(toDay(todayLA()));
  const lastEnd = Math.min(toDay(season.end) + DAY, thisMonday); // exclusive
  const weekCount = Math.max(0, Math.ceil((lastEnd - first) / (7 * DAY)));
  if (weekCount === 0) return [];

  const totals = roster.map(() => new Array<number>(weekCount).fill(0));
  const index = new Map(roster.map((n, i) => [n, i]));
  for (const w of workouts) {
    if (w.activity !== 'paddle' || !w.distance_m || w.hide_from_chart) continue;
    const p = index.get(w.name);
    if (p === undefined) continue;
    const d = w.workout_date.slice(0, 10);
    if (d < season.start || d > season.end) continue;
    const k = Math.floor((toDay(d) - first) / (7 * DAY));
    if (k >= 0 && k < weekCount) totals[p][k] += w.distance_m * 0.000621371;
  }

  const round = (n: number) => Math.round(n * 10) / 10;
  return Array.from({ length: weekCount }, (_, k) => {
    const avg: Record<string, number> = {};
    const miles: Record<string, number> = {};
    roster.forEach((name, p) => {
      const from = Math.max(0, k - WINDOW + 1);
      const span = totals[p].slice(from, k + 1);
      avg[name] = round(span.reduce((a, b) => a + b, 0) / span.length);
      miles[name] = round(totals[p][k]);
    });
    return { week: fromDay(first + k * 7 * DAY), avg, miles };
  });
}

/**
 * A person's line colour, fixed by their place in the roster so it never
 * changes with who else is on the chart. Validated colour-blind-safe order.
 * Anyone past the eighth, or not on the roster, is grey and dashed.
 */
const PERSON_COLORS = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
export const OTHER_COLOR = '#8a8f98';

export function personColor(name: string): string {
  const i = (TEAMMATES as readonly string[]).indexOf(name);
  return i >= 0 && i < PERSON_COLORS.length ? PERSON_COLORS[i] : OTHER_COLOR;
}
