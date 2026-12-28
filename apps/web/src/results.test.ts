import { expect, it } from "vitest";
import {
  compareMovies,
  type GameView,
  type Movie,
} from "../../../packages/game-engine/src/index.ts";
import { dictionaries, languages } from "./i18n.ts";
import { clueKeys, shareText, stats } from "./results.ts";
import { telegramShareBudget, telegramShareLink } from "./telegram.ts";

const person = { id: "secret-person", name: "Hidden Name", names: {} };
const other = { id: "other", name: "Other Name", names: {} };
const movie: Movie = {
  id: "secret",
  title: "Secret film",
  originalTitle: "Secret original",
  titles: {},
  releaseYear: 1994,
  runtime: 142,
  directors: [person],
  actors: [person],
  genres: [person],
  studios: [person],
  countries: [person],
  aliases: [],
  externalIds: {},
  provenance: [],
  popularityScore: 50,
};
const wrong = {
  ...movie,
  id: "wrong",
  title: "Wrong film",
  releaseYear: 1991,
  runtime: 125,
  genres: [person, other],
  actors: [person, other],
  studios: [other],
};
const guess = (value: Movie) => ({ movie: value, comparison: compareMovies(value, movie) });
const game: GameView = {
  id: "private-game",
  mode: "daily",
  date: "2026-10-21",
  difficulty: "normal",
  guesses: [guess(wrong), guess(movie)],
  status: "won",
  maxAttempts: 8,
  answer: movie,
  hints: { unlocked: 0, remaining: 0, nextUnlock: 3, options: [], used: [] },
};

it("keeps the original grid and distinguishes close numbers from partial sets in text", () => {
  expect(shareText(game)).toBe(
    "CineClue · Daily 2026-10-21\n\n🟨🟩🟨🟨🟥🟩🟥\n🟩🟩🟩🟩🟩🟩🟩\n\n2/8",
  );
  expect(shareText(game, dictionaries.en, "text")).toBe(
    [
      "CineClue · Daily 2026-10-21",
      "",
      "Guess 1. Exact match: Director, Country. Close: Year. Some in common: Genres, Cast. No match: Runtime, Studio.",
      "Guess 2. Exact match: Year, Director, Genres, Cast, Runtime, Country, Studio.",
      "",
      "Win: 2/8",
    ].join("\n"),
  );
});

it.each(languages)(
  "reports all seven clues once per guess in an eight-guess loss in $code",
  ({ code }) => {
    const t = dictionaries[code];
    const loss: GameView = {
      ...game,
      mode: "archive",
      status: "lost",
      guesses: Array.from({ length: 8 }, (_, i) => guess({ ...wrong, id: `wrong-${i}` })),
      hints: { ...game.hints, used: [{ kind: "decade", decade: 1990 }] },
    };
    const text = shareText(loss, t, "text");
    expect(text).not.toMatch(/secret|wrong|hidden|other|private|1990|1991|1994|125|142|🟨|🟩|🟥/i);
    const [header, rows, score] = text.split("\n\n");
    expect(header).toBe(`CineClue · ${t.archive} 2026-10-21`);
    expect(score).toBe(`${t.historyLoss}: X/8`);
    expect(rows.split("\n")).toHaveLength(8);
    for (const [i, row] of rows.split("\n").entries()) {
      expect(row.startsWith(`${t.attempt} ${i + 1}. `)).toBe(true);
      for (const key of clueKeys) expect(row.split(t[key])).toHaveLength(2);
      expect(row).toContain(`${t.close}: ${t.year}.`);
      expect(row).toContain(`${t.partial}: ${t.genres}, ${t.actors}.`);
    }
    const link = `https://cineclue.example/archive/${loss.date}`;
    const encoded = telegramShareLink(link, text);
    expect(new URL(encoded).searchParams.get("text")).toBe(text);
    expect(encoded.length > telegramShareBudget).toBe(code === "ru" || code === "ja");
    expect(link.length + 1 + text.length).toBeLessThanOrEqual(4096);
  },
);
it("counts wins, gaps, defeats, duplicate dates and yesterday streaks correctly", () => {
  const records = [
    { date: "2026-10-18", won: true, attempts: 2 },
    { date: "2026-10-19", won: true, attempts: 3 },
    { date: "2026-10-20", won: false, attempts: 8 },
    { date: "2026-10-21", won: true, attempts: 1 },
  ];
  expect(stats(records, "2026-10-21")).toMatchObject({
    played: 4,
    wins: 3,
    winRate: 75,
    streak: 1,
    best: 2,
    distribution: [1, 1, 1, 0, 0, 0, 0, 0],
  });
  expect(stats(records.slice(0, 2), "2026-10-20").streak).toBe(2);
  expect(stats(records.slice(0, 2), "2026-10-21").streak).toBe(0);
  expect(stats([...records, records[3]], "2026-10-21").played).toBe(4);
});
