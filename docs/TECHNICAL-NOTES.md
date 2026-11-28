# WebRTC DevTools: inspection from a bookmark

WebRTC DevTools is a small, self-contained debugging tool for the JavaScript side of WebRTC. Activate a bookmark on the page you are developing, create a peer connection, and inspect the session through a floating panel. The same code can run as a script before your app or at document start in a test harness.

The useful boundary is the browser API. A bookmarklet can observe connection behavior, read statistics, and inspect data-channel messages. It cannot become a general packet sniffer. Building around that boundary makes the tool portable and its output interpretable.

## Messages, statistics, and packets are different objects

`RTCPeerConnection.getStats()` returns records describing the connection and its transports. These are statistical reports, not packet payloads. `RTCDataChannel.send()` and its corresponding `message` event expose application messages. A transport may fragment, retransmit, or combine underlying work without changing the application's message boundaries. [WebRTC 1.0](https://www.w3.org/TR/webrtc/) · [WebRTC.org data channels](https://webrtc.org/getting-started/data-channels/)

The separate encoded-transform APIs operate on encoded audio/video frames. That is another useful inspection layer, but it is not a raw RTP/UDP capture API and is outside this project. [WebRTC Encoded Transform](https://www.w3.org/TR/webrtc-encoded-transform/)

The panel therefore labels its measurements precisely:

- **RTP packet totals** are the counters reported by the browser.
- **Send accepted** means the application's `send()` call returned successfully; it does not prove remote delivery.
- **Received** means a `message` event was observed on an attached channel.
- **Payload preview** is a bounded prefix of an application message, recorded only when enabled.

If you need packet arrival times, RTP headers, sequence-number traces, or a PCAP, use browser diagnostic facilities or a network capture tool appropriate to the transport. An exported JSON file from this inspector should not be relabeled as a packet capture.

## Instrumentation lifecycle

The runtime installs a `Proxy` around the current frame's `RTCPeerConnection` constructor. The construction trap delegates through `Reflect.construct()` and observes the resulting object. Native prototypes and static members remain reachable, and subclass construction follows the requested `newTarget`.

Selected peer prototype methods are wrapped as a second discovery route: offer/answer creation, description changes, ICE candidate addition, channel creation, track/transceiver changes, ICE restart, stats requests, and close. This can catch a peer constructed through a cached constructor, or an old peer used after activation. It cannot recover every existing object or a method call made through a pre-cached native function.

The data-channel send wrapper calls the original exactly once. Observation happens after successful return. If the native call throws, the original exception propagates and no successful-send event is recorded. Incoming messages use `addEventListener`; the application's `onmessage` property is untouched. Unknown payload objects are not coerced a second time.

Inspector bookkeeping is guarded so an observation failure does not replace an application's result. Wrappers return the original value, including the same native Promise object. They do not rewrite messages, renegotiate sessions, replace tracks, or inject test failures. The separate demo creates its own synthetic session explicitly.

On Stop, listeners and the interval are removed. Each patched property is restored only if it still equals the wrapper this instance installed. A later tool's wrapper is left intact; any retained WebRTC DevTools wrapper is inactive. Captured data remains accessible through the stopped API until the application releases it or the document is replaced.

## Sampling and derived metrics

The inspector polls approximately once per second, with at most one pending inspector stats request per peer. Browser scheduling and background throttling can change that interval. Calculations use report timestamps, not an assumed one-second tick.

For two reports with the same report ID, RTP type, and SSRC:

```text
elapsedMs = current.timestamp - previous.timestamp
deltaBytes = current.bytes - previous.bytes
bitrateKbps = 8 * deltaBytes / elapsedMs
```

This is kilobits per second because a bit per millisecond equals a kilobit per second. First samples, missing values, nonpositive time intervals, and decreasing counters produce an unavailable rate. Recreated reports do not inherit a usable baseline from a different SSRC/type.

The received-loss percentage is an interval estimate:

```text
deltaReceived = current.packetsReceived - previous.packetsReceived
deltaLost = current.packetsLost - previous.packetsLost
lossPercent = 100 * deltaLost / (deltaReceived + deltaLost)
```

It is reported only for valid nonnegative deltas and a positive denominator. The raw cumulative `packetsLost` value remains signed; late/duplicate packet accounting can make it negative or cause it to decrease. Jitter is converted from seconds to milliseconds. [Received RTP statistics](https://www.w3.org/TR/webrtc-stats/#receivedrtpstats-dict)

The ICE path follows `transport.selectedCandidatePairId` to its candidate pair and then to the local and remote candidate records. The Connections tab shows the addresses, ports, types, and protocols those records expose. It identifies mDNS hostnames and unspecified addresses and labels withheld addresses as unavailable. The selected route can include a TURN relay. A reported ICE server URL identifies the server used to gather a local candidate. [Transport statistics](https://www.w3.org/TR/webrtc-stats/#transportstats-dict) · [Candidate statistics](https://www.w3.org/TR/webrtc-stats/#icecandidate-dict)

If a stats record has no address, the inspector can display a `.local` alias reported by `RTCIceTransport.getSelectedCandidatePair()`. It compares both sides of that pair against the selected stats records by port, candidate type, and protocol. Ambiguous matches leave the address unavailable. The alias is displayed as reported, with no DNS lookup. [Selected ICE candidate pair](https://www.w3.org/TR/webrtc/#dom-rtcicetransport-getselectedcandidatepair)

The selected pair's `currentRoundTripTime` appears as **ICE RTT**. A linked remote-inbound RTP report's `roundTripTime` appears as **media RTT**. [Candidate pair statistics](https://www.w3.org/TR/webrtc-stats/#candidatepair-dict) · [Remote inbound RTP statistics](https://www.w3.org/TR/webrtc-stats/#remoteinboundrtpstats-dict)

The selected row set is deliberately small. The export preserves every record in each latest raw report, so browser-specific fields remain available for deeper investigation without expanding the overlay.

## Export fidelity and collection boundaries

Export is a serialization of the currently captured state. It does not strip SDP, candidate address fields, native report types, page URLs, or previously captured previews. The output includes current local/remote SDP and the latest full stats report for each observed peer.

Collection is bounded separately: 32 peers, 128 channels, 300 events, and 1 KiB message prefixes. The latest stats report replaces its predecessor; this is not an indefinite time-series recorder. The JSON includes capture settings, timestamps, retention limits, dropped-event counts, and preview truncation flags. A missing earlier message cannot be recovered by exporting later.

Payload previews are on by default and stay in the local inspector until cleared or replaced by newer events. Text previews use UTF-8. Typed-array previews respect `byteOffset` and `byteLength`. The inspector reads only the first 1 KiB of each eligible Blob, up to 16 reads at once. Blob previews appear when the read finishes and the event is still retained. The application's `binaryType` and message contents are preserved. Strings above the measurement limit have an unknown byte size.

No capture is transmitted by this project. The installer and runtime load no external scripts, fonts, telemetry, or styles. A user-triggered export creates a local Blob and a browser download. The page hosting the inspector can access its own JavaScript state and its exposed API; this is not a security boundary against that page.

## Why self-contained minification

The development source is readable and the distributed bookmarklet is minified with Terser. The final URL percent-encodes the script and wraps execution in `void` so a string completion value cannot replace the document. The URL is larger than the minified JavaScript because URL-sensitive characters are encoded. [MDN: javascript URLs](https://developer.mozilla.org/en-US/docs/Web/URI/Reference/Schemes/javascript)

There is no CDN loader and no compressed-byte decoder using `eval`. That keeps the installed bookmark independent of an external hosting service and makes its executable contents reproducible from the repository. It does not grant permission to bypass a site's Content Security Policy or a browser's restricted-page rules.

## Portability and timing

Current browsers expose the core promise-based `getStats()` API, but they need not expose identical report fields. Missing values remain unavailable. [MDN: getStats](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/getStats)

Each frame has its own JavaScript realm. Instrumenting the parent does not automatically instrument child frames, and the same-origin policy prevents arbitrary access to cross-origin frame objects. Reloading replaces the realm and removes the bookmarklet. [MDN: same-origin policy](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Same-origin_policy)

For page-load connections, instrument before the application initializes. The source supports document-start injection even when the DOM root is not yet present: hooks install first and the panel mounts after the document becomes available. A bookmarklet is most convenient for apps where the user can start the real-time session after the page loads.

The test suite checks behavior preservation and calculations independently of a browser, then supplies real-browser coverage for installer execution, API instrumentation, and a local WebRTC loopback. See [TESTING.md](TESTING.md) for results actually obtained for this release rather than assuming that a standards-based design proves every browser configuration.

## References

Research checked 27 November 2026. Specifications and browser implementations can evolve.

- [WebRTC 1.0 — W3C Recommendation, 13 March 2025](https://www.w3.org/TR/webrtc/)
- [Identifiers for WebRTC's Statistics API — W3C Candidate Recommendation Draft, 25 September 2025](https://www.w3.org/TR/webrtc-stats/)
- [WebRTC Encoded Transform](https://www.w3.org/TR/webrtc-encoded-transform/)
- [WebRTC.org: Data channels](https://webrtc.org/getting-started/data-channels/)
- [MDN: RTCPeerConnection.getStats()](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/getStats)
- [MDN: javascript URLs](https://developer.mozilla.org/en-US/docs/Web/URI/Reference/Schemes/javascript)
- [MDN: Same-origin policy](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Same-origin_policy)
- [Content Security Policy Level 3](https://www.w3.org/TR/CSP/)
