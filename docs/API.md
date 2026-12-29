# HTTP API

The application exposes a same-origin JSON API under `/api`. The HttpOnly `cineclue_visitor` cookie identifies the guest game. Telegram sign-in issues a separate Secure, HttpOnly, SameSite=Lax `__Host-cineclue_session` cookie. Both entry points use the same CineClue session model. Signing out revokes the authenticated cookie and restores the guest state in that client.

Session and search responses use `Cache-Control: no-store`. Media metadata uses `Cache-Control: private, max-age=900` in addition to the application caches described in [data and media](DATA.md#images-and-caching).

## Player session

- `GET /session` establishes the visitor cookie and returns `{ "telegramBot": null, "player": null, "guestDaily": false }` for a guest when Telegram is disabled. With Telegram configured, `telegramBot` is the bot username. A signed-in `player` has an opaque `key` and `expiresInMs`. `guestDaily` indicates that this client has a separate guest Daily with guesses today.
- `POST /auth/telegram/start` accepts `{ "returnTo": "/challenge" }` and returns the authorization `{ "url": "..." }`. Navigate to that URL in the browser. The server stores a 10-minute login attempt with S256 PKCE, state, nonce and an allowed return path. A separate Secure HttpOnly cookie binds the attempt to the browser.
- `GET /auth/telegram/callback` claims the attempt once, exchanges the code and verifies the signed ID token. It issues a session only while the claimed attempt is current for the browser. It redirects with HTTP 303 and `telegram=signed-in`, `telegram=cancelled` or `telegram=failed`.
- `POST /auth/telegram/mini-app` accepts `{ "initData": "<raw Telegram.WebApp.initData>" }` after the player chooses to sign in. The server validates the bot HMAC and a 10-minute freshness window, then returns the player session with a `miniAppProof` for the current WebView.
- `POST /auth/telegram/mini-app/resume` accepts the same body. Call it when `GET /session` with `X-CineClue-Mini-App: guest` returns `resumeMiniApp: true`. The server checks fresh `initData` against the account on the existing cookie. A different account, stale launch or missing session returns the guest view. A matching launch also returns `miniAppProof`.
- `POST /auth/logout` accepts `{}` and returns the guest session view. Authenticated CineClue sessions expire after 14 days and can be revoked independently on each client.

Mini App requests send `X-CineClue-Mini-App: guest` before sign-in or `X-CineClue-Mini-App: <miniAppProof>` for the lifetime of the loaded page. The proof works together with the Mini App session cookie. Site requests omit that header and use website sessions. Player-sensitive requests can add `X-CineClue-Player` with the current opaque key or `guest`. A mismatched session returns `409 session_changed` so clients can discard stale game state. These authentication endpoints require [Telegram configuration](TELEGRAM.md).

## Daily

- `GET /daily` creates or resumes the current UTC Daily session for the guest browser or verified Telegram player. Both Telegram login flows use the same current Daily for that player.
- `GET /daily/stats` returns the verified Telegram player's completed Daily history, most recent UTC date first. The response is `{ "records": [{ "date": "2026-10-21", "won": true, "attempts": 2 }] }`, with one record per puzzle date. The endpoint returns `401 telegram_sign_in_required` for guests and uses `Cache-Control: no-store`.
- `POST /daily/guess` submits `{ "movieId": "Q25188", "gameId": "<session UUID>" }`. The session ID comes from `GET /daily`; missing or outdated identity is rejected with `409 daily_expired`. For older clients, a quoted `If-Match` session ID is still accepted when `gameId` is absent. When both are present, `gameId` takes precedence. It returns the updated session.

The session ID prevents a tab from submitting yesterday's guess into today's puzzle. A stale session ID returns `409 daily_expired`; a malformed JSON `gameId` returns `400 invalid_input`.

## Archive

- `GET /archive` lists up to 30 saved puzzle dates strictly before the current UTC day, most recent first. When `nextBefore` is a date, pass it as `?before=YYYY-MM-DD` to fetch dates strictly earlier than that cursor.
- `POST /archive/{date}` accepts `{}` and returns the visitor's archive session. Opening the same date again restores that session, including completed results. The date must already have a saved Daily puzzle and be earlier than today in UTC.
- `POST /archive/{date}/guess` submits `{ "movieId": "Q25188", "gameId": "<session UUID>" }` and returns the updated archive session.
- `POST /archive/{date}/hints` submits `{ "kind": "decade", "gameId": "<session UUID>" }` and returns the updated archive session with the redeemed hint.

The list uses the same visitor cookie and, when signed in, Telegram identity as the archive game. It uses `Cache-Control: no-store`, creates no game sessions and contains no movie data, hints or session IDs. This example shows an archive with two puzzles.

```json
{
  "dates": ["2026-10-21", "2026-10-18"],
  "nextBefore": null,
  "progress": {
    "2026-10-21": { "status": "started", "attempts": 2 },
    "2026-10-18": { "status": "unplayed", "attempts": 0 }
  },
  "nextUnplayed": "2026-10-18"
}
```

`progress` covers only the returned dates. Zero guesses means `unplayed`, even after opening a puzzle. A game with guesses is `started` until it ends as `won` or `lost`. `attempts` counts submitted guesses. `nextUnplayed` is the newest saved past date with zero Archive guesses across all pages, independent of `before`. It is `null` when every puzzle has guesses or the archive is empty. An empty archive returns `dates: []`, `progress: {}` and both date pointers set to `null`.

Dates use the calendar format `YYYY-MM-DD`. Archive moves require a session owned by this visitor for the requested date and mode. A mismatched session returns `404 not_found`. Opening today, a future date or a date with no puzzle returns `404 archive_unavailable`. Archive sessions remain playable after 00:00 UTC. Daily and Archive keep separate progress even for the same puzzle.

## Unlimited

- `POST /unlimited` creates a game with `{ "difficulty": "normal", "pack": "popular" }`. Both fields have defaults. Returns 201 and a session.
- `GET /unlimited/{game_id}` resumes an owned session.
- `POST /unlimited/{game_id}/guess` accepts `{ "movieId": "Q25188" }` and returns the updated session.

Ordinary Unlimited excludes the visitor's last 20 ordinary Unlimited targets across all packs and difficulties. If that leaves no choice, it avoids only the latest target when possible. Collection rounds have separate history.

### Collection rounds

`POST /unlimited/round` opens or resumes a themed collection for this visitor. Both fields are required. Use a pack from `GET /packs` other than `popular`, and `easy`, `normal` or `hard`. Guests use the visitor cookie. Signed-in play has the same client and player scope as ordinary Unlimited. Each pack and difficulty has independent progress.

```json
{ "pack": "scorsese", "difficulty": "easy" }
```

The first open saves the eligible film IDs from `Catalog.candidates()` and starts one random game. Reopening returns the latest game, including guesses, hints or its finished result. The response is HTTP 200 with an Unlimited session and a `round` object like this one.

```json
{ "pack": "scorsese", "completed": 5, "total": 21, "wins": 3, "status": "active" }
```

Use the regular session read, guess, hint and Challenge routes. Only a win or an eighth miss counts as completed. Session responses never include the remaining list or future order. To advance, send the same pack and difficulty with an action referencing the session you just finished.

```json
{
  "pack": "scorsese",
  "difficulty": "easy",
  "action": { "kind": "next", "gameId": "<session UUID>" }
}
```

- `active` allows `next` after a result. The server draws uniformly from the unplayed films in the saved set. Changes to pack rules do not change that set.
- `complete` keeps the final result and score. Opening or requesting `next` does not start another game.
- `blocked` stops play if any unfinished film is missing from the catalog. Guesses and hints on a stopped playing session return 409 `round_blocked`. The unavailable film is not identified.
- Only `complete` or `blocked` accepts `"kind": "restart"` with the latest game ID to start a fresh round from the current catalog. An empty selection returns 422 `no_candidates` without losing the previous result.

Concurrent opens and repeated or inapplicable actions return the same latest session. An action without an existing round for this visitor and selection returns 404. A repeated final guess returns 409 `game_finished` and leaves the score unchanged.

## Challenges

- `POST /challenges` accepts either `{ "movieId": "Q25188" }` for a selected film or `{ "gameId": "<UUID>" }` for a completed Unlimited game. Both return 201 with `{ "id": "<UUID>", "path": "/challenge/<UUID>" }`.
- `GET /challenges/{id}` creates or resumes this visitor's session for the challenge.
- `POST /challenges/{id}/guess` submits `{ "movieId": "Q25188" }`.

With `gameId`, the server copies the film, outcome and guess count from the current visitor's finished Unlimited game. A missing, foreign, unfinished or non-Unlimited game returns 404 `not_found`. Supplying both IDs or any result fields returns 400 `invalid_input`.

Only a completed Challenge created from Unlimited includes `authorResult` in the final guess and subsequent session reads, for example `{ "won": true, "attempts": 3 }`. It is absent while that visitor is playing and for selected-film and legacy invitations. Solving beats running out of guesses, even on guess eight. Fewer guesses wins between two solves. Equal solves or two losses are a tie.

The website URL `/challenge/<UUID>` and Telegram payload `challenge_<UUID>` contain the same opaque challenge ID. Guest and signed-in progress is scoped to the client. Shared previews display generic CineClue metadata.

## Hints

`POST /games/{game_id}/hints` redeems hints for Daily, Unlimited and Challenge. Archive uses the date-specific endpoint above. Both accept a `kind` of `genres`, `actor`, `decade` or `filmography` and return the updated session. One use unlocks after three misses and another after seven. A winning attempt is not a miss. Unused uses carry over within a game; each kind can be redeemed once.

Closing a chooser does not spend a use. A kind with insufficient source data is unavailable. Filmography excludes the target itself. Redemption is serialized with guesses and other hint requests, and finished or expired games reject new hints.

## Catalog and media

- `GET /movies/search?q=...` returns `{ "movies": [...] }` with up to ten public film references. Queries contain 2–160 characters. Exact titles, title prefixes and exact phrases rank first, followed by titles matching all meaningful query words regardless of order or common Russian/English function words. The final word may be incomplete. Fuzzy character matching remains a fallback for typos. Each translation and alias is matched independently; popularity breaks relevance ties.
- `GET /packs` returns localized collections, eligible counts by `easy`/`normal`/`hard`, catalog size and data-source identifiers. A collection's `count` is its hard-difficulty target count. Counts describe playable targets rather than all searchable films. Collection categories include `genre`, `country`, `era` and `director` (`all` for the complete catalog). Country rules match any production country in `countryIds`, including co-productions.
- `GET /media/{movie_id}` returns optional poster, portrait and studio-logo metadata (keyed by canonical entity ID), plus country ISO codes for a known film. Provider credentials are never included.
- `GET /health` checks database connectivity and reports catalog size.

## Session responses

A session includes `id`, `mode`, `date`, `difficulty`, `maxAttempts`, `status`, `guesses` and `hints`. Daily sessions also include `nextPuzzleAt`. The maximum attempt count is eight. Status is `playing`, `won` or `lost`.

`answer` appears only for a won or lost game. Unfinished responses contain no target ID or complete target record. Public movie references contain only `id`, `title`, `titles`, `originalTitle` and `releaseYear`.

Each guess contains seven comparisons. Numeric values describe the guess, with a direction toward the target. Set `values` and `matches` contain only guessed entities and their actual intersection. Hint state contains `unlocked`, `remaining`, `nextUnlock`, available kind identifiers and redeemed contents in `used`.

The server checks ownership on session reads and mutations. It does not accept client-supplied film attributes, results or attempt counts. Completed games remain readable; additional guesses return 409.

## Request limits and errors

Mutation bodies must be JSON objects without extra keys. The limit is 4096 bytes, or 8192 for the Mini App sign-in and resume endpoints. Foreign `Origin` and `Sec-Fetch-Site: cross-site` POST requests are rejected. There is no wildcard CORS policy.

The shared database-backed limit allows 60 mutations per remote IP per minute. A rejected request returns `429 rate_limited` and `Retry-After: 60`. GET requests do not consume this quota. Netlify Functions use the platform-provided `context.ip`; client-supplied forwarding headers cannot choose the quota identity. See [deployment](DEPLOYMENT.md#proxy-identity-and-request-limits) for proxy identity and edge limits.

Errors use `{ "error": "code" }`:

- **400:** `invalid_input`, `invalid_json`.
- **401:** `telegram_invalid`, `telegram_init_expired`, `telegram_sign_in_required`.
- **403:** `invalid_origin`.
- **404:** `not_found`, `archive_unavailable`.
- **405:** `method_not_allowed`.
- **409:** `daily_expired`, `already_guessed`, `game_finished`, `round_blocked`, `hints_locked`, `hint_used`, `session_changed`.
- **413:** `body_too_large`.
- **415:** `json_required`.
- **422:** `unknown_movie`, `no_candidates`, `hint_unavailable`.
- **429:** `rate_limited`.
- **500:** `internal_error`.
- **503:** `catalog_unavailable`, `client_identity_unavailable`.

Internal stack traces are logged server-side and are not returned to clients.

## Genre comparisons

The genre cell compares base TMDB genres. New comparison objects can include `genres.subgenres` with only the guessed film's curated subgenres and matching values, plus `genres.subgenresComparable`. A false value means there is insufficient data for comparison, not a confirmed difference. Subgenres do not alter the seven-cell share format. Older stored comparisons remain valid without these optional fields.
