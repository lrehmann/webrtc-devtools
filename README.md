# WebRTC DevTools

A self-contained WebRTC inspector that runs from a bookmark. See live connection statistics, ICE routes, SDP, and data-channel application messages without installing an extension or adding a runtime dependency.

[Install the bookmarklet](https://lrehmann.github.io/webrtc-devtools/) · [Try the live demo](https://lrehmann.github.io/webrtc-devtools/demo.html)

**Exports include the complete latest browser stats reports and current local/remote SDP, including ICE candidate addresses. Nothing is redacted by the exporter.** Message previews and the event history have the capture and retention limits described below.

This inspects the browser's WebRTC APIs. It **does not capture raw RTP, RTCP, UDP, or DTLS packets**, decrypt arbitrary network traffic, or generate PCAP files. Data-channel messages are application messages; one message can span multiple network packets. [WebRTC API reference](https://www.w3.org/TR/webrtc/) · [Statistics specification](https://www.w3.org/TR/webrtc-stats/) · [Data-channel guide](https://webrtc.org/getting-started/data-channels/)

## Install and use

1. Open the [installer](https://lrehmann.github.io/webrtc-devtools/) in your browser.
2. Drag **WebRTC DevTools** to your bookmarks bar. To install manually, expand **Copy the bookmarklet manually**, copy the complete line, and paste it into a new bookmark's URL field. Include `javascript:`.
3. Open the page you want to inspect and click the bookmark **before starting its call or creating its connection**.
4. Start the call, stream, or data-channel session. The overlay updates approximately once per second.
5. Use **Messages**, **Events**, and **SDP** to inspect the session, or **Export JSON** to download the captured state.

Do not reload the page after activation: navigation removes the hooks. Run the bookmark again to reopen a hidden or removed panel. The bookmark is idempotent while its inspector is active.

Paste the code into the bookmark's URL field. Browsers may strip `javascript:` or search for the text when pasting into the address bar.

For offline installation, extract the [release ZIP](https://github.com/lrehmann/webrtc-devtools/releases/latest) and open `index.html`.

### Already connected?

The browser does not provide a public enumeration API for every live peer connection. If the application exposes one, attach it from that frame's console:

```js
__webrtcDevTools.attach(window.pc);
```

Attach an existing data channel separately to receive its future incoming-message events:

```js
__webrtcDevTools.attachChannel(window.dc, window.pc);
```

Use your application's actual variables in place of `pc` and `dc`. These examples do not search for instances. An old peer can also be discovered when the app next calls an instrumented prototype method, but that is not guaranteed. Existing channels cannot be enumerated through a peer connection.

### Connections created immediately on page load

A bookmarklet cannot arrange its own execution before the next navigation. For an application you control, load the readable or minified script **before** the application scripts:

```html
<script src="/debug/webrtc-devtools.min.js"></script>
<script src="/app.js"></script>
```

For automated debugging, install the script at document start:

```js
await context.addInitScript({ path: 'dist/webrtc-devtools.min.js' });
const page = await context.newPage();
await page.goto('https://your-test-app.example');
```

Another option is to pause at a DevTools breakpoint before the app constructs its first peer connection, execute the contents of `dist/webrtc-devtools.min.js` in that frame's console, and resume. Copy JavaScript without the `javascript:` prefix when using the console.

## What it shows

| View | Information |
| --- | --- |
| Stats | Peer, ICE, and signaling state; per-stream RTP bytes/packet totals and interval bitrate; received cumulative loss and estimated interval loss; jitter; media RTT when reported |
| Connections | Local and remote addresses, ports, candidate types, and protocol for each selected ICE route. Shows ICE and DTLS state, round-trip time, and reported ICE server information when available |
| Data channels | Label, protocol in exports, ready state, observed sends accepted locally, and observed incoming messages |
| Messages | Direction, timestamp, channel, payload type, byte size where measurable, and a text or hex preview by default |
| Events | Peer/channel discovery, connection state changes, negotiation calls, track events, and channel lifecycle |
| SDP | Current local and remote session descriptions, without redaction |
| JSON export | Full latest native stats reports, all derived metrics, current SDP, page URL/origin/title, channel summaries, and retained events |

Unavailable metrics display `—`, not zero. Bitrate requires two valid samples. ICE RTT and media RTT are separate measurements; neither is an end-to-end application latency measurement. RTP bitrate excludes IP/UDP/other transport headers. See [technical notes](docs/TECHNICAL-NOTES.md) for the calculations and source references.

The **Connections** tab shows the endpoints selected by ICE for media and data. Browsers can omit the address for privacy while still reporting the port, candidate type, protocol, or round-trip time. If the browser separately supplies a `.local` hostname for the same selected route, the inspector shows it as an mDNS alias. A relay address identifies a TURN relay. The raw JSON includes every candidate record available to the page. [Candidate address statistics](https://www.w3.org/TR/webrtc-stats/#dom-rtcicecandidatestats-address) · [Selected ICE candidate pair](https://www.w3.org/TR/webrtc/#dom-rtcicetransport-getselectedcandidatepair)

## Controls and retention

- **Capture payload previews:** on by default. Open **Messages** to see UTF-8 text and hexadecimal binary previews for data-channel traffic. Turning capture off stops previews for future messages and keeps earlier previews.
- **Export JSON:** includes the complete captured snapshot, with no redaction switch. The inspector does not upload it.
- **Clear events:** removes the retained event log and previews. It keeps peers, channels, counters, and the latest stats.
- **Hide:** hides the panel and continues observing. Run the bookmark again to reopen it.
- **Stop:** removes the inspector's listeners, timer, panel, and owned hooks. It does not close your connections or channels. The last capture remains accessible through `snapshot()`; rerunning the bookmark starts a new inspector session.

| Limit | Behavior |
| --- | --- |
| 32 observed peers | Further peers are not tracked in that inspector session; a limit event is recorded |
| 128 observed channels | Further channels are not tracked; a limit event is recorded |
| 300 retained events | The oldest event is replaced; `eventsDropped` records the count |
| 100 displayed events | The Messages/Events tabs display the newest matching 100; export contains the full retained ring |
| 1,024 bytes per payload preview | Larger messages have `truncated: true`; the preview is a prefix, not a complete message archive |
| Blob payloads | The same hex prefix is read asynchronously. When the read fails or all 16 preview slots are busy, size and format are still recorded |
| Text larger than 65,536 UTF-16 code units | Character count and optional prefix retained; `bytes: null` avoids a full size-calculation pass |
| Stats | Every record from the latest successful native `getStats()` report is retained; historical raw reports are replaced |

The export contains **all currently retained data**, not every historical sample or uncaptured payload. `sampledAt`, `capturedAt`, `limits`, `payloadCapture`, `eventsDropped`, and individual `truncated` flags make those boundaries inspectable. Enabling payload capture cannot recover earlier message contents.

Exports can contain addresses, SDP ICE credentials, channel labels, full page URLs, and captured application data. Nothing is anonymized. This is a local debugging tool running in the page's JavaScript realm, not a protected environment for secrets from that page.

## Try the live demo

Open the live demo, choose **Audio, video, and data**, **Data channel only**, **Audio only**, or **Video only**, and click **Start loopback**. The page loads the inspector automatically. Allow a few seconds for the connection and stats samples. If the panel covers the controls, click **Hide**, operate the demo, then click **Show inspector**. [Live demo](https://lrehmann.github.io/webrtc-devtools/demo.html)

To verify your installed bookmark, open [Test your saved bookmark](https://lrehmann.github.io/webrtc-devtools/demo.html?bookmarklet=1). Click your saved **WebRTC DevTools** bookmark to open the inspector, then click **Start loopback**.

The demo connects two real peer connections inside the same tab. It can send a synthetic audio tone, animated canvas video, and text or binary data-channel messages. It uses `iceServers: []` and runs without camera or microphone access or any external signaling, STUN, or TURN service. Browser and network policies can affect loopback.

Send text or binary and click **Show messages** to see previews in both directions. A single demo send creates observations at both endpoints, so the same logical message appears as a send and a receive, plus its echo.

## Console API

```js
const rtc = window.__webrtcDevTools;

rtc.attach(pc);                 // Returns the peer's inspector ID, or null if stopped/full.
rtc.attachChannel(dc, pc);      // Peer argument is optional; returns the channel ID.
rtc.setPayloadCapture(false);  // Keeps future payloads out of the event log.
rtc.snapshot();                // Plain serializable object; includes SDP and raw reports.
rtc.export();                  // Downloads that snapshot as JSON.
rtc.show('messages');          // Reopens the panel on Messages.
rtc.clear();                   // Clears events/previews, keeping counters and stats.
rtc.stop();                    // Detaches; leaves the application's connections running.
rtc.active;                    // false after stop().
rtc.version;                   // Release version.
```

`attach()` expects a peer from the current frame. Incoming messages on old or negotiated channels require `attachChannel()` if that channel was not observed at creation. An outgoing call through the patched `RTCDataChannel.send()` can discover an otherwise unknown channel, initially without a peer association.

`snapshot()` reads the latest stats sample. Raw reports are in `snapshot().peers[i].stats`, descriptions in `snapshot().peers[i].sdp`, and selected ICE endpoint summaries in `snapshot().peers[i].transports`. The transport entries include `localEndpoint` and `remoteEndpoint` when the browser reports the corresponding candidates. A `.local` fallback appears separately as `mdnsHostname` with `addressSource: "selected-ice-transport"`.

## Browser support and scope

The implementation targets current desktop Chrome/Chromium, Edge, Firefox, and Safari using standard `RTCPeerConnection`, `RTCDataChannel`, and promise-based `getStats()` APIs. No `chrome.*` or other extension API is used. The core stats API is widely available, but the fields reported by individual browsers differ. [MDN compatibility reference](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/getStats)

The validation record lists the desktop browsers, versions, and traffic modes tested. [Browser test results](docs/TESTING.md)

Known boundaries:

- Hooks apply to the **current frame only**. Other frames have separate globals; cross-origin frames cannot be inspected from the parent through ordinary page JavaScript.
- Previously cached constructors/methods can bypass some discovery. Methods saved before instrumentation can bypass a wrapper entirely.
- Data channels transferred to a worker are outside this frame's observation. WebSockets, WebTransport, HTTP signaling, and non-browser/native traffic are not inspected.
- Content Security Policy, browser-internal pages, extension stores, managed policies, or blocked script execution may prevent the bookmarklet or its styling from running.
- The inspector uses Shadow DOM for style isolation and text nodes for untrusted content. It cannot guarantee compatibility with pages that deliberately freeze or replace browser APIs.
- Reading stats and instrumenting APIs adds work and changes function identity. Native arguments, return values, Promise identity, and thrown exceptions are preserved by the wrappers; this is still instrumentation.
- Stop restores a property only while it still contains the inspector's wrapper, preserving any later wrapper installed by the application or another tool.

## Build and verify

The development commands require Node.js 20 or later. To serve the demo from a local checkout, run `npm run serve` and open `http://127.0.0.1:8080/demo.html`.

```sh
npm ci
npm run build
npm test

# Optional real-browser integration tests; installs development-only browser engines.
npx playwright install --with-deps chromium firefox webkit
npm run test:browser
```

The browser test runner checks a real loopback connection. A missing engine or a failed connection fails the normal test run. See [TESTING.md](docs/TESTING.md) for the explicitly limited smoke-test mode.

The build uses Terser to compress/mangle JavaScript, adds explicit `void` completion, percent-encodes the bookmark URL, and generates the static installation page. It uses no `eval`, decompressor, remote script loader, or runtime package. `dist/build-info.json` records exact byte sizes and SHA-256 hashes. Rebuild and commit `dist/` and `index.html` whenever source or installer content changes.

## Repository files

| File | Purpose |
| --- | --- |
| `src/inspector.js` | Readable source of the entire runtime |
| `dist/webrtc-devtools.min.js` | Minified console-paste / script version |
| `dist/webrtc-devtools.bookmarklet.txt` | Complete one-line `javascript:` bookmark URL |
| `dist/webrtc-devtools.js` | Readable distribution copy |
| `dist/build-info.json` | Build byte counts and checksums |
| `index.html` / `index.template.html` | Built installer / editable installer template |
| `demo.html` | Real local WebRTC loopback and synthetic video demo |
| `scripts/` / `test/` | Build, local server, browser harness, and unit tests |
| `docs/TECHNICAL-NOTES.md` | Shareable technical writeup and architecture |
| `docs/TESTING.md` | Validation evidence and browser qualification |
| `.github/workflows/ci.yml` | Build and test workflow |

## License and inspiration

[MIT](LICENSE). Independent implementation inspired by the inspection workflows of [WebRTC Inspector](https://chromewebstore.google.com/detail/webrtc-inspector/mkfhlnakkjdmoofccmabhmnplmlglngb) and [RTC Inspector](https://chromewebstore.google.com/detail/rtc-inspector/hjbcihpkkbganmcodljgbpgodkbmjnmm). No extension code is bundled or required. The second listing was unavailable during research, so this project does not claim feature parity with it.
