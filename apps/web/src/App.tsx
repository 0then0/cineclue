import { type MouseEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  ArchivePage,
  DailyRecord,
  Difficulty,
  GameView,
  HintKind,
  PublicMovie,
} from "../../../packages/game-engine/src/model.ts";
import { Answer } from "./Answer.tsx";
import { Clues } from "./Clues.tsx";
import { Confetti } from "./Confetti.tsx";
import { packName } from "./catalog-i18n.ts";
import {
  api,
  HttpError,
  type PlayerSession,
  publicRead,
  readStorage,
  writeStorage,
} from "./client.ts";
import { HelpDialog } from "./Help.tsx";
import { Hints } from "./Hints.tsx";
import {
  detectLocale,
  dictionaries,
  isLocale,
  type Locale,
  languages,
  type Messages,
  titleOf,
} from "./i18n.ts";
import { MediaCredits, MediaPicture, useMovieMedia } from "./Media.tsx";
import { usePlayerSession } from "./player-session.ts";
import { readRecords, readStoredRecords, recordsKey, saveRecord } from "./records.ts";
import { type ShareFormat, shareText } from "./results.ts";
import { Search } from "./Search.tsx";
import { type AccountStats, StatsDialog } from "./StatsDialog.tsx";
import { Tips } from "./Tips.tsx";
import {
  invalidMiniAppChallenge,
  isMiniApp,
  miniAppHistoryState,
  telegramGameLink,
  telegramShareBudget,
  telegramShareLink,
  telegramWebApp,
} from "./telegram.ts";
import {
  readUnlimitedSession,
  saveUnlimitedSession,
  type UnlimitedSession,
} from "./unlimited-session.ts";

type Pack = {
  id: string;
  name: Record<string, string>;
  count: number;
  counts?: Record<Difficulty, number>;
  category?: "all" | "genre" | "era" | "director" | "country";
  rules?: { yearMin?: number; yearMax?: number };
};
type CatalogInfo = { packs: Pack[]; catalogSize: number; dataSources?: string[] };
type Theme = "system" | "light" | "dark";
const themeIcons: Record<Theme, string> = { system: "◐", light: "☀", dark: "☾" };
const route = () => window.location.pathname;
const isArchiveList = (url: string) => url === "/archive" || url === "/archive/";
function appendArchivePage(current: ArchivePage, page: ArchivePage): ArchivePage {
  return {
    ...page,
    dates: [...current.dates, ...page.dates],
    progress: { ...current.progress, ...page.progress },
  };
}
function errorMessage(e: unknown, t: Messages) {
  return e instanceof HttpError && e.code in t ? t[e.code as keyof Messages] : t.error;
}
function ChallengeMovie({ movie, locale, t }: { movie: PublicMovie; locale: Locale; t: Messages }) {
  const media = useMovieMedia(movie.id);
  return (
    <article className="challenge-movie">
      <MediaPicture
        key={media.poster?.url ?? movie.id}
        image={media.poster}
        name={titleOf(movie, locale)}
        poster
      />
      <div>
        <h3>{titleOf(movie, locale)}</h3>
        <p>{movie.releaseYear}</p>
        {movie.originalTitle !== titleOf(movie, locale) && <p>{movie.originalTitle}</p>}
      </div>
      <MediaCredits media={media} t={t} />
    </article>
  );
}

function FinishResult({ game, t }: { game: GameView; t: Messages }) {
  if (game.status === "playing") return null;
  const author = game.mode === "challenge" && game.authorResult;
  const player = { won: game.status === "won", attempts: game.guesses.length };
  if (!author) {
    return (
      <>
        <p className="eyebrow">
          {player.won ? "✓" : "↘"} {player.attempts} / {game.maxAttempts}
        </p>
        <h2>{t[game.status]}</h2>
      </>
    );
  }
  const draw = player.won === author.won && (!player.won || player.attempts === author.attempts);
  const ahead = player.won && (!author.won || player.attempts < author.attempts);
  return (
    <>
      <h2>{draw ? t.challengeDraw : ahead ? t.challengeWin : t.challengeLoss}</h2>
      <dl className="challenge-scores">
        {[
          { label: t.challengeYou, ...player },
          { label: t.challengeAuthor, ...author },
        ].map(({ label, won, attempts }) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>
              <strong>
                {attempts} / {game.maxAttempts}
              </strong>
              {won ? t.challengeSolved : t.challengeMissed}
            </dd>
          </div>
        ))}
      </dl>
    </>
  );
}

export default function App() {
  const player = usePlayerSession();
  return (
    <GameApp
      key={player.session ? (player.session.player?.key ?? "guest") : "loading"}
      {...player}
    />
  );
}

function GameApp({
  session,
  error: sessionError,
  loginResult,
  refresh,
  update,
}: ReturnType<typeof usePlayerSession>) {
  const player = session?.player?.key;
  const ready = session !== null;
  const bridge = telegramWebApp();
  const miniApp = isMiniApp();
  const miniAppCredential = miniApp ? (session?.miniAppProof ?? "guest") : undefined;
  const storageKey = player ? `${recordsKey}:${player}` : recordsKey;
  const [locale, setLocale] = useState<Locale>(() => {
    const saved = readStorage<unknown>("cineclue:locale", null);
    return isLocale(saved)
      ? saved
      : detectLocale(navigator.languages?.length ? navigator.languages : [navigator.language]);
  });
  const [theme, setTheme] = useState<Theme>(() => {
    const v = readStorage<string>("cineclue:theme", "system");
    return v === "dark" || v === "light" ? v : "system";
  });
  const [celebration, setCelebration] = useState<string | null>(null);
  const [path, setPath] = useState(route);
  const activePath = useRef(path);
  const [game, setGame] = useState<GameView | null>(null);
  const [archivePage, setArchivePage] = useState<ArchivePage | null>(null);
  const archiveOldest = useRef<string | undefined>(undefined);
  const archiveMidnight = useRef(0);
  const archiveScroll = useRef<number | null>(null);
  const archiveMove = useRef<Promise<GameView> | null>(null);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const [records, setRecords] = useState(() => readRecords(storageKey));
  const [accountStats, setAccountStats] = useState<AccountStats>({ status: "loading" });
  const [completedDailyId, setCompletedDailyId] = useState<string | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  const [showStats, setShowStats] = useState(false);
  const builder = path === "/challenge";
  const archiveList = isArchiveList(path);
  const isArchive = archiveList || path.startsWith("/archive/");
  const [createdChallenge, setCreatedChallenge] = useState<{
    path: string;
    movie: PublicMovie;
  } | null>(null);
  const [challengeError, setChallengeError] = useState<unknown>(null);
  const [challengeCopyStatus, setChallengeCopyStatus] = useState<
    "copied" | "challengeCopyUnavailable" | null
  >(null);
  const challengeInput = useRef<HTMLInputElement>(null);
  const challengeUrl = createdChallenge ? `${window.location.origin}${createdChallenge.path}` : "";
  const challengeLink =
    createdChallenge && session?.telegramBot
      ? telegramGameLink(session.telegramBot, createdChallenge.path)
      : null;
  const displayChallengeLink = (miniApp && challengeLink) || challengeUrl;
  const [packs, setPacks] = useState<Pack[]>([]);
  const [tmdbData, setTmdbData] = useState(false);
  const [catalogSize, setCatalogSize] = useState<number | null>(null);
  const [pack, setPack] = useState("popular");
  const [difficulty, setDifficulty] = useState<Difficulty>("normal");
  const [now, setNow] = useState(Date.now());
  const [shareFormat, setShareFormat] = useState<ShareFormat>("grid");
  const [fallbackShare, setFallbackShare] = useState("");
  const shareRequest = useRef(0);
  const dailyGameId = useRef<string | null>(null);
  const [authPending, setAuthPending] = useState(false);
  const [authMessage, setAuthMessage] = useState<keyof Messages | null>(
    loginResult === "cancelled"
      ? "telegram_cancelled"
      : loginResult === "failed"
        ? "telegram_invalid"
        : null,
  );
  const t = dictionaries[locale];
  const requestId = useRef(0);
  const statsRequest = useRef<AbortController | null>(null);
  const gameApi = useCallback(
    <T,>(endpoint: string, body?: unknown, signal?: AbortSignal) =>
      api<T>(endpoint, body, {
        player: player ?? "guest",
        miniApp: miniAppCredential,
        signal,
      }).catch((error) => {
        if (!signal?.aborted && error instanceof HttpError && error.code === "session_changed") {
          refresh(true);
        }
        throw error;
      }),
    [miniAppCredential, player, refresh],
  );
  const loadAccountStats = useCallback(() => {
    statsRequest.current?.abort();
    const request = new AbortController();
    statsRequest.current = request;
    setAccountStats({ status: "loading" });
    void gameApi<{ records: DailyRecord[] }>("/daily/stats", undefined, request.signal).then(
      ({ records }) => {
        if (!request.signal.aborted) setAccountStats({ status: "ready", records });
      },
      () => {
        if (!request.signal.aborted) setAccountStats({ status: "error" });
      },
    );
  }, [gameApi]);
  useEffect(() => {
    const cancel = () => statsRequest.current?.abort();
    if (!player || !showStats) return cancel;
    loadAccountStats();
    const resume = () => {
      if (!document.hidden) loadAccountStats();
    };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    window.addEventListener("pageshow", resume);
    bridge?.onEvent?.("activated", resume);
    return () => {
      cancel();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      window.removeEventListener("pageshow", resume);
      bridge?.offEvent?.("activated", resume);
    };
  }, [bridge, loadAccountStats, player, showStats]);
  useEffect(() => {
    if (completedDailyId && !authPending) loadAccountStats();
  }, [authPending, completedDailyId, loadAccountStats]);
  const persistDailyResult = useCallback(
    (value: GameView, id: number) => {
      if (value.mode !== "daily" || value.status === "playing" || !value.date) return;
      const record = {
        date: value.date,
        won: value.status === "won",
        attempts: value.guesses.length,
      };
      void saveRecord(record, storageKey).then((result) => {
        if (result.saved) setRecords(result.records);
        else if (id === requestId.current) setNotice("localUnavailable");
      });
    },
    [storageKey],
  );
  const unlimitedSession = useRef<UnlimitedSession | null>(readUnlimitedSession(player));
  const rememberUnlimited = useCallback(
    (value: GameView, pack: string) => {
      const saved = {
        id: value.id,
        pack: value.round?.pack ?? pack,
        roundDifficulty: value.round ? value.difficulty : undefined,
      };
      unlimitedSession.current = saved;
      saveUnlimitedSession(saved, player);
      return saved;
    },
    [player],
  );
  const startingUnlimited = useRef<Promise<GameView> | null>(null);
  const startUnlimited = useCallback(
    (difficulty: Difficulty, pack: string) => {
      // StrictMode and repeated loads must share a single session-creation request.
      if (!startingUnlimited.current) {
        startingUnlimited.current = gameApi<GameView>("/unlimited", { difficulty, pack })
          .then((value) => {
            rememberUnlimited(value, pack);
            return value;
          })
          .finally(() => {
            startingUnlimited.current = null;
          });
      }
      return startingUnlimited.current;
    },
    [gameApi, rememberUnlimited],
  );
  useEffect(() => {
    document.documentElement.lang = locale;
    writeStorage("cineclue:locale", locale);
  }, [locale]);
  useEffect(() => {
    document.title = `CineClue · ${isArchive ? t.archive : t.headline}`;
  }, [isArchive, t]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    writeStorage("cineclue:theme", theme);
  }, [theme]);
  useEffect(() => {
    if (!builder && createdChallenge && document.activeElement === document.body) {
      challengeInput.current?.focus();
    }
  }, [builder, createdChallenge]);
  const resetResult = useCallback(() => {
    shareRequest.current++;
    setNotice("");
    setShareFormat("grid");
    setFallbackShare("");
  }, []);
  const changePath = useCallback(
    (url: string) => {
      if (url === activePath.current) return;
      if (!url.startsWith("/archive")) {
        archiveOldest.current = undefined;
        archiveScroll.current = null;
      } else if (isArchiveList(activePath.current)) {
        archiveScroll.current = document.documentElement.scrollTop;
      }
      activePath.current = url;
      requestId.current++;
      setPath(url);
      setGame(null);
      setArchivePage(null);
      setPending(true);
      setError(null);
      setCreatedChallenge(null);
      setChallengeError(null);
      resetResult();
      setCelebration(null);
    },
    [resetResult],
  );
  useLayoutEffect(() => {
    if (archivePage && archiveScroll.current !== null) {
      document.documentElement.scrollTop = archiveScroll.current;
      archiveScroll.current = null;
    }
  }, [archivePage]);
  useEffect(() => {
    const listener = () => changePath(route());
    window.addEventListener("popstate", listener);
    return () => window.removeEventListener("popstate", listener);
  }, [changePath]);
  const navigate = useCallback(
    (url: string) => {
      if (url === activePath.current) return;
      const scrollToTop =
        bridge || url.startsWith("/archive") || activePath.current.startsWith("/archive");
      window.history.pushState(miniAppHistoryState(), "", url);
      changePath(url);
      if (scrollToTop) document.documentElement.scrollTop = 0;
    },
    [bridge, changePath],
  );
  useEffect(() => {
    const back = bridge?.BackButton;
    if (!back || path === "/") return;
    const returnToDaily = () => navigate("/");
    back.show();
    back.onClick(returnToDaily);
    return () => {
      back.offClick(returnToDaily);
      back.hide();
    };
  }, [bridge, navigate, path]);
  function followRoute(event: MouseEvent<HTMLAnchorElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    navigate(event.currentTarget.pathname);
  }
  const load = useCallback(
    async (before?: string) => {
      if (!ready) return;
      const id = ++requestId.current;
      setPending(true);
      setError(null);
      setGame(null);
      if (path === "/challenge") {
        setPending(false);
        return;
      }
      setCreatedChallenge(null);
      setChallengeError(null);
      try {
        if (path === invalidMiniAppChallenge) throw new HttpError("challenge_unavailable");
        if (archiveList) {
          // A player can return before the last guess has committed.
          if (archiveMove.current) await archiveMove.current.catch(() => {});
          if (id !== requestId.current) return;
          const fetchPage = (cursor?: string) =>
            gameApi<ArchivePage>(cursor ? `/archive?before=${cursor}` : "/archive");
          // Keep the first page's deadline if a request spans midnight.
          if (!before) archiveMidnight.current = new Date().setUTCHours(24, 0, 0, 0);
          let page = await fetchPage(before);
          if (id !== requestId.current) return;
          // Restore through the oldest visible date even if a UTC day rolled over.
          const oldest = archiveOldest.current;
          while (!before && oldest && page.nextBefore && page.nextBefore > oldest) {
            const older = await fetchPage(page.nextBefore);
            if (id !== requestId.current) return;
            page = appendArchivePage(page, older);
          }
          archiveOldest.current = page.dates.at(-1);
          setArchivePage((current) =>
            before && current ? appendArchivePage(current, page) : page,
          );
          return;
        }
        const legacyUnlimited = path.startsWith("/unlimited/");
        let value: GameView;
        if (isArchive) {
          value = await gameApi<GameView>(path, {});
        } else if (path === "/unlimited") {
          const active = unlimitedSession.current;
          if (active?.roundDifficulty) {
            // Another tab may already have advanced the round.
            value = await gameApi<GameView>("/unlimited/round", {
              pack: active.pack,
              difficulty: active.roundDifficulty,
            });
          } else if (active) {
            try {
              value = await gameApi<GameView>(`/unlimited/${encodeURIComponent(active.id)}`);
            } catch (e) {
              if (id !== requestId.current) return;
              if (!(e instanceof HttpError) || e.code !== "not_found") throw e;
              const replacement = unlimitedSession.current;
              if (replacement && replacement.id !== active.id) {
                value = await gameApi<GameView>(`/unlimited/${encodeURIComponent(replacement.id)}`);
              } else {
                unlimitedSession.current = null;
                saveUnlimitedSession(null, player);
                value = await startUnlimited("normal", active.pack);
              }
            }
          } else {
            value = await startUnlimited("normal", "popular");
          }
        } else {
          const endpoint = path.startsWith("/challenge/")
            ? `/challenges/${path.split("/")[2]}`
            : legacyUnlimited
              ? path
              : "/daily";
          value = await gameApi<GameView>(endpoint);
        }
        if (id === requestId.current) {
          if (value.mode === "daily" && value.id !== dailyGameId.current) {
            dailyGameId.current = value.id;
            resetResult();
          }
          if (!player) persistDailyResult(value, id);
          if (value.mode === "unlimited") {
            const active = unlimitedSession.current;
            const saved = rememberUnlimited(
              value,
              active?.id === value.id ? active.pack : "popular",
            );
            setDifficulty(value.difficulty);
            setPack(saved.pack);
            if (legacyUnlimited) {
              window.history.replaceState(miniAppHistoryState(), "", "/unlimited");
              changePath("/unlimited");
              return;
            }
          }
          setGame(value);
        }
      } catch (e) {
        if (id === requestId.current) {
          if (archiveList && !before) {
            // Retry a failed refresh from the top, without offering a stale next puzzle.
            archiveScroll.current ??= document.documentElement.scrollTop;
            setArchivePage(null);
          }
          const missingChallenge =
            path.startsWith("/challenge/") &&
            e instanceof HttpError &&
            (e.code === "not_found" || e.code === "invalid_input");
          setError(missingChallenge ? new HttpError("challenge_unavailable") : e);
        }
      } finally {
        if (id === requestId.current) setPending(false);
      }
    },
    [
      archiveList,
      changePath,
      gameApi,
      isArchive,
      path,
      persistDailyResult,
      player,
      ready,
      rememberUnlimited,
      resetResult,
      startUnlimited,
    ],
  );
  useEffect(() => {
    void load();
    return () => {
      requestId.current++;
    };
  }, [load]);
  useEffect(() => {
    if (!archivePage || pending) return;
    const timer = window.setTimeout(() => void load(), archiveMidnight.current - Date.now());
    return () => window.clearTimeout(timer);
  }, [archivePage, load, pending]);
  useEffect(() => {
    if (pending || (!archiveList && (!player || path !== "/"))) return;
    const resume = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener("visibilitychange", resume);
    bridge?.onEvent?.("activated", resume);
    return () => {
      document.removeEventListener("visibilitychange", resume);
      bridge?.offEvent?.("activated", resume);
    };
  }, [archiveList, bridge, load, path, pending, player]);
  useEffect(() => {
    const controller = new AbortController();
    publicRead<CatalogInfo>("/packs", controller.signal)
      .then((b) => {
        if (controller.signal.aborted) return;
        setPacks(b.packs);
        setCatalogSize(b.catalogSize);
        setTmdbData(b.dataSources?.includes("tmdb") ?? false);
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  const trackTime = !isArchive || showStats;
  useEffect(() => {
    if (!trackTime) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [trackTime]);
  useEffect(() => {
    if (
      game?.mode === "daily" &&
      game.nextPuzzleAt &&
      Date.parse(game.nextPuzzleAt) <= now &&
      !pending
    )
      void load();
  }, [game, now, load, pending]);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== storageKey && event.key !== null) return;
      const latest = readStoredRecords(storageKey);
      if (latest) setRecords(latest);
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [storageKey]);
  function isBlockedMove(error: unknown, id: number) {
    return id === requestId.current && error instanceof HttpError && error.code === "round_blocked";
  }
  async function guess(movie: PublicMovie) {
    if (!game || pending || authPending) return;
    setPending(true);
    setError(null);
    const id = requestId.current;
    const endpoint = {
      daily: "/daily/guess",
      archive: `/archive/${game.date}/guess`,
      challenge: `/challenges/${path.split("/")[2]}/guess`,
      unlimited: `/unlimited/${game.id}/guess`,
    }[game.mode];
    const move = gameApi<GameView>(endpoint, {
      movieId: movie.id,
      ...(game.mode === "daily" || game.mode === "archive" ? { gameId: game.id } : {}),
    });
    if (game.mode === "archive") archiveMove.current = move;
    try {
      const value = await move;
      if (!player) persistDailyResult(value, id);
      else if (value.mode === "daily" && value.status !== "playing") setCompletedDailyId(value.id);
      if (id === requestId.current) {
        setGame(value);
        if (value.status === "won" && game.status === "playing") setCelebration(value.id);
      }
    } catch (e) {
      if (isBlockedMove(e, id)) return load();
      if (id === requestId.current) setError(e);
      throw e;
    } finally {
      if (archiveMove.current === move) archiveMove.current = null;
      if (id === requestId.current) setPending(false);
    }
  }
  async function useHint(kind: HintKind) {
    if (!game || pending || authPending) return;
    const id = requestId.current;
    setPending(true);
    try {
      const value =
        game.mode === "archive"
          ? await gameApi<GameView>(`/archive/${game.date}/hints`, { kind, gameId: game.id })
          : await gameApi<GameView>(`/games/${game.id}/hints`, { kind });
      if (id === requestId.current) setGame(value);
    } catch (e) {
      if (isBlockedMove(e, id)) return load();
      throw e;
    } finally {
      if (id === requestId.current) setPending(false);
    }
  }
  async function newUnlimited(command?: "open" | "next" | "restart") {
    if (busy) return;
    setPending(true);
    setError(null);
    const id = ++requestId.current;
    try {
      const value = command
        ? await gameApi<GameView>(
            "/unlimited/round",
            command !== "open" && game?.round
              ? {
                  pack: game.round.pack,
                  difficulty: game.difficulty,
                  action: { kind: command, gameId: game.id },
                }
              : { pack, difficulty },
          )
        : await startUnlimited(difficulty, pack);
      if (id === requestId.current) {
        const saved = rememberUnlimited(value, pack);
        setPack(saved.pack);
        setDifficulty(value.difficulty);
        setGame(value);
        setCreatedChallenge(null);
        setChallengeError(null);
        resetResult();
        navigate("/unlimited");
      }
    } catch (e) {
      if (id === requestId.current) setError(e);
    } finally {
      if (id === requestId.current) setPending(false);
    }
  }
  async function createChallenge(movie: PublicMovie, gameId?: string) {
    if (busy) return;
    setPending(true);
    setError(null);
    setChallengeError(null);
    setChallengeCopyStatus(null);
    const id = requestId.current;
    try {
      const source = gameId ? { gameId } : { movieId: movie.id };
      const value = await gameApi<{ path: string }>("/challenges", source);
      if (id === requestId.current) {
        setCreatedChallenge({ path: value.path, movie });
      }
    } catch (e) {
      if (id === requestId.current) {
        if (builder) setError(e);
        else setChallengeError(e);
      }
      if (builder) throw e;
    } finally {
      if (id === requestId.current) setPending(false);
    }
  }
  function clearShareFeedback() {
    shareRequest.current++;
    setFallbackShare("");
    if (notice !== "localUnavailable") setNotice("");
  }
  async function share() {
    if (!game) return;
    const id = requestId.current;
    const text = shareText(game, t, shareFormat);
    clearShareFeedback();
    const attempt = shareRequest.current;
    const isCurrent = () => id === requestId.current && attempt === shareRequest.current;
    try {
      if (bridge?.openTelegramLink && session?.telegramBot) {
        try {
          const url =
            game.mode === "challenge"
              ? telegramGameLink(session.telegramBot, path)
              : game.mode === "daily"
                ? telegramGameLink(session.telegramBot, "/")
                : `${window.location.origin}${path}`;
          const link = telegramShareLink(url, text);
          if (link.length > telegramShareBudget) {
            setFallbackShare(`${url}\n${text}`);
            setNotice("shareTooLong");
            return;
          }
          bridge.openTelegramLink(link);
          return;
        } catch {
          // Use the system share sheet or clipboard if the native bridge is unavailable.
        }
      }
      if (navigator.share) {
        try {
          await navigator.share({ text });
          if (isCurrent()) setNotice("shared");
          return;
        } catch (e) {
          if (!isCurrent()) return;
          if (e instanceof DOMException && e.name === "AbortError") return;
        }
      }
      await navigator.clipboard.writeText(text);
      if (isCurrent()) setNotice("shared");
    } catch (e) {
      if (!isCurrent()) return;
      if (e instanceof DOMException && e.name === "AbortError") return;
      setFallbackShare(text);
      setNotice("shareUnavailable");
    }
  }
  async function copyChallenge() {
    const input = challengeInput.current;
    if (!input) return;
    const id = requestId.current;
    try {
      await navigator.clipboard.writeText(displayChallengeLink);
      if (id === requestId.current && input === challengeInput.current) {
        setChallengeCopyStatus("copied");
      }
    } catch {
      if (id === requestId.current && input === challengeInput.current) {
        input.focus();
        input.select();
        setChallengeCopyStatus("challengeCopyUnavailable");
      }
    }
  }
  async function changeSession() {
    setAuthPending(true);
    setAuthMessage(null);
    setShowStats(false);
    statsRequest.current?.abort();
    try {
      if (player) {
        update(await gameApi<PlayerSession>("/auth/logout", {}));
      } else if (miniApp) {
        if (!bridge?.initData) throw new HttpError("telegram_open_app");
        update(
          await gameApi<PlayerSession>("/auth/telegram/mini-app", { initData: bridge.initData }),
        );
      } else {
        const { url } = await gameApi<{ url: string }>("/auth/telegram/start", { returnTo: path });
        setAuthPending(false);
        window.location.assign(url);
        return;
      }
    } catch (e) {
      setAuthMessage(
        e instanceof HttpError &&
          (e.code === "telegram_init_expired" || e.code === "telegram_open_app")
          ? e.code
          : player
            ? "telegram_logout_failed"
            : "telegram_invalid",
      );
    }
    setAuthPending(false);
  }
  const seconds = Math.max(
    0,
    Math.floor(((game?.nextPuzzleAt ? Date.parse(game.nextPuzzleAt) : now) - now) / 1000),
  );
  const countdown = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
  const mode = isArchive
    ? "archive"
    : builder || path.startsWith("/challenge/") || path === invalidMiniAppChallenge
      ? "challenge"
      : path === "/unlimited" || path.startsWith("/unlimited/")
        ? "unlimited"
        : "daily";
  const subtitle = {
    daily: t.intro,
    archive: archiveList ? t.archiveIntro : null,
    challenge: builder ? t.challengeIntro : t.friend,
    unlimited: t.headline,
  }[mode];
  const dateFormat = new Intl.DateTimeFormat(locale === "en" ? "en-GB" : locale, {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  const formatDate = (date: string) => dateFormat.format(new Date(`${date}T00:00:00Z`));
  const archiveLabels = {
    unplayed: t.archiveUnplayed,
    started: t.archiveStarted,
    won: t.archiveWon,
    lost: t.archiveLost,
  };
  const unavailableChallenge = error instanceof HttpError && error.code === "challenge_unavailable";
  const displayError = sessionError ?? error;
  const busy = !ready || pending || authPending;
  const round = game?.round;
  const roundPack = packs.find((p) => p.id === round?.pack);
  const roundBlocked = round?.status === "blocked";
  const restart = roundBlocked || round?.status === "complete";
  const unlimitedAnswer =
    game?.mode === "unlimited" && game.status !== "playing" ? game.answer : undefined;
  const ChallengeHeading = builder ? "h2" : "h3";
  const challengeReady = createdChallenge && (
    <div className="challenge-ready">
      <ChallengeHeading>{t.challengeReady}</ChallengeHeading>
      {builder && <ChallengeMovie movie={createdChallenge.movie} locale={locale} t={t} />}
      <label htmlFor="challenge-link">{t.challenge}</label>
      <input
        id="challenge-link"
        ref={challengeInput}
        readOnly
        value={displayChallengeLink}
        onFocus={(e) => e.target.select()}
      />
      <div className="button-row">
        <button type="button" className="primary" onClick={() => void copyChallenge()}>
          {t.copy}
        </button>
        {challengeLink && (
          <a
            className="telegram-share"
            href={telegramShareLink(challengeLink, "")}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => {
              if (!bridge?.openTelegramLink) return;
              try {
                bridge.openTelegramLink(event.currentTarget.href);
                event.preventDefault();
              } catch {
                // Follow the link if the native client cannot open the chooser.
              }
            }}
          >
            {t.telegram_share}
          </a>
        )}
        {builder && (
          <button type="button" onClick={() => setCreatedChallenge(null)}>
            {t.createAnother}
          </button>
        )}
      </div>
      <p className={challengeCopyStatus ? "notice" : undefined} role="status">
        {challengeCopyStatus && t[challengeCopyStatus]}
      </p>
    </div>
  );
  return (
    <>
      {(builder
        ? !createdChallenge
        : game?.status === "playing" && !roundBlocked && !archiveList) && (
        <button
          type="button"
          className="skip-link primary"
          onClick={() => document.getElementById("movie-search")?.focus()}
        >
          {t.placeholder}
        </button>
      )}
      <header className="site-header">
        <div className="header-inner">
          <a
            className="brand"
            href="/"
            onClick={(e) => {
              e.preventDefault();
              navigate("/");
            }}
          >
            <img src="/icon.svg" width="32" height="32" alt="" />
            <span>CineClue</span>
          </a>
          <nav className="mode-nav" aria-label={t.gameMode}>
            <button
              type="button"
              aria-current={mode === "daily" ? "page" : undefined}
              onClick={() => navigate("/")}
            >
              {t.daily}
              <span className="live-dot" />
            </button>
            <button
              type="button"
              aria-current={mode === "archive" ? "page" : undefined}
              onClick={() => navigate("/archive")}
            >
              {t.archive}
            </button>
            <button
              type="button"
              aria-current={mode === "unlimited" ? "page" : undefined}
              onClick={() => {
                if (path !== "/unlimited" || builder) navigate("/unlimited");
              }}
              disabled={busy}
            >
              {t.unlimited}
            </button>
            <button
              type="button"
              aria-current={mode === "challenge" ? "page" : undefined}
              onClick={() => {
                if (path !== "/challenge") navigate("/challenge");
                setCreatedChallenge(null);
                setError(null);
                setNotice("");
              }}
              disabled={busy}
            >
              {t.challenge}
            </button>
          </nav>
          <div className="utilities">
            <button
              type="button"
              className="utility-button"
              aria-label={t.help}
              title={t.help}
              onClick={() => setShowHelp(true)}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="9" />
                <path d="M9.5 9.5a2.5 2.5 0 0 1 5 0c0 1.5-2.5 2-2.5 3.5" />
                <circle cx="12" cy="17" r="0.5" fill="currentColor" />
              </svg>
            </button>
            <button
              type="button"
              className="utility-button"
              onClick={() => setShowStats(true)}
              disabled={!ready || authPending}
              aria-label={t.stats}
              title={t.stats}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M6 19v-7m6 7V6m6 13V9" />
              </svg>
            </button>
            <span className="theme-control">
              <select
                value={theme}
                onChange={(e) => setTheme(e.target.value as Theme)}
                aria-label={t.system}
                className="theme-select"
              >
                <option value="system">
                  {themeIcons.system} {t.system}
                </option>
                <option value="light">
                  {themeIcons.light} {t.light}
                </option>
                <option value="dark">
                  {themeIcons.dark} {t.dark}
                </option>
              </select>
              <span className="theme-icon" aria-hidden="true">
                {themeIcons[theme]}
              </span>
            </span>
            <select
              className="language-select"
              data-locale={locale}
              value={locale}
              onChange={(e) => {
                if (isLocale(e.target.value)) {
                  setLocale(e.target.value);
                  clearShareFeedback();
                }
              }}
              aria-label={t.language}
              title={`${t.language}: ${languages.find((language) => language.code === locale)?.name}`}
            >
              {languages.map((language) => (
                <option
                  key={language.code}
                  value={language.code}
                  lang={language.code}
                  aria-label={language.name}
                >
                  {language.flag} {language.short}
                </option>
              ))}
            </select>
          </div>
        </div>
      </header>
      <main>
        {session?.telegramBot && (
          <div className="telegram-account">
            <div className="telegram-account-copy">
              {player && <strong>{t.telegram_signed_in}</strong>}
              <p>{t.telegram_daily_note}</p>
              {player && mode === "daily" && session.guestDaily && (
                <p role="status">{t.telegram_guest_daily}</p>
              )}
              {authMessage && (
                <p role={authMessage === "telegram_cancelled" ? "status" : "alert"}>
                  {t[authMessage]}
                </p>
              )}
            </div>
            <button
              type="button"
              disabled={busy && !sessionError}
              onClick={() => void changeSession()}
            >
              {player ? t.telegram_sign_out : miniApp ? t.telegram_continue : t.telegram_sign_in}
            </button>
          </div>
        )}
        <section className="game-panel" aria-busy={busy && !sessionError}>
          <div className="panel-heading">
            <div className="game-title">
              <h1>{builder ? t.challengeTitle : mode === "daily" ? t.today : t[mode]}</h1>
              {game?.date && !builder && !archiveList && (
                <time dateTime={game.date}>{formatDate(game.date)}</time>
              )}
              {subtitle && <p>{subtitle}</p>}
            </div>
            {!builder && !archiveList && (
              <span className="attempt-count">
                {game ? `${game.guesses.length} / ${game.maxAttempts}` : "— / 8"}
              </span>
            )}
          </div>
          {archiveList ? (
            archivePage ? (
              <div className="archive-puzzles">
                {archivePage.dates.length === 0 ? (
                  <p>{t.archiveEmpty}</p>
                ) : (
                  <>
                    {archivePage.nextUnplayed ? (
                      <button
                        type="button"
                        className="primary"
                        disabled={busy}
                        onClick={() => navigate(`/archive/${archivePage.nextUnplayed}`)}
                      >
                        {t.archiveNext}
                      </button>
                    ) : (
                      <p role="status">{t.archiveAllPlayed}</p>
                    )}
                    <ol className="archive-dates">
                      {archivePage.dates.map((day) => {
                        const { status, attempts } = archivePage.progress[day];
                        return (
                          <li key={day}>
                            <a href={`/archive/${day}`} onClick={followRoute}>
                              <span>
                                <time dateTime={day}>{formatDate(day)}</time>{" "}
                                <small data-status={status}>
                                  {archiveLabels[status].replace("{count}", String(attempts))}
                                </small>
                              </span>
                              <span aria-hidden="true">›</span>
                            </a>
                          </li>
                        );
                      })}
                    </ol>
                  </>
                )}
                {archivePage.nextBefore && (
                  <div className="button-row">
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() => void load(archivePage.nextBefore ?? undefined)}
                    >
                      {t.archiveMore}
                    </button>
                  </div>
                )}
              </div>
            ) : (
              pending &&
              !sessionError && (
                <p className="loading" role="status">
                  {t.loading}
                </p>
              )
            )
          ) : builder ? (
            (challengeReady ?? (
              <Search
                locale={locale}
                t={t}
                disabled={busy}
                dismissKeyboard={Boolean(bridge)}
                onSelect={createChallenge}
              />
            ))
          ) : (
            <>
              {(isArchive || mode === "challenge") && (
                <div className="archive-return">
                  <a href="/" onClick={followRoute}>
                    {t.backToDaily}
                  </a>
                </div>
              )}
              {!game && pending && !sessionError && (
                <p className="loading" role="status">
                  {t.loading}
                </p>
              )}
              {game && (
                <>
                  {round && (
                    <div className="round-progress" role="status">
                      <strong>
                        {roundPack ? packName(roundPack, locale) : round.pack} ·{" "}
                        {t[game.difficulty]}
                      </strong>
                      <span>
                        {t.played} {round.completed} / {round.total}
                      </span>
                      <span>
                        {t.wins} {round.wins}
                      </span>
                      {round.status === "complete" && <strong>{t.roundComplete}</strong>}
                      {roundBlocked && <p>{t.round_blocked}</p>}
                    </div>
                  )}
                  <div
                    className="attempt-track"
                    role="img"
                    aria-label={`${game.guesses.length} ${t.of} ${game.maxAttempts}`}
                  >
                    {Array.from({ length: game.maxAttempts }, (_, i) => (
                      <span
                        key={`slot-${i + 1}`}
                        className={
                          i < game.guesses.length
                            ? game.status === "won" && i === game.guesses.length - 1
                              ? "solved"
                              : "used"
                            : ""
                        }
                      />
                    ))}
                  </div>
                  {roundBlocked && game.status === "playing" ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void newUnlimited("restart")}
                    >
                      {t.restartRound}
                    </button>
                  ) : game.status === "playing" ? (
                    <Search
                      key={game.id}
                      locale={locale}
                      t={t}
                      disabled={busy}
                      dismissKeyboard={Boolean(bridge)}
                      excluded={game.guesses.map((g) => g.movie.id)}
                      onSelect={guess}
                    />
                  ) : (
                    <section className={`finish ${game.status}`}>
                      {game.status === "won" && celebration === game.id && (
                        <Confetti key={game.id} />
                      )}
                      <FinishResult game={game} t={t} />
                      <p>{t.answer}</p>
                      {game.answer && (
                        <Answer key={game.answer.id} movie={game.answer} locale={locale} t={t} />
                      )}
                      <fieldset className="share-format">
                        <legend>{t.shareFormat}</legend>
                        {(["grid", "text"] as const).map((format) => (
                          <label key={format}>
                            <input
                              type="radio"
                              name="share-format"
                              value={format}
                              checked={shareFormat === format}
                              onChange={() => {
                                setShareFormat(format);
                                clearShareFeedback();
                              }}
                            />
                            {format === "grid" ? t.shareGrid : t.shareText}
                          </label>
                        ))}
                      </fieldset>
                      <div className="button-row">
                        <button type="button" className="primary" onClick={() => void share()}>
                          {t.share} ↗
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            isArchive
                              ? navigate("/archive")
                              : void newUnlimited(
                                  round ? (restart ? "restart" : "next") : undefined,
                                )
                          }
                        >
                          {isArchive ? t.archive : restart ? t.restartRound : t.next}
                        </button>
                      </div>
                      {unlimitedAnswer &&
                        (challengeReady ?? (
                          <div className="button-row">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void createChallenge(unlimitedAnswer, game.id)}
                            >
                              {t.challengeFriend}
                            </button>
                          </div>
                        ))}
                      {unlimitedAnswer && challengeError !== null && (
                        <p className="challenge-error" role="alert">
                          {errorMessage(challengeError, t)}
                        </p>
                      )}
                    </section>
                  )}
                </>
              )}
              <div className="meta-controls">
                {game && !roundBlocked && (
                  <Hints
                    key={game.id}
                    game={game}
                    locale={locale}
                    t={t}
                    pending={busy}
                    onUse={useHint}
                  />
                )}
                {mode === "unlimited" && (
                  <div className="game-options">
                    <label>
                      {t.difficulty}
                      <select
                        value={difficulty}
                        onChange={(e) => setDifficulty(e.target.value as Difficulty)}
                      >
                        {(["easy", "normal", "hard"] as const).map((d) => (
                          <option key={d} value={d}>
                            {t[d]}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      {t.pack}
                      <select value={pack} onChange={(e) => setPack(e.target.value)}>
                        {packs
                          .filter((p) => p.id === "popular")
                          .map((p) => (
                            <option value={p.id} key={p.id}>
                              {packName(p, locale)} ({p.counts?.[difficulty] ?? p.count})
                            </option>
                          ))}
                        {(["genre", "country", "era", "director"] as const).map((category) => (
                          <optgroup key={category} label={t[`${category}Collections`]}>
                            {packs
                              .filter(
                                (p) => p.id !== "popular" && (p.category ?? "genre") === category,
                              )
                              .sort((a, b) =>
                                category === "era"
                                  ? (a.rules?.yearMin ?? a.rules?.yearMax ?? 0) -
                                    (b.rules?.yearMin ?? b.rules?.yearMax ?? 0)
                                  : packName(a, locale).localeCompare(packName(b, locale), locale),
                              )
                              .map((p) => (
                                <option
                                  value={p.id}
                                  key={p.id}
                                  disabled={(p.counts?.[difficulty] ?? p.count) === 0}
                                >
                                  {packName(p, locale)} ({p.counts?.[difficulty] ?? p.count})
                                </option>
                              ))}
                          </optgroup>
                        ))}
                      </select>
                    </label>
                    <div className="game-actions">
                      <button type="button" disabled={busy} onClick={() => void newUnlimited()}>
                        {round ? t.regularGame : t.newGame} ↗
                      </button>
                      {pack !== "popular" &&
                        (round?.pack !== pack || game?.difficulty !== difficulty) && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void newUnlimited("open")}
                          >
                            {t.playCollection}
                          </button>
                        )}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
          {displayError !== null && (
            <div className="error" role="alert">
              <p>{errorMessage(displayError, t)}</p>
              {!unavailableChallenge && (
                <button
                  type="button"
                  disabled={pending && !sessionError}
                  onClick={() =>
                    sessionError ? refresh() : void load(archivePage?.nextBefore ?? undefined)
                  }
                >
                  {t.retry}
                </button>
              )}
            </div>
          )}
          <div id="game-notice" role="status">
            {notice && <p className="notice">{t[notice as keyof Messages] ?? notice}</p>}
          </div>
          {fallbackShare && (
            <textarea
              className="share-fallback"
              aria-label={t.share}
              aria-describedby="game-notice"
              readOnly
              value={fallbackShare}
              onFocus={(e) => e.target.select()}
            />
          )}
        </section>
        {game && !archiveList && !builder && <Clues game={game} locale={locale} t={t} />}
        {!archiveList && <Tips t={t} />}
        <div className="below-game">
          {game?.mode === "daily" && !builder && (
            <p className="countdown">
              {t.nextDaily} <strong>{countdown}</strong>
              <small>00:00 UTC</small>
            </p>
          )}
        </div>
      </main>
      <footer>
        <span>
          {catalogSize !== null && `${catalogSize} ${t.catalog} · `}
          {tmdbData ? t.mixedData : t.openData}
        </span>
        <div className="tmdb-credit catalog-credit">
          <a href="https://www.themoviedb.org" target="_blank" rel="noreferrer">
            <img src="/tmdb.svg" alt="TMDB" width="72" height="10" />
          </a>
          <p>This product uses the TMDB API but is not endorsed or certified by TMDB.</p>
        </div>
      </footer>
      {showHelp && <HelpDialog t={t} onClose={() => setShowHelp(false)} />}
      {showStats && (
        <StatsDialog
          account={player ? { state: accountStats, onRetry: loadAccountStats } : undefined}
          records={records}
          t={t}
          storageKey={storageKey}
          onImport={setRecords}
          onClose={() => setShowStats(false)}
        />
      )}
    </>
  );
}
