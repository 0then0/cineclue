import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import netlifyApi from "../../../netlify/functions/api.ts";
import cleanup from "../../../netlify/functions/cleanup.ts";
import {
  compareMovies,
  compareSet,
  type GameView,
} from "../../../packages/game-engine/src/index.ts";
import { writeCatalog } from "../../../scripts/import_movies/seed-catalog.ts";
import { Catalog, loadCatalog } from "../src/catalog.ts";
import { selectDaily } from "../src/daily.ts";
import { pool } from "../src/db.ts";
import { Games, utcDate } from "../src/game.ts";
import { app } from "../src/http.ts";
import { idToken, initData, telegram, telegramJwk, testUserId } from "./telegram-fixtures.ts";

const enabled = process.env.RUN_DB_TESTS === "1";
describe.skipIf(!enabled)("API + disposable PostgreSQL", () => {
  let server: Server;
  let base: string;
  let catalog: Catalog;
  const cookie = () => `cineclue_visitor=${randomUUID()}`;
  function responseCookie(r: Response, name: string) {
    const value = r.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`));
    if (!value) throw new Error(`Missing ${name} cookie`);
    expect(value).toContain("HttpOnly; SameSite=Lax; Path=/");
    expect(value).toContain("; Secure");
    return value.split(";")[0];
  }
  async function request(
    path: string,
    visitor: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    const r = await fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        cookie: visitor,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { r, data: await r.json() };
  }
  beforeAll(async () => {
    if (!process.env.DATABASE_URL)
      throw new Error("Explicit DATABASE_URL for a disposable database is required");
    catalog = await loadCatalog();
    server = app(catalog, "test-secret-at-least-32-characters", {
      origin: "http://localhost:5173",
      rateLimit: 1000,
      telegram,
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const a = server.address();
    if (!a || typeof a === "string") throw new Error("No port");
    base = `http://127.0.0.1:${a.port}/api`;
  });
  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });
  it("plays and restores a challenge through the real Netlify entry point", async () => {
    vi.stubEnv("DAILY_SECRET", "netlify-integration-secret-at-least-32-characters");
    vi.stubEnv("PUBLIC_ORIGIN", "https://cineclue.example");
    const origin = "https://cineclue.example";
    const context = { ip: "192.0.2.90" };
    try {
      const created = await netlifyApi(
        new Request(`${origin}/api/challenges`, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ movieId: catalog.movies[0].id }),
        }),
        context,
      );
      expect(created.status).toBe(201);
      const { id } = await created.json();
      const started = await netlifyApi(new Request(`${origin}/api/challenges/${id}`), context);
      expect(started.status).toBe(200);
      const visitor = started.headers.get("set-cookie")?.split(";")[0];
      expect(visitor).toBeTruthy();
      if (!visitor) throw Error("Missing visitor cookie");
      expect(started.headers.get("set-cookie")).toContain("; Secure");
      const game = await started.json();
      expect(game).not.toHaveProperty("answer");
      const won = await netlifyApi(
        new Request(`${origin}/api/challenges/${id}/guess`, {
          method: "POST",
          headers: { origin, cookie: visitor, "content-type": "application/json" },
          body: JSON.stringify({ movieId: catalog.movies[0].id }),
        }),
        context,
      );
      expect(won.status).toBe(200);
      const result = await won.json();
      expect(result.status).toBe("won");
      expect(result.answer.id).toBe(catalog.movies[0].id);
      const restored = await netlifyApi(
        new Request(`${origin}/api/challenges/${id}`, {
          headers: { cookie: visitor },
        }),
        context,
      );
      expect(await restored.json()).toEqual(result);
      expect(
        (await pool.query("SELECT COUNT(*)::int AS count FROM guess WHERE game_id=$1", [game.id]))
          .rows[0].count,
      ).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("scheduled cleanup removes expired counters and retains live quotas and games", async () => {
    const prefix = randomUUID();
    await pool.query(
      "INSERT INTO rate_limit(key,expires_at) VALUES($1,now()-interval '1 minute'),($2,now()+interval '1 hour')",
      [`${prefix}:expired`, `${prefix}:live`],
    );
    const before = (await pool.query("SELECT COUNT(*) FROM game_session")).rows[0].count;
    await cleanup();
    const rows = (await pool.query("SELECT key FROM rate_limit WHERE key LIKE $1", [`${prefix}:%`]))
      .rows;
    expect(rows).toEqual([{ key: `${prefix}:live` }]);
    expect((await pool.query("SELECT COUNT(*) FROM game_session")).rows[0].count).toBe(before);
  });
  it("bulk import merges identities, preserves cast order, replaces relations and rolls back atomically", async () => {
    const client = await pool.connect();
    const prefix = `bulk:${randomUUID()}`;
    const person = { id: `${prefix}:person`, name: "First's name", names: { en: "First" } };
    const first = {
      ...catalog.movies[0],
      id: `${prefix}:one`,
      title: "A film's title",
      directors: [person],
      actors: [person, { ...person, id: `${prefix}:actor2` }],
      aliases: ["An alias", "An alias"],
    };
    const last = {
      ...first,
      id: `${prefix}:two`,
      directors: [{ ...person, name: "Last", names: { ru: "Последний" } }],
    };
    try {
      await client.query("BEGIN");
      await writeCatalog(client, [first, last], [], false, () => {});
      expect(
        (await client.query("SELECT title FROM movie WHERE id=$1", [first.id])).rows[0].title,
      ).toBe(first.title);
      // The last occurrence is in last.actors, matching the original row-by-row order.
      expect(
        (await client.query("SELECT name,names FROM person WHERE id=$1", [person.id])).rows[0],
      ).toEqual({ name: person.name, names: { en: "First", ru: "Последний" } });
      expect(
        (
          await client.query(
            "SELECT person_id FROM movie_person WHERE movie_id=$1 AND role='actor' ORDER BY position",
            [first.id],
          )
        ).rows.map((r) => r.person_id),
      ).toEqual(first.actors.map((a) => a.id));
      expect(
        (await client.query("SELECT name FROM alias WHERE movie_id=$1", [first.id])).rows,
      ).toEqual([{ name: "An alias" }]);
      await writeCatalog(
        client,
        [{ ...first, aliases: ["Replacement"], actors: [first.actors[1]] }],
        [],
        false,
        () => {},
      );
      expect(
        (await client.query("SELECT name FROM alias WHERE movie_id=$1", [first.id])).rows,
      ).toEqual([{ name: "Replacement" }]);
      expect(
        (
          await client.query(
            "SELECT person_id FROM movie_person WHERE movie_id=$1 AND role='actor'",
            [first.id],
          )
        ).rows,
      ).toEqual([{ person_id: first.actors[1].id }]);
      const invalid = { ...last, runtime: -1 };
      await expect(writeCatalog(client, [invalid], [], false, () => {})).rejects.toThrow();
      await client.query("ROLLBACK");
      expect((await client.query("SELECT id FROM movie WHERE id=$1", [first.id])).rowCount).toBe(0);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
  it("additive bulk import retains existing entity facts and first occurrence for new identities", async () => {
    const client = await pool.connect();
    const prefix = `preserve:${randomUUID()}`;
    const person = { id: `${prefix}:person`, name: "Original", names: { en: "Original" } };
    const first = { ...catalog.movies[0], id: `${prefix}:one`, directors: [person], actors: [] };
    try {
      await client.query("BEGIN");
      await writeCatalog(client, [first], [], true, () => {});
      await writeCatalog(
        client,
        [
          {
            ...first,
            id: `${prefix}:two`,
            directors: [{ ...person, name: "Changed", names: { ru: "Изменён" } }],
          },
        ],
        [],
        true,
        () => {},
      );
      expect(
        (await client.query("SELECT name,names FROM person WHERE id=$1", [person.id])).rows[0],
      ).toEqual({ name: "Original", names: { en: "Original" } });
      const fresh = { ...person, id: `${prefix}:fresh` };
      await writeCatalog(
        client,
        [
          {
            ...first,
            id: `${prefix}:three`,
            directors: [fresh],
            actors: [{ ...fresh, name: "Later" }],
          },
        ],
        [],
        true,
        () => {},
      );
      expect(
        (await client.query("SELECT name FROM person WHERE id=$1", [fresh.id])).rows[0].name,
      ).toBe("Original");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
  it("compares new guesses with legacy genres for a pre-taxonomy game", async () => {
    const target = catalog.byId.get("Q83495");
    const guess = catalog.byId.get("Q189600");
    if (!target?.genreProfile || !guess?.genreProfile)
      throw Error("Expected Matrix genre profiles");
    const visitor = randomUUID();
    const games = new Games(catalog, "test-secret-at-least-32-characters");
    const game = await games.unlimited(visitor, "normal", "popular");
    const legacy = {
      ...target,
      genres: target.genreProfile.legacy,
      genreProfile: undefined,
      subgenres: undefined,
    };
    await pool.query("UPDATE game_session SET target_id=$2,target_snapshot=$3 WHERE id=$1", [
      game.id,
      target.id,
      JSON.stringify(legacy),
    ]);
    const result = await games.guess(game.id, visitor, guess.id);
    expect(result.guesses[0].comparison.genres).toEqual(
      compareSet(guess.genreProfile.legacy, target.genreProfile.legacy),
    );
    expect(result).not.toHaveProperty("answer");
  });
  it("loads normalized subgenres separately and retains legacy genre profiles", () => {
    const films = catalog.movies.filter((m) => m.genreProfile);
    expect(films).toHaveLength(10000);
    expect(films.some((m) => m.subgenres?.length)).toBe(true);
    expect(films.every((m) => m.genres.every((g) => !g.id.startsWith("subgenre:")))).toBe(true);
    expect(films.every((m) => m.genreProfile?.legacy.length)).toBe(true);
  });
  it("matches country aliases against an existing target snapshot without rewriting earlier guesses", async () => {
    const target = catalog.byId.get("tmdb:49106");
    const previous = catalog.byId.get("Q125772");
    const next = catalog.byId.get("Q118976");
    if (!target || !previous || !next) throw Error("Missing Soviet country fixtures");
    const visitor = randomUUID();
    const games = new Games(catalog, "country-regression");
    const challenge = (
      await pool.query("INSERT INTO challenge(target_id) VALUES($1) RETURNING id", [target.id])
    ).rows[0];
    const game = await games.challenge(challenge.id, visitor);
    const before = (
      await pool.query("SELECT target_snapshot FROM game_session WHERE id=$1", [game.id])
    ).rows[0].target_snapshot;
    expect(before.countries[0].id).toBe("iso:SU");
    const legacy = compareMovies(previous, target);
    legacy.countries = { values: previous.countries, matches: [], status: "miss" };
    await pool.query("INSERT INTO guess(game_id,ordinal,movie_id,comparison) VALUES($1,1,$2,$3)", [
      game.id,
      previous.id,
      JSON.stringify(legacy),
    ]);
    const result = await games.guess(game.id, visitor, next.id);
    expect(result.guesses[1].comparison.countries).toMatchObject({
      status: "exact",
      matches: [{ id: "Q15180" }],
      values: [{ id: "Q15180" }],
    });
    expect(result.guesses[0].comparison).toEqual(legacy);
    const after = (
      await pool.query("SELECT target_snapshot FROM game_session WHERE id=$1", [game.id])
    ).rows[0].target_snapshot;
    expect(after).toEqual(before);
    expect(
      (await pool.query("SELECT comparison FROM guess WHERE game_id=$1 AND ordinal=1", [game.id]))
        .rows[0].comparison,
    ).toEqual(legacy);
    const reloaded = await games.view(game.id, visitor);
    expect(reloaded.guesses).toEqual(result.guesses);
  });
  it("matches Netherlands country aliases for a real co-production through the API", async () => {
    const target = catalog.movies.find(
      (m) => m.countries.length === 1 && m.countries[0].id === "iso:NL",
    );
    const guessed = catalog.movies.find((m) => m.countries.some((c) => c.id === "Q55"));
    if (!target || !guessed) throw Error("Missing Netherlands country fixtures");
    const visitor = randomUUID();
    const games = new Games(catalog, "country-regression");
    const challenge = (
      await pool.query("INSERT INTO challenge(target_id) VALUES($1) RETURNING id", [target.id])
    ).rows[0];
    const game = await games.challenge(challenge.id, visitor);
    const result = await games.guess(game.id, visitor, guessed.id);
    expect(result.guesses[0].comparison.countries.status).toBe("partial");
    expect(result.guesses[0].comparison.countries.matches.map((c) => c.id)).toEqual(["Q55"]);
    expect(result).not.toHaveProperty("answer");
  });
  it("rejects unknown media IDs and restricts external image hosts", async () => {
    const { r, data } = await request("/media/unknown-movie", cookie());
    expect(r.status).toBe(404);
    expect(data.error).toBe("not_found");
    const policy = r.headers.get("content-security-policy");
    expect(policy).toContain(
      "img-src 'self' data: https://image.tmdb.org https://upload.wikimedia.org https://thumb.wikimedia.org;",
    );
    expect(policy).not.toContain("img-src *");
    expect(policy).toContain("connect-src 'self'");
  });
  it("lists playable collections with accurate difficulty counts and starts an animated game", async () => {
    const { data } = await request("/packs", cookie());
    expect(data.packs.length).toBeGreaterThan(20);
    expect(data.packs[0].id).toBe("popular");
    for (const p of data.packs) {
      for (const difficulty of ["easy", "normal", "hard"] as const) {
        expect(p.counts[difficulty]).toBe(catalog.candidates(difficulty, p.id).length);
        expect(p.counts[difficulty]).toBeGreaterThan(0);
      }
    }
    const animation = data.packs.find((p: { id: string }) => p.id === "animation");
    expect(animation.counts.normal).toBeGreaterThan(50);
    const player = cookie();
    const result = await request("/unlimited", player, { pack: "animation", difficulty: "normal" });
    expect(result.r.status).toBe(201);
    const stored = await pool.query("SELECT target_id FROM game_session WHERE id=$1", [
      result.data.id,
    ]);
    expect(
      catalog.candidates("normal", "animation").some((m) => m.id === stored.rows[0].target_id),
    ).toBe(true);
  });
  it("persists one popular Daily under concurrent requests and excludes recent films and directors", async () => {
    const date = utcDate();
    const secret = "test-secret-at-least-32-characters";
    const previous = selectDaily(catalog.dailyCandidates(), [], date, secret);
    if (!previous) throw new Error("No Daily pool");
    const yesterday = utcDate(new Date(Date.parse(`${date}T00:00:00Z`) - 86400000));
    await pool.query(
      "INSERT INTO daily_puzzle(puzzle_date,target_id,target_snapshot) VALUES($1,$2,$3)",
      [yesterday, previous.id, JSON.stringify(previous)],
    );
    const games = new Games(catalog, secret);
    const sessions = await Promise.all(Array.from({ length: 6 }, () => games.daily(randomUUID())));
    const stored = (
      await pool.query("SELECT target_id,target_snapshot FROM daily_puzzle WHERE puzzle_date=$1", [
        date,
      ])
    ).rows[0];
    expect(stored.target_id).not.toBe(previous.id);
    expect(catalog.dailyCandidates().some((m) => m.id === stored.target_id)).toBe(true);
    const previousDirectors = new Set(previous.directors.map((d) => d.id));
    expect(
      stored.target_snapshot.directors.some((d: { id: string }) => previousDirectors.has(d.id)),
    ).toBe(false);
    const targets = (
      await pool.query("SELECT DISTINCT target_id FROM game_session WHERE id=ANY($1::uuid[])", [
        sessions.map((s) => s.id),
      ])
    ).rows;
    expect(targets).toEqual([{ target_id: stored.target_id }]);
    // An already assigned day survives a changed or temporarily empty Daily pool.
    const noPool = new Games(new Catalog(catalog.movies, catalog.packs), "changed-secret");
    const resumed = await noPool.daily(randomUUID());
    const assigned = (
      await pool.query("SELECT target_id,target_snapshot FROM game_session WHERE id=$1", [
        resumed.id,
      ])
    ).rows[0];
    expect(assigned).toEqual(stored);
  });
  it.each(["body", "header"] as const)(
    "resumes Daily with session identity in %s and isolates visitors",
    async (transport) => {
      const fresh = await fetch(`${base}/daily`);
      expect(fresh.headers.get("set-cookie")).toMatch(/HttpOnly; SameSite=Lax/);
      const c1 = cookie(),
        c2 = cookie();
      const first = await request("/daily", c1);
      const second = await request("/daily", c2);
      expect(first.data).not.toHaveProperty("answer");
      expect(JSON.stringify(first.data)).not.toContain("target");
      expect(first.data.id).not.toBe(second.data.id);
      const rows = (
        await pool.query("SELECT DISTINCT target_id FROM game_session WHERE id=ANY($1::uuid[])", [
          [first.data.id, second.data.id],
        ])
      ).rows;
      expect(rows).toHaveLength(1);
      const wrong = catalog.movies.find((m) => m.id !== rows[0].target_id);
      if (!wrong) throw new Error("No wrong guess");
      const guess = await request(
        "/daily/guess",
        c1,
        { movieId: wrong.id, ...(transport === "body" ? { gameId: first.data.id } : {}) },
        transport === "header" ? { "If-Match": `"${first.data.id}"` } : {},
      );
      expect(guess.r.status).toBe(200);
      expect(guess.data).not.toHaveProperty("answer");
      expect(guess.data.guesses).toHaveLength(1);
      const resumed = await request("/daily", c1);
      expect(resumed.data.guesses).toHaveLength(1);
      expect(resumed.data.date).toBe(utcDate());
      const stale = await request(
        "/daily/guess",
        c1,
        { movieId: wrong.id },
        { "If-Match": `"${randomUUID()}"` },
      );
      expect(stale.r.status).toBe(409);
      for (const gameId of [randomUUID(), second.data.id]) {
        const staleBody = await request(
          "/daily/guess",
          c1,
          { movieId: wrong.id, gameId },
          { "If-Match": `"${first.data.id}"` },
        );
        expect(staleBody.r.status).toBe(409);
        expect(staleBody.data.error).toBe("daily_expired");
      }
      const missing = await request("/daily/guess", c1, { movieId: wrong.id });
      expect(missing.r.status).toBe(409);
      const malformed = await request("/daily/guess", c1, { movieId: wrong.id, gameId: "invalid" });
      expect(malformed.r.status).toBe(400);
      expect((await request("/daily", c1)).data.guesses).toHaveLength(1);
    },
  );
  it("keeps each archived date and visitor independent through UTC midnight", async () => {
    const older = "2000-06-17";
    const yesterday = "2000-06-20";
    const today = "2000-06-21";
    const tomorrow = "2000-06-22";
    const [target, dailyTarget, ...misses] = catalog.movies.slice(0, 5);
    const snapshot = { ...target, runtime: target.runtime + 1 };
    const visitor = cookie();
    const otherVisitor = cookie();
    const archived = `/archive/${yesterday}`;
    const open = () => request(archived, visitor, {});
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await pool.query(
        "INSERT INTO daily_puzzle(puzzle_date,target_id,target_snapshot) VALUES($1,$2,NULL),($3,$4,$5),($6,$2,NULL),($7,$2,NULL)",
        [older, dailyTarget.id, yesterday, target.id, JSON.stringify(snapshot), today, tomorrow],
      );
      vi.setSystemTime(new Date(`${yesterday}T23:59:59.999Z`));
      const originalDaily = (await request("/daily", visitor)).data;
      const originalWin = await request("/daily/guess", visitor, {
        gameId: originalDaily.id,
        movieId: target.id,
      });
      expect(originalWin.data.status).toBe("won");

      vi.setSystemTime(new Date(`${today}T23:59:59.999Z`));
      const daily = (await request("/daily", visitor)).data;
      const dailyProgress = await request("/daily/guess", visitor, {
        gameId: daily.id,
        movieId: misses[0].id,
      });
      expect(dailyProgress.data.guesses).toHaveLength(1);
      const listing = await request("/archive", visitor);
      expect(listing.r.headers.get("cache-control")).toBe("no-store");
      const unplayed = { status: "unplayed", attempts: 0 };
      expect(listing.data).toEqual({
        dates: [yesterday, older],
        nextBefore: null,
        progress: { [yesterday]: unplayed, [older]: unplayed },
        nextUnplayed: yesterday,
      });
      const games = new Games(catalog, "test-secret-at-least-32-characters");
      const records = () => games.dailyRecords(visitor.split("=")[1]);
      const before = await records();
      expect(before).toEqual([{ date: yesterday, won: true, attempts: 1 }]);
      for (const unavailable of [today, tomorrow, "2000-06-19"]) {
        const result = await request(`/archive/${unavailable}`, visitor, {});
        expect(result.r.status).toBe(404);
        expect(result.data).toEqual({ error: "archive_unavailable" });
      }
      for (const invalid of ["2000-02-30", "0000-01-01", "2000-6-20"]) {
        expect((await request(`/archive/${invalid}`, visitor, {})).r.status).toBe(400);
      }

      const opened = await Promise.all(Array.from({ length: 6 }, open));
      const game = opened[0].data;
      for (const result of opened) {
        expect(result.r.status).toBe(200);
        expect(result.data).toEqual(game);
      }
      expect(game).toMatchObject({
        mode: "archive",
        date: yesterday,
        status: "playing",
        guesses: [],
      });
      expect(game.id).not.toBe(originalDaily.id);
      expect(game).not.toHaveProperty("answer");
      expect(game).not.toHaveProperty("nextPuzzleAt");
      expect(JSON.stringify(game)).not.toContain(target.id);
      const anotherDate = (await request(`/archive/${older}`, visitor, {})).data;
      const anotherGame = (await request(archived, otherVisitor, {})).data;
      expect(new Set([game.id, anotherDate.id, anotherGame.id]).size).toBe(3);

      for (const gameId of [originalDaily.id, daily.id, anotherDate.id, anotherGame.id]) {
        const move = await request(`${archived}/guess`, visitor, { gameId, movieId: target.id });
        const hint = await request(`${archived}/hints`, visitor, { gameId, kind: "decade" });
        expect(move.r.status).toBe(404);
        expect(hint.r.status).toBe(404);
      }
      expect((await request(`/games/${game.id}/hints`, visitor, { kind: "decade" })).r.status).toBe(
        404,
      );
      expect(
        (await request("/daily/guess", visitor, { gameId: game.id, movieId: target.id })).data,
      ).toEqual({ error: "daily_expired" });
      expect((await request("/daily", visitor)).data).toEqual(dailyProgress.data);

      for (const miss of misses) {
        const move = await request(`${archived}/guess`, visitor, {
          gameId: game.id,
          movieId: miss.id,
        });
        expect(move.r.status).toBe(200);
        expect(move.data).not.toHaveProperty("answer");
      }
      expect((await open()).data.guesses).toHaveLength(3);
      expect((await request("/archive", visitor)).data).toEqual({
        ...listing.data,
        progress: { [yesterday]: { status: "started", attempts: 3 }, [older]: unplayed },
        nextUnplayed: older,
      });
      expect((await request("/archive", otherVisitor)).data).toEqual(listing.data);

      vi.setSystemTime(new Date(`${tomorrow}T00:00:00.000Z`));
      const hint = await request(`${archived}/hints`, visitor, { gameId: game.id, kind: "decade" });
      expect(hint.r.status).toBe(200);
      expect(hint.data.hints.used).toHaveLength(1);
      expect(hint.data).not.toHaveProperty("answer");
      expect((await open()).data).toEqual(hint.data);
      const win = await request(`${archived}/guess`, visitor, {
        gameId: game.id,
        movieId: target.id,
      });
      expect(win.r.status).toBe(200);
      expect(win.data).toMatchObject({
        status: "won",
        answer: { id: target.id, runtime: snapshot.runtime },
      });
      expect((await open()).data).toEqual(win.data);
      expect(await records()).toEqual(before);
      expect((await request("/archive", visitor)).data).toEqual({
        dates: [today, yesterday, older],
        nextBefore: null,
        progress: {
          [today]: unplayed,
          [yesterday]: { status: "won", attempts: 4 },
          [older]: unplayed,
        },
        nextUnplayed: today,
      });
      expect((await request(archived, otherVisitor, {})).data).toEqual(anotherGame);
      expect((await request(`/archive/${older}`, visitor, {})).data).toEqual(anotherDate);
      const stale = await request("/daily/guess", visitor, {
        gameId: daily.id,
        movieId: target.id,
      });
      expect(stale.r.status).toBe(409);
      expect(stale.data.error).toBe("daily_expired");
      expect((await request(`/games/${daily.id}/hints`, visitor, { kind: "decade" })).data).toEqual(
        {
          error: "daily_expired",
        },
      );
      expect((await request("/daily", visitor)).data).toMatchObject({
        date: tomorrow,
        guesses: [],
      });
      expect((await request(`/archive/${today}`, visitor, {})).data).toMatchObject({
        date: today,
        guesses: [],
      });
      const { rows } = await pool.query(
        "SELECT count(*)::int AS count FROM game_session WHERE mode='archive' AND visitor_id=$1",
        [visitor.split("=")[1]],
      );
      expect(rows[0].count).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
  it("returns only saved archive dates in bounded pages with an exclusive cursor", async () => {
    const date = "1999-03-01";
    const visitor = cookie();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(`${date}T00:00:00Z`));
      expect((await request("/archive", visitor)).data).toEqual({
        dates: [],
        nextBefore: null,
        progress: {},
        nextUnplayed: null,
      });
      await pool.query(
        "INSERT INTO daily_puzzle(puzzle_date,target_id) SELECT $1::date - days, $2 FROM generate_series(1,32) AS days",
        [date, catalog.movies[0].id],
      );
      const first = (await request("/archive?before=2099-01-01", visitor)).data;
      expect(first.dates).toHaveLength(30);
      expect(first.dates[0]).toBe("1999-02-28");
      expect(first.nextBefore).toBe("1999-01-30");
      expect(first.dates).toEqual([...first.dates].sort().reverse());
      expect((await request(`/archive?before=${first.nextBefore}`, visitor)).data).toEqual({
        dates: ["1999-01-29", "1999-01-28"],
        progress: {
          "1999-01-29": { status: "unplayed", attempts: 0 },
          "1999-01-28": { status: "unplayed", attempts: 0 },
        },
        nextUnplayed: "1999-02-28",
        nextBefore: null,
      });
      expect((await request("/archive?before=1999-02-29", visitor)).r.status).toBe(400);
      expect(
        (
          await pool.query("SELECT id FROM game_session WHERE visitor_id=$1", [
            visitor.split("=")[1],
          ])
        ).rows,
      ).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
  it("finds the newest unplayed archive puzzle across gaps and pages until all are started", async () => {
    const visitor = cookie();
    const [target, ...misses] = catalog.movies.slice(0, 9);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("1998-06-01T00:00:00Z"));
      const { rows } = await pool.query<{ date: string }>(
        `INSERT INTO daily_puzzle(puzzle_date,target_id)
         SELECT DATE '1998-06-01' - days, $1 FROM generate_series(1,69,2) AS days
         RETURNING to_char(puzzle_date, 'YYYY-MM-DD') AS date`,
        [target.id],
      );
      const dates = rows
        .map((row) => row.date)
        .sort()
        .reverse();
      const play = async (date: string, guesses: typeof misses) => {
        const path = `/archive/${date}`;
        const { data } = await request(path, visitor, {});
        for (const movie of guesses) {
          const result = await request(`${path}/guess`, visitor, {
            gameId: data.id,
            movieId: movie.id,
          });
          expect(result.r.status).toBe(200);
        }
      };
      await play(dates[0], misses);
      for (const date of dates.slice(1, 30)) await play(date, [target]);
      await play(dates[30], []);
      const first = (await request("/archive", visitor)).data;
      expect(first.dates).toEqual(dates.slice(0, 30));
      expect(first.nextBefore).toBe(dates[29]);
      expect(first.progress[dates[0]]).toEqual({ status: "lost", attempts: 8 });
      expect(first.progress[dates[1]]).toEqual({ status: "won", attempts: 1 });
      expect(first.progress).not.toHaveProperty(dates[30]);
      expect(first.nextUnplayed).toBe(dates[30]);
      expect((await request("/archive", cookie())).data.nextUnplayed).toBe(dates[0]);
      await play(dates[30], [misses[0]]);
      const second = (await request(`/archive?before=${first.nextBefore}`, visitor)).data;
      expect(second.dates).toEqual(dates.slice(30));
      expect(second.progress[dates[30]]).toEqual({ status: "started", attempts: 1 });
      expect(second.nextUnplayed).toBe(dates[31]);
      for (const date of dates.slice(31)) await play(date, [misses[0]]);
      expect((await request("/archive", visitor)).data.nextUnplayed).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
  it("creates opaque challenges, reveals only on victory and isolates different visitors", async () => {
    const target = catalog.movies[0];
    const creator = cookie(),
      player = cookie();
    const created = await request("/challenges", creator, { movieId: target.id });
    expect(created.r.status).toBe(201);
    expect(created.data.path).not.toContain(target.id);
    const start = await request(`/challenges/${created.data.id}`, player);
    expect(start.data.status).toBe("playing");
    expect(start.data).not.toHaveProperty("answer");
    const won = await request(`/challenges/${created.data.id}/guess`, player, {
      movieId: target.id,
    });
    expect(won.data.status).toBe("won");
    expect(won.data.answer.id).toBe(target.id);
    expect(won.data).not.toHaveProperty("authorResult");
    expect((await request("/challenges", player, { gameId: won.data.id })).r.status).toBe(404);
    const later = await request(`/challenges/${created.data.id}/guess`, player, {
      movieId: target.id,
    });
    expect(later.r.status).toBe(409);
    const other = await request(`/challenges/${created.data.id}`, cookie());
    expect(other.data.status).toBe("playing");
    expect(other.data.guesses).toEqual([]);
  });
  it("requires a finished Unlimited game owned by the visitor and rejects forged results", async () => {
    const owner = cookie();
    const { id: gameId } = (await request("/unlimited", owner, {})).data;
    expect((await request("/challenges", owner, { gameId })).r.status).toBe(404);
    const { rows } = await pool.query("SELECT target_id FROM game_session WHERE id=$1", [gameId]);
    const movieId = rows[0].target_id;
    expect((await request(`/unlimited/${gameId}/guess`, owner, { movieId })).data.status).toBe(
      "won",
    );
    expect((await request("/challenges", cookie(), { gameId })).r.status).toBe(404);
    expect((await request("/challenges", owner, { gameId, movieId })).r.status).toBe(400);
    expect((await request("/challenges", owner, { gameId, won: true, attempts: 1 })).r.status).toBe(
      400,
    );
  });
  it.each([
    { won: true, attempts: 3, friendAttempts: 5 },
    { won: false, attempts: 8, friendAttempts: 8 },
  ])(
    "reveals the saved Unlimited result (won: $won) only to a finished challenger",
    async ({ won, attempts, friendAttempts }) => {
      const owner = cookie();
      const friend = cookie();
      const { id: gameId } = (await request("/unlimited", owner, {})).data;
      const { rows } = await pool.query("SELECT target_id FROM game_session WHERE id=$1", [gameId]);
      const target = rows[0].target_id;
      const wrong = catalog.movies.filter((m) => m.id !== target).slice(0, 8);
      for (let i = 1; i <= attempts; i++) {
        const movieId = won && i === attempts ? target : wrong[i - 1].id;
        expect((await request(`/unlimited/${gameId}/guess`, owner, { movieId })).r.status).toBe(
          200,
        );
      }
      const created = await request("/challenges", owner, { gameId });
      expect(created.r.status).toBe(201);
      const { id } = created.data;
      expect(created.data).toEqual({ id, path: `/challenge/${id}` });
      const path = `/challenges/${id}`;
      const start = (await request(path, friend)).data;
      expect(start).not.toHaveProperty("authorResult");
      expect(start.guesses).toEqual([]);
      for (const movie of wrong.slice(0, friendAttempts - 1)) {
        const guess = (await request(`${path}/guess`, friend, { movieId: movie.id })).data;
        expect(guess.status).toBe("playing");
        expect(guess).not.toHaveProperty("authorResult");
      }
      const hint = await request(`/games/${start.id}/hints`, friend, { kind: "genres" });
      expect(hint.r.status).toBe(200);
      expect(hint.data).not.toHaveProperty("authorResult");
      expect((await request(path, friend)).data).not.toHaveProperty("authorResult");
      const final = (
        await request(`${path}/guess`, friend, { movieId: won ? target : wrong[7].id })
      ).data;
      expect(final).toMatchObject({
        status: won ? "won" : "lost",
        answer: { id: target },
        authorResult: { won, attempts },
      });
      expect(final.guesses).toHaveLength(friendAttempts);
      expect((await request(path, friend)).data).toEqual(final);
      expect((await request(path, cookie())).data).not.toHaveProperty("authorResult");
    },
  );
  it("serializes concurrent moves and reveals after exactly eight misses", async () => {
    const target = catalog.movies[0],
      visitor = cookie();
    const created = await request("/challenges", cookie(), { movieId: target.id });
    const path = `/challenges/${created.data.id}/guess`;
    const wrong = catalog.movies.filter((m) => m.id !== target.id).slice(0, 9);
    const duplicate = await Promise.all([
      request(path, visitor, { movieId: wrong[0].id }),
      request(path, visitor, { movieId: wrong[0].id }),
    ]);
    expect(duplicate.map((r) => r.r.status).sort()).toEqual([200, 409]);
    const rest = await Promise.all(
      wrong.slice(1, 8).map((m) => request(path, visitor, { movieId: m.id })),
    );
    expect(rest.every((r) => r.r.status === 200)).toBe(true);
    const finished = await request(`/challenges/${created.data.id}`, visitor);
    expect(finished.data.status).toBe("lost");
    expect(finished.data.guesses).toHaveLength(8);
    expect(finished.data.answer.id).toBe(target.id);
    const ninth = await request(path, visitor, { movieId: wrong[8].id });
    expect(ninth.r.status).toBe(409);
  });
  it("uses ownership for unlimited, excludes recent targets and accepts difficulty and packs", async () => {
    const visitor = cookie();
    const first = await request("/unlimited", visitor, { difficulty: "easy", pack: "popular" });
    expect(first.r.status).toBe(201);
    expect(first.data).not.toHaveProperty("answer");
    const second = await request("/unlimited", visitor, { difficulty: "hard", pack: "popular" });
    const targets = await pool.query(
      "SELECT target_id FROM game_session WHERE id=ANY($1::uuid[])",
      [[first.data.id, second.data.id]],
    );
    expect(new Set(targets.rows.map((r) => r.target_id)).size).toBe(2);
    expect((await request(`/unlimited/${first.data.id}`, cookie())).r.status).toBe(404);
    expect((await request(`/unlimited/${first.data.id}`, visitor)).r.status).toBe(200);
    expect((await request("/unlimited", visitor, { pack: "unknown" })).r.status).toBe(422);
  });
  const roundPath = "/unlimited/round";
  const scorsese = { pack: "scorsese", difficulty: "easy" };
  async function storedTarget(id: string): Promise<string> {
    return (await pool.query("SELECT target_id FROM game_session WHERE id=$1", [id])).rows[0]
      .target_id;
  }
  it("plays the entire Unlimited Scorsese round once, including losses, and waits for restart", async () => {
    const visitor = cookie();
    const ids = catalog.candidates("easy", scorsese.pack).map((movie) => movie.id);
    expect(ids.length).toBeGreaterThan(1);
    const misses = catalog.movies.filter((m) => !ids.includes(m.id)).slice(0, 8);
    const answers: string[] = [];
    let wins = 0;
    let game = (await request(roundPath, visitor, scorsese)).data;
    for (let i = 0; i < ids.length; ++i) {
      expect(game.status).toBe("playing");
      expect(game.round).toEqual({
        pack: scorsese.pack,
        completed: i,
        total: ids.length,
        wins,
        status: "active",
      });
      const endpoint = `/unlimited/${game.id}/guess`;
      if (i % 2 === 0) {
        const movieId = await storedTarget(game.id);
        game = (await request(endpoint, visitor, { movieId })).data;
        expect(game.status).toBe("won");
        wins++;
      } else {
        for (const { id: movieId } of misses) {
          expect(game.round.completed).toBe(i);
          game = (await request(endpoint, visitor, { movieId })).data;
        }
        expect(game.status).toBe("lost");
      }
      answers.push(game.answer.id);
      expect(game.round).toMatchObject({ completed: i + 1, wins });
      const next = await request(roundPath, visitor, {
        ...scorsese,
        action: { kind: "next", gameId: game.id },
      });
      if (i + 1 === ids.length) expect(next.data).toEqual(game);
      game = next.data;
    }
    expect(answers.sort()).toEqual(ids.sort());
    expect(new Set(answers).size).toBe(ids.length);
    expect(game.round).toEqual({
      pack: scorsese.pack,
      completed: ids.length,
      total: ids.length,
      wins,
      status: "complete",
    });
    expect((await request(roundPath, visitor, scorsese)).data).toEqual(game);
    const count = await pool.query(
      "SELECT count(*)::int AS n FROM game_session WHERE visitor_id=$1",
      [visitor.split("=")[1]],
    );
    expect(count.rows[0].n).toBe(ids.length);
    expect((await request("/challenges", visitor, { gameId: game.id })).r.status).toBe(201);
    const restart = () =>
      request(roundPath, visitor, { ...scorsese, action: { kind: "restart", gameId: game.id } });
    const [a, b] = await Promise.all([restart(), restart()]);
    expect(a.data.id).not.toBe(game.id);
    expect(a.data.round).toMatchObject({ completed: 0, wins: 0, status: "active" });
    expect(b.data).toEqual(a.data);
  });
  it("serializes Unlimited round opens, guesses and advances and isolates visitors, packs and levels", async () => {
    const owner = cookie();
    const other = cookie();
    const open = () => request(roundPath, owner, scorsese);
    const [a, b] = await Promise.all([open(), open()]);
    expect(a.r.status).toBe(200);
    expect(a.data).toEqual(b.data);
    const id = a.data.id;
    const target = await storedTarget(id);
    const endpoint = `/unlimited/${id}`;
    expect((await request(endpoint, other)).r.status).toBe(404);
    expect((await request(`${endpoint}/guess`, other, { movieId: target })).r.status).toBe(404);
    expect((await request(roundPath, owner, { ...scorsese, pack: "popular" })).r.status).toBe(400);
    const invalid = await request(roundPath, owner, { ...scorsese, pack: "bad\0pack" });
    expect(invalid.r.status).toBe(400);
    expect(invalid.data.error).toBe("invalid_input");
    expect((await request(roundPath, owner, { ...scorsese, wins: 12 })).r.status).toBe(400);
    const candidates = catalog.candidates("easy", scorsese.pack).map((m) => m.id);
    const noSpoilers = (game: GameView) => {
      expect(game.status).toBe("playing");
      expect(game).not.toHaveProperty("answer");
      expect(game.round).toEqual({
        pack: scorsese.pack,
        total: candidates.length,
        completed: 0,
        wins: 0,
        status: "active",
      });
      const json = JSON.stringify(game);
      for (const movieId of candidates) expect(json).not.toContain(JSON.stringify(movieId));
    };
    noSpoilers(a.data);
    for (const { id: movieId } of catalog.movies
      .filter((m) => !candidates.includes(m.id))
      .slice(0, 3)) {
      noSpoilers((await request(`${endpoint}/guess`, owner, { movieId })).data);
    }
    const hinted = (await request(`/games/${id}/hints`, owner, { kind: "decade" })).data;
    noSpoilers(hinted);
    expect(hinted.hints.used).toHaveLength(1);
    expect((await request(endpoint, owner)).data).toEqual(hinted);
    expect((await open()).data).toEqual(hinted);
    expect(
      (await request(roundPath, owner, { ...scorsese, action: { kind: "restart", gameId: id } }))
        .data,
    ).toEqual(hinted);
    const finish = () => request(`${endpoint}/guess`, owner, { movieId: target });
    const results = await Promise.all([finish(), finish()]);
    expect(results.map((x) => x.r.status).sort()).toEqual([200, 409]);
    expect((await finish()).data.error).toBe("game_finished");
    const next = () =>
      request(roundPath, owner, { ...scorsese, action: { kind: "next", gameId: id } });
    const [first, second] = await Promise.all([next(), next()]);
    expect(first.data).toEqual(second.data);
    expect(first.data.id).not.toBe(id);
    expect(first.data.round).toMatchObject({ completed: 1, wins: 1 });
    for (const response of [
      await request(roundPath, other, scorsese),
      await request(roundPath, owner, { ...scorsese, difficulty: "hard" }),
      await request(roundPath, owner, { ...scorsese, pack: "nolan" }),
    ]) {
      expect(response.data.id).not.toBe(first.data.id);
      expect(response.data.round).toMatchObject({ completed: 0, wins: 0 });
    }
    expect((await open()).data).toEqual(first.data);
  });
  it("freezes Unlimited round membership, blocks a missing film and explicitly restarts with a single film", async () => {
    const owner = cookie();
    const [a, b, c] = catalog.candidates("easy", scorsese.pack);
    const rules = { movieIds: [a.id, b.id] };
    const pack = randomUUID();
    catalog.packs.push({ id: pack, name: {}, description: {}, rules });
    const options = { pack, difficulty: "easy" };
    try {
      const first = (await request(roundPath, owner, options)).data;
      const movieId = await storedTarget(first.id);
      const missing = movieId === a.id ? b : a;
      const guessPath = `/unlimited/${first.id}/guess`;
      const wrong = await request(guessPath, owner, { movieId: missing.id });
      rules.movieIds = [c.id];
      catalog.byId.delete(missing.id);
      const paused = (await request(roundPath, owner, options)).data;
      expect(paused.round.status).toBe("blocked");
      expect(paused.guesses).toEqual(wrong.data.guesses);
      expect(paused).not.toHaveProperty("answer");
      expect((await request(guessPath, owner, { movieId })).data.error).toBe("round_blocked");
      expect(
        (await request(`/games/${first.id}/hints`, owner, { kind: "decade" })).data.error,
      ).toBe("round_blocked");
      catalog.byId.set(missing.id, missing);
      const result = await request(guessPath, owner, { movieId });
      expect(result.data.round).toMatchObject({ completed: 1, total: 2, status: "active" });
      catalog.byId.delete(missing.id);
      const blocked = await request(roundPath, owner, {
        ...options,
        action: { kind: "next", gameId: first.id },
      });
      expect(blocked.data.round).toEqual({
        pack,
        completed: 1,
        total: 2,
        wins: 1,
        status: "blocked",
      });
      expect(blocked.data.guesses).toEqual(result.data.guesses);
      const restarted = (
        await request(roundPath, owner, {
          ...options,
          action: { kind: "restart", gameId: first.id },
        })
      ).data;
      expect(restarted.round).toEqual({ pack, completed: 0, total: 1, wins: 0, status: "active" });
      const done = await request(`/unlimited/${restarted.id}/guess`, owner, { movieId: c.id });
      expect(done.data.round).toEqual({
        pack,
        completed: 1,
        total: 1,
        wins: 1,
        status: "complete",
      });
      expect((await request(roundPath, owner, options)).data).toEqual(done.data);
    } finally {
      catalog.packs.pop();
      catalog.byId.set(a.id, a);
      catalog.byId.set(b.id, b);
    }
  });
  it("rejects invalid input, forged attributes, cross-origin mutations and unknown routes", async () => {
    const c = cookie();
    expect((await request("/challenges", c, { movieId: "x", targetId: "forged" })).r.status).toBe(
      400,
    );
    expect((await request("/challenges", c, { movieId: "not-in-catalog" })).r.status).toBe(422);
    expect((await request("/challenges/not-a-uuid", c)).r.status).toBe(400);
    expect((await request("/unlimited", c, {}, { Origin: "https://evil.example" })).r.status).toBe(
      403,
    );
    expect((await request("/missing", c)).r.status).toBe(404);
  });
  it("searches localized titles without returning hidden attributes", async () => {
    const m = catalog.movies.find((m) => m.titles.ru && m.titles.ru.length > 4);
    if (!m) throw new Error("Missing Russian fixture");
    const result = await request(`/movies/search?q=${encodeURIComponent(m.titles.ru)}`, cookie());
    expect(result.data.movies.map((m: { id: string }) => m.id)).toContain(m.id);
    expect(result.data.movies[0]).not.toHaveProperty("actors");
    expect((await request(`/movies/search?q=${"x".repeat(161)}`, cookie())).r.status).toBe(400);
  });
  it("rejects yesterday sessions inside the engine", async () => {
    const visitor = randomUUID();
    const date = "2000-01-01";
    const target = catalog.movies[0];
    const puzzle = (
      await pool.query(
        "INSERT INTO daily_puzzle(puzzle_date,target_id) VALUES($1,$2) ON CONFLICT(puzzle_date) DO UPDATE SET target_id=EXCLUDED.target_id RETURNING id",
        [date, target.id],
      )
    ).rows[0];
    const session = (
      await pool.query(
        "INSERT INTO game_session(visitor_id,mode,puzzle_id,target_id) VALUES($1,'daily',$2,$3) RETURNING id",
        [visitor, puzzle.id, target.id],
      )
    ).rows[0];
    await expect(
      new Games(catalog, "secret").guess(session.id, visitor, target.id),
    ).rejects.toMatchObject({ status: 409, code: "daily_expired" });
    await expect(
      new Games(catalog, "secret").hint(session.id, visitor, "actor"),
    ).rejects.toMatchObject({ status: 409, code: "daily_expired" });
  });
  it("unlocks hints after three and seven misses, serializes spending and persists only chosen clues", async () => {
    const target = catalog.movies[0],
      player = cookie();
    const created = await request("/challenges", cookie(), { movieId: target.id });
    const endpoint = `/challenges/${created.data.id}`;
    const start = await request(endpoint, player);
    const id = start.data.id;
    expect(start.data.hints).toMatchObject({ unlocked: 0, remaining: 0, used: [] });
    expect((await request(`/games/${id}/hints`, player, { kind: "actor" })).data.error).toBe(
      "hints_locked",
    );
    expect((await request(`/games/${id}/hints`, cookie(), { kind: "actor" })).r.status).toBe(404);
    expect((await request(`/games/${id}/hints`, player, { kind: "answer" })).r.status).toBe(400);
    const wrong = catalog.movies.filter((m) => m.id !== target.id).slice(0, 8);
    for (const m of wrong.slice(0, 2))
      await request(`${endpoint}/guess`, player, { movieId: m.id });
    expect((await request(`/games/${id}/hints`, player, { kind: "decade" })).r.status).toBe(409);
    const third = await request(`${endpoint}/guess`, player, { movieId: wrong[2].id });
    expect(third.data.hints).toMatchObject({ unlocked: 1, remaining: 1, used: [] });
    expect(third.data).not.toHaveProperty("answer");
    const competing = await Promise.all(
      ["actor", "decade"].map((kind) => request(`/games/${id}/hints`, player, { kind })),
    );
    expect(competing.map((r) => r.r.status).sort()).toEqual([200, 409]);
    const first = (await request(endpoint, player)).data;
    expect(first.hints.used).toHaveLength(1);
    expect(first.hints.remaining).toBe(0);
    expect(first).not.toHaveProperty("answer");
    for (const m of wrong.slice(3, 7))
      await request(`${endpoint}/guess`, player, { movieId: m.id });
    const seventh = (await request(endpoint, player)).data;
    expect(seventh.hints).toMatchObject({ unlocked: 2, remaining: 1 });
    const second = await request(`/games/${id}/hints`, player, { kind: "genres" });
    expect(second.r.status).toBe(200);
    expect(second.data.hints.used).toHaveLength(2);
    expect(second.data.hints.remaining).toBe(0);
    expect(second.data).not.toHaveProperty("answer");
    expect((await request(`/games/${id}/hints`, player, { kind: "genres" })).data.error).toBe(
      "hint_used",
    );
    expect((await request(endpoint, player)).data.hints.used).toEqual(second.data.hints.used);
    await request(`${endpoint}/guess`, player, { movieId: wrong[7].id });
    expect((await request(`/games/${id}/hints`, player, { kind: "decade" })).data.error).toBe(
      "game_finished",
    );
  });
  it("carries an unused hint to seven misses and excludes the answer from director filmography", async () => {
    const target = catalog.movies.find((m) =>
      catalog.movies.some(
        (other) =>
          other.id !== m.id && other.directors.some((p) => m.directors.some((d) => d.id === p.id)),
      ),
    );
    if (!target) throw new Error("No connected director fixture");
    const player = cookie();
    const created = await request("/challenges", cookie(), { movieId: target.id });
    const endpoint = `/challenges/${created.data.id}`;
    const start = await request(endpoint, player);
    const id = start.data.id;
    for (const m of catalog.movies.filter((m) => m.id !== target.id).slice(0, 7))
      await request(`${endpoint}/guess`, player, { movieId: m.id });
    expect((await request(endpoint, player)).data.hints.remaining).toBe(2);
    const filmography = await request(`/games/${id}/hints`, player, { kind: "filmography" });
    expect(filmography.r.status).toBe(200);
    expect(
      filmography.data.hints.used[0].movies.every((m: { id: string }) => m.id !== target.id),
    ).toBe(true);
    const final = await request(`/games/${id}/hints`, player, { kind: "decade" });
    expect(final.data.hints.remaining).toBe(0);
    expect(final.data.hints.used).toHaveLength(2);
    expect((await request(`/games/${id}/hints`, player, { kind: "actor" })).r.status).toBe(409);
  });
  it.each(["daily", "unlimited"] as const)(
    "supports persistent hints in %s games",
    async (mode) => {
      const player = cookie();
      const start =
        mode === "daily"
          ? await request("/daily", player)
          : await request("/unlimited", player, {});
      const target = (
        await pool.query("SELECT target_id FROM game_session WHERE id=$1", [start.data.id])
      ).rows[0].target_id;
      const endpoint = mode === "daily" ? "/daily" : `/unlimited/${start.data.id}`;
      for (const m of catalog.movies.filter((m) => m.id !== target).slice(0, 3))
        await request(
          `${endpoint}/guess`,
          player,
          { movieId: m.id },
          { "If-Match": `"${start.data.id}"` },
        );
      const result = await request(`/games/${start.data.id}/hints`, player, { kind: "actor" });
      expect(result.r.status).toBe(200);
      expect(result.data).not.toHaveProperty("answer");
      expect(result.data.hints.used).toHaveLength(1);
      expect((await request(endpoint, player)).data.hints.used).toEqual(result.data.hints.used);
    },
  );
  it("does not unlock a third-attempt hint on victory after two misses", async () => {
    const target = catalog.movies[0],
      player = cookie();
    const created = await request("/challenges", cookie(), { movieId: target.id });
    const endpoint = `/challenges/${created.data.id}`;
    for (const m of catalog.movies.filter((m) => m.id !== target.id).slice(0, 2))
      await request(`${endpoint}/guess`, player, { movieId: m.id });
    const won = await request(`${endpoint}/guess`, player, { movieId: target.id });
    expect(won.data.status).toBe("won");
    expect(won.data.hints).toMatchObject({ unlocked: 0, remaining: 0, used: [] });
  });
  it("keeps existing game and Daily targets stable across catalog corrections", async () => {
    const player = randomUUID();
    const games = new Games(catalog, "test-secret-at-least-32-characters");
    const game = await games.unlimited(player, "normal", "popular");
    const stored = (
      await pool.query("SELECT target_id,target_snapshot FROM game_session WHERE id=$1", [game.id])
    ).rows[0];
    const target = catalog.byId.get(stored.target_id);
    if (!target) throw new Error("Missing target");
    const corrected = new Catalog(
      catalog.movies.map((m) =>
        m.id === target.id
          ? { ...m, actors: [{ id: "corrected-actor", name: "New credit", names: {} }] }
          : m,
      ),
      catalog.packs,
    );
    const after = new Games(corrected, "test-secret-at-least-32-characters");
    const won = await after.guess(game.id, player, target.id);
    expect(won.answer?.actors).toEqual(target.actors);
    expect(won.guesses[0].comparison.actors.status).toBe("exact");
    const oldDaily = await games.daily(player);
    const dailyRow = (
      await pool.query("SELECT target_id FROM game_session WHERE id=$1", [oldDaily.id])
    ).rows[0];
    const altered = new Catalog(
      catalog.movies.map((m) =>
        m.id === dailyRow.target_id ? { ...m, runtime: m.runtime + 50 } : m,
      ),
      catalog.packs,
    );
    const freshPlayer = randomUUID();
    const newDaily = await new Games(altered, "test-secret-at-least-32-characters").daily(
      freshPlayer,
    );
    const result = await new Games(altered, "test-secret-at-least-32-characters").guess(
      newDaily.id,
      freshPlayer,
      dailyRow.target_id,
    );
    expect(result.answer?.runtime).toBe(catalog.byId.get(dailyRow.target_id)?.runtime);
  });
  it("backfills legacy targets before the correcting seed and keeps recorded clues", async () => {
    const target = catalog.movies[0];
    await pool.query("UPDATE movie SET runtime=runtime+5 WHERE id=$1", [target.id]);
    const legacyCatalog = await loadCatalog();
    const visitor = randomUUID();
    const challenge = (
      await pool.query("INSERT INTO challenge(target_id) VALUES($1) RETURNING id", [target.id])
    ).rows[0];
    const legacyGames = new Games(legacyCatalog, "secret");
    const game = await legacyGames.challenge(challenge.id, visitor);
    await pool.query("UPDATE game_session SET target_snapshot=NULL WHERE id=$1", [game.id]);
    const wrong = legacyCatalog.movies.find((m) => m.id !== target.id);
    if (!wrong) throw new Error("No wrong film");
    const before = await legacyGames.guess(game.id, visitor, wrong.id);
    const run = promisify(execFile);
    await run(process.execPath, ["scripts/import_movies/seed.ts"], {
      env: process.env,
      maxBuffer: 1024 * 1024,
    });
    const updated = await loadCatalog();
    expect(updated.byId.get(target.id)?.runtime).toBe(target.runtime);
    const won = await new Games(updated, "secret").guess(game.id, visitor, target.id);
    expect(won.answer?.runtime).toBe(target.runtime + 5);
    expect(won.guesses[0]).toEqual(before.guesses[0]);
    expect(won.guesses[1].comparison.runtime.status).toBe("exact");
  }, 600000);
  it("rate limits public mutations in PostgreSQL", async () => {
    const limited = app(catalog, "secret", { rateLimit: 0 });
    limited.listen(0, "127.0.0.1");
    await once(limited, "listening");
    const a = limited.address();
    if (!a || typeof a === "string") throw new Error("No port");
    try {
      for (const route of [
        "/unlimited",
        "/archive/2000-06-20",
        "/archive/2000-06-20/guess",
        "/archive/2000-06-20/hints",
      ]) {
        const r = await fetch(`http://127.0.0.1:${a.port}/api${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        expect(r.status).toBe(429);
        expect(r.headers.get("retry-after")).toBe("60");
      }
    } finally {
      await new Promise<void>((resolve) => limited.close(() => resolve()));
    }
  });
  it("shares Daily progress and a single result between verified website and Mini App logins", async () => {
    const siteGuest = cookie();
    const miniGuest = cookie();
    const first = (await request("/daily", siteGuest)).data;
    const { target_id } = (
      await pool.query("SELECT target_id FROM game_session WHERE id=$1", [first.id])
    ).rows[0];
    const misses = catalog.movies.filter((movie) => movie.id !== target_id).slice(0, 4);
    expect(
      (await request("/daily/guess", siteGuest, { movieId: misses[0].id, gameId: first.id })).r
        .status,
    ).toBe(200);

    const start = await request("/auth/telegram/start", siteGuest, { returnTo: "/" });
    expect(start.r.status).toBe(200);
    const attempt = responseCookie(start.r, "__Host-cineclue_login");
    const auth = new URL(start.data.url);
    expect(auth.origin + auth.pathname).toBe("https://oauth.telegram.org/auth");
    expect(auth.searchParams.get("scope")).toBe("openid profile");
    expect(auth.searchParams.get("redirect_uri")).toBe(telegram.redirectUri);
    expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
    const state = auth.searchParams.get("state");
    const nonce = auth.searchParams.get("nonce");
    expect(state).toMatch(/^[\w-]{43}$/);
    expect(nonce).toMatch(/^[\w-]{43}$/);
    expect(state).not.toBe(nonce);

    const originalFetch = fetch;
    const tokenCalls = vi.fn((init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe(
        `Basic ${Buffer.from(`${telegram.clientId}:${telegram.clientSecret}`).toString("base64")}`,
      );
      expect(init?.body).toBeInstanceOf(URLSearchParams);
      const body = init?.body as URLSearchParams;
      expect(body.get("code")).toBe("fixture-code");
      expect(body.get("redirect_uri")).toBe(telegram.redirectUri);
      expect(
        createHash("sha256")
          .update(body.get("code_verifier") ?? "")
          .digest("base64url"),
      ).toBe(auth.searchParams.get("code_challenge"));
      return Response.json({ id_token: idToken({ nonce, id: String(testUserId) }) });
    });
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (input === "https://oauth.telegram.org/token") return tokenCalls(init);
      if (input === "https://oauth.telegram.org/.well-known/jwks.json")
        return Response.json({ keys: [telegramJwk] });
      return originalFetch(input, init);
    });

    let siteSession: string;
    const callbackUrl = `${base}/auth/telegram/callback?state=${state}&code=fixture-code`;
    const callback = (guest: string) =>
      fetch(callbackUrl, { redirect: "manual", headers: { cookie: `${guest}; ${attempt}` } });
    try {
      expect((await callback(miniGuest)).headers.get("location")).toBe("/?telegram=failed");
      expect(tokenCalls).not.toHaveBeenCalled();
      const callbacks = await Promise.all([callback(siteGuest), callback(siteGuest)]);
      const accepted = callbacks.find((r) => r.headers.get("location") === "/?telegram=signed-in");
      if (!accepted) throw new Error("Login failed");
      expect(accepted.status).toBe(303);
      expect(accepted.headers.get("cache-control")).toBe("no-store");
      expect(callbacks.map((r) => r.headers.get("location")).sort()).toEqual([
        "/?telegram=failed",
        "/?telegram=signed-in",
      ]);
      expect(accepted.headers.getSetCookie()).toHaveLength(1);
      siteSession = responseCookie(accepted, "__Host-cineclue_session");
      expect(tokenCalls).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }

    const siteCookies = `${siteGuest}; ${siteSession}`;
    const site = (await request("/session", siteCookies)).data;
    expect(site.guestDaily).toBe(true);
    const account = (await request("/daily", siteCookies)).data;
    expect(account.id).not.toBe(first.id);
    expect(account.guesses).toEqual([]);
    await request("/daily/guess", siteCookies, { movieId: misses[1].id, gameId: account.id });
    const mini = await request(
      "/auth/telegram/mini-app",
      miniGuest,
      { initData: initData(testUserId) },
      { "X-CineClue-Mini-App": "guest" },
    );
    expect(mini.r.status).toBe(200);
    expect(mini.data.player.key).toBe(site.player.key);
    const miniSession = responseCookie(mini.r, "__Host-cineclue_session");
    const miniCookies = `${miniGuest}; ${miniSession}`;
    const miniHeaders = {
      "X-CineClue-Mini-App": mini.data.miniAppProof,
      "X-CineClue-Player": site.player.key,
    };
    const resumed = (await request("/daily", miniCookies, undefined, miniHeaders)).data;
    expect(resumed.id).toBe(account.id);
    expect(resumed.guesses.map((guess: { movie: { id: string } }) => guess.movie.id)).toEqual([
      misses[1].id,
    ]);
    await request(
      "/daily/guess",
      miniCookies,
      { movieId: misses[2].id, gameId: account.id },
      miniHeaders,
    );
    const third = await request("/daily/guess", siteCookies, {
      movieId: misses[3].id,
      gameId: account.id,
    });
    expect(third.data.guesses).toHaveLength(3);
    const hint = await request(
      `/games/${account.id}/hints`,
      miniCookies,
      { kind: "decade" },
      miniHeaders,
    );
    expect(hint.data.hints.used).toHaveLength(1);
    expect((await request("/daily", siteCookies)).data).toEqual(hint.data);
    expect((await request("/daily/stats", siteCookies)).data).toEqual({ records: [] });

    const finished = await request(
      "/daily/guess",
      miniCookies,
      { movieId: target_id, gameId: account.id },
      miniHeaders,
    );
    expect(finished.data.status).toBe("won");
    const history = { records: [{ date: account.date, won: true, attempts: 4 }] };
    const websiteStats = await request("/daily/stats", siteCookies);
    expect(websiteStats.r.status).toBe(200);
    expect(websiteStats.r.headers.get("cache-control")).toBe("no-store");
    expect(websiteStats.data).toEqual(history);
    expect((await request("/daily/stats", miniCookies, undefined, miniHeaders)).data).toEqual(
      history,
    );

    const cleanVisitor = cookie();
    const clean = await request("/auth/telegram/mini-app", cleanVisitor, {
      initData: initData(testUserId),
    });
    const cleanCookies = `${cleanVisitor}; ${responseCookie(clean.r, "__Host-cineclue_session")}`;
    const cleanStats = await request("/daily/stats", cleanCookies, undefined, {
      "X-CineClue-Mini-App": clean.data.miniAppProof,
    });
    expect(cleanStats.data).toEqual(history);
    expect((await request("/daily/stats", miniCookies)).r.status).toBe(401);

    // A new WebView must prove the current Telegram account before it can reuse a stored cookie.
    const launching = { "X-CineClue-Mini-App": "guest" };
    expect((await request("/session", miniCookies, undefined, launching)).data).toMatchObject({
      player: null,
      resumeMiniApp: true,
    });
    expect((await request("/daily", miniCookies)).data.id).not.toBe(account.id);
    const mismatch = await request(
      "/auth/telegram/mini-app/resume",
      miniCookies,
      { initData: initData(testUserId + 1) },
      launching,
    );
    expect(mismatch.data.player).toBeNull();
    const same = await request(
      "/auth/telegram/mini-app/resume",
      miniCookies,
      { initData: initData(testUserId) },
      launching,
    );
    expect(same.data.player.key).toBe(site.player.key);
    expect(same.data.miniAppProof).toBe(mini.data.miniAppProof);

    const otherGuest = cookie();
    const other = await request(
      "/auth/telegram/mini-app",
      otherGuest,
      { initData: initData(testUserId + 1) },
      launching,
    );
    expect(other.data.player.key).not.toBe(site.player.key);
    const otherCookie = responseCookie(other.r, "__Host-cineclue_session");
    const otherProof = { "X-CineClue-Mini-App": other.data.miniAppProof };
    expect(
      (await request("/session", `${miniGuest}; ${otherCookie}`, undefined, otherProof)).data
        .player,
    ).toBeNull();
    const otherGame = (
      await request("/daily", `${otherGuest}; ${otherCookie}`, undefined, otherProof)
    ).data;
    expect(otherGame.id).not.toBe(account.id);
    expect(otherGame.guesses).toEqual([]);
    expect(
      (await request("/daily/stats", `${otherGuest}; ${otherCookie}`, undefined, otherProof)).data,
    ).toEqual({ records: [] });
    const impersonation = await request(
      "/daily",
      `cineclue_visitor=${site.player.key}`,
      undefined,
      { "X-CineClue-Player": site.player.key },
    );
    expect(impersonation.data).toEqual({ error: "session_changed" });

    const logout = await request(
      "/auth/logout",
      siteCookies,
      {},
      { "X-CineClue-Player": site.player.key },
    );
    expect(logout.data.player).toBeNull();
    expect(logout.r.headers.getSetCookie()).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/__Host-cineclue_session=;.*Max-Age=0; Secure/),
      ]),
    );
    const stale = await request("/daily", siteCookies, undefined, {
      "X-CineClue-Player": site.player.key,
    });
    expect(stale.data).toEqual({ error: "session_changed" });
    const staleStats = await request("/daily/stats", siteCookies, undefined, {
      "X-CineClue-Player": site.player.key,
    });
    expect(staleStats.data).toEqual({ error: "session_changed" });
    expect((await request("/daily/stats", siteCookies)).r.status).toBe(401);
    const guest = (await request("/daily", siteCookies)).data;
    expect(guest.id).toBe(first.id);
    expect(guest.guesses).toHaveLength(1);
    expect((await request("/daily", miniCookies, undefined, miniHeaders)).data.id).toBe(account.id);
  });

  it("keeps account Daily wins and losses by UTC date and excludes other players and modes", async () => {
    const archiveDate = "2001-02-24";
    const winDate = "2001-02-25";
    const lossDate = "2001-02-26";
    const [target, ...misses] = catalog.movies.slice(0, 9);
    const visitor = cookie();
    const login = async (id: number, guest = cookie()) => {
      const { r, data } = await request("/auth/telegram/mini-app", guest, {
        initData: initData(id),
      });
      expect(r.status).toBe(200);
      const cookies = `${guest}; ${responseCookie(r, "__Host-cineclue_session")}`;
      const proof = {
        "X-CineClue-Mini-App": data.miniAppProof,
        "X-CineClue-Player": data.player.key,
      };
      return (path: string, body?: unknown) => request(path, cookies, body, proof);
    };
    await pool.query(
      "INSERT INTO daily_puzzle(puzzle_date,target_id) VALUES($1,$4),($2,$4),($3,$4)",
      [archiveDate, winDate, lossDate, target.id],
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(`${winDate}T23:59:59.999Z`));
      const first = await login(testUserId + 10, visitor);
      const game = (await first("/daily")).data;
      expect(game.date).toBe(winDate);
      expect((await first("/daily/stats")).data).toEqual({ records: [] });
      const win = await first("/daily/guess", { gameId: game.id, movieId: target.id });
      expect(win.data.status).toBe("won");

      vi.setSystemTime(new Date(`${lossDate}T00:00:00.000Z`));
      const next = (await first("/daily")).data;
      expect(next.date).toBe(lossDate);
      expect(next.id).not.toBe(game.id);
      expect((await first("/daily/stats")).data).toEqual({
        records: [{ date: winDate, won: true, attempts: 1 }],
      });
      for (const [index, miss] of misses.entries()) {
        const turn = await first("/daily/guess", { gameId: next.id, movieId: miss.id });
        expect(turn.data.status).toBe(index === 7 ? "lost" : "playing");
      }

      const archived = (await first(`/archive/${archiveDate}`, {})).data;
      const archiveWin = await first(`/archive/${archiveDate}/guess`, {
        gameId: archived.id,
        movieId: target.id,
      });
      expect(archiveWin.data.status).toBe("won");
      const archive = (await first("/archive")).data;
      expect(archive.progress[archiveDate]).toEqual({ status: "won", attempts: 1 });
      expect(archive.nextUnplayed).toBe(winDate);
      expect((await request("/archive", visitor)).data.progress[archiveDate]).toEqual({
        status: "unplayed",
        attempts: 0,
      });
      const challenge = (await first("/challenges", { movieId: target.id })).data;
      const challengeWin = await first(`/challenges/${challenge.id}/guess`, { movieId: target.id });
      expect(challengeWin.data.status).toBe("won");
      const unlimited = (await first("/unlimited", {})).data;
      const { rows } = await pool.query<{ target_id: string }>(
        "SELECT target_id FROM game_session WHERE id=$1",
        [unlimited.id],
      );
      const unlimitedWin = await first(`/unlimited/${unlimited.id}/guess`, {
        movieId: rows[0].target_id,
      });
      expect(unlimitedWin.data.status).toBe("won");

      const guest = (await request("/daily", visitor)).data;
      const guestWin = await request("/daily/guess", visitor, {
        gameId: guest.id,
        movieId: target.id,
      });
      expect(guestWin.data.status).toBe("won");
      expect((await request("/daily/stats", visitor)).data).toEqual({
        error: "telegram_sign_in_required",
      });

      const second = await login(testUserId + 11);
      const secondGame = (await second("/daily")).data;
      expect(secondGame.id).not.toBe(next.id);
      await second("/daily/guess", { gameId: secondGame.id, movieId: target.id });
      expect((await second("/daily/stats")).data).toEqual({
        records: [{ date: lossDate, won: true, attempts: 1 }],
      });
      expect((await first("/daily/stats")).data).toEqual({
        records: [
          { date: lossDate, won: false, attempts: 8 },
          { date: winDate, won: true, attempts: 1 },
        ],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("cannot finish a superseded OIDC exchange or restore a session after sign-out", async () => {
    const visitor = cookie();
    async function start() {
      const { r, data } = await request("/auth/telegram/start", visitor, { returnTo: "/" });
      expect(r.status).toBe(200);
      return {
        params: new URL(data.url).searchParams,
        cookie: responseCookie(r, "__Host-cineclue_login"),
      };
    }
    const originalFetch = fetch;
    const exchangeStarted = Promise.withResolvers<void>();
    const finishExchange = Promise.withResolvers<void>();
    const first = await start();
    let second: Awaited<ReturnType<typeof start>>;
    vi.stubGlobal("fetch", async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (url === "https://oauth.telegram.org/.well-known/jwks.json") {
        return Response.json({ keys: [telegramJwk] });
      }
      if (url === "https://oauth.telegram.org/token") {
        if (!(init?.body instanceof URLSearchParams))
          throw new Error("Missing token exchange form");
        const code = init.body.get("code");
        if (code === "first") {
          exchangeStarted.resolve();
          await finishExchange.promise;
        }
        const attempt = code === "first" ? first : second;
        return Response.json({
          id_token: idToken({
            nonce: attempt.params.get("nonce"),
            id: code === "first" ? testUserId : testUserId + 1,
          }),
        });
      }
      return originalFetch(url, init);
    });
    const callback = (attempt: Awaited<ReturnType<typeof start>>, code: string) =>
      fetch(`${base}/auth/telegram/callback?state=${attempt.params.get("state")}&code=${code}`, {
        redirect: "manual",
        headers: { cookie: `${visitor}; ${attempt.cookie}` },
      });
    const delayed = callback(first, "first");
    try {
      await exchangeStarted.promise;
      second = await start();
      const latest = await callback(second, "latest");
      expect(latest.headers.get("location")).toBe("/?telegram=signed-in");
      const latestCookie = `${visitor}; ${responseCookie(latest, "__Host-cineclue_session")}`;
      expect((await request("/session", latestCookie)).data.player).toBeTruthy();
      expect((await request("/auth/logout", latestCookie, {})).data.player).toBeNull();
      finishExchange.resolve();
      const superseded = await delayed;
      expect(superseded.headers.get("location")).toBe("/?telegram=failed");
      expect(superseded.headers.getSetCookie()).toEqual([]);
      expect((await request("/session", latestCookie)).data.player).toBeNull();
    } finally {
      finishExchange.resolve();
      await delayed;
      vi.unstubAllGlobals();
    }
  });

  it("handles cancellation, stale login state, and invalid signed launch without replacing guest access", async () => {
    const visitor = cookie();
    const start = async () => {
      const result = await request("/auth/telegram/start", visitor, { returnTo: "/challenge" });
      expect(result.r.status).toBe(200);
      return {
        state: new URL(result.data.url).searchParams.get("state") ?? "",
        attempt: responseCookie(result.r, "__Host-cineclue_login"),
      };
    };
    const callback = ({ state, attempt }: Awaited<ReturnType<typeof start>>) =>
      fetch(`${base}/auth/telegram/callback?state=${state}&error=access_denied`, {
        redirect: "manual",
        headers: { cookie: `${visitor}; ${attempt}` },
      });
    const cancelled = await start();
    expect((await callback(cancelled)).headers.get("location")).toBe(
      "/challenge?telegram=cancelled",
    );
    expect((await callback(cancelled)).headers.get("location")).toBe("/?telegram=failed");
    const expired = await start();
    await pool.query(
      "UPDATE telegram_login_attempt SET expires_at=now()-interval '1 second' WHERE state_hash=$1",
      [createHash("sha256").update(expired.state).digest("hex")],
    );
    expect((await callback(expired)).headers.get("location")).toBe("/?telegram=failed");
    const signed = initData(testUserId);
    expect(
      (await request("/auth/telegram/mini-app", visitor, { initData: `${signed}tampered` })).data,
    ).toEqual({ error: "telegram_invalid" });
    expect(
      (
        await request("/auth/telegram/mini-app", visitor, {
          initData: initData(testUserId, Math.floor(Date.now() / 1000) - 601),
        })
      ).data,
    ).toEqual({ error: "telegram_init_expired" });
    expect((await request("/session", visitor)).data.player).toBeNull();
    expect((await request("/daily", visitor)).r.status).toBe(200);
  });

  it("plays Challenge as guest and signed in, with scoped restoration and expiry", async () => {
    const visitor = cookie();
    const [target, wrong] = catalog.movies;
    const created = await request("/challenges", visitor, { movieId: target.id });
    const path = `/challenges/${created.data.id}`;
    const guest = (await request(path, visitor)).data;
    expect(
      (await request(`${path}/guess`, visitor, { movieId: wrong.id })).data.guesses,
    ).toHaveLength(1);
    const login = await request("/auth/telegram/mini-app", visitor, {
      initData: initData(testUserId + 2),
    });
    const session = responseCookie(login.r, "__Host-cineclue_session");
    const signed = `${visitor}; ${session}`;
    const headers = {
      "X-CineClue-Mini-App": login.data.miniAppProof,
      "X-CineClue-Player": login.data.player.key,
    };
    const account = (await request(path, signed, undefined, headers)).data;
    expect(account.id).not.toBe(guest.id);
    expect(account.guesses).toEqual([]);
    expect(account).not.toHaveProperty("answer");
    const win = (await request(`${path}/guess`, signed, { movieId: target.id }, headers)).data;
    expect(win.status).toBe("won");
    expect((await request(path, signed, undefined, headers)).data).toEqual(win);
    await pool.query(
      "UPDATE telegram_session SET expires_at=now()-interval '1 second' WHERE token_hash=$1",
      [createHash("sha256").update(session.split("=")[1]).digest("hex")],
    );
    expect((await request(path, signed, undefined, headers)).data).toEqual({
      error: "session_changed",
    });
    const restored = (await request(path, signed)).data;
    expect(restored.id).toBe(guest.id);
    expect(restored.guesses).toHaveLength(1);
    expect((await request(`/challenges/${randomUUID()}`, visitor)).data).toEqual({
      error: "not_found",
    });
  });
});
