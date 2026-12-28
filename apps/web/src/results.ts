import type { DailyRecord, GameView, Status } from "../../../packages/game-engine/src/model.ts";
import { dictionaries, type Messages } from "./i18n.ts";

export const clueKeys = [
  "year",
  "directors",
  "genres",
  "actors",
  "runtime",
  "countries",
  "studios",
] as const;
export type ShareFormat = "grid" | "text";
const cells: Record<Status, string> = { exact: "🟩", close: "🟨", partial: "🟨", miss: "🟥" };

export function shareText(
  game: GameView,
  labels: Messages = dictionaries.en,
  format: ShareFormat = "grid",
) {
  const label = game.date ? `${labels[game.mode]} ${game.date}` : labels[game.mode];
  const rows = game.guesses.map(({ comparison }, index) => {
    if (format === "grid") return clueKeys.map((key) => cells[comparison[key].status]).join("");

    const parts = [`${labels.attempt} ${index + 1}`];
    for (const status of ["exact", "close", "partial", "miss"] as const) {
      const keys = clueKeys.filter((key) => comparison[key].status === status);
      if (keys.length)
        parts.push(`${labels[status]}: ${keys.map((key) => labels[key]).join(", ")}`);
    }
    return `${parts.join(". ")}.`;
  });
  const won = game.status === "won";
  const score = `${won ? game.guesses.length : "X"}/${game.maxAttempts}`;
  const result =
    format === "grid" ? score : `${won ? labels.historyWin : labels.historyLoss}: ${score}`;
  return `CineClue · ${label}\n\n${rows.join("\n")}\n\n${result}`;
}
export const dailyAttemptLimit = 8;
export function stats(records: DailyRecord[], today = new Date().toISOString().slice(0, 10)) {
  const sorted = [...new Map(records.map((r) => [r.date, r])).values()].sort((a, b) =>
    a.date.localeCompare(b.date),
  );
  let best = 0,
    run = 0,
    previous = "";
  const distribution = Array<number>(dailyAttemptLimit).fill(0);
  for (const r of sorted) {
    const contiguous = Date.parse(r.date) - Date.parse(previous) === 86400000;
    run = r.won ? (contiguous ? run + 1 : 1) : 0;
    best = Math.max(best, run);
    previous = r.date;
    if (r.won && r.attempts >= 1 && r.attempts <= dailyAttemptLimit) distribution[r.attempts - 1]++;
  }
  const latest = sorted.at(-1);
  const age = latest ? (Date.parse(today) - Date.parse(latest.date)) / 86400000 : Infinity;
  const wins = sorted.filter((r) => r.won).length;
  return {
    played: sorted.length,
    wins,
    winRate: sorted.length ? Math.round((wins / sorted.length) * 100) : 0,
    streak: age <= 1 ? run : 0,
    best,
    distribution,
  };
}
