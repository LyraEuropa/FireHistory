# Changelog

All notable changes to FireHistory are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Fixed

- Date filter: a "to" date earlier than the "from" date now covers both whole days (each date keeps its own time); swapped times on a single day are reordered too.
- With content indexing turned off, the search really is limited to titles and addresses, as the page says.
- A page whose visits could not be read is retried on the next search instead of showing no visits for the whole session.
- The loading indicator no longer disappears while a newer visit load is still running.

### Changed

- Host permission narrowed from all URLs to `http://` and `https://` pages, the pages the content script captures.
- A hidden FireHistory tab no longer reloads the whole history on every visit; it refreshes once when shown again.
- List rows and the view-mode switch no longer use single-side separator lines.
- Development dependencies updated (vite 8.4.1, vitest 5.1.2, web-ext 10.9.0, with `minimatch` raised to 11.0.10 under `multimatch` for GHSA-g3hv-75wg-m249 and GHSA-c859-jr93-m5j4).
- The end-to-end check no longer relies on fixed waits, fails instead of hanging when Firefox stops, and checks that a page visited in a private window is never indexed.

## [0.1.0] - 2026-11-11

### Added

- Full-tab history page: grouping by date, site or visit count, timeline, date and time range, full-text search in titles, addresses and captured page content.
- Single-page view of all visits of a page, multi-selection and deletion.
- Visits kept in the extension's local database between openings.
- Toolbar button and `Alt+Shift+H` shortcut.
