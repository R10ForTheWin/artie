import { createHash } from 'crypto';
import { Pool } from 'pg';

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
});

// A preview deploy points DB_SCHEMA at its own schema so it can share the
// database server without ever touching the real tables. Production leaves it unset.
const schema = process.env.DB_SCHEMA?.replace(/[^a-z0-9_]/gi, '');
if (schema) {
  pool.on('connect', (client) => {
    client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}; SET search_path TO ${schema}`).catch(() => {});
  });
}

// Compare by day: some sources store a bare date, others (Garmin links, .fit
// files) a full timestamp, and "2026-09-27" must match "2026-09-27T16:47Z".
export async function isCrossSourceDuplicate(name: string, date: string, distance_m: number | null, exceptId?: number): Promise<boolean> {
  if (!distance_m) return false;
  const r = await pool.query(
    `SELECT id FROM workouts
     WHERE name = $1 AND LEFT(workout_date, 10) = LEFT($2, 10) AND distance_m IS NOT NULL
       AND (source IS NULL OR source NOT IN ('paddleguru', 'shared'))
       AND ABS(distance_m - $3) / GREATEST(distance_m, $3) < 0.05
       AND id != $4`,
    [name, date, distance_m, exceptId ?? -1]
  );
  return r.rows.length > 0;
}

/**
 * When someone uploads a file for a session Strava already imported, the file
 * wins: it carries the map, location and water temperature Strava's copy lacks.
 * Finds that Strava copy; the caller saves the upload, then calls replaceStravaCopy.
 */
export type StravaCopy = { id: number; is_race: boolean | null; hide_from_chart: boolean | null };

export async function findStravaCopy(name: string, date: string, distance_m: number | null): Promise<StravaCopy | null> {
  if (!distance_m) return null;
  const r = await pool.query(
    `SELECT id, is_race, hide_from_chart FROM workouts
     WHERE name = $1 AND LEFT(workout_date, 10) = LEFT($2, 10) AND file_name LIKE 'strava-%'
       AND distance_m IS NOT NULL
       AND ABS(distance_m - $3) / GREATEST(distance_m, $3) < 0.05
     ORDER BY id LIMIT 1`,
    [name, date, distance_m]
  );
  return r.rows[0] ?? null;
}

/** Once the upload is saved: drop the Strava copy and keep its race / chart flags. */
export async function replaceStravaCopy(newId: number, copy: StravaCopy | null) {
  if (!copy) return;
  await pool.query(
    'UPDATE workouts SET is_race = $2, hide_from_chart = COALESCE($3, hide_from_chart) WHERE id = $1',
    [newId, copy.is_race, copy.hide_from_chart]
  );
  await pool.query('DELETE FROM workouts WHERE id = $1', [copy.id]);
}

// The setup below is ~60 statements. Running it on every request rewrote rows
// constantly and drained Supabase's Disk IO budget, so it now runs once per
// server start. A failed run is forgotten so the next request tries again.
let schemaReady: Promise<void> | null = null;

export function initSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = runSchemaSetup().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

// Artie sleeps when idle, so a "server start" happens on every wake-up. The
// setup's fingerprint is stored after a run, and a start whose setup matches
// skips it, so it really runs once per change to SETUP_SQL (that is, per deploy).
async function runSchemaSetup() {
  // A results resync can bring back the wrong Matt (Matt Walls) for Malibu, so
  // this cleanup stays on every start. It writes nothing when there is no row.
  const keepClean = `DELETE FROM workouts WHERE name = 'Matt' AND source = 'paddleguru' AND workout_date = '2026-04-25'`;
  const fingerprint = createHash('sha256').update(SETUP_SQL).digest('hex');
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_setup (fingerprint TEXT PRIMARY KEY, ran_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  const done = await pool.query('SELECT 1 FROM schema_setup WHERE fingerprint = $1', [fingerprint]);
  if (done.rowCount) {
    await pool.query(keepClean).catch(() => {}); // workouts may not exist on a fresh preview schema
    return;
  }
  await pool.query(SETUP_SQL);
  await pool.query('DELETE FROM schema_setup');
  await pool.query('INSERT INTO schema_setup (fingerprint) VALUES ($1)', [fingerprint]);
}

const SETUP_SQL = `
    CREATE TABLE IF NOT EXISTS workouts (
      id            SERIAL PRIMARY KEY,
      name          TEXT    NOT NULL,
      file_name     TEXT    NOT NULL,
      file_type     TEXT    NOT NULL,
      workout_date  TEXT    NOT NULL,
      duration_s    INTEGER,
      distance_m    REAL,
      avg_speed_ms  REAL,
      max_speed_ms  REAL,
      avg_hr        INTEGER,
      max_hr        INTEGER,
      calories      INTEGER,
      location      TEXT,
      created_at    TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS races (
      id          SERIAL PRIMARY KEY,
      name        TEXT NOT NULL,
      race_date   TEXT NOT NULL,
      location    TEXT,
      logo        TEXT,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );

    -- A race recurs every year, so the name alone cannot be unique — it is the
    -- name and the date together that identify one running of it.
    DROP INDEX IF EXISTS races_name_unique;
    CREATE UNIQUE INDEX IF NOT EXISTS races_name_date_unique ON races (LOWER(name), race_date);

    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS mile_splits JSONB;
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS mile_bearings JSONB;
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS avg_temp_c REAL;
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS map_image_url TEXT;
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS map_svg TEXT;
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS source TEXT;
    ALTER TABLE races ADD COLUMN IF NOT EXISTS results JSONB;
    ALTER TABLE races ADD COLUMN IF NOT EXISTS paddleguru_url TEXT;
    ALTER TABLE races ADD COLUMN IF NOT EXISTS distance_m REAL;
    ALTER TABLE races ADD COLUMN IF NOT EXISTS course_record TEXT;

    -- Free text so it can hold "$95" or "$75 early / $95 after Mar 1"
    ALTER TABLE races ADD COLUMN IF NOT EXISTS entry_price TEXT;
    -- Next season's races are carried over from this season until the organisers
    -- post real dates, so the card can say the details are not yet confirmed.
    ALTER TABLE races ADD COLUMN IF NOT EXISTS details_confirmed BOOLEAN NOT NULL DEFAULT true;

    UPDATE races SET distance_m = 12874.8 WHERE LOWER(name) = 'the lifeguard lap' AND distance_m IS NULL;

    -- Next season is a placeholder: no results, and last season's sign-up links do not apply
    UPDATE races SET results = NULL, paddleguru_url = NULL
      WHERE NOT details_confirmed AND (results IS NOT NULL OR paddleguru_url IS NOT NULL);

    UPDATE races SET paddleguru_url = 'https://paddleguru.com/races/TheLifeguardLap2026'
      WHERE LOWER(name) = 'the lifeguard lap' AND race_date < '2027-01-01'
      AND paddleguru_url IS DISTINCT FROM 'https://paddleguru.com/races/TheLifeguardLap2026';

    UPDATE races SET paddleguru_url = 'https://paddleguru.com/races/Malibudownwinder2026'
      WHERE LOWER(name) = 'malibu downwinder' AND paddleguru_url IS NULL AND race_date < '2027-01-01';

    UPDATE races SET distance_m = 13486 WHERE LOWER(name) = 'malibu downwinder' AND distance_m IS NULL;

    UPDATE races SET paddleguru_url = 'https://paddleguru.com/races/THELOOP2026'
      WHERE LOWER(name) = 'the loop' AND paddleguru_url IS NULL AND race_date < '2027-01-01';

    UPDATE races SET paddleguru_url = 'https://paddleguru.com/races/NACElMorroClassic2026'
      WHERE LOWER(name) = 'el morro classic' AND paddleguru_url IS NULL AND race_date < '2027-01-01';

    UPDATE races SET paddleguru_url = 'https://paddleguru.com/races/19thAnnualSeasideSlide'
      WHERE LOWER(name) = 'seaside slide' AND paddleguru_url IS NULL AND race_date < '2027-01-01';

    UPDATE races SET paddleguru_url = 'https://paddleguru.com/races/CatalinaClassicPaddleboardRace2026'
      WHERE LOWER(name) = 'catalina classic' AND paddleguru_url IS NULL AND race_date < '2027-01-01';

    -- Sign-in roster. Signing in takes the team code, not a PIN; pin_hash is
    -- left over from when it did and is no longer read.
    CREATE TABLE IF NOT EXISTS people (
      name       TEXT PRIMARY KEY,
      pin_hash   TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    -- Lets race results pick out people who added themselves
    ALTER TABLE people ADD COLUMN IF NOT EXISTS last_name TEXT;
    -- Wrist heart rate is too far off to use, so readings only count for someone
    -- who wears a chest strap. Filled once per person (Zach starts ticked) and
    -- then left to the checkbox on the account page.
    ALTER TABLE people ADD COLUMN IF NOT EXISTS uses_hr_monitor BOOLEAN;
    UPDATE people SET uses_hr_monitor = (name = 'Zach') WHERE uses_hr_monitor IS NULL;

    -- Read off Garmin app screenshots (Overview, Stats, Laps, Charts tabs)
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS start_time TEXT;
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS moving_time_s INTEGER;
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS best_pace_s INTEGER;
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS total_strokes INTEGER;
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS avg_stroke_rate REAL;
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS max_stroke_rate REAL;
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS distance_per_stroke_ft REAL;
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS training_effect_aerobic REAL;
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS training_effect_anaerobic REAL;
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS weather_temp_f REAL;
    -- Logged and listed, but left out of the season mileage chart
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS hide_from_chart BOOLEAN NOT NULL DEFAULT false;

    -- The screenshots themselves, shrunk, so the map and pace graph can be shown
    CREATE TABLE IF NOT EXISTS workout_screens (
      id          SERIAL PRIMARY KEY,
      workout_id  INTEGER NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
      kind        TEXT NOT NULL,
      mime        TEXT NOT NULL,
      data        BYTEA NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS workout_screens_workout ON workout_screens (workout_id);

    CREATE TABLE IF NOT EXISTS strava_tokens (
      id            SERIAL PRIMARY KEY,
      name          TEXT NOT NULL UNIQUE,
      athlete_id    BIGINT NOT NULL UNIQUE,
      access_token  TEXT NOT NULL,
      refresh_token TEXT NOT NULL,
      expires_at    BIGINT NOT NULL,
      created_at    TIMESTAMPTZ DEFAULT NOW()
    );

    UPDATE workouts SET workout_date = REPLACE(workout_date, '2024', '2026') WHERE workout_date LIKE '%2024%';
    UPDATE workouts SET name = 'Zach' WHERE name = 'Zack';
    UPDATE workouts SET workout_date = REPLACE(workout_date, '2026-01-09', '2026-03-07') WHERE workout_date LIKE '%2026-01-09%';

    INSERT INTO races (name, race_date, location, logo)
    SELECT 'Catalina Classic', '2026-08-30', 'Catalina Island to Manhattan Beach', '/logos/catalina-classic.jpg'
    WHERE NOT EXISTS (SELECT 1 FROM races WHERE LOWER(name) = 'catalina classic');

    INSERT INTO races (name, race_date, location, logo)
    SELECT 'The Loop', '2026-05-16', null, '/logos/the-loop.jpg'
    WHERE NOT EXISTS (SELECT 1 FROM races WHERE LOWER(name) = 'the loop');

    INSERT INTO races (name, race_date, location, logo)
    SELECT 'Malibu Downwinder', '2026-04-25', null, '/logos/malibu-downwinder.png'
    WHERE NOT EXISTS (SELECT 1 FROM races WHERE LOWER(name) = 'malibu downwinder');

    INSERT INTO races (name, race_date, location, logo)
    SELECT 'South Bay Paddle', '2026-06-20', null, '/logos/south-bay-paddle.jpg'
    WHERE NOT EXISTS (SELECT 1 FROM races WHERE LOWER(name) = 'south bay paddle');

    UPDATE races SET race_date = '2026-06-20'
    WHERE LOWER(name) = 'south bay paddle' AND race_date < '2027-01-01' AND race_date != '2026-06-20';

    INSERT INTO races (name, race_date, location, logo)
    SELECT 'R10 Paddleboard Race', '2026-06-06', null, '/logos/r10-race.jpg'
    WHERE NOT EXISTS (SELECT 1 FROM races WHERE LOWER(name) = 'r10 paddleboard race');

    INSERT INTO races (name, race_date, location, logo)
    SELECT 'Adler Paddler', '2026-03-15', null, '/logos/adler-paddler.png'
    WHERE NOT EXISTS (SELECT 1 FROM races WHERE LOWER(name) = 'adler paddler');

    UPDATE races SET logo = '/logos/adler-paddler.png' WHERE LOWER(name) = 'adler paddler' AND (logo IS NULL OR logo = '');

    UPDATE races SET results = '[
      {"place": 1,  "name": "Zach Jirkovsky",  "time": "50:55"},
      {"place": 2,  "name": "Andrew Mathison",  "time": "51:19"},
      {"place": 3,  "name": "DJ Nurre",          "time": "52:42"},
      {"place": 4,  "name": "Brent Blackman",    "time": "53:09"},
      {"place": 5,  "name": "Dave Price",         "time": "55:16"},
      {"place": 6,  "name": "Sean Reseigh",       "time": "55:45"},
      {"place": 7,  "name": "Jacob Melendez",     "time": "56:09"},
      {"place": 8,  "name": "Alex Merrill",       "time": "56:23"},
      {"place": 9,  "name": "Brian Bayer",        "time": "57:07"},
      {"place": 10, "name": "Gavin McNeal",       "time": "58:49"},
      {"place": 11, "name": "Casey Annis",        "time": "59:04"},
      {"place": 12, "name": "Matthew Ruane",      "time": "1:01:28"},
      {"place": 13, "name": "Brian Gregoire",     "time": "1:09:01"},
      {"place": 14, "name": "Beck Maxwell",       "time": "1:10:03"},
      {"place": 15, "name": "Jeff Hooykaas",      "time": "1:12:57"},
      {"place": 16, "name": "Jon Wood",           "time": "1:06:18"}
    ]'::jsonb
    WHERE LOWER(name) = 'adler paddler' AND results IS NULL AND race_date < '2027-01-01';

    DELETE FROM races WHERE LOWER(name) LIKE '%lifeguard%' AND LOWER(name) != 'the lifeguard lap';

    INSERT INTO races (name, race_date, location, logo)
    SELECT 'The Lifeguard Lap', '2026-04-11', 'Port San Luis, California', '/logos/lifeguard-lap.png'
    WHERE NOT EXISTS (SELECT 1 FROM races WHERE LOWER(name) = 'the lifeguard lap');

    UPDATE races SET logo = '/logos/lifeguard-lap.png', race_date = '2026-04-11', location = 'Port San Luis, California'
    WHERE LOWER(name) = 'the lifeguard lap' AND race_date < '2027-01-01'
      AND (logo IS DISTINCT FROM '/logos/lifeguard-lap.png' OR race_date != '2026-04-11'
           OR location IS DISTINCT FROM 'Port San Luis, California');

    INSERT INTO races (name, race_date, location, logo)
    SELECT 'El Morro Classic', '2026-05-30', null, '/logos/el-morro-classic.png'
    WHERE NOT EXISTS (SELECT 1 FROM races WHERE LOWER(name) = 'el morro classic');

    UPDATE races SET logo = '/logos/el-morro-classic.png' WHERE LOWER(name) = 'el morro classic' AND (logo IS NULL OR logo = '');

    INSERT INTO races (name, race_date, location, logo)
    SELECT 'Rock 2 Rock Paddleboard Race', '2026-07-12', 'Two Harbors, Catalina Island to Cabrillo State Beach, San Pedro, CA', '/logos/rock2rock.png'
    WHERE NOT EXISTS (SELECT 1 FROM races WHERE LOWER(name) = 'rock 2 rock paddleboard race');

    CREATE TABLE IF NOT EXISTS profiles (
      name        TEXT PRIMARY KEY,
      weight_lbs  REAL,
      age         INTEGER
    );

    INSERT INTO profiles (name, weight_lbs) VALUES ('Dallas', 130)
    ON CONFLICT (name) DO NOTHING;

    INSERT INTO profiles (name, weight_lbs, age) VALUES ('Zach', 175, 47)
    ON CONFLICT (name) DO NOTHING;

    INSERT INTO profiles (name, weight_lbs, age) VALUES ('Adams', 165, 54)
    ON CONFLICT (name) DO NOTHING;

    INSERT INTO profiles (name, weight_lbs, age) VALUES ('Brent', 175, 52)
    ON CONFLICT (name) DO NOTHING;

    -- Course records (UL Men Prone)
    UPDATE races SET course_record = '4:54:45 (Jack Bark, 2024)' WHERE LOWER(name) = 'catalina classic' AND course_record IS DISTINCT FROM '4:54:45 (Jack Bark, 2024)';
    UPDATE races SET course_record = '2:16:35 (Jack Bark, 2024)' WHERE LOWER(name) = 'south bay paddle' AND course_record IS DISTINCT FROM '2:16:35 (Jack Bark, 2024)';
    UPDATE races SET course_record = '3:35:55 (Max First, 2013) — unofficial' WHERE LOWER(name) = 'rock 2 rock paddleboard race' AND course_record IS DISTINCT FROM '3:35:55 (Max First, 2013) — unofficial';
    UPDATE races SET course_record = '1:20:50 (Jack Bark, 2025) — unofficial' WHERE LOWER(name) = 'malibu downwinder' AND course_record IS DISTINCT FROM '1:20:50 (Jack Bark, 2025) — unofficial';
    UPDATE races SET course_record = '1:50:18 (Lance Lerum, 2025) — unofficial' WHERE LOWER(name) = 'the loop' AND course_record IS DISTINCT FROM '1:50:18 (Lance Lerum, 2025) — unofficial';
    UPDATE races SET course_record = '1:20:16 (Max First, 2018) — unofficial' WHERE LOWER(name) = 'r10 paddleboard race' AND course_record IS DISTINCT FROM '1:20:16 (Max First, 2018) — unofficial';

    -- Remove old placeholder seeds — paddleguru sync handles these now
    DELETE FROM workouts WHERE file_name = 'manual-lifeguard-lap-2026';

    -- Remove Matt Walls (not our Matt) from Malibu sync
    DELETE FROM workouts WHERE name = 'Matt' AND source = 'paddleguru' AND workout_date = '2026-04-25';

    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS is_race BOOLEAN;

    -- 'paddle' | 'swim' — everything logged before ocean swims were tracked is a paddle
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS activity TEXT NOT NULL DEFAULT 'paddle';
    -- Ocean and pool swims were merged into one 'swim' (2026-11-08)
    UPDATE workouts SET activity = 'swim' WHERE activity IN ('ocean_swim', 'pool_swim');

    -- Tombstones, so a bulk import never resurrects a workout that was deleted
    -- on purpose. Keyed by person and date because that is how imports dedupe.
    CREATE TABLE IF NOT EXISTS deleted_workouts (
      name         TEXT NOT NULL,
      workout_date TEXT NOT NULL,
      deleted_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (name, workout_date)
    );

    -- DJ's Beer Can Regatta was deleted before tombstones existed
    INSERT INTO deleted_workouts (name, workout_date)
    VALUES ('DJ', '2026-07-02')
    ON CONFLICT (name, workout_date) DO NOTHING;

    -- DJ practiced on Santa Cruz Classic day, not a race
    UPDATE workouts SET is_race = false WHERE id = 130 AND is_race IS DISTINCT FROM false;

    -- Where someone usually paddles. A new paddle saved without a location
    -- gets it, whichever path saved it (upload, screenshots, Strava, manual).
    -- Races and race results keep their own. Swims are left alone.
    ALTER TABLE people ADD COLUMN IF NOT EXISTS default_location TEXT;
    UPDATE people SET default_location = 'Topaz' WHERE name = 'DJ' AND default_location IS NULL;

    CREATE OR REPLACE FUNCTION fill_default_location() RETURNS trigger AS $fn$
    BEGIN
      IF (NEW.location IS NULL OR btrim(NEW.location) = '')
         AND NEW.activity = 'paddle'
         AND NEW.is_race IS NOT TRUE
         AND NEW.source IS DISTINCT FROM 'paddleguru' THEN
        SELECT default_location INTO NEW.location
          FROM people WHERE LOWER(name) = LOWER(NEW.name);
      END IF;
      RETURN NEW;
    END;
    $fn$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS workouts_default_location ON workouts;
    CREATE TRIGGER workouts_default_location BEFORE INSERT ON workouts
      FOR EACH ROW EXECUTE FUNCTION fill_default_location();

    -- Stand-ins: a session copied onto a teammate's log (source 'shared') until
    -- they log it themselves. Duplicate checks ignore them, and when that
    -- person's own entry for the same day and kind comes in within 10% of the
    -- distance (ocean swim GPS wanders), the stand-in is dropped.
    CREATE OR REPLACE FUNCTION drop_replaced_stand_ins() RETURNS trigger AS $fn$
    BEGIN
      IF NEW.source IS DISTINCT FROM 'shared' AND NEW.source IS DISTINCT FROM 'paddleguru'
         AND NEW.distance_m IS NOT NULL THEN
        DELETE FROM workouts
         WHERE source = 'shared' AND id <> NEW.id
           AND LOWER(name) = LOWER(NEW.name)
           AND LEFT(workout_date, 10) = LEFT(NEW.workout_date, 10)
           AND activity IS NOT DISTINCT FROM NEW.activity
           -- a pool swim never stands in for an ocean swim, or the reverse
           AND NOT (ocean IS NOT NULL AND NEW.ocean IS NOT NULL AND ocean <> NEW.ocean)
           AND distance_m IS NOT NULL
           AND ABS(distance_m - NEW.distance_m) / GREATEST(distance_m, NEW.distance_m) < 0.10;
      END IF;
      RETURN NULL;
    END;
    $fn$ LANGUAGE plpgsql;

    -- Ocean or pool. Swims stay one activity (same colour, same chart bar);
    -- this only labels the list. NULL means unknown and reads as plain Swim.
    -- Ocean when: a Garmin open water file, Strava GPS (pool swims have none,
    -- set on import), or a location like a beach. Reggie's are pool swims.
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS ocean BOOLEAN;
    -- Seconds per 100 yd from Strava's streams, swims only. [] = looked, none to be had.
    ALTER TABLE workouts ADD COLUMN IF NOT EXISTS hundred_splits JSONB;
    CREATE OR REPLACE FUNCTION fill_ocean() RETURNS trigger AS $fn$
    BEGIN
      IF NEW.activity = 'swim' AND NEW.ocean IS NULL THEN
        -- Reggie only ever logs pool practice, whatever else the row says
        IF NEW.source = 'reggie' OR NEW.file_type ILIKE '%pool%' THEN
          NEW.ocean := false;
        ELSIF NEW.file_type ILIKE '%open water%' OR btrim(COALESCE(NEW.location, '')) <> '' THEN
          NEW.ocean := true;
        END IF;
      END IF;
      RETURN NEW;
    END;
    $fn$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS workouts_ocean ON workouts;
    CREATE TRIGGER workouts_ocean BEFORE INSERT OR UPDATE OF location, file_type, activity ON workouts
      FOR EACH ROW EXECUTE FUNCTION fill_ocean();
    UPDATE workouts SET ocean = false
      WHERE activity = 'swim' AND ocean IS NULL AND (source = 'reggie' OR file_type ILIKE '%pool%');
    UPDATE workouts SET ocean = true
      WHERE activity = 'swim' AND ocean IS NULL
        AND (file_type ILIKE '%open water%' OR btrim(COALESCE(location, '')) <> '');

    DROP TRIGGER IF EXISTS workouts_drop_stand_ins ON workouts;
    CREATE TRIGGER workouts_drop_stand_ins AFTER INSERT ON workouts
      FOR EACH ROW EXECUTE FUNCTION drop_replaced_stand_ins();
`;
