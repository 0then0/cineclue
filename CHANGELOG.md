# Changelog

Notable user-facing and contributor-facing changes are recorded here. Release tags identify
published versions; unreleased changes do not imply a production deployment.

## [Unreleased]

### Added

- Play themed Unlimited collections without repeats. Each collection and difficulty saves your game, hints and wins, including for guests. See the final score and start another round when you choose.
- Challenge a friend to the same mystery film from a finished Unlimited game with a spoiler-free link. Friends see both results side by side only after finishing their Challenge.
- Telegram accounts share completed Daily history, streaks and guess distribution across the website and Mini App. Local history and JSON transfer are available in Statistics.
- Added PostgreSQL 19 to the database compatibility matrix.
- Open CineClue's Daily and spoiler-free Challenge links in a Telegram Main Mini App. Use the same bot for optional website sign-in and today's account Daily. Guest play and local Daily history remain available.
- Play saved Daily puzzles from past UTC dates in Archive, with resumable progress separate from Daily statistics and history exports.
- Export completed Daily games from Statistics and import them in another browser with a conflict preview.

### Fixed

- Website sign-in accepts the Telegram profile ID when Telegram sends it as a decimal string.
- The standalone API starts with Node.js 24 native TypeScript type stripping.
- The theme picker stays visible and separate from the language picker on mobile screens.
- Daily guesses send their session identity in JSON so hosting proxies cannot consume the
  conditional header required to submit an answer. Stale games remain rejected; older clients
  using `If-Match` are still supported.

### Changed

- Updated the CineClue logo, moved search above game settings and made film comparisons wrap on small screens while keeping large posters and portraits.
- Standardized repository line endings, editor settings and ignored local files.
- Added structured bug, feature and data correction reports and a pull request template.
- Updated contributor, conduct and security guidance and linked the hosted application.
- Added CI cancellation for superseded runs and a per-job timeout. Production deployment
  and database operations remain manual.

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

[Unreleased]: https://github.com/0then0/CineClue/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/0then0/CineClue/releases/tag/v0.1.0
