import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  compareMovies,
  type DailyRecord,
  type GameView,
  type Movie,
  publicMovie,
} from "../../../packages/game-engine/src/index.ts";
import App from "./App.tsx";
import { dictionaries } from "./i18n.ts";
import { recordsKey } from "./records.ts";
import {
  initializeMiniApp,
  invalidMiniAppChallenge,
  isMiniApp,
  miniAppPath,
  telegramGameLink,
} from "./telegram.ts";

const t = dictionaries.en;
const challengeId = "d50c8495-8649-43f1-abaa-08dcfc7de0a3";
const movie: Movie = {
  id: "movie-1",
  title: "Account Film",
  originalTitle: "Account Film",
  titles: {},
  releaseYear: 2020,
  runtime: 90,
  directors: [],
  actors: [],
  genres: [],
  countries: [],
  studios: [],
  aliases: [],
  externalIds: {},
  provenance: [],
  popularityScore: 50,
};
const guestGame: GameView = {
  id: "guest-daily",
  mode: "daily",
  status: "playing",
  date: "2026-10-21",
  guesses: [],
  maxAttempts: 8,
  difficulty: "normal",
  hints: { unlocked: 0, remaining: 0, nextUnlock: 3, options: [], used: [] },
};
const guest = { player: null, telegramBot: "CineClueFixtureBot", guestDaily: false };
const finishedDaily = {
  ...guestGame,
  id: "account-daily",
  status: "won",
  answer: movie,
  guesses: [{ movie: publicMovie(movie), comparison: compareMovies(movie, movie) }],
} satisfies GameView;
const account = {
  ...guest,
  player: { key: "account-key", expiresInMs: 600_000 },
  guestDaily: true,
  miniAppProof: "test-proof",
};
const accountRecord = { date: guestGame.date ?? "", won: true, attempts: 1 };
const dialogShow = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");

function openStatistics() {
  fireEvent.click(screen.getByRole("button", { name: t.stats }));
  return screen.getByRole("dialog", { name: t.stats });
}

function statValue(dialog: HTMLElement, label: string) {
  return within(dialog).getByText(label).previousElementSibling?.textContent;
}

function openHistory(dialog: HTMLElement) {
  const summary = within(dialog).getByText(t.dailyHistory);
  fireEvent.click(summary);
  return within(dialog)
    .getAllByRole("listitem")
    .map((row) => row.textContent);
}

function mockBridge(data: string) {
  vi.stubGlobal("Telegram", {
    WebApp: { platform: "ios", initData: data, ready: vi.fn(), expand: vi.fn() },
  });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("cineclue:locale", '"en"');
  window.history.replaceState({}, "", "/");
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = true;
    },
  });
});
afterEach(() => {
  cleanup();
  if (dialogShow) Object.defineProperty(HTMLDialogElement.prototype, "showModal", dialogShow);
  else Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("accepts only a bounded Challenge payload and builds an opaque Main Mini App link", () => {
  expect(miniAppPath(undefined)).toBe("/");
  expect(miniAppPath("")).toBe("/");
  expect(miniAppPath(`challenge_${challengeId.toUpperCase()}`)).toBe(`/challenge/${challengeId}`);
  expect(telegramGameLink(guest.telegramBot, `/challenge/${challengeId}`)).toBe(
    `https://t.me/${guest.telegramBot}?startapp=challenge_${challengeId}`,
  );
  for (const input of [
    `challenge_${challengeId}/guess`,
    `challenge_${challengeId}\n`,
    "a".repeat(513),
    "https://example.com",
    { id: challengeId },
  ]) {
    expect(miniAppPath(input)).toBe(invalidMiniAppChallenge);
  }
});

it("preserves Mini App context after removing the launch fragment on a playable route", async () => {
  mockBridge("fixture-init-data");
  window.history.replaceState({}, "", `/challenge/${challengeId}#tgWebAppData=fixture`);
  await initializeMiniApp();
  vi.unstubAllGlobals();
  expect(window.location.hash).toBe("");
  expect(window.location.pathname).toBe(`/challenge/${challengeId}`);
  expect(isMiniApp()).toBe(true);
});

it.each(["invalid", `challenge_${challengeId}`])(
  "shows an unavailable Challenge with a route back to Daily for %s",
  async (payload) => {
    mockBridge("");
    window.history.replaceState({}, "", `/telegram?tgWebAppStartParam=${payload}`);
    await initializeMiniApp();
    const fetch = vi.fn(async (path: string) => {
      if (path === "/api/session") return Response.json(guest);
      if (path === "/api/daily") return Response.json(guestGame);
      if (path === "/api/packs") return Response.json({ packs: [], catalogSize: 1 });
      return Response.json({ error: "not_found" }, { status: 404 });
    });
    vi.stubGlobal("fetch", fetch);
    render(<App />);
    expect(await screen.findByText(t.challenge_unavailable)).toBeTruthy();
    const requests = fetch.mock.calls
      .map(([path]) => path)
      .filter((path) => path.startsWith("/api/challenges/"));
    expect(requests).toEqual(payload === "invalid" ? [] : [`/api/challenges/${challengeId}`]);
    fireEvent.click(screen.getByRole("link", { name: t.backToDaily }));
    expect(await screen.findByRole("combobox", { name: t.search })).toBeTruthy();
    expect(window.location.pathname).toBe("/");
  },
);

it("loads a completed account Daily after Mini App sign-in and keeps existing local history separate", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-21T12:00:00Z"));
  mockBridge("fixture-init-data");
  const guestRecords = [{ date: "2026-10-20", won: true, attempts: 2 }];
  const localRecords = [{ ...accountRecord, won: false, attempts: 8 }];
  const importedRecord = { date: "2026-10-19", won: true, attempts: 3 };
  const playerRecordsKey = `${recordsKey}:${account.player.key}`;
  const fetch = vi.fn(async (path: string, options?: RequestInit) => {
    const headers = new Headers(options?.headers);
    if (path === "/api/session") return Response.json(guest);
    if (path === "/api/packs") return Response.json({ packs: [], catalogSize: 1 });
    if (path === "/api/auth/telegram/mini-app") {
      expect(JSON.parse(String(options?.body))).toEqual({ initData: "fixture-init-data" });
      expect(headers.get("x-cineclue-mini-app")).toBe("guest");
      return Response.json(account);
    }
    if (path === "/api/auth/logout") return Response.json(guest);
    if (path === "/api/daily" && headers.get("x-cineclue-player") === "account-key") {
      expect(headers.get("x-cineclue-mini-app")).toBe("test-proof");
      return Response.json(finishedDaily);
    }
    if (path === "/api/daily/stats") {
      expect(headers.get("x-cineclue-player")).toBe(account.player.key);
      expect(headers.get("x-cineclue-mini-app")).toBe(account.miniAppProof);
      return Response.json({ records: [accountRecord] });
    }
    return Response.json(guestGame);
  });
  vi.stubGlobal("fetch", fetch);
  localStorage.setItem(recordsKey, JSON.stringify(guestRecords));
  localStorage.setItem(playerRecordsKey, JSON.stringify(localRecords));
  render(<App />);
  await screen.findByRole("combobox", { name: t.search });
  expect(fetch.mock.calls.some(([path]) => path.includes("/auth/"))).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: t.telegram_continue }));
  expect(await screen.findByText(t.telegram_guest_daily)).toBeTruthy();
  expect(await screen.findByRole("heading", { name: t.won })).toBeTruthy();
  const dialog = openStatistics();
  await within(dialog).findByText(t.played);
  expect(statValue(dialog, t.played)).toBe("1");
  expect(statValue(dialog, t.wins)).toBe("1");
  expect(openHistory(dialog)).toEqual([`${accountRecord.date}${t.historyWin} (1/8)`]);
  fireEvent.click(within(dialog).getByRole("button", { name: t.localHistory }));
  expect(statValue(dialog, t.played)).toBe("1");
  expect(statValue(dialog, t.wins)).toBe("0");
  expect(within(dialog).getByRole("button", { name: t.exportHistory })).toBeTruthy();
  const file = new File(
    [JSON.stringify({ format: "cineclue:daily-history", version: 1, records: [importedRecord] })],
    "local-history.json",
    { type: "application/json" },
  );
  fireEvent.change(within(dialog).getByLabelText(t.importHistory), { target: { files: [file] } });
  fireEvent.click(await within(dialog).findByRole("button", { name: t.confirmImport }));
  await within(dialog).findByText(t.historyImported);
  expect(statValue(dialog, t.played)).toBe("2");
  fireEvent.click(within(dialog).getByRole("button", { name: t.accountStats }));
  expect(statValue(dialog, t.played)).toBe("1");
  expect(statValue(dialog, t.wins)).toBe("1");
  fireEvent(dialog, new Event("close"));
  fireEvent.click(screen.getByRole("button", { name: t.telegram_sign_out }));
  await screen.findByRole("combobox", { name: t.search });
  expect(screen.queryByText(movie.title)).toBeNull();
  const guestStats = openStatistics();
  expect(statValue(guestStats, t.played)).toBe("1");
  expect(statValue(guestStats, t.wins)).toBe("1");
  expect(within(guestStats).queryByRole("button", { name: t.accountStats })).toBeNull();
  expect(JSON.parse(localStorage.getItem(recordsKey) ?? "[]")).toEqual(guestRecords);
  expect(JSON.parse(localStorage.getItem(playerRecordsKey) ?? "[]")).toEqual([
    importedRecord,
    ...localRecords,
  ]);
  expect(fetch.mock.calls.filter(([path]) => path === "/api/daily/stats")).toHaveLength(1);
});

it("shows the same single Daily result when the website starts, the Mini App finishes and a clean website opens statistics", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-21T23:59:59.999Z"));
  const wrong = { ...movie, id: "movie-2", title: "Other Film" };
  const miss = { movie: publicMovie(wrong), comparison: compareMovies(wrong, movie) };
  let game: GameView = { ...guestGame, id: finishedDaily.id };
  const fetch = vi.fn(async (path: string, options?: RequestInit) => {
    const headers = new Headers(options?.headers);
    const miniApp = headers.has("x-cineclue-mini-app");
    if (path === "/api/session")
      return Response.json({
        ...account,
        miniAppProof: miniApp ? account.miniAppProof : undefined,
      });
    if (path === "/api/packs") return Response.json({ packs: [], catalogSize: 2 });
    if (path.startsWith("/api/movies/search")) {
      return Response.json({ movies: [publicMovie(path.includes("Other") ? wrong : movie)] });
    }
    if (path === "/api/daily") return Response.json(game);
    if (path === "/api/daily/guess") {
      const { movieId, gameId } = JSON.parse(String(options?.body));
      expect(gameId).toBe(game.id);
      expect(headers.get("x-cineclue-player")).toBe(account.player.key);
      if (miniApp) {
        expect(headers.get("x-cineclue-mini-app")).toBe(account.miniAppProof);
        expect(movieId).toBe(movie.id);
        game = { ...finishedDaily, guesses: [miss, ...finishedDaily.guesses] };
      } else {
        expect(movieId).toBe(wrong.id);
        game = { ...game, guesses: [miss] };
      }
      return Response.json(game);
    }
    if (path === "/api/daily/stats") {
      expect(headers.get("x-cineclue-player")).toBe(account.player.key);
      return Response.json({
        records: game.status === "won" ? [{ ...accountRecord, attempts: game.guesses.length }] : [],
      });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  async function submit(title: string) {
    fireEvent.change(await screen.findByRole("combobox", { name: t.search }), {
      target: { value: title },
    });
    fireEvent.click(await screen.findByRole("option", { name: new RegExp(title) }));
  }
  async function assertResult() {
    const dialog = openStatistics();
    await within(dialog).findByText(t.played);
    expect(statValue(dialog, t.played)).toBe("1");
    expect(statValue(dialog, t.wins)).toBe("1");
    expect(statValue(dialog, t.streak)).toBe("1");
    expect(openHistory(dialog)).toEqual([`${accountRecord.date}${t.historyWin} (2/8)`]);
  }

  const website = render(<App />);
  await submit(wrong.title);
  await screen.findByText("1 / 8");
  website.unmount();
  mockBridge("fixture-init-data");
  localStorage.clear();
  localStorage.setItem("cineclue:locale", '"en"');
  const miniApp = render(<App />);
  await screen.findByText("1 / 8");
  await submit(movie.title);
  await screen.findByRole("heading", { name: t.won });
  expect(fetch.mock.calls.filter(([path]) => path === "/api/daily/stats")).toHaveLength(1);
  await assertResult();
  expect(localStorage.getItem(`${recordsKey}:${account.player.key}`)).toBeNull();
  miniApp.unmount();

  vi.stubGlobal("Telegram", undefined);
  localStorage.clear();
  localStorage.setItem("cineclue:locale", '"en"');
  render(<App />);
  await screen.findByRole("heading", { name: t.won });
  await assertResult();
  expect(localStorage.getItem(`${recordsKey}:${account.player.key}`)).toBeNull();
});

it("reports an unavailable account history, retries and refreshes the streak after UTC midnight", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-21T23:59:59.999Z"));
  let unavailable = true;
  const records: DailyRecord[] = [accountRecord, { date: "2026-10-20", won: true, attempts: 2 }];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === "/api/session") return Response.json(account);
      if (path === "/api/daily") return Response.json(guestGame);
      if (path === "/api/daily/stats") {
        if (unavailable) return Response.json({ error: "internal_error" }, { status: 503 });
        return Response.json({ records });
      }
      return Response.json({ packs: [], catalogSize: 1 });
    }),
  );
  render(<App />);
  await screen.findByRole("combobox", { name: t.search });
  const dialog = openStatistics();
  expect((await within(dialog).findByRole("alert")).textContent).toBe(t.accountStatsError);
  expect(within(dialog).queryByText(t.noStats)).toBeNull();
  expect(within(dialog).queryByText(t.played)).toBeNull();
  unavailable = false;
  fireEvent.click(within(dialog).getByRole("button", { name: t.retry }));
  await within(dialog).findByText(t.played);
  expect(statValue(dialog, t.streak)).toBe("2");
  expect(statValue(dialog, t.best)).toBe("2");
  vi.setSystemTime(new Date("2026-10-22T00:00:00.000Z"));
  records.unshift({ date: "2026-10-22", won: false, attempts: 8 });
  fireEvent(window, new Event("focus"));
  await waitFor(() => expect(statValue(dialog, t.played)).toBe("3"));
  expect(statValue(dialog, t.streak)).toBe("0");
  expect(statValue(dialog, t.best)).toBe("2");
  expect(openHistory(dialog)[0]).toBe(`2026-10-22${t.historyLoss} (8/8)`);
  expect(
    Array.from(dialog.querySelectorAll(".distribution > div > div"), (bar) => bar.textContent),
  ).toEqual(["1", "1", "0", "0", "0", "0", "0", "0"]);
});

it.each(["sign-out", "account-switch"])("drops a late account history after %s", async (change) => {
  const response = Promise.withResolvers<Response>();
  const second = { ...account, player: { ...account.player, key: "second-key" } };
  let session: typeof account | typeof guest = account;
  const fetch = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === "/api/session") return Response.json(session);
    if (path === "/api/daily") return Response.json(guestGame);
    if (path === "/api/daily/stats") {
      const key = new Headers(options?.headers).get("x-cineclue-player");
      return key === account.player.key ? response.promise : Response.json({ records: [] });
    }
    return Response.json({ packs: [], catalogSize: 1 });
  });
  vi.stubGlobal("fetch", fetch);
  render(<App />);
  await screen.findByRole("combobox", { name: t.search });
  const firstDialog = openStatistics();
  expect(within(firstDialog).getByText(t.accountStatsLoading)).toBeTruthy();
  const request = fetch.mock.calls.find(([path]) => path === "/api/daily/stats");
  expect(request?.[1]?.signal?.aborted).toBe(false);
  session = change === "sign-out" ? guest : second;
  fireEvent(window, new StorageEvent("storage", { key: "cineclue:session-change" }));
  await screen.findByRole("combobox", { name: t.search });
  expect(firstDialog.isConnected).toBe(false);
  expect(request?.[1]?.signal?.aborted).toBe(true);

  const currentDialog = openStatistics();
  if (change === "account-switch") await within(currentDialog).findByText(t.noStats);
  await act(async () => response.resolve(Response.json({ records: [accountRecord] })));
  expect(statValue(currentDialog, t.played)).toBe("0");
  expect(within(currentDialog).queryByText(accountRecord.date)).toBeNull();
});

it("hides the previous player's board while a browser-cached page revalidates its session", async () => {
  const session = Promise.withResolvers<Response>();
  let returning = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, options?: RequestInit) => {
      if (path === "/api/session") return returning ? session.promise : Response.json(account);
      if (path === "/api/daily") {
        const key = new Headers(options?.headers).get("x-cineclue-player");
        return Response.json(key === account.player.key ? finishedDaily : guestGame);
      }
      return Response.json({ packs: [], catalogSize: 1 });
    }),
  );
  render(<App />);
  await screen.findByRole("heading", { name: t.won });
  returning = true;
  fireEvent(window, new PageTransitionEvent("pagehide", { persisted: true }));
  fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
  expect(screen.queryByText(movie.title)).toBeNull();
  expect(screen.queryByRole("button", { name: t.telegram_sign_out })).toBeNull();
  session.resolve(Response.json(guest));
  await screen.findByRole("combobox", { name: t.search });
  expect(screen.queryByText(movie.title)).toBeNull();
});

it("reuses the current Mini App proof after a transient session fetch fails", async () => {
  mockBridge("expired-init-data");
  let fail = false;
  let established = false;
  const fetch = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === "/api/session") {
      if (fail) {
        fail = false;
        throw new TypeError("Connection lost");
      }
      const proof = new Headers(options?.headers).get("x-cineclue-mini-app");
      const valid = !established || proof === account.miniAppProof;
      established = true;
      return Response.json(valid ? account : { ...guest, resumeMiniApp: true });
    }
    if (path === "/api/auth/telegram/mini-app/resume") return Response.json(guest);
    if (path === "/api/daily") return Response.json(guestGame);
    return Response.json({ packs: [], catalogSize: 1 });
  });
  vi.stubGlobal("fetch", fetch);
  render(<App />);
  await screen.findByRole("combobox", { name: t.search });
  fail = true;
  fireEvent(window, new PageTransitionEvent("pageshow"));
  fireEvent.click(await screen.findByRole("button", { name: t.retry }));
  await screen.findByRole("combobox", { name: t.search });
  expect(screen.getByRole("button", { name: t.telegram_sign_out })).toBeTruthy();
  const sessionRequests = fetch.mock.calls.filter(([path]) => path === "/api/session");
  expect(new Headers(sessionRequests.at(-1)?.[1]?.headers).get("x-cineclue-mini-app")).toBe(
    account.miniAppProof,
  );
});

it("refreshes open account statistics when the final Daily guess returns after navigation", async () => {
  const guessResponse = Promise.withResolvers<Response>();
  const records: DailyRecord[] = [];
  const fetch = vi.fn(async (path: string) => {
    if (path === "/api/session") return Response.json(account);
    if (path === "/api/daily") return Response.json({ ...guestGame, id: finishedDaily.id });
    if (path === "/api/daily/guess") return guessResponse.promise;
    if (path === "/api/daily/stats") return Response.json({ records });
    if (path === "/api/archive") return Response.json({ dates: [], nextBefore: null });
    if (path.startsWith("/api/movies/search"))
      return Response.json({ movies: [publicMovie(movie)] });
    return Response.json({ packs: [], catalogSize: 1 });
  });
  vi.stubGlobal("fetch", fetch);
  render(<App />);
  fireEvent.change(await screen.findByRole("combobox", { name: t.search }), {
    target: { value: movie.title },
  });
  fireEvent.click(await screen.findByRole("option", { name: new RegExp(movie.title) }));
  expect(fetch.mock.calls.some(([path]) => path === "/api/daily/guess")).toBe(true);

  fireEvent.click(screen.getByRole("button", { name: t.archive }));
  await screen.findByText(t.archiveEmpty);
  const dialog = openStatistics();
  await within(dialog).findByText(t.noStats);

  records.push(accountRecord);
  await act(async () => guessResponse.resolve(Response.json(finishedDaily)));
  await waitFor(() => expect(statValue(dialog, t.played)).toBe("1"));
  expect(openHistory(dialog)).toEqual([`${accountRecord.date}${t.historyWin} (1/8)`]);
});

it("recomputes the account streak at UTC midnight with statistics open in Archive", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date("2026-10-22T23:59:59.500Z"));
  window.history.replaceState({}, "", "/archive");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === "/api/session") return Response.json(account);
      if (path === "/api/archive") return Response.json({ dates: [], nextBefore: null });
      if (path === "/api/daily/stats") return Response.json({ records: [accountRecord] });
      return Response.json({ packs: [], catalogSize: 1 });
    }),
  );
  render(<App />);
  await screen.findByText(t.archiveEmpty);
  const dialog = openStatistics();
  await within(dialog).findByText(t.streak);
  expect(statValue(dialog, t.streak)).toBe("1");

  act(() => vi.advanceTimersByTime(1000));

  expect(statValue(dialog, t.streak)).toBe("0");
  expect(statValue(dialog, t.best)).toBe("1");
});
