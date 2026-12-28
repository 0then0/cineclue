import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  compareMovies,
  type GameView,
  type Movie,
  publicMovie,
} from "../../../packages/game-engine/src/index.ts";
import App from "./App.tsx";
import { dictionaries, languages } from "./i18n.ts";
import { shareText } from "./results.ts";
import { telegramShareBudget, telegramShareLink } from "./telegram.ts";

const key = "cineclue:unlimited:v1";
const t = dictionaries.en;
const challengeId = "d50c8495-8649-43f1-abaa-08dcfc7de0a3";
const challengePath = `/challenge/${challengeId}`;
const answer: Movie = {
  id: "fixture-answer",
  title: "Lanterns at Low Tide",
  originalTitle: "Les lanternes à marée basse",
  titles: { ru: "Фонари на отливе" },
  releaseYear: 2020,
  runtime: 92,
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
const game: GameView = {
  date: null,
  id: "first",
  mode: "unlimited",
  status: "playing",
  guesses: [],
  maxAttempts: 8,
  difficulty: "normal",
  hints: { unlocked: 0, remaining: 0, nextUnlock: 3, options: [], used: [] },
};
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("cineclue:locale", '"en"');
  window.history.replaceState({}, "", "/");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function mockApi(
  saved: Record<string, GameView> = { first: game },
  telegramBot: string | null = null,
) {
  let count = 0;
  const challenge = vi.fn(async () =>
    Response.json({ id: challengeId, path: challengePath }, { status: 201 }),
  );
  const fetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    let body: unknown;
    let status = 200;
    if (url === "/api/packs")
      body = {
        packs: [
          { id: "popular", name: { en: "All movies" }, count: 100 },
          { id: "animation", name: { en: "Animation" }, count: 20 },
        ],
        catalogSize: 100,
      };
    else if (url === "/api/session") body = { telegramBot, player: null, guestDaily: false };
    else if (url === "/api/daily") body = { ...game, id: "daily", mode: "daily" };
    else if (url === "/api/challenges" && init?.method === "POST") return challenge();
    else if (url === `/api/challenges/${challengeId}`) body = saved[challengeId];
    else if (url.startsWith("/api/media/")) body = { people: {}, countries: {} };
    else if (url === "/api/unlimited" && init?.method === "POST") {
      count++;
      const options = JSON.parse(String(init.body));
      const next = { ...game, id: `new-${count}`, difficulty: options.difficulty };
      saved[next.id] = next;
      body = next;
    } else if (url.startsWith("/api/unlimited/")) {
      body = saved[decodeURIComponent(url.split("/").at(-1) ?? "")];
      if (!body) {
        body = { error: "not_found" };
        status = 404;
      }
    } else throw new Error(`Unexpected request: ${url}`);
    return new Response(JSON.stringify(body), { status });
  });
  vi.stubGlobal("fetch", fetch);
  return {
    fetch,
    challenge,
    created: () =>
      fetch.mock.calls.filter(([url, init]) => url === "/api/unlimited" && init.method === "POST"),
  };
}
async function ready() {
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Unlimited" }).hasAttribute("disabled")).toBe(false),
  );
}

function finishedGame(status: "won" | "lost", attempts = status === "won" ? 1 : 8): GameView {
  const guesses = Array.from({ length: attempts }, (_, i) => {
    const movie =
      status === "won" && i === attempts - 1
        ? answer
        : { ...answer, id: `miss-${i}`, title: `Wrong film ${i}` };
    return { movie: publicMovie(movie), comparison: compareMovies(movie, answer) };
  });
  return { ...game, status, answer, guesses };
}

it.each([
  ["won", 5, true, 3, t.challengeLoss],
  ["won", 3, true, 5, t.challengeWin],
  ["won", 3, true, 3, t.challengeDraw],
  ["won", 8, false, 8, t.challengeWin],
  ["lost", 8, true, 8, t.challengeLoss],
  ["lost", 8, false, 8, t.challengeDraw],
] as const)(
  "compares %s in %i with author won=%s in %i",
  async (status, attempts, authorWon, authorAttempts, heading) => {
    window.history.replaceState({}, "", challengePath);
    mockApi({
      [challengeId]: {
        ...finishedGame(status, attempts),
        mode: "challenge",
        authorResult: { won: authorWon, attempts: authorAttempts },
      },
    });
    render(<App />);
    await screen.findByRole("heading", { name: heading });
    expect(screen.getByText(t.challengeYou).nextElementSibling?.textContent).toBe(
      `${attempts} / 8${status === "won" ? t.challengeSolved : t.challengeMissed}`,
    );
    expect(screen.getByText(t.challengeAuthor).nextElementSibling?.textContent).toBe(
      `${authorAttempts} / 8${authorWon ? t.challengeSolved : t.challengeMissed}`,
    );
  },
);

it("keeps the original finish for a Challenge without an author result", async () => {
  window.history.replaceState({}, "", challengePath);
  mockApi({ [challengeId]: { ...finishedGame("won"), mode: "challenge" } });
  render(<App />);
  await screen.findByRole("heading", { name: t.won });
  expect(screen.queryByText(t.challengeAuthor)).toBeNull();
});

function renderStoredGame(value: GameView, telegramBot?: string) {
  const stored = JSON.stringify({ id: value.id, pack: "popular" });
  sessionStorage.setItem(key, stored);
  window.history.replaceState({}, "", "/unlimited");
  const api = mockApi({ [value.id]: value }, telegramBot);
  return { api, stored, ...render(<App />) };
}

it("offers restart immediately if the catalog changes during an Unlimited guess", async () => {
  const round = { pack: "animation", total: 2, completed: 0, wins: 0, status: "active" } as const;
  const { api } = renderStoredGame({ ...game, round });
  const search = await screen.findByRole("combobox", { name: t.search });
  const implementation = api.fetch.getMockImplementation();
  if (!implementation) throw new Error("Missing API mock");
  api.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/movies/search"))
      return Response.json({ movies: [publicMovie(answer)] });
    if (url === "/api/unlimited/first/guess")
      return Response.json({ error: "round_blocked" }, { status: 409 });
    if (url === "/api/unlimited/round")
      return Response.json({ ...game, round: { ...round, status: "blocked" } });
    return implementation(url, init);
  });
  fireEvent.change(search, { target: { value: answer.title } });
  fireEvent.click(await screen.findByRole("option", { name: /Lanterns/ }));
  await screen.findByRole("button", { name: t.restartRound });
  expect(screen.getByText(t.round_blocked)).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: t.search })).toBeNull();
  expect(screen.queryByRole("button", { name: t.placeholder })).toBeNull();
  expect(api.created()).toHaveLength(0);
});

it.each(["complete", "blocked"] as const)(
  "keeps a %s collection until an explicit restart of the displayed round",
  async (status) => {
    const complete = status === "complete";
    const round = {
      pack: "animation",
      total: 1,
      completed: complete ? 1 : 0,
      wins: complete ? 1 : 0,
      status,
    };
    const { api } = renderStoredGame({ ...(complete ? finishedGame("won") : game), round });
    const restart = await screen.findByRole("button", { name: t.restartRound });
    expect(screen.getByText(complete ? t.roundComplete : t.round_blocked)).toBeTruthy();
    expect(screen.getByText(`${t.wins} ${round.wins}`)).toBeTruthy();
    expect(screen.queryByRole("button", { name: t.next })).toBeNull();
    expect(screen.queryByRole("combobox", { name: t.search })).toBeNull();
    if (complete) expect(screen.getByRole("button", { name: t.challengeFriend })).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox", { name: t.difficulty }), {
      target: { value: "hard" },
    });
    expect(api.fetch.mock.calls.some(([url]) => url === "/api/unlimited/round")).toBe(false);
    api.fetch.mockResolvedValueOnce(
      Response.json({
        ...game,
        id: "second",
        round: { ...round, status: "active", completed: 0, wins: 0 },
      }),
    );
    fireEvent.click(restart);
    await screen.findByRole("combobox", { name: t.search });
    expect(api.fetch).toHaveBeenCalledWith(
      "/api/unlimited/round",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          pack: "animation",
          difficulty: "normal",
          action: { kind: "restart", gameId: game.id },
        }),
      }),
    );
    expect(api.created()).toHaveLength(0);
  },
);

it.each([game, { ...game, status: "won" as const }])(
  "does not offer a friend challenge for a $status game without an answer",
  async (value) => {
    renderStoredGame(value);
    await ready();
    expect(screen.queryByRole("button", { name: t.challengeFriend })).toBeNull();
  },
);

it.each(["won", "lost"] as const)(
  "creates a challenge by game ID and preserves the %s Unlimited result",
  async (status) => {
    const value = finishedGame(status);
    const { api, stored, unmount } = renderStoredGame(value);
    const action = await screen.findByRole("button", { name: t.challengeFriend });
    fireEvent.click(action);
    const link = await screen.findByRole<HTMLInputElement>("textbox", { name: t.challenge });
    expect(link.value).toBe(`${window.location.origin}${challengePath}`);
    expect(document.activeElement).toBe(link);
    expect(api.fetch).toHaveBeenCalledWith(
      "/api/challenges",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ gameId: value.id }) }),
    );
    expect(api.fetch.mock.calls.some(([url]) => url.startsWith("/api/movies/search"))).toBe(false);
    expect(screen.getByRole("heading", { name: t[status] })).toBeTruthy();
    expect(screen.getByText(answer.title, { selector: ".answer-details strong" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Share result/ })).toBeTruthy();
    expect(window.location.pathname).toBe("/unlimited");
    expect(sessionStorage.getItem(key)).toBe(stored);

    unmount();
    render(<App />);
    await screen.findByRole("heading", { name: t[status] });
    expect(screen.getByRole("img", { name: `${value.guesses.length} of 8` })).toBeTruthy();
    expect(api.created()).toHaveLength(0);
  },
);

it("blocks duplicate requests and retries a failed challenge without reloading the result", async () => {
  const { api } = renderStoredGame(finishedGame("won"));
  const failed = Promise.withResolvers<Response>();
  api.challenge.mockReturnValueOnce(failed.promise);
  const action = await screen.findByRole("button", { name: t.challengeFriend });
  fireEvent.click(action);
  expect(action).toHaveProperty("disabled", true);
  fireEvent.click(action);
  expect(api.challenge).toHaveBeenCalledTimes(1);

  failed.resolve(Response.json({ error: "internal_error" }, { status: 500 }));
  expect((await screen.findByRole("alert")).textContent).toBe(t.error);
  expect(screen.getByRole("heading", { name: t.won })).toBeTruthy();
  expect(screen.getByRole("img", { name: "1 of 8" })).toBeTruthy();
  expect(action).toHaveProperty("disabled", false);

  fireEvent.click(action);
  await screen.findByRole("heading", { name: t.challengeReady });
  expect(api.challenge).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(api.fetch.mock.calls.filter(([url]) => url === "/api/unlimited/first")).toHaveLength(1);
  expect(screen.getByRole("heading", { name: t.won })).toBeTruthy();
});

it.each(languages)(
  "keeps the Challenge link and all eight guesses when sharing in $code",
  async ({ code }) => {
    const labels = dictionaries[code];
    localStorage.setItem("cineclue:locale", JSON.stringify(code));
    window.history.replaceState({}, "", challengePath);
    const openTelegramLink = vi.fn();
    vi.stubGlobal("Telegram", { WebApp: { platform: "ios", initData: "", openTelegramLink } });
    const value: GameView = { ...finishedGame("lost"), mode: "challenge" };
    const bot = "CineClueFixtureBot";
    mockApi({ [challengeId]: value }, bot);
    render(<App />);
    const button = await screen.findByRole("button", { name: new RegExp(labels.share) });
    const url = `https://t.me/${bot}?startapp=challenge_${challengeId}`;
    fireEvent.click(button);
    const grid = new URL(openTelegramLink.mock.calls[0][0]);
    expect([...grid.searchParams]).toEqual([
      ["url", url],
      ["text", shareText(value, labels)],
    ]);
    openTelegramLink.mockClear();

    fireEvent.click(screen.getByRole("radio", { name: labels.shareText }));
    fireEvent.click(button);
    const text = shareText(value, labels, "text");
    if (telegramShareLink(url, text).length > telegramShareBudget) {
      expect(openTelegramLink).not.toHaveBeenCalled();
      expect(screen.getByText(labels.shareTooLong)).toBeTruthy();
      const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: labels.share });
      expect(field.value).toBe(`${url}\n${text}`);
      field.focus();
      expect([field.selectionStart, field.selectionEnd]).toEqual([0, field.value.length]);
    } else {
      const link = new URL(openTelegramLink.mock.calls[0][0]);
      expect(link.origin + link.pathname).toBe("https://t.me/share/url");
      expect([...link.searchParams]).toEqual([
        ["url", url],
        ["text", text],
      ]);
    }
  },
);

it.each(["browser", "Mini App"])(
  "shares only the opaque challenge link in the %s",
  async (client) => {
    const copy = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { language: "en", clipboard: { writeText: copy } });
    const bot = "CineClueFixtureBot";
    const openTelegramLink = vi.fn();
    if (client === "Mini App") {
      vi.stubGlobal("Telegram", { WebApp: { platform: "ios", initData: "", openTelegramLink } });
    }
    renderStoredGame(finishedGame("won"), bot);
    fireEvent.click(await screen.findByRole("radio", { name: t.shareText }));
    fireEvent.click(await screen.findByRole("button", { name: t.challengeFriend }));

    const deepLink = `https://t.me/${bot}?startapp=challenge_${challengeId}`;
    const expected = client === "Mini App" ? deepLink : `${window.location.origin}${challengePath}`;
    const link = await screen.findByRole<HTMLInputElement>("textbox", { name: t.challenge });
    expect(link.value).toBe(expected);
    fireEvent.click(screen.getByRole("button", { name: t.copy }));
    await screen.findByText(t.copied);
    expect(copy.mock.calls).toEqual([[expected]]);

    const telegram = screen.getByRole<HTMLAnchorElement>("link", { name: t.telegram_share });
    const share = new URL(telegram.href);
    expect(share.origin + share.pathname).toBe("https://t.me/share/url");
    expect([...share.searchParams]).toEqual([
      ["url", deepLink],
      ["text", ""],
    ]);
    expect(share.hash).toBe("");
    if (client === "Mini App") {
      fireEvent.click(telegram);
      expect(openTelegramLink.mock.calls).toEqual([[share.href]]);
    }
  },
);

it("selects the challenge link for manual copying when clipboard access is denied", async () => {
  const copy = vi.fn().mockRejectedValue(new DOMException("Clipboard denied", "NotAllowedError"));
  vi.stubGlobal("navigator", { language: "en", clipboard: { writeText: copy } });
  renderStoredGame(finishedGame("won"));
  fireEvent.click(await screen.findByRole("button", { name: t.challengeFriend }));
  const link = await screen.findByRole<HTMLInputElement>("textbox", { name: t.challenge });
  const copyButton = screen.getByRole("button", { name: t.copy });
  copyButton.focus();
  fireEvent.click(copyButton);

  await screen.findByText(t.challengeCopyUnavailable);
  expect(document.activeElement).toBe(link);
  expect(link.value.slice(link.selectionStart ?? 0, link.selectionEnd ?? 0)).toBe(link.value);
  expect(link.value).toBe(`${window.location.origin}${challengePath}`);
});

it("uses a clean URL, resumes on navigation and reload, and starts another game only explicitly", async () => {
  const api = mockApi();
  const { unmount } = render(<App />);
  await ready();
  fireEvent.click(screen.getByRole("button", { name: "Unlimited" }));
  await screen.findByRole("combobox", { name: "Difficulty" });
  await ready();
  expect(window.location.pathname).toBe("/unlimited");
  expect(api.created()).toHaveLength(1);
  const first = JSON.parse(sessionStorage.getItem(key) ?? "null");
  fireEvent.click(screen.getByRole("button", { name: "Daily" }));
  await ready();
  fireEvent.click(screen.getByRole("button", { name: "Unlimited" }));
  await screen.findByRole("combobox", { name: "Difficulty" });
  await ready();
  expect(api.created()).toHaveLength(1);
  unmount();
  render(<App />);
  await ready();
  expect(api.created()).toHaveLength(1);
  expect(JSON.parse(sessionStorage.getItem(key) ?? "null")).toEqual(first);
  fireEvent.change(screen.getByRole("combobox", { name: "Difficulty" }), {
    target: { value: "hard" },
  });
  fireEvent.change(screen.getByRole("combobox", { name: "Film collection" }), {
    target: { value: "animation" },
  });
  fireEvent.click(screen.getByRole("button", { name: /New game/ }));
  await waitFor(() => expect(api.created()).toHaveLength(2));
  await ready();
  expect(JSON.parse(api.created()[1][1].body)).toEqual({ difficulty: "hard", pack: "animation" });
  expect(JSON.parse(sessionStorage.getItem(key) ?? "null").id).not.toBe(first.id);
  expect(window.location.pathname).toBe("/unlimited");
});
it("creates only one game on direct entry under StrictMode", async () => {
  window.history.replaceState({}, "", "/unlimited");
  const api = mockApi();
  render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
  await ready();
  expect(api.created()).toHaveLength(1);
  expect(window.location.pathname).toBe("/unlimited");
});
it("adopts a legacy link without creating a new game and restores its difficulty", async () => {
  window.history.replaceState({}, "", "/unlimited/first");
  const api = mockApi({ first: { ...game, difficulty: "hard" } });
  render(<App />);
  await waitFor(() => expect(window.location.pathname).toBe("/unlimited"));
  await ready();
  expect(api.created()).toHaveLength(0);
  expect((screen.getByRole("combobox", { name: "Difficulty" }) as HTMLSelectElement).value).toBe(
    "hard",
  );
  expect(JSON.parse(sessionStorage.getItem(key) ?? "null").id).toBe("first");
});
it("replaces a deleted stored session, but preserves errors for unavailable legacy links", async () => {
  sessionStorage.setItem(key, JSON.stringify({ id: "deleted", pack: "popular" }));
  window.history.replaceState({}, "", "/unlimited");
  const api = mockApi();
  const { unmount } = render(<App />);
  await ready();
  expect(api.created()).toHaveLength(1);
  unmount();
  window.history.replaceState({}, "", "/unlimited/missing");
  render(<App />);
  await screen.findByRole("alert");
  expect(api.created()).toHaveLength(1);
  expect(window.location.pathname).toBe("/unlimited/missing");
});
it("keeps the active game after a temporary network failure", async () => {
  sessionStorage.setItem(key, JSON.stringify({ id: "first", pack: "animation" }));
  window.history.replaceState({}, "", "/unlimited");
  const api = mockApi();
  const implementation = api.fetch.getMockImplementation();
  if (!implementation) throw new Error("Missing API mock");
  api.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === "/api/unlimited/first") throw new Error("offline");
    return implementation(url, init);
  });
  render(<App />);
  await screen.findByRole("alert");
  expect(api.created()).toHaveLength(0);
  expect(JSON.parse(sessionStorage.getItem(key) ?? "null").id).toBe("first");
  api.fetch.mockImplementation(implementation);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await ready();
  expect(api.created()).toHaveLength(0);
  expect(
    (screen.getByRole("combobox", { name: "Film collection" }) as HTMLSelectElement).value,
  ).toBe("animation");
});
it("resumes in memory when sessionStorage is blocked", async () => {
  const read = Storage.prototype.getItem;
  const write = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key) {
    if (this === sessionStorage) throw new Error("blocked");
    return read.call(this, key);
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (this === sessionStorage) throw new Error("blocked");
    return write.call(this, key, value);
  });
  const api = mockApi();
  render(<App />);
  await ready();
  fireEvent.click(screen.getByRole("button", { name: "Unlimited" }));
  await screen.findByRole("combobox", { name: "Difficulty" });
  await ready();
  fireEvent.click(screen.getByRole("button", { name: "Daily" }));
  await ready();
  fireEvent.click(screen.getByRole("button", { name: "Unlimited" }));
  await screen.findByRole("combobox", { name: "Difficulty" });
  await ready();
  expect(api.created()).toHaveLength(1);
});
it("does not create a second replacement when an earlier missing-session response arrives late", async () => {
  sessionStorage.setItem(key, JSON.stringify({ id: "deleted", pack: "popular" }));
  const api = mockApi();
  const implementation = api.fetch.getMockImplementation();
  if (!implementation) throw new Error("Missing API mock");
  const delayed = Promise.withResolvers<void>();
  let reads = 0;
  api.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === "/api/unlimited/deleted" && ++reads === 1) await delayed.promise;
    return implementation(url, init);
  });
  render(<App />);
  await ready();
  fireEvent.click(screen.getByRole("button", { name: "Unlimited" }));
  await waitFor(() => expect(reads).toBe(1));
  fireEvent.click(screen.getByRole("button", { name: "Daily" }));
  await ready();
  fireEvent.click(screen.getByRole("button", { name: "Unlimited" }));
  await waitFor(() => expect(sessionStorage.getItem(key)).toContain("new-1"));
  await act(async () => delayed.resolve());
  await ready();
  expect(api.created()).toHaveLength(1);
});
it.each(["invalid JSON", '{"id":42,"pack":"popular"}'])(
  "recovers from invalid stored state: %s",
  async (value) => {
    sessionStorage.setItem(key, value);
    window.history.replaceState({}, "", "/unlimited");
    const api = mockApi();
    render(<App />);
    await ready();
    expect(api.created()).toHaveLength(1);
  },
);
it("changes the address when entering the challenge builder and preserves the Unlimited session", async () => {
  sessionStorage.setItem(key, JSON.stringify({ id: "first", pack: "popular" }));
  window.history.replaceState({}, "", "/unlimited");
  const api = mockApi();
  render(<App />);
  await ready();
  fireEvent.click(screen.getByRole("button", { name: "Challenge" }));
  expect(window.location.pathname).toBe("/challenge");
  expect(screen.queryByRole("combobox", { name: "Difficulty" })).toBeNull();
  expect(screen.getByRole("button", { name: "Challenge" }).getAttribute("aria-current")).toBe(
    "page",
  );
  expect(screen.getByRole("combobox", { name: "Which film are you thinking of?" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Unlimited" }));
  await screen.findByRole("combobox", { name: "Difficulty" });
  await ready();
  expect(window.location.pathname).toBe("/unlimited");
  expect(api.created()).toHaveLength(0);
  expect(JSON.parse(sessionStorage.getItem(key) ?? "null").id).toBe("first");
});
it("opens the builder directly and after reload without loading or creating a game", async () => {
  window.history.replaceState({}, "", "/challenge");
  const api = mockApi();
  const { unmount } = render(<App />);
  await ready();
  expect(screen.getByRole("combobox", { name: "Which film are you thinking of?" })).toBeTruthy();
  unmount();
  render(<App />);
  await ready();
  expect(screen.getByRole("button", { name: "Challenge" }).getAttribute("aria-current")).toBe(
    "page",
  );
  expect(
    api.fetch.mock.calls.every(([url]) => url === "/api/packs" || url === "/api/session"),
  ).toBe(true);
});
it("restores the challenge builder through browser Back navigation", async () => {
  const api = mockApi();
  render(<App />);
  await ready();
  fireEvent.click(screen.getByRole("button", { name: "Challenge" }));
  expect(window.location.pathname).toBe("/challenge");
  fireEvent.click(screen.getByRole("button", { name: "Daily" }));
  await ready();
  window.history.back();
  await waitFor(() => expect(window.location.pathname).toBe("/challenge"));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Challenge" }).getAttribute("aria-current")).toBe(
      "page",
    ),
  );
  window.history.forward();
  await waitFor(() => expect(window.location.pathname).toBe("/"));
  await ready();
  expect(screen.getByRole("button", { name: "Daily" }).getAttribute("aria-current")).toBe("page");
  expect(api.created()).toHaveLength(0);
});
