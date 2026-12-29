import { randomInt } from "node:crypto";
import type { PoolClient } from "pg";
import { normalizeCountry } from "../../../packages/game-engine/src/countries.ts";
import { createHint, hintAllowance } from "../../../packages/game-engine/src/hints.ts";
import {
  type ArchivePage,
  type ArchiveProgress,
  compareMovies,
  type DailyRecord,
  type Difficulty,
  type GameHint,
  type GameView,
  type GuessView,
  type HintKind,
  hintKinds,
  movieSchema,
  publicMovie,
  type RoundProgress,
} from "../../../packages/game-engine/src/index.ts";
import type { Catalog } from "./catalog.ts";
import { selectDaily } from "./daily.ts";

export { dailyIndex } from "./daily.ts";

import { pool, transaction } from "./db.ts";
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
export const utcDate = (date = new Date()) => date.toISOString().slice(0, 10);
export const nextMidnight = (date: string) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + 86400000).toISOString();
const archivePageSize = 30;
const sessionById =
  "SELECT s.*,to_char(p.puzzle_date,'YYYY-MM-DD') date FROM game_session s LEFT JOIN daily_puzzle p ON p.id=COALESCE(s.puzzle_id,s.archive_puzzle_id) WHERE s.id=$1";
const sessionByVisitor = `${sessionById} AND s.visitor_id=$2`;

function requirePastDate(date: string) {
  if (date >= utcDate()) throw new ApiError(404, "archive_unavailable");
}

type Round = { id: string; pack: string; movie_ids: string[]; is_current: boolean };

// Session status is the sole source of scores. A playing film still belongs to the remaining set.
async function roundState(
  client: PoolClient | typeof pool,
  catalog: Catalog,
  round: Round,
  lock = false,
) {
  const { rows } = await client.query<{
    id: string;
    target_id: string;
    status: GameView["status"];
  }>(
    `SELECT id, target_id, status FROM game_session WHERE round_id=$1
     ORDER BY round_position ${lock ? "FOR SHARE" : ""}`,
    [round.id],
  );
  const played = new Set(rows.filter((s) => s.status !== "playing").map((s) => s.target_id));
  const remaining = round.movie_ids.filter((id) => !played.has(id));
  const progress: RoundProgress = {
    pack: round.pack,
    completed: played.size,
    total: round.movie_ids.length,
    wins: rows.filter((s) => s.status === "won").length,
    status: !remaining.length
      ? "complete"
      : !round.is_current || remaining.some((id) => !catalog.byId.has(id))
        ? "blocked"
        : "active",
  };
  return { progress, remaining, last: rows.at(-1) };
}

async function roundProgress(client: PoolClient | typeof pool, catalog: Catalog, id: string) {
  const { rows } = await client.query<Round>("SELECT * FROM unlimited_round WHERE id=$1", [id]);
  return (await roundState(client, catalog, rows[0])).progress;
}

async function lockPlayableSession(
  client: PoolClient,
  catalog: Catalog,
  id: string,
  visitor: string,
  archiveDate?: string,
  dailyVisitor?: string,
) {
  if (archiveDate !== undefined) requirePastDate(archiveDate);
  const { rows } = dailyVisitor
    ? await client.query(
        `${sessionById} AND s.visitor_id=CASE WHEN s.mode='daily' THEN $3::uuid ELSE $2::uuid END FOR UPDATE OF s`,
        [id, visitor, dailyVisitor],
      )
    : await client.query(`${sessionByVisitor} FOR UPDATE OF s`, [id, visitor]);
  const session = rows[0];
  if (
    !session ||
    (archiveDate === undefined
      ? session.mode === "archive"
      : session.mode !== "archive" || session.date !== archiveDate)
  ) {
    throw new ApiError(404, "not_found");
  }
  if (session.status !== "playing") throw new ApiError(409, "game_finished");
  if (session.mode === "daily" && session.date !== utcDate()) {
    throw new ApiError(409, "daily_expired");
  }
  if (session.round_id) {
    const progress = await roundProgress(client, catalog, session.round_id);
    if (progress.status !== "active") throw new ApiError(409, "round_blocked");
  }
  return session;
}

export class Games {
  readonly catalog: Catalog;
  readonly secret: string;
  constructor(catalog: Catalog, secret: string) {
    this.catalog = catalog;
    this.secret = secret;
  }
  async daily(visitor: string): Promise<GameView> {
    const date = utcDate();
    let puzzle = (
      await pool.query(
        "SELECT id,target_id,target_snapshot FROM daily_puzzle WHERE puzzle_date=$1",
        [date],
      )
    ).rows[0];
    if (!puzzle) {
      const history = (
        await pool.query(
          "SELECT to_char(puzzle_date,'YYYY-MM-DD') date,target_id,target_snapshot FROM daily_puzzle WHERE puzzle_date < $1::date AND puzzle_date >= $1::date - 180 ORDER BY puzzle_date DESC",
          [date],
        )
      ).rows.map((r) => ({
        date: r.date as string,
        movieId: r.target_id as string,
        directorIds:
          (r.target_snapshot
            ? movieSchema.parse(r.target_snapshot)
            : this.catalog.byId.get(r.target_id)
          )?.directors.map((d) => d.id) ?? [],
      }));
      const target = selectDaily(this.catalog.dailyCandidates(), history, date, this.secret);
      if (!target) throw new ApiError(503, "no_candidates");
      await pool.query(
        "INSERT INTO daily_puzzle(puzzle_date,target_id,target_snapshot) VALUES($1,$2,$3) ON CONFLICT(puzzle_date) DO NOTHING",
        [date, target.id, JSON.stringify(target)],
      );
      puzzle = (
        await pool.query(
          "SELECT id,target_id,target_snapshot FROM daily_puzzle WHERE puzzle_date=$1",
          [date],
        )
      ).rows[0];
    }
    return transaction(async (client) => {
      await client.query(
        "INSERT INTO game_session(visitor_id,mode,puzzle_id,target_id,target_snapshot) VALUES($1,'daily',$2,$3,$4) ON CONFLICT(visitor_id,puzzle_id) DO NOTHING",
        [
          visitor,
          puzzle.id,
          puzzle.target_id,
          JSON.stringify(puzzle.target_snapshot ?? this.catalog.byId.get(puzzle.target_id)),
        ],
      );
      const { rows } = await client.query(
        "SELECT id FROM game_session WHERE visitor_id=$1 AND puzzle_id=$2 FOR SHARE",
        [visitor, puzzle.id],
      );
      return this.view(rows[0].id, visitor, client);
    });
  }
  async dailyRecords(visitor: string): Promise<DailyRecord[]> {
    const { rows } = await pool.query<DailyRecord>(
      `SELECT to_char(p.puzzle_date, 'YYYY-MM-DD') AS date,
              s.status = 'won' AS won, count(g.ordinal)::int AS attempts
       FROM game_session s
       JOIN daily_puzzle p ON p.id = s.puzzle_id
       JOIN guess g ON g.game_id = s.id
       WHERE s.visitor_id = $1 AND s.mode = 'daily' AND s.status IN ('won', 'lost')
       GROUP BY p.puzzle_date, s.status
       ORDER BY p.puzzle_date DESC`,
      [visitor],
    );
    return rows;
  }
  async archiveDates(visitor: string, before?: string): Promise<ArchivePage> {
    const today = utcDate();
    // Both reads share a snapshot. Only the visible page needs exact guess counts.
    const { rows } = await pool.query<{
      entries: (ArchiveProgress & { date: string })[];
      next_unplayed: string | null;
    }>(
      `WITH archive AS NOT MATERIALIZED (
         SELECT p.puzzle_date, s.id AS game_id, s.status
         FROM daily_puzzle p
         LEFT JOIN game_session s ON s.archive_puzzle_id = p.id AND s.visitor_id = $1
         WHERE p.puzzle_date < $2::date
       ), page AS (
         SELECT * FROM archive WHERE puzzle_date < $3::date
         ORDER BY puzzle_date DESC LIMIT $4
       ), progress AS (
         SELECT to_char(p.puzzle_date, 'YYYY-MM-DD') AS date,
                CASE WHEN count(g.ordinal) = 0 THEN 'unplayed'
                     WHEN p.status = 'playing' THEN 'started' ELSE p.status END AS status,
                count(g.ordinal) AS attempts
         FROM page p LEFT JOIN guess g ON g.game_id = p.game_id
         GROUP BY p.puzzle_date, p.status
       )
       SELECT coalesce(json_agg(progress ORDER BY date DESC), '[]') AS entries,
              (SELECT to_char(a.puzzle_date, 'YYYY-MM-DD') FROM archive a
               WHERE NOT EXISTS (SELECT 1 FROM guess g WHERE g.game_id = a.game_id)
               ORDER BY a.puzzle_date DESC LIMIT 1) AS next_unplayed
       FROM progress`,
      [visitor, today, before ?? today, archivePageSize + 1],
    );
    const { entries, next_unplayed } = rows[0];
    const page = entries.slice(0, archivePageSize);
    return {
      dates: page.map((entry) => entry.date),
      nextBefore: entries.length > archivePageSize ? page[archivePageSize - 1].date : null,
      progress: Object.fromEntries(
        page.map(({ date, status, attempts }) => [date, { status, attempts }]),
      ),
      nextUnplayed: next_unplayed,
    };
  }
  async archive(date: string, visitor: string): Promise<GameView> {
    requirePastDate(date);
    return transaction(async (client) => {
      const puzzle = (
        await client.query(
          "SELECT id,target_id,target_snapshot FROM daily_puzzle WHERE puzzle_date=$1",
          [date],
        )
      ).rows[0];
      if (!puzzle) throw new ApiError(404, "archive_unavailable");
      await client.query(
        "INSERT INTO game_session(visitor_id,mode,archive_puzzle_id,target_id,target_snapshot) VALUES($1,'archive',$2,$3,$4) ON CONFLICT(visitor_id,archive_puzzle_id) DO NOTHING",
        [
          visitor,
          puzzle.id,
          puzzle.target_id,
          JSON.stringify(puzzle.target_snapshot ?? this.catalog.byId.get(puzzle.target_id)),
        ],
      );
      // Keep the restored view consistent if a guess or hint is being saved in another tab.
      const { rows } = await client.query(
        "SELECT id FROM game_session WHERE visitor_id=$1 AND archive_puzzle_id=$2 FOR SHARE",
        [visitor, puzzle.id],
      );
      return this.view(rows[0].id, visitor, client);
    });
  }
  async unlimited(visitor: string, difficulty: Difficulty, pack: string) {
    const recent = (
      await pool.query(
        "SELECT target_id FROM game_session WHERE visitor_id=$1 AND mode='unlimited' AND round_id IS NULL ORDER BY created_at DESC LIMIT 20",
        [visitor],
      )
    ).rows.map((r) => r.target_id as string);
    const all = this.catalog.candidates(difficulty, pack);
    if (!all.length) throw new ApiError(422, "no_candidates");
    let available = all.filter((m) => !recent.includes(m.id));
    if (!available.length) {
      const last = recent[0];
      available = all.filter((m) => m.id !== last);
      if (!available.length) available = all;
    }
    const target = available[randomInt(available.length)];
    const { rows } = await pool.query(
      "INSERT INTO game_session(visitor_id,mode,target_id,difficulty,target_snapshot) VALUES($1,'unlimited',$2,$3,$4) RETURNING id",
      [visitor, target.id, difficulty, JSON.stringify(target)],
    );
    return this.view(rows[0].id, visitor);
  }
  async round(
    visitor: string,
    difficulty: Difficulty,
    pack: string,
    action?: { kind: "next" | "restart"; gameId: string },
  ): Promise<GameView> {
    return transaction(async (client) => {
      // Serialize even the first open, when there is no round row to lock yet.
      const key = [visitor.toLowerCase(), pack, difficulty];
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        JSON.stringify(key),
      ]);
      const { rows } = await client.query<Round>(
        "SELECT * FROM unlimited_round WHERE visitor_id=$1 AND pack=$2 AND difficulty=$3 AND is_current",
        key,
      );
      const round = rows[0];
      if (round) {
        const { progress, remaining, last } = await roundState(client, this.catalog, round, true);
        if (!last) throw new Error("Missing round session");
        // A replayed action from another tab can only restore the latest game.
        if (action?.gameId !== last.id) return this.view(last.id, visitor, client);
        if (action.kind === "next" && last.status !== "playing" && progress.status === "active") {
          return this.deal(
            client,
            visitor,
            difficulty,
            round.id,
            remaining,
            progress.completed + 1,
          );
        }
        if (action.kind !== "restart" || progress.status === "active") {
          return this.view(last.id, visitor, client);
        }
        await client.query("UPDATE unlimited_round SET is_current=false WHERE id=$1", [round.id]);
      } else if (action) {
        throw new ApiError(404, "not_found");
      }
      const ids = this.catalog.candidates(difficulty, pack).map((movie) => movie.id);
      if (!ids.length) throw new ApiError(422, "no_candidates");
      const created = await client.query<{ id: string }>(
        "INSERT INTO unlimited_round(visitor_id,pack,difficulty,movie_ids) VALUES($1,$2,$3,$4) RETURNING id",
        [...key, ids],
      );
      return this.deal(client, visitor, difficulty, created.rows[0].id, ids, 1);
    });
  }
  private async deal(
    client: PoolClient,
    visitor: string,
    difficulty: Difficulty,
    roundId: string,
    available: string[],
    position: number,
  ) {
    const target = this.catalog.byId.get(available[randomInt(available.length)]);
    if (!target) throw new ApiError(409, "round_blocked");
    const game = await client.query<{ id: string }>(
      `INSERT INTO game_session(visitor_id,mode,target_id,difficulty,target_snapshot,round_id,round_position)
         VALUES($1,'unlimited',$2,$3,$4,$5,$6) RETURNING id`,
      [visitor, target.id, difficulty, JSON.stringify(target), roundId, position],
    );
    return this.view(game.rows[0].id, visitor, client);
  }
  async createChallenge(visitor: string, source: { movieId: string } | { gameId: string }) {
    if ("movieId" in source) {
      if (!this.catalog.byId.has(source.movieId)) throw new ApiError(422, "unknown_movie");
      const { rows } = await pool.query<{ id: string }>(
        "INSERT INTO challenge(target_id) VALUES($1) RETURNING id",
        [source.movieId],
      );
      return rows[0].id;
    }
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO challenge(target_id, target_snapshot, author_won, author_attempts)
       SELECT s.target_id, s.target_snapshot, s.status = 'won', count(g.ordinal)
       FROM game_session s JOIN guess g ON g.game_id = s.id
       WHERE s.id = $1 AND s.visitor_id = $2 AND s.mode = 'unlimited' AND s.status IN ('won', 'lost')
       GROUP BY s.id RETURNING id`,
      [source.gameId, visitor],
    );
    if (!rows.length) throw new ApiError(404, "not_found");
    return rows[0].id;
  }
  async challenge(id: string, visitor: string) {
    const ch = (
      await pool.query("SELECT target_id,target_snapshot FROM challenge WHERE id=$1", [id])
    ).rows[0];
    if (!ch) throw new ApiError(404, "not_found");
    await pool.query(
      "INSERT INTO game_session(visitor_id,mode,challenge_id,target_id,target_snapshot) VALUES($1,'challenge',$2,$3,$4) ON CONFLICT(visitor_id,challenge_id) DO NOTHING",
      [
        visitor,
        id,
        ch.target_id,
        JSON.stringify(ch.target_snapshot ?? this.catalog.byId.get(ch.target_id)),
      ],
    );
    const { rows } = await pool.query(
      "SELECT id FROM game_session WHERE visitor_id=$1 AND challenge_id=$2",
      [visitor, id],
    );
    return this.view(rows[0].id, visitor);
  }
  async resumeUnlimited(id: string, visitor: string) {
    return transaction(async (client) => {
      // Keep session status, guesses, hints and score consistent across concurrent reads and moves.
      await this.requireUnlimited(id, visitor, client);
      return this.view(id, visitor, client);
    });
  }
  async requireUnlimited(id: string, visitor: string, client?: PoolClient) {
    const result = await (client ?? pool).query(
      `SELECT id FROM game_session WHERE id=$1 AND visitor_id=$2 AND mode='unlimited' ${client ? "FOR SHARE" : ""}`,
      [id, visitor],
    );
    if (!result.rowCount) throw new ApiError(404, "not_found");
  }
  async view(
    id: string,
    visitor: string,
    client: PoolClient | typeof pool = pool,
  ): Promise<GameView> {
    const { rows } = await client.query(sessionByVisitor, [id, visitor]);
    const s = rows[0];
    if (!s) throw new ApiError(404, "not_found");
    const round = s.round_id ? await roundProgress(client, this.catalog, s.round_id) : undefined;
    let authorResult: GameView["authorResult"];
    if (s.mode === "challenge" && s.status !== "playing") {
      const result = await client.query(
        `SELECT author_won AS won, author_attempts AS attempts
         FROM challenge WHERE id=$1 AND author_won IS NOT NULL`,
        [s.challenge_id],
      );
      authorResult = result.rows[0];
    }
    const guesses: GuessView[] = (
      await client.query(
        // A missing round film may already be in the guess history. The FK retains its public fields.
        round
          ? `SELECT m.id, m.title, m.titles, m.original_title AS "originalTitle", m.release_year AS "releaseYear", g.comparison
             FROM guess g JOIN movie m ON m.id=g.movie_id WHERE g.game_id=$1 ORDER BY g.ordinal`
          : "SELECT movie_id,comparison FROM guess WHERE game_id=$1 ORDER BY ordinal",
        [id],
      )
    ).rows.map((g) => {
      const m = round ? g : this.catalog.byId.get(g.movie_id);
      if (!m) throw new Error("Catalog missing guess");
      return {
        movie: publicMovie(m),
        comparison: {
          ...g.comparison,
          countries: {
            ...g.comparison.countries,
            values: g.comparison.countries.values.map(normalizeCountry),
            matches: g.comparison.countries.matches.map(normalizeCountry),
          },
        },
      };
    });
    const savedTarget = s.target_snapshot
      ? movieSchema.parse(s.target_snapshot)
      : this.catalog.byId.get(s.target_id);
    if (!savedTarget) throw new ApiError(503, "catalog_unavailable");
    const target = { ...savedTarget, countries: savedTarget.countries.map(normalizeCountry) };
    const used: GameHint[] = (
      await client.query("SELECT content FROM game_hint WHERE game_id=$1 ORDER BY ordinal", [id])
    ).rows.map((r) => r.content);
    const misses = guesses.length - (s.status === "won" ? 1 : 0);
    const unlocked = hintAllowance(misses);
    const options = hintKinds.filter(
      (kind) =>
        !used.some((h) => h.kind === kind) &&
        createHint(kind, target, this.catalog.movies, guesses) !== null,
    );
    return {
      hints: {
        unlocked,
        remaining: s.status === "playing" ? Math.max(0, unlocked - used.length) : 0,
        nextUnlock: misses < 3 ? 3 : misses < 7 ? 7 : null,
        options,
        used,
      },
      id: s.id,
      mode: s.mode,
      date: s.date,
      maxAttempts: 8,
      status: s.status,
      guesses,
      difficulty: s.difficulty,
      ...(s.mode === "daily" && s.date ? { nextPuzzleAt: nextMidnight(s.date) } : {}),
      ...(s.status !== "playing" ? { answer: target } : {}),
      ...(round ? { round } : {}),
      ...(authorResult ? { authorResult } : {}),
    };
  }
  async hint(
    id: string,
    visitor: string,
    kind: HintKind,
    archiveDate?: string,
    dailyVisitor?: string,
  ): Promise<GameView> {
    return transaction(async (client) => {
      const s = await lockPlayableSession(
        client,
        this.catalog,
        id,
        visitor,
        archiveDate,
        dailyVisitor,
      );
      const view = await this.view(id, s.visitor_id, client);
      if (view.hints.used.some((h) => h.kind === kind)) throw new ApiError(409, "hint_used");
      if (view.hints.remaining === 0) throw new ApiError(409, "hints_locked");
      const target = s.target_snapshot
        ? movieSchema.parse(s.target_snapshot)
        : this.catalog.byId.get(s.target_id);
      if (!target) throw new ApiError(503, "catalog_unavailable");
      const content = createHint(kind, target, this.catalog.movies, view.guesses);
      if (!content) throw new ApiError(422, "hint_unavailable");
      await client.query(
        "INSERT INTO game_hint(game_id,ordinal,kind,content) VALUES($1,$2,$3,$4)",
        [id, view.hints.used.length + 1, kind, content],
      );
      return this.view(id, s.visitor_id, client);
    });
  }
  async guess(id: string, visitor: string, movieId: string, archiveDate?: string) {
    const movie = this.catalog.byId.get(movieId);
    if (!movie) throw new ApiError(422, "unknown_movie");
    return transaction(async (client) => {
      const s = await lockPlayableSession(client, this.catalog, id, visitor, archiveDate);
      const previous = (await client.query("SELECT movie_id FROM guess WHERE game_id=$1", [id]))
        .rows;
      if (previous.some((g) => g.movie_id === movieId)) throw new ApiError(409, "already_guessed");
      const target = s.target_snapshot
        ? movieSchema.parse(s.target_snapshot)
        : this.catalog.byId.get(s.target_id);
      if (!target) throw new ApiError(503, "catalog_unavailable");
      const ordinal = previous.length + 1;
      if (ordinal > 8) throw new ApiError(409, "game_finished");
      await client.query(
        "INSERT INTO guess(game_id,ordinal,movie_id,comparison) VALUES($1,$2,$3,$4)",
        [id, ordinal, movieId, compareMovies(movie.id === target.id ? target : movie, target)],
      );
      const status = movieId === s.target_id ? "won" : ordinal === 8 ? "lost" : "playing";
      await client.query("UPDATE game_session SET status=$1 WHERE id=$2", [status, id]);
      return this.view(id, visitor, client);
    });
  }
}
