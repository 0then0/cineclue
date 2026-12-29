# Changelog

Notable user-facing and contributor-facing changes are recorded here. Release tags identify
published versions; unreleased changes do not imply a production deployment.

## [Unreleased]

### Added

- See which Archive puzzles are unplayed, in progress, solved or out of guesses. Resume a puzzle by date or jump to the newest unplayed one across all pages.
- Share a spoiler-free result as a grid or a screen-reader-friendly text summary of each guess in all four game modes.
- Play through a themed Unlimited collection without repeats. Guests and signed-in players can resume their guesses and hints separately for each collection and difficulty.
- Track completed games and wins. Once you finish a round or a remaining film becomes unavailable, you can start a new round.

## [0.7.0] - 2026-12-21

### Added

- Challenges created from Unlimited now show both players' results side by side once the invited player finishes. The comparison stays available after a reload.

### Changed

- Refreshed the CineClue logo and typography, moved search above game settings and made comparisons wrap on narrow screens while keeping large posters and portraits.
- Updated the Daily screenshot in both READMEs.

## [0.6.0] - 2026-12-05

### Added

- Challenge a friend to the same mystery film from a finished Unlimited game. Your friend starts with a fresh set of guesses and your result stays available.
- Share a spoiler-free link in the browser or Telegram Mini App. If clipboard access is denied, the link is selected for manual copying.

## [0.5.0] - 2026-12-02

### Added

- Telegram accounts share completed Daily history, streaks and guess distribution across the website and Mini App. Local history and JSON transfer remain available in Statistics.
- Added PostgreSQL 19 to the compatibility matrix alongside versions 16–18. Docker Compose still defaults to PostgreSQL 18.

### Fixed

- Account statistics refresh when the final Daily guess returns after navigation. The current streak updates at UTC midnight even with Statistics open in Archive.
- The standalone API starts with Node.js 24 native TypeScript type stripping.

## [0.4.0] - 2026-11-27

### Added

- Play Daily and open spoiler-free Challenge links in the Telegram Mini App. Sign in with the same Telegram account on the website and in the Mini App to continue today's Daily. Guest play remains available.
- API logs identify the stage of a failed Telegram sign-in and the names of rejected ID token claims without recording token values or profile data.

### Fixed

- Website sign-in accepts Telegram profile IDs sent as decimal strings.
- The theme picker stays visible and separate from the language picker on mobile screens.

## [0.3.0] - 2026-11-22

### Added

- Play saved Daily puzzles from past UTC dates in Archive. Resume guesses, hints and completed games separately from Daily statistics, streaks and history exports.

## [0.2.0] - 2026-11-21

### Added

- Export completed Daily games from Statistics and import them in another browser. Preview new dates, matches and conflicts before importing.

### Fixed

- Daily guesses now include the session ID in the JSON body so submissions work through proxies that strip `If-Match`. Older clients can still use the header, and the API still rejects stale games.

### Changed

- Standardized repository line endings, editor settings and ignored local files.
- Added structured bug, feature and data correction reports and a pull request template.
- Updated contributor, conduct and security guidance and linked the hosted application.
- Added CI cancellation for superseded runs and a per-job timeout. Production deployment and database operations remain manual.

## [0.1.0] - 2026-10-23

### Added

- Daily film puzzles with eight attempts, a shared answer and a reset at 00:00 UTC.
- Unlimited play with three difficulty levels, 42 collections and session restoration.
- Shareable film challenges and spoiler-free result sharing.
- A bundled catalog of 10,000 films with translated, original and alternative title search.
- Visual comparisons with posters, portraits, studio logos, flags and match indicators.
- Two hints, unlocked after three and seven unsuccessful guesses.
- English, Russian, Spanish, German, French, Japanese and Brazilian Portuguese interfaces.
- Responsive layouts, keyboard search, light and dark themes and local Daily statistics.
- Docker development setup, PostgreSQL 16–18 support and manual Netlify + Neon deployment.

[Unreleased]: https://github.com/0then0/cineclue/compare/v0.7.0...HEAD
[0.7.0]: https://github.com/0then0/cineclue/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/0then0/cineclue/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/0then0/cineclue/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/0then0/cineclue/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/0then0/cineclue/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/0then0/cineclue/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/0then0/cineclue/releases/tag/v0.1.0
