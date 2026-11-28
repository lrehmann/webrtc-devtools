# Changelog

## 1.1.2 — 2026-11-27

- Show browser-reported `.local` aliases when both sides match the selected ICE route and the address is unavailable in stats.

## 1.1.1 — 2026-11-27

- Enabled data-channel payload previews by default.
- Added bounded hex previews for Blob messages and a Show messages shortcut on the demo.
- Clarified when selected endpoint addresses are unavailable.

## 1.1.0 — 2026-11-27

- Added a Connections view and structured JSON summaries for selected ICE endpoints.
- Added four live loopback modes covering audio, video, and data channels separately and together.
- Expanded browser tests to verify endpoint reporting and the expected traffic in each mode.

## 1.0.0 — 2026-11-27

Initial release of WebRTC DevTools.

- Self-contained bookmarklet and minified script, plus readable source.
- Floating stats, messages, events, and SDP views.
- Native peer and channel discovery, manual attachment, and document-start use.
- Full captured-state JSON export with raw stats, current SDP, and ICE details.
- Bounded, optional text/hex previews and explicit retention metadata.
- Local loopback demo, static installer, reproducible build, and tests.

See [testing evidence](docs/TESTING.md) for the browser environments actually validated.
