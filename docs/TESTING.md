# Validation record

**WebRTC DevTools 1.1.2**, checked **27 November 2026**

## Results obtained

| Check | Result |
| --- | --- |
| JavaScript syntax and reproducible minified build | Passed |
| Node regression suite | **40 / 40 passed** on Node.js 23.11.0 |
| Installed Google Chrome 158.0.8127.37 | Full 1.1.2 suite passed and showed native aliases in all four modes |
| Installed Firefox 161.0 | All four 1.1.0 modes passed using the generated bookmarklet |
| Installed Opera 140.0.6074.36 | All four 1.1.0 modes passed |
| Installed Safari 27.2 | All four 1.1.0 modes connected in a private window and showed selected routes |
| Installed DuckDuckGo 1.217.0 | All four 1.1.0 modes passed in a Fire Window. The first data-only attempt timed out during ICE gathering and passed on retry |
| Playwright Chromium 151.0.7922.34, Firefox 153.0, and WebKit 26.5 | Full 1.1.2 suite passed in all three. Chromium and WebKit showed native aliases. Firefox used the candidates available in stats |

Tests ran on macOS arm64. Chrome and WebKit in the data-only demo left selected-candidate address fields empty or null while reporting ports. Firefox reported mDNS aliases for several host candidates. Safari withheld addresses in the private-window run while reporting the candidate type, port, and protocol. Native bookmark-bar installation and mobile browsers were outside this test run. Real TURN relay and server-reflexive connections require a separate network setup. Unit tests cover relay, IPv6, mDNS, and withheld-address cases.

## Regression coverage

The Node suite uses deterministic browser/RTC fixtures. It verifies the wrapper contract and calculations; it does not simulate a complete WebRTC transport.

- Native constructor semantics, subclassing, cached constructors, and repeat activation.
- Existing peer/channel attachment and original Promise identity.
- Exactly-once native `send()` invocation, argument identity, return values, and exceptions.
- Application `onmessage` preservation.
- Default-on previews, UTF-8 and binary prefixes, leading U+FEFF preservation, typed-array byte offsets, and bounded Blob reads. Disabling capture keeps earlier previews and skips previews for future messages.
- Rendering untrusted message strings as text.
- Complete SDP, ICE address fields, page context, **600 raw stats records**, and nested browser-specific fields that remain intact after changes to an earlier snapshot.
- Selected ICE-pair lookup, derived endpoints in JSON, and clear labels for mDNS and unavailable addresses. A native `.local` alias is used only when it matches the same stats route.
- Timestamp-based bitrate, interval loss, milliseconds conversion, negative cumulative loss, repeated timestamps, and counter resets.
- Stop without closing connections, preserving later wrappers, and ignoring late stats results after stop.
- Document-start panel mounting, capture-state preservation after remount, stable SDP rendering, and clean failure on a nonwritable API namespace.

## Browser coverage

The full suite covers data-only, audio-only, video-only, and combined loopback. It checks text and binary echoes, live inbound and outbound RTP from a synthetic audio tone and canvas video, and the expected absence of disabled traffic types. Each case matches the inspector's selected endpoint summaries to the browser's native ICE candidate records.

Every run also checks the demo's Show messages shortcut, default text and hex previews, asynchronous Blob previews, capture toggling, and real JSON downloads. The manual demo starts without an inspector. The suite runs the installer's complete `javascript:` URL there and confirms it can observe a new loopback connection.

The normal `npm run test:browser` command and GitHub workflow require a working data-channel echo and report any modes skipped for a missing browser API. The three automated engines listed above exercised all four modes.

## Reproduce

```sh
npm ci
npm run build
npm test
npx playwright install --with-deps chromium firefox webkit
npm run test:browser
```

Select a single installed engine:

```sh
BROWSERS=chromium npm run test:browser
```

An existing Chromium executable can be supplied using `CHROMIUM_EXECUTABLE`. Optional `CHROMIUM_ARGS` is a JSON array of launch arguments. These affect the test harness, not the bookmarklet.

For explicit API/UI coverage when a host cannot establish WebRTC transport:

```sh
BROWSERS=chromium BROWSER_SMOKE_ONLY=1 npm run test:browser
```

That mode prints **SMOKE ONLY** and deliberately excludes loopback assertions. Report it separately from a full browser-test pass. Asynchronous echo checks in the full suite have eight-second deadlines; missing browser engines and failed connection checks return a failing process exit code.

## Suggested release checks on a normal desktop

1. Open the installer and install the actual bookmark in each target browser.
2. Start the local demo, confirm text and binary echoes, and confirm changing RTP counters/rates where synthetic video is supported.
3. Enable capture; export; confirm raw native reports, candidate fields, and both SDP descriptions are present.
4. Attach to a real application before it connects, then test manual attachment to an existing peer/channel where available.
5. Stop the inspector while the application remains connected and confirm its session continues.
6. Test frame selection, bookmark URL handling, and page-specific CSP restrictions on the intended deployment sites.
