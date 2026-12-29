'use client';

import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid } from 'recharts';
import { personColor, OTHER_COLOR, type WeeklyPoint } from '@/lib/weekly';

const NAVY = '#1B2A4A';

const shortDate = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Change in the 3-week average against three weeks earlier: who is building, who is fading. */
function trend(points: WeeklyPoint[], name: string): number | null {
  if (points.length < 4) return null;
  const now = points[points.length - 1].avg[name];
  const before = points[points.length - 4].avg[name];
  return Math.round((now - before) * 10) / 10;
}

export default function WeeklyTrendChart({ points, roster }: { points: WeeklyPoint[]; roster: string[] }) {
  // Only people who paddled this season get a line
  const people = roster.filter((n) => points.some((p) => p.miles[n] > 0));
  if (points.length === 0 || people.length === 0) {
    return <p className="text-navy opacity-30 text-sm py-12 text-center">No finished weeks of paddling yet.</p>;
  }

  const latest = points[points.length - 1];
  // Legend reads top-down by where each person is now
  const ordered = [...people].sort((a, b) => latest.avg[b] - latest.avg[a]);
  const data = points.map((p) => ({ week: p.week, ...p.avg }));
  const dashed = (n: string) => personColor(n) === OTHER_COLOR;

  return (
    <>
      <div className="flex flex-wrap gap-x-4 gap-y-1.5 mb-4">
        {ordered.map((n) => {
          const t = trend(points, n);
          return (
            <span key={n} className="flex items-center gap-1.5 text-navy font-black uppercase tracking-wider text-[11px]">
              <span className="w-3 h-[3px] rounded-full shrink-0" style={{ background: personColor(n) }} />
              {n}
              <span className="font-bold normal-case tracking-normal opacity-60">
                {latest.avg[n].toFixed(1)} mi/wk
                {t !== null && t !== 0 && (
                  <span title="3-week average against three weeks ago"> {t > 0 ? '▲' : '▼'} {Math.abs(t).toFixed(1)}</span>
                )}
              </span>
            </span>
          );
        })}
      </div>

      <ResponsiveContainer width="100%" height={280}>
        <LineChart data={data} margin={{ top: 8, right: 16, left: 0, bottom: 0 }}>
          <CartesianGrid vertical={false} stroke={NAVY} strokeOpacity={0.08} />
          <XAxis
            dataKey="week"
            tickFormatter={shortDate}
            tick={{ fill: NAVY, fontSize: 11, opacity: 0.6 }}
            axisLine={{ stroke: NAVY, strokeOpacity: 0.3 }}
            tickLine={false}
            minTickGap={24}
          />
          <YAxis
            tick={{ fill: NAVY, fontSize: 11, opacity: 0.6 }}
            axisLine={false}
            tickLine={false}
            width={48}
            tickFormatter={(v) => `${v} mi`}
          />
          <Tooltip
            cursor={{ stroke: NAVY, strokeOpacity: 0.25 }}
            content={({ active, label }) => {
              if (!active || !label) return null;
              const p = points.find((x) => x.week === label);
              if (!p) return null;
              const rows = [...people].sort((a, b) => p.avg[b] - p.avg[a]);
              return (
                <div className="bg-white border-2 border-navy rounded-lg px-3 py-2 text-navy text-xs shadow">
                  <div className="font-black uppercase tracking-wider mb-1">Week of {shortDate(p.week)}</div>
                  <table>
                    <tbody>
                      {rows.map((n) => (
                        <tr key={n}>
                          <td className="pr-2">
                            <span className="inline-block w-2.5 h-2.5 rounded-sm mr-1.5 align-middle" style={{ background: personColor(n) }} />
                            <span className="font-bold">{n}</span>
                          </td>
                          <td className="pr-2 text-right font-bold">{p.avg[n].toFixed(1)} avg</td>
                          <td className="text-right opacity-60">{p.miles[n].toFixed(1)} that week</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            }}
          />
          {people.map((n) => (
            <Line
              key={n}
              type="monotone"
              dataKey={n}
              name={n}
              stroke={personColor(n)}
              strokeWidth={2}
              strokeDasharray={dashed(n) ? '5 4' : undefined}
              dot={false}
              activeDot={{ r: 4, stroke: '#fff', strokeWidth: 2 }}
              isAnimationActive={false}
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </>
  );
}
