import Link from 'next/link';
import { pool, initSchema } from '@/lib/db';
import { formatPace, formatDate } from '@/lib/formatters';
import StripeBar from '@/components/StripeBar';
import { cookies } from 'next/headers';
import { sessionName } from '@/lib/auth';

export const dynamic = 'force-dynamic';

interface SplitWorkout {
  id: number;
  name: string;
  workout_date: string;
  location: string | null;
  mile_splits: number[];
  distance_m: number | null;
  race_name: string | null;
}

interface Best {
  id: number;
  name: string;
  workout_date: string;
  location: string | null;
  start: number; // 1-based first mile of the stretch
  total_s: number;
  of_miles: number; // whole workout, rounded, for "miles 3 & 4 of 12"
  race_name: string | null;
}

/** "mile 3 of 12", "miles 3 & 4 of 12", "miles 3–5 of 12" */
function whichMiles(start: number, n: number, of: number): string {
  const span = n === 1 ? `mile ${start}` : n === 2 ? `miles ${start} & ${start + 1}` : `miles ${start}–${start + n - 1}`;
  return `${span} of ${of}`;
}

const STRETCHES = [1, 2, 3];

/** Records need the seconds: 546 → "9:06", 3725 → "1:02:05" */
function clock(total: number): string {
  const t = Math.round(total);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
const medals = ['🥇', '🥈', '🥉'];

interface VolumeRow {
  name: string;
  period: string; // first day of the week or month, YYYY-MM-DD
  meters: number;
  paddles: number;
}

/**
 * Top three by miles (to the tenth shown), keeping everyone tied for a medal:
 * three who all paddled only Catalina share bronze rather than two vanishing.
 */
function podium(rows: VolumeRow[]): (VolumeRow & { medal: number })[] {
  const tenths = (m: number) => Math.round((m / 1609.344) * 10);
  const sorted = [...rows].sort((a, b) => b.meters - a.meters);
  const out: (VolumeRow & { medal: number })[] = [];
  let medal = 0;
  sorted.forEach((r, i) => {
    if (i > 0 && tenths(r.meters) !== tenths(sorted[i - 1].meters)) medal = i;
    if (medal < 3) out.push({ ...r, medal });
  });
  return out;
}

/** "Week of Aug 4, 2026" or "August 2026" */
function periodLabel(key: 'week' | 'month', period: string): string {
  const d = new Date(`${period}T12:00:00`);
  return key === 'week'
    ? `Week of ${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`
    : d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
}

/** The fastest run of `n` back-to-back miles in one workout. */
// No one paddles a mile in under 5:00. A split that fast is a GPS dropout
// catching up (Brent's 2:34 on 2026-11-26), so no stretch may include one.
const FASTEST_REAL_MILE_S = 300;

function bestStretch(splits: number[], n: number): { start: number; total: number } | null {
  if (splits.length < n) return null;
  let best: { start: number; total: number } | null = null;
  for (let i = 0; i + n <= splits.length; i++) {
    const stretch = splits.slice(i, i + n);
    if (stretch.some((s) => s < FASTEST_REAL_MILE_S)) continue;
    const total = stretch.reduce((a, b) => a + b, 0);
    if (!best || total < best.total) best = { start: i + 1, total };
  }
  return best;
}

export default async function RecordsPage() {
  await initSchema();
  const me = await sessionName({ cookies: await cookies() });

  // Paddles only: a swim's or a kayak import's miles aren't comparable
  const { rows } = await pool.query<SplitWorkout>(`
    SELECT w.id, w.name, w.workout_date, w.location, w.mile_splits, w.distance_m,
      -- Same rule as the workout table: is_race wins, else a race that day and 3+ miles
      CASE WHEN w.is_race = false THEN NULL
           WHEN w.is_race = true OR w.distance_m >= 4828 THEN r.name END AS race_name
    FROM workouts w
    LEFT JOIN LATERAL (
      SELECT name FROM races WHERE race_date = LEFT(w.workout_date, 10) ORDER BY id LIMIT 1
    ) r ON true
    WHERE w.activity = 'paddle' AND w.mile_splits IS NOT NULL AND jsonb_array_length(w.mile_splits) > 0
  `);

  // Each board lists a workout once, so one great day can't take every medal
  const boards = STRETCHES.map((n) => {
    const bests: Best[] = [];
    for (const w of rows) {
      const splits = w.mile_splits.map(Number).filter((s) => s > 0);
      const b = bestStretch(splits, n);
      const of_miles = w.distance_m ? Math.max(Math.round(w.distance_m / 1609.344), splits.length) : splits.length;
      if (b) bests.push({
        id: w.id, name: w.name, workout_date: w.workout_date, location: w.location,
        start: b.start, total_s: b.total, of_miles, race_name: w.race_name,
      });
    }
    return { n, top: bests.sort((a, b) => a.total_s - b.total_s).slice(0, 3) };
  });

  // The signed-in paddler's own best at each distance. Only they see theirs.
  const mine = me ? rows.filter((w) => w.name.toLowerCase() === me.toLowerCase()) : [];
  const personalBests = me
    ? STRETCHES.map((n) => {
        let pb: Best | null = null;
        for (const w of mine) {
          const splits = w.mile_splits.map(Number).filter((s) => s > 0);
          const b = bestStretch(splits, n);
          if (b && (!pb || b.total < pb.total_s)) {
            const of_miles = w.distance_m ? Math.max(Math.round(w.distance_m / 1609.344), splits.length) : splits.length;
            pb = {
              id: w.id, name: w.name, workout_date: w.workout_date, location: w.location,
              start: b.start, total_s: b.total, of_miles, race_name: w.race_name,
            };
          }
        }
        return { n, pb };
      })
    : null;

  // Most miles in a calendar week (Mon–Sun) and month: each teammate's best
  // period once, so one big week can't take every medal
  const volumeBoards = await Promise.all(
    (['week', 'month'] as const).map(async (key) => {
      const { rows: vol } = await pool.query<VolumeRow>(
        `SELECT DISTINCT ON (name) name, period::text AS period, meters, paddles
         FROM (
           SELECT name, date_trunc('${key}', LEFT(workout_date, 10)::date)::date AS period,
                  SUM(distance_m)::float AS meters, COUNT(*)::int AS paddles
           FROM workouts
           WHERE (activity = 'paddle' OR activity IS NULL) AND distance_m > 0
           GROUP BY 1, 2
         ) t
         ORDER BY name, meters DESC`
      );
      return {
        key,
        title: key === 'week' ? 'Most miles in 1 week' : 'Most miles in 1 month',
        top: podium(vol),
      };
    })
  );

  return (
    <main className="min-h-screen bg-white flex flex-col">
      <StripeBar />

      <div className="flex-1 px-6 pt-10 pb-10 max-w-2xl mx-auto w-full">
        <Link href="/" className="text-navy opacity-50 hover:opacity-100 text-sm font-bold uppercase tracking-wider">
          ← Home
        </Link>

        <h1 className="text-navy font-black uppercase tracking-widest text-3xl mt-6 mb-1">Records</h1>
        <p className="text-navy opacity-50 text-sm leading-relaxed">
          Be sure to upload .gpx files or screenshots of your splits so your records can be tracked. The web link alone
          has no split info.
        </p>

        {personalBests && (
          <div className="mt-8">
            <h2 className="text-navy font-black uppercase tracking-widest text-sm mb-1 opacity-60">Your personal bests</h2>
            <p className="text-navy opacity-40 text-xs mb-4">Only you can see these.</p>
            <div className="grid grid-cols-3 gap-3">
              {personalBests.map(({ n, pb }) =>
                pb ? (
                  <Link
                    key={n}
                    href={`/dashboard/workout/${pb.id}?mile=${pb.start}&span=${n}`}
                    className="border-2 border-gold rounded-xl px-3 py-4 bg-white hover:bg-gold hover:bg-opacity-10 transition-colors text-center min-w-0"
                  >
                    <p className="text-navy font-black uppercase tracking-wider text-[11px] opacity-60">
                      {n} mile{n > 1 ? 's' : ''}
                    </p>
                    <p className="text-gold font-black text-2xl tabular-nums mt-1">{clock(pb.total_s)}</p>
                    {n > 1 && <p className="text-navy opacity-50 text-xs tabular-nums">{formatPace(pb.total_s / n)}</p>}
                    <p className="text-navy opacity-40 text-[11px] mt-1 truncate">{formatDate(pb.workout_date)}</p>
                    {pb.location && <p className="text-navy opacity-40 text-[11px] truncate">{pb.location}</p>}
                    {pb.race_name && (
                      <p className="text-gold font-black uppercase tracking-wider text-[10px] mt-1 truncate">Race</p>
                    )}
                  </Link>
                ) : (
                  <div key={n} className="border-2 border-navy border-opacity-20 rounded-xl px-3 py-4 text-center min-w-0">
                    <p className="text-navy font-black uppercase tracking-wider text-[11px] opacity-60">
                      {n} mile{n > 1 ? 's' : ''}
                    </p>
                    <p className="text-navy opacity-30 font-black text-2xl mt-1">—</p>
                    <p className="text-navy opacity-40 text-[11px] mt-1">No splits yet</p>
                  </div>
                )
              )}
            </div>
          </div>
        )}

        {boards.map(({ n, top }) => (
          <div key={n} className="mt-8">
            <h2 className="text-navy font-black uppercase tracking-widest text-sm mb-4 opacity-60">
              Fastest {n} mile{n > 1 ? 's' : ''}
            </h2>
            {top.length === 0 ? (
              <p className="text-navy opacity-40 text-sm">No workouts with {n}+ mile splits yet.</p>
            ) : (
              <div className="space-y-3">
                {top.map((row, i) => (
                  <Link
                    key={row.id}
                    href={`/dashboard/workout/${row.id}?mile=${row.start}&span=${n}`}
                    className="flex items-center justify-between gap-3 border-2 border-navy border-opacity-20 rounded-xl px-5 py-4 bg-white hover:border-gold transition-colors"
                  >
                    <div className="flex items-center gap-4 min-w-0">
                      <span className="text-2xl">{medals[i]}</span>
                      <div className="min-w-0">
                        <p className="text-navy font-black uppercase tracking-wider text-sm">
                          {row.name}
                          {row.location && <span className="font-bold normal-case tracking-normal opacity-60"> · {row.location}</span>}
                        </p>
                        <p className="text-navy opacity-40 text-xs mt-0.5 truncate">
                          {formatDate(row.workout_date)} · {whichMiles(row.start, n, row.of_miles)}
                        </p>
                        {row.race_name && (
                          <p className="text-gold font-black uppercase tracking-wider text-[11px] mt-1 truncate">
                            Race · {row.race_name}
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <p className="text-gold font-black text-xl tabular-nums">{clock(row.total_s)}</p>
                      {n > 1 && <p className="text-navy opacity-50 text-xs mt-0.5 tabular-nums">{formatPace(row.total_s / n)}</p>}
                    </div>
                  </Link>
                ))}
              </div>
            )}
          </div>
        ))}

        {volumeBoards.map(({ key, title, top }) => (
          <div key={key} className="mt-8">
            <h2 className="text-navy font-black uppercase tracking-widest text-sm mb-4 opacity-60">{title}</h2>
            {top.length === 0 ? (
              <p className="text-navy opacity-40 text-sm">No paddles logged yet.</p>
            ) : (
              <div className="space-y-3">
                {top.map((row) => (
                  <div
                    key={row.name}
                    className="flex items-center justify-between gap-3 border-2 border-navy border-opacity-20 rounded-xl px-5 py-4 bg-white"
                  >
                    <div className="flex items-center gap-4 min-w-0">
                      <span className="text-2xl">{medals[row.medal]}</span>
                      <div className="min-w-0">
                        <p className="text-navy font-black uppercase tracking-wider text-sm">{row.name}</p>
                        <p className="text-navy opacity-40 text-xs mt-0.5 truncate">
                          {periodLabel(key, row.period)} · {row.paddles} paddle{row.paddles === 1 ? '' : 's'}
                        </p>
                      </div>
                    </div>
                    <p className="text-gold font-black text-xl tabular-nums shrink-0">
                      {(row.meters / 1609.344).toFixed(1)} mi
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>

      <StripeBar side="bottom" />
    </main>
  );
}
