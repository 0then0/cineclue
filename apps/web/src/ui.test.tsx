import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  compareMovies,
  type GameView,
  type Movie,
  publicMovie,
} from "../../../packages/game-engine/src/index.ts";
import App from "./App.tsx";
import { Clues } from "./Clues.tsx";
import { dictionaries } from "./i18n.ts";
import { shareText } from "./results.ts";
import { Search } from "./Search.tsx";

const movie = {
  id: "m1",
  title: "Interstellar",
  originalTitle: "Interstellar",
  titles: { en: "Interstellar", ru: "Интерстеллар" },
  releaseYear: 2014,
  runtime: 169,
  directors: [{ id: "n", name: "Christopher Nolan", names: {} }],
  actors: [],
  genres: [],
  studios: [],
  countries: [],
  aliases: [],
  externalIds: {},
  provenance: [],
  popularityScore: 90,
} satisfies Movie;
const playing: GameView = {
  id: "g1",
  mode: "daily",
  date: "2099-10-21",
  status: "playing",
  guesses: [],
  maxAttempts: 8,
  difficulty: "normal",
  hints: {
    unlocked: 0,
    remaining: 0,
    nextUnlock: 3,
    options: ["genres", "actor", "decade"],
    used: [],
  },
  nextPuzzleAt: "2099-10-22T00:00:00Z",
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
it("supports autocomplete by keyboard and handles no results", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValue(new Response(JSON.stringify({ movies: [publicMovie(movie)] })));
  vi.stubGlobal("fetch", fetch);
  const select = vi.fn().mockResolvedValue(undefined);
  const user = userEvent.setup();
  render(<Search locale="en" t={dictionaries.en} onSelect={select} />);
  await user.type(screen.getByRole("combobox"), "inter");
  await screen.findByRole("option");
  await user.keyboard("{ArrowDown}{Enter}");
  expect(select).toHaveBeenCalledWith(publicMovie(movie));
  fetch.mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ movies: [] }))));
  await user.type(screen.getByRole("combobox"), "zzzz");
  await screen.findByText(dictionaries.en.noResults);
});
it("renders empty state and accessible result directions and exact matches", () => {
  const { rerender } = render(<Clues game={playing} locale="en" t={dictionaries.en} />);
  expect(screen.getByText(dictionaries.en.emptyTitle)).toBeTruthy();
  const comparison = compareMovies(movie, { ...movie, releaseYear: 2017 });
  rerender(
    <Clues
      game={{ ...playing, guesses: [{ movie: publicMovie(movie), comparison }] }}
      locale="ru"
      t={dictionaries.ru}
    />,
  );
  expect(screen.getByText("Интерстеллар")).toBeTruthy();
  expect(screen.getByLabelText(dictionaries.ru.higher)).toBeTruthy();
  expect(screen.getAllByText(dictionaries.ru.exact).length).toBeGreaterThan(0);
});
it.each(["won", "lost"] as const)("shows %s and the answer after completion", async (status) => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation((url: string) =>
      Promise.resolve(
        new Response(
          JSON.stringify(
            url.endsWith("/packs")
              ? { packs: [], catalogSize: 1 }
              : {
                  ...playing,
                  status,
                  guesses: [{ movie: publicMovie(movie), comparison: compareMovies(movie, movie) }],
                  answer: movie,
                },
          ),
        ),
      ),
    ),
  );
  render(<App />);
  await screen.findByText(dictionaries.en[status]);
  expect(document.querySelector(".confetti")).toBeNull();
  expect(screen.getAllByText("Interstellar").length).toBeGreaterThan(0);
  expect(screen.getByRole("button", { name: /Share result/ })).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: dictionaries.en.search })).toBeNull();
  await waitFor(() =>
    expect(JSON.parse(localStorage.getItem("cineclue:records") ?? "[]")).toHaveLength(1),
  );
});
it("shows a recoverable API error and loading state", async () => {
  let reject: (e: Error) => void = () => {};
  const fetch = vi.fn(async (url: string) => {
    if (url === "/api/daily") {
      return new Promise<Response>((_, r) => {
        reject = r;
      });
    }
    return Response.json(url.endsWith("/packs") ? { packs: [], catalogSize: 0 } : { movies: [] });
  });
  vi.stubGlobal("fetch", fetch);
  render(<App />);
  expect(screen.getByText(dictionaries.en.loading)).toBeTruthy();
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url === "/api/daily")).toBe(true));
  reject(new Error("offline"));
  await screen.findByRole("alert");
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(screen.getByText(dictionaries.en.loading)).toBeTruthy();
});

it("groups film collections and shows counts for the selected difficulty", async () => {
  const packs = [
    {
      id: "popular",
      name: { en: "All movies" },
      count: 30,
      counts: { easy: 20, normal: 25, hard: 30 },
      category: "all",
    },
    {
      id: "animation",
      name: { en: "Animation" },
      count: 12,
      counts: { easy: 5, normal: 8, hard: 12 },
      category: "genre",
    },
    {
      id: "nineties",
      name: { en: "The 1990s" },
      count: 15,
      counts: { easy: 10, normal: 13, hard: 15 },
      category: "era",
    },
    {
      id: "country-russia-ussr",
      name: { en: "Russia & USSR" },
      count: 317,
      counts: { easy: 19, normal: 246, hard: 317 },
      category: "country",
    },
    {
      id: "nolan",
      name: { en: "Nolan" },
      count: 10,
      counts: { easy: 10, normal: 10, hard: 10 },
      category: "director",
    },
  ];
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockImplementation((url: string) =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              url.endsWith("/packs")
                ? { packs, catalogSize: 30 }
                : { ...playing, mode: url.includes("unlimited") ? "unlimited" : "daily" },
            ),
          ),
        ),
      ),
  );
  render(<App />);
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Unlimited" }).hasAttribute("disabled")).toBe(false),
  );
  fireEvent.click(screen.getByRole("button", { name: "Unlimited" }));
  await screen.findByRole("combobox", { name: "Film collection" });
  expect(screen.getByRole("option", { name: "Animation (8)" })).toBeTruthy();
  expect(screen.getByRole("group", { name: "Genres & themes" })).toBeTruthy();
  expect(screen.getByRole("group", { name: "Decades & eras" })).toBeTruthy();
  expect(screen.getByRole("group", { name: "Directors" })).toBeTruthy();
  expect(screen.getByRole("group", { name: "Countries" })).toBeTruthy();
  expect(screen.getByRole("option", { name: "Russia & USSR (246)" })).toBeTruthy();
  fireEvent.change(screen.getByRole("combobox", { name: "Difficulty" }), {
    target: { value: "easy" },
  });
  expect(screen.getByRole("option", { name: "Animation (5)" })).toBeTruthy();
  expect(screen.getByRole("option", { name: "Russia & USSR (19)" })).toBeTruthy();
  fireEvent.change(screen.getByRole("combobox", { name: "Difficulty" }), {
    target: { value: "hard" },
  });
  expect(screen.getByRole("option", { name: "Animation (12)" })).toBeTruthy();
  expect(screen.getByRole("option", { name: "Russia & USSR (317)" })).toBeTruthy();
});

it("celebrates a new winning guess but does not replay confetti on reload", async () => {
  const won = {
    ...playing,
    status: "won",
    answer: movie,
    guesses: [{ movie: publicMovie(movie), comparison: compareMovies(movie, movie) }],
  };
  let finished = false;
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation((url: string) => {
      if (url.includes("/guess")) finished = true;
      const body = url.endsWith("/packs")
        ? { packs: [], catalogSize: 1 }
        : url.includes("/search")
          ? { movies: [publicMovie(movie)] }
          : url.includes("/media/")
            ? { people: {}, countries: {} }
            : finished
              ? won
              : playing;
      return Promise.resolve(new Response(JSON.stringify(body)));
    }),
  );
  const { unmount } = render(<App />);
  const user = userEvent.setup();
  await user.type(await screen.findByRole("combobox", { name: dictionaries.en.search }), "inter");
  await screen.findByRole("option", { name: /Interstellar/ });
  await user.keyboard("{ArrowDown}{Enter}");
  await screen.findByText(dictionaries.en.won);
  expect(document.querySelector(".confetti")).toBeTruthy();
  unmount();
  render(<App />);
  await screen.findByText(dictionaries.en.won);
  expect(document.querySelector(".confetti")).toBeNull();
});

it("attributes a mixed TMDB catalog independently of image loading", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockImplementation((url: string) =>
        Promise.resolve(
          new Response(
            JSON.stringify(
              url.endsWith("/packs")
                ? { packs: [], catalogSize: 10000, dataSources: ["wikidata", "tmdb"] }
                : playing,
            ),
          ),
        ),
      ),
  );
  const { container } = render(<App />);
  await screen.findByText(dictionaries.en.mixedData, { exact: false });
  expect(container.querySelector("footer .catalog-credit img")?.getAttribute("alt")).toBe("TMDB");
  expect(screen.getByText(/not endorsed or certified by TMDB/)).toBeTruthy();
});

const finished: GameView = {
  ...playing,
  status: "won",
  answer: movie,
  guesses: [{ movie: publicMovie(movie), comparison: compareMovies(movie, movie) }],
};
function renderDaily(current = () => finished) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === "/api/session")
        return Response.json({ player: null, telegramBot: null, guestDaily: false });
      if (url === "/api/packs") return Response.json({ packs: [], catalogSize: 1 });
      if (url.startsWith("/api/media/")) return Response.json({ people: {}, countries: {} });
      return Response.json(current());
    }),
  );
  render(<App />);
}

it("ignores an earlier share failure after switching to text and sharing again", async () => {
  const first = Promise.withResolvers<void>();
  const share = vi.fn().mockReturnValueOnce(first.promise).mockRejectedValue(new Error("Blocked"));
  const copy = vi.fn().mockRejectedValue(new Error("Denied"));
  vi.stubGlobal("navigator", { language: "en", share, clipboard: { writeText: copy } });
  renderDaily();
  const t = dictionaries.en;
  const button = await screen.findByRole("button", { name: /Share result/ });
  fireEvent.click(button);
  fireEvent.click(screen.getByRole("radio", { name: t.shareText }));
  fireEvent.click(button);
  const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: t.share });
  expect(field.value).toContain("Guess 1.");
  await act(async () => first.reject(new Error("Late failure")));
  expect(copy).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("textbox", { name: t.share })).toHaveProperty(
    "value",
    shareText(finished, t, "text"),
  );
});

it("drops the previous Daily result and starts the next puzzle in grid format", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    vi.setSystemTime(new Date("2099-10-21T23:59:59Z"));
    vi.stubGlobal("navigator", { language: "en" });
    let current = finished;
    renderDaily(() => current);
    const t = dictionaries.en;
    fireEvent.click(await screen.findByRole("radio", { name: t.shareText }));
    fireEvent.click(screen.getByRole("button", { name: /Share result/ }));
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: t.share }).value).toContain(
      "2099-10-21",
    );
    current = {
      ...finished,
      id: "tomorrow",
      date: "2099-10-22",
      nextPuzzleAt: "2099-10-23T00:00:00Z",
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.getByRole("time").getAttribute("datetime")).toBe("2099-10-22");
    expect(screen.queryByRole("textbox", { name: t.share })).toBeNull();
    expect(screen.queryByText(t.shareUnavailable)).toBeNull();
    expect(screen.getByRole("radio", { name: t.shareGrid, checked: true })).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["success", "blocked", "cancelled", "missing", "both-fail"])(
  "handles result sharing: %s",
  async (mode) => {
    const share =
      mode === "missing"
        ? undefined
        : vi
            .fn()
            .mockImplementation(() =>
              mode === "success"
                ? Promise.resolve()
                : Promise.reject(
                    new DOMException(
                      "Unavailable",
                      mode === "cancelled" ? "AbortError" : "NotAllowedError",
                    ),
                  ),
            );
    const copy = vi
      .fn()
      .mockImplementation(() =>
        mode === "both-fail" ? Promise.reject(new Error("Denied")) : Promise.resolve(),
      );
    vi.stubGlobal("navigator", { language: "en", share, clipboard: { writeText: copy } });
    renderDaily();
    const button = await screen.findByRole("button", { name: /Share result/ });
    const t = dictionaries.en;
    expect(screen.getByRole("group", { name: t.shareFormat })).toBeTruthy();
    const grid = screen.getByRole("radio", { name: t.shareGrid, checked: true });
    fireEvent.click(screen.getByRole("radio", { name: t.shareText }));
    fireEvent.click(button);
    const text = shareText(finished, t, "text");
    if (share) expect(share).toHaveBeenCalledWith({ text });
    await waitFor(() => {
      if (mode === "blocked" || mode === "missing" || mode === "both-fail")
        expect(copy.mock.calls).toEqual([[text]]);
      else expect(copy).not.toHaveBeenCalled();
      if (mode === "both-fail")
        expect(screen.getByRole("textbox", { name: t.share })).toHaveProperty("value", text);
      else expect(document.querySelector(".share-fallback")).toBeNull();
    });
    fireEvent.click(grid);
    expect(screen.queryByRole("textbox", { name: t.share })).toBeNull();
    if (mode === "success") {
      fireEvent.click(button);
      expect(share).toHaveBeenLastCalledWith({ text: shareText(finished) });
      await screen.findByText(t.shared);
    }
  },
);
it("preserves a Daily record saved by another tab after mount", async () => {
  let finish: (r: Response) => void = () => {};
  const deferred = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockImplementation((url: string) =>
        url.endsWith("/daily")
          ? deferred
          : Promise.resolve(
              new Response(
                JSON.stringify(
                  url.endsWith("/packs")
                    ? { packs: [], catalogSize: 1 }
                    : { people: {}, countries: {} },
                ),
              ),
            ),
      ),
  );
  render(<App />);
  localStorage.setItem(
    "cineclue:records",
    JSON.stringify([{ date: "2099-10-20", won: true, attempts: 2 }]),
  );
  finish(
    new Response(
      JSON.stringify({
        ...playing,
        status: "won",
        answer: movie,
        guesses: [{ movie: publicMovie(movie), comparison: compareMovies(movie, movie) }],
      }),
    ),
  );
  await waitFor(() =>
    expect(
      JSON.parse(localStorage.getItem("cineclue:records") ?? "[]").map(
        (r: { date: string }) => r.date,
      ),
    ).toEqual(["2099-10-20", "2099-10-21"]),
  );
});

it("shows the selected film on challenge creation and clears it when choosing another", async () => {
  const poster = {
    url: "https://image.tmdb.org/t/p/w185/poster.jpg",
    source: "https://www.themoviedb.org/movie/157336",
    author: "TMDB contributors",
    license: "TMDB terms",
    licenseUrl: "https://www.themoviedb.org/terms-of-use",
    provider: "tmdb",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation((url: string) => {
      const value = url.includes("/movies/search")
        ? { movies: [publicMovie(movie)] }
        : url.includes("/media/")
          ? { poster, people: {}, countries: {} }
          : url.endsWith("/challenges")
            ? { path: "/challenge/test" }
            : url.endsWith("/packs")
              ? { packs: [], catalogSize: 1 }
              : playing;
      return Promise.resolve(new Response(JSON.stringify(value)));
    }),
  );
  const user = userEvent.setup();
  const { container } = render(<App />);
  await screen.findByRole("combobox", { name: dictionaries.en.search });
  await user.click(screen.getByRole("button", { name: "Challenge" }));
  expect(window.location.pathname).toBe("/challenge");
  await user.type(screen.getByRole("combobox", { name: dictionaries.en.search }), "Inter");
  await user.click(await screen.findByRole("option", { name: /Interstellar/ }));
  expect(await screen.findByRole("heading", { name: "Your challenge is ready." })).toBeTruthy();
  expect(window.location.pathname).toBe("/challenge");
  expect(screen.getByRole("heading", { name: "Interstellar", level: 3 })).toBeTruthy();
  await waitFor(() =>
    expect(container.querySelector(".challenge-movie .movie-poster img")?.getAttribute("src")).toBe(
      poster.url,
    ),
  );
  expect((screen.getByLabelText("Challenge") as HTMLInputElement).value).toContain(
    "/challenge/test",
  );
  await user.click(screen.getByRole("button", { name: dictionaries.en.createAnother }));
  expect(container.querySelector(".challenge-movie")).toBeNull();
  expect(screen.getByRole("combobox", { name: dictionaries.en.search })).toBeTruthy();
});

it("submits the Daily session ID in JSON without conditional headers", async () => {
  const fetch = vi.fn(
    async (url: string) =>
      new Response(
        JSON.stringify(
          url.includes("/movies/search")
            ? { movies: [publicMovie(movie)] }
            : url.endsWith("/packs")
              ? { packs: [], catalogSize: 1 }
              : playing,
        ),
      ),
  );
  vi.stubGlobal("fetch", fetch);
  render(<App />);
  const user = userEvent.setup();
  await screen.findByText(dictionaries.en.emptyTitle);
  await user.type(screen.getByRole("combobox", { name: dictionaries.en.search }), "inter");
  await screen.findByRole("option", { name: /Interstellar/ });
  await user.keyboard("{ArrowDown}{Enter}");
  await waitFor(() =>
    expect(fetch.mock.calls.some(([url]) => url.endsWith("/daily/guess"))).toBe(true),
  );
  const call = vi
    .mocked(globalThis.fetch)
    .mock.calls.find(([url]) => String(url).endsWith("/daily/guess"));
  expect(JSON.parse(String(call?.[1]?.body))).toEqual({ movieId: movie.id, gameId: playing.id });
  expect(new Headers(call?.[1]?.headers).has("if-match")).toBe(false);
});

it("opens dated archive pages and ignores an archive guess that returns after switching to Daily", async () => {
  const date = "2099-10-20";
  const archive = {
    ...playing,
    id: "archive-game",
    mode: "archive",
    date,
    nextPuzzleAt: undefined,
  };
  const history = JSON.stringify([{ date: "2099-10-19", won: true, attempts: 2 }]);
  localStorage.setItem("cineclue:records", history);
  const guess = Promise.withResolvers<Response>();
  const fetch = vi.fn(async (url: string, _options?: RequestInit) => {
    if (url === `/api/archive/${date}/guess`) return guess.promise;
    const responses: Record<string, unknown> = {
      "/api/packs": { packs: [], catalogSize: 1 },
      "/api/daily": playing,
      "/api/archive": {
        dates: [date],
        nextBefore: date,
        nextUnplayed: date,
        progress: { [date]: { status: "unplayed", attempts: 0 } },
      },
      [`/api/archive?before=${date}`]: {
        dates: ["2099-10-17"],
        nextBefore: null,
        nextUnplayed: date,
        progress: { "2099-10-17": { status: "lost", attempts: 8 } },
      },
      [`/api/archive/${date}`]: archive,
    };
    return Response.json(responses[url] ?? { movies: [publicMovie(movie)] });
  });
  vi.stubGlobal("fetch", fetch);
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole("combobox", { name: dictionaries.en.search });
  await user.click(screen.getByRole("button", { name: "Archive" }));
  await user.click(await screen.findByRole("button", { name: dictionaries.en.archiveMore }));
  await screen.findByRole("link", { name: "17 October 2099 Out of guesses" });
  await user.click(screen.getByRole("link", { name: "20 October 2099 Unplayed" }));
  expect(window.location.pathname).toBe(`/archive/${date}`);
  const search = await screen.findByRole("combobox", { name: dictionaries.en.search });
  await user.type(search, "inter");
  await user.click(await screen.findByRole("option", { name: /Interstellar/ }));
  const request = fetch.mock.calls.find(([url]) => url === `/api/archive/${date}/guess`);
  expect(JSON.parse(String(request?.[1]?.body))).toEqual({ gameId: archive.id, movieId: movie.id });

  await user.click(screen.getByRole("link", { name: dictionaries.en.backToDaily }));
  await screen.findByText(dictionaries.en.today);
  await act(async () => {
    guess.resolve(
      Response.json({
        ...archive,
        status: "won",
        guesses: [{ movie: publicMovie(movie), comparison: compareMovies(movie, movie) }],
        answer: movie,
      }),
    );
  });
  expect(window.location.pathname).toBe("/");
  expect(screen.getByText(dictionaries.en.emptyTitle)).toBeTruthy();
  expect(screen.queryByRole("heading", { name: dictionaries.en.won })).toBeNull();
  expect(localStorage.getItem("cineclue:records")).toBe(history);
});

it("restores loaded archive pages and updates the next puzzle after a pending guess", async () => {
  const t = dictionaries.en;
  const recent = "2099-10-20";
  const older = "2099-10-17";
  const archive = { ...playing, mode: "archive", date: older };
  const guess = Promise.withResolvers<Response>();
  let started = false;
  window.history.replaceState({}, "", "/archive");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === "/api/archive")
        return Response.json({
          dates: [recent],
          nextBefore: recent,
          nextUnplayed: started ? null : older,
          progress: { [recent]: { status: "won", attempts: 2 } },
        });
      if (url === `/api/archive?before=${recent}`)
        return Response.json({
          dates: [older],
          nextBefore: null,
          nextUnplayed: started ? null : older,
          progress: {
            [older]: started
              ? { status: "started", attempts: 1 }
              : { status: "unplayed", attempts: 0 },
          },
        });
      if (url === `/api/archive/${older}`) return Response.json(archive);
      if (url === `/api/archive/${older}/guess`) return guess.promise;
      if (url === "/api/packs") return Response.json({ packs: [], catalogSize: 1 });
      return Response.json({ movies: [publicMovie(movie)] });
    }),
  );
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole("button", { name: t.archiveNext }));
  expect(window.location.pathname).toBe(`/archive/${older}`);
  await user.click(screen.getByRole("button", { name: t.archive }));
  await user.click(await screen.findByRole("button", { name: t.archiveMore }));
  await user.click(await screen.findByRole("link", { name: "17 October 2099 Unplayed" }));
  await user.type(await screen.findByRole("combobox", { name: t.search }), "inter");
  await user.click(await screen.findByRole("option", { name: /Interstellar/ }));
  await user.click(screen.getByRole("button", { name: t.archive }));
  await act(async () => {
    started = true;
    guess.resolve(
      Response.json({
        ...archive,
        guesses: [{ movie: publicMovie(movie), comparison: compareMovies(movie, movie) }],
      }),
    );
  });
  await screen.findByText(t.archiveAllPlayed);
  expect(screen.queryByRole("button", { name: t.archiveNext })).toBeNull();
  expect(screen.getByRole("link", { name: "20 October 2099 Solved" })).toBeTruthy();
  expect(
    screen
      .getByRole("link", { name: "17 October 2099 Started · 1 of 8 guesses used" })
      .getAttribute("href"),
  ).toBe(`/archive/${older}`);
});

it("refreshes the open archive at UTC midnight and when returning from another tab", async () => {
  const t = dictionaries.en;
  const today = "2099-10-21";
  const older = "2099-10-19";
  let started = false;
  window.history.replaceState({}, "", "/archive");
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    vi.setSystemTime(new Date(`${today}T23:59:59.500Z`));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/session") return Response.json({ player: null });
        if (url === `/api/archive/${older}`)
          return Response.json({ ...playing, mode: "archive", date: older });
        if (url !== "/api/archive") return Response.json({ packs: [], catalogSize: 1 });
        const past = new Date().toISOString().slice(0, 10) > today;
        const unplayed = { status: "unplayed", attempts: 0 };
        return Response.json({
          dates: past ? [today, older] : [older],
          nextBefore: null,
          nextUnplayed: past && !started ? today : older,
          progress: {
            [older]: unplayed,
            ...(past && { [today]: started ? { status: "started", attempts: 1 } : unplayed }),
          },
        });
      }),
    );
    await act(async () => {
      render(<App />);
    });
    expect(screen.getAllByRole("link", { name: /Unplayed/ })).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(screen.getByRole("link", { name: "21 October 2099 Unplayed" })).toBeTruthy();
    started = true;
    await act(async () => {
      fireEvent(document, new Event("visibilitychange"));
    });
    expect(screen.getByRole("link", { name: /21 October 2099 Started/ })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: t.archiveNext }));
    });
    expect(window.location.pathname).toBe(`/archive/${older}`);
  } finally {
    vi.useRealTimers();
  }
});

it("loads Daily before a pending initial archive session returns", async () => {
  const date = "2099-10-20";
  const archive = Promise.withResolvers<Response>();
  window.history.replaceState({}, "", `/archive/${date}`);
  const fetch = vi.fn(async (url: string) => {
    if (url === `/api/archive/${date}`) return archive.promise;
    if (url === "/api/daily") return Response.json(playing);
    return Response.json(url === "/api/packs" ? { packs: [], catalogSize: 1 } : { movies: [] });
  });
  vi.stubGlobal("fetch", fetch);
  render(<App />);
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(`/api/archive/${date}`, expect.anything()),
  );
  fireEvent.click(screen.getByRole("link", { name: dictionaries.en.backToDaily }));
  await screen.findByRole("combobox", { name: dictionaries.en.search });
  await act(async () => {
    archive.resolve(Response.json({ ...playing, mode: "archive", date, id: "archive-game" }));
  });
  expect(screen.getByText(dictionaries.en.today)).toBeTruthy();
});

it("saves a late Daily result while the archive is open", async () => {
  const guess = Promise.withResolvers<Response>();
  const fetch = vi.fn(async (url: string) => {
    if (url === "/api/daily/guess") return guess.promise;
    if (url === "/api/daily") return Response.json(playing);
    if (url === "/api/archive") return Response.json({ dates: [], nextBefore: null });
    return Response.json(
      url === "/api/packs" ? { packs: [], catalogSize: 1 } : { movies: [publicMovie(movie)] },
    );
  });
  vi.stubGlobal("fetch", fetch);
  const user = userEvent.setup();
  render(<App />);
  await user.type(await screen.findByRole("combobox", { name: dictionaries.en.search }), "inter");
  await user.click(await screen.findByRole("option", { name: /Interstellar/ }));
  expect(fetch).toHaveBeenCalledWith("/api/daily/guess", expect.anything());
  await user.click(screen.getByRole("button", { name: dictionaries.en.archive }));
  await screen.findByText(dictionaries.en.archiveEmpty);
  await act(async () => {
    guess.resolve(
      Response.json({
        ...playing,
        status: "won",
        guesses: [{ movie: publicMovie(movie), comparison: compareMovies(movie, movie) }],
        answer: movie,
      }),
    );
  });
  expect(screen.getByText(dictionaries.en.archiveEmpty)).toBeTruthy();
  expect(screen.queryByRole("heading", { name: dictionaries.en.won })).toBeNull();
  expect(JSON.parse(localStorage.getItem("cineclue:records") ?? "[]")).toEqual([
    { date: playing.date, won: true, attempts: 1 },
  ]);
});
