/* WebRTC DevTools — MIT license. See README.md for scope and limitations. */
(function () {
  "use strict";
  const w = window, key = "__webrtcDevTools", version = "1.1.2";
  if (w[key] && w[key].active && w[key].show) { w[key].show(); return; }
  const Native = w.RTCPeerConnection;
  if (!Native) { w.alert("WebRTC DevTools: RTCPeerConnection is unavailable in this frame."); return; }

  const limits = { peers: 32, channels: 128, events: 300, previewBytes: 1024, pendingBlobPreviews: 16 };
  const views = new Map([["stats", "Stats"], ["connections", "Connections"], ["messages", "Messages"], ["events", "Events"], ["sdp", "SDP"]]);
  const startedAt = new Date().toISOString(), peers = [], channels = [], events = [];
  const peerMap = new WeakMap(), channelMap = new WeakMap(), restores = [], removers = [];
  const nativeStats = Native.prototype.getStats;
  const { getSenders, getReceivers } = Native.prototype;
  const blobSlice = w.Blob?.prototype.slice, blobArrayBuffer = w.Blob?.prototype.arrayBuffer;
  const encoder = new TextEncoder(), decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let active = true, payloadCapture = true, eventsDropped = 0, pendingBlobPreviews = 0;
  let tab = "stats", dirty = true, hidden = false, peerLimitNoted = false, channelLimitNoted = false;
  let host, root, body, status, payloadInput, nav, timer, renderedSdp, renderedTab;

  // Inspector failures must never replace an application's return value or exception.
  function safely(fn) { try { return fn(); } catch (_) { return undefined; } }
  function listen(target, name, fn) {
    target.addEventListener(name, fn);
    removers.push(() => target.removeEventListener(name, fn));
  }
  function record(detail) {
    if (!active) return;
    if (events.length === limits.events) { events.shift(); eventsDropped++; }
    const entry = Object.assign({ time: new Date().toISOString() }, detail);
    events.push(entry);
    dirty = true;
    return entry;
  }
  function patch(object, name, make) {
    const descriptor = Object.getOwnPropertyDescriptor(object, name);
    if (!descriptor || typeof descriptor.value !== "function") return;
    const original = descriptor.value, wrapped = make(original);
    safely(() => {
      Object.defineProperty(object, name, Object.assign({}, descriptor, { value: wrapped }));
      restores.push(() => {
        if (Object.getOwnPropertyDescriptor(object, name)?.value === wrapped)
          Object.defineProperty(object, name, descriptor);
      });
    });
  }
  function number(value) { return typeof value === "number" && Number.isFinite(value) ? value : null; }
  function milliseconds(value) { return number(value) === null ? null : value * 1000; }
  function reportedText(value) { return typeof value === "string" ? value.trim() || null : null; }
  function selectedEndpoint(candidate, type) {
    if (candidate?.type !== type) return null;
    // Use the legacy field only when the current field is absent. An explicit null can be a privacy restriction.
    const address = reportedText(Object.hasOwn(candidate, "address") ? candidate.address : candidate.ip);
    let addressKind = "reported";
    if (!address) addressKind = "unavailable";
    else if (/\.local\.?$/i.test(address)) addressKind = "mdns";
    else if (/^(?:0\.0\.0\.0|::|(?:0{1,4}:){7}0{1,4})$/.test(address)) addressKind = "unspecified";
    const port = Number.isInteger(candidate.port) && candidate.port > 0 && candidate.port <= 65535 ? candidate.port : null;
    const candidateType = reportedText(candidate.candidateType);
    const local = type === "local-candidate";
    const serverUrl = local && (candidateType === "srflx" || candidateType === "relay") ? reportedText(candidate.url) : null;
    // Display only standard ICE server URLs with no embedded credentials or extra parameters.
    const iceServerUrl = serverUrl && /^(?:stuns?|turns?):(?:[a-z\d.-]+|\[[a-f\d:.]+\])(?::\d{1,5})?(?:\?transport=(?:udp|tcp))?$/i.test(serverUrl)
      ? serverUrl : null;
    return { address, addressKind, mdnsHostname: null, addressSource: address ? "stats" : null,
      port, candidateType, protocol: reportedText(candidate.protocol),
      relayProtocol: local && candidateType === "relay" ? reportedText(candidate.relayProtocol) : null, iceServerUrl };
  }
  function nativeSelectedPairs(pc) {
    const dtlsTransports = [safely(() => pc.sctp?.transport)];
    for (const getEndpoints of [getSenders, getReceivers]) {
      const endpoints = safely(() => Reflect.apply(getEndpoints, pc, [])) || [];
      for (const endpoint of endpoints) dtlsTransports.push(safely(() => endpoint.transport));
    }
    const iceTransports = new Set(dtlsTransports.map(transport => safely(() => transport?.iceTransport)).filter(Boolean));
    return [...iceTransports].map(transport => safely(() => transport.getSelectedCandidatePair?.())).filter(Boolean);
  }
  function matchesCandidate(endpoint, stats, native) {
    if (!native || endpoint.port === null || endpoint.port !== native.port ||
        !endpoint.candidateType || endpoint.candidateType !== native.type ||
        !endpoint.protocol || endpoint.protocol.toLowerCase() !== reportedText(native.protocol)?.toLowerCase()) return false;
    const nativeAddress = reportedText(native.address);
    if (endpoint.address && endpoint.addressKind !== "unspecified" && nativeAddress &&
        endpoint.address.toLowerCase().replace(/\.$/, "") !== nativeAddress.toLowerCase().replace(/\.$/, "")) return false;
    return ["foundation", "usernameFragment", "tcpType"].every(key => {
      const fromStats = reportedText(stats[key]), fromNative = reportedText(native[key]);
      return !fromStats || !fromNative || fromStats === fromNative;
    });
  }
  function addSelectedHostnames(pc, transports, byId) {
    if (!transports.some(({ localEndpoint, remoteEndpoint }) => localEndpoint && remoteEndpoint &&
        (localEndpoint.addressKind === "unavailable" || remoteEndpoint.addressKind === "unavailable"))) return;
    const pathsByPair = new Map();
    for (const path of transports) {
      if (!path.localEndpoint || !path.remoteEndpoint) continue;
      if (!pathsByPair.has(path.selectedPairId)) pathsByPair.set(path.selectedPairId, []);
      pathsByPair.get(path.selectedPairId).push(path);
    }
    const nativePairs = nativeSelectedPairs(pc);
    const routes = [...pathsByPair].map(([pairId, paths]) => {
      const statsPair = byId.get(pairId);
      const [{ localEndpoint, remoteEndpoint }] = paths;
      const localCandidate = byId.get(statsPair.localCandidateId), remoteCandidate = byId.get(statsPair.remoteCandidateId);
      const matches = nativePairs.filter(pair => safely(() =>
        matchesCandidate(localEndpoint, localCandidate, pair.local) && matchesCandidate(remoteEndpoint, remoteCandidate, pair.remote)));
      return { paths, matches };
    });
    for (const route of routes) {
      const [pair] = route.matches;
      // A shared BUNDLE stats pair is one route. Every other match must be unique on both sides.
      if (route.matches.length !== 1 || routes.some(other => other !== route && other.matches.includes(pair))) continue;
      for (const path of route.paths) {
        for (const [endpoint, candidate] of [[path.localEndpoint, pair.local], [path.remoteEndpoint, pair.remote]]) {
          if (endpoint.addressKind !== "unavailable") continue;
          const hostname = reportedText(candidate.address);
          if (!hostname || hostname.replace(/\.$/, "").length > 253 ||
              !/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+local\.?$/i.test(hostname)) continue;
          endpoint.mdnsHostname = hostname;
          endpoint.addressSource = "selected-ice-transport";
        }
      }
    }
  }
  function delta(current, previous, field) {
    const a = number(current[field]), b = previous && number(previous[field]);
    return a === null || b == null || a < b ? null : a - b;
  }
  function derive(rec, stats) {
    const byId = new Map(stats.map(s => [s.id, s]));
    rec.streams = stats.filter(s => s.type === "inbound-rtp" || s.type === "outbound-rtp").map(s => {
      const incoming = s.type === "inbound-rtp";
      const old = rec.previous.get(s.id);
      const previous = old && old.type === s.type && old.ssrc === s.ssrc ? old : null;
      const dt = previous && number(s.timestamp) !== null && number(previous.timestamp) !== null
        ? s.timestamp - previous.timestamp : 0;
      const bytesField = incoming ? "bytesReceived" : "bytesSent";
      const packetsField = incoming ? "packetsReceived" : "packetsSent";
      const bytes = delta(s, previous, bytesField), packets = delta(s, previous, packetsField);
      const lost = incoming ? delta(s, previous, "packetsLost") : null;
      const codec = byId.get(s.codecId), remote = byId.get(s.remoteId);
      return {
        id: s.id, type: s.type, kind: s.kind || s.mediaType || "unknown", ssrc: s.ssrc,
        codec: codec?.mimeType || null,
        bytes: number(s[bytesField]), packets: number(s[packetsField]), lost: number(s.packetsLost),
        bitrateKbps: dt > 0 && bytes !== null ? 8 * bytes / dt : null,
        lossPercent: dt > 0 && packets !== null && lost !== null && packets + lost > 0
          ? 100 * lost / (packets + lost) : null,
        jitterMs: milliseconds(s.jitter),
        rttMs: remote?.type === "remote-inbound-rtp" ? milliseconds(remote.roundTripTime) : null
      };
    });
    rec.transports = stats.filter(s => s.type === "transport").map(s => {
      const selectedPairId = reportedText(s.selectedCandidatePairId);
      const selected = byId.get(selectedPairId);
      const pair = selected?.type === "candidate-pair" ? selected : null;
      const localEndpoint = selectedEndpoint(byId.get(pair?.localCandidateId), "local-candidate");
      const remoteEndpoint = selectedEndpoint(byId.get(pair?.remoteCandidateId), "remote-candidate");
      return {
        id: s.id, dtlsState: reportedText(s.dtlsState), iceState: reportedText(s.iceState),
        selectedPairId, candidatePairState: reportedText(pair?.state), localEndpoint, remoteEndpoint,
        localType: localEndpoint?.candidateType ?? null, remoteType: remoteEndpoint?.candidateType ?? null,
        protocol: localEndpoint?.protocol ?? remoteEndpoint?.protocol ?? null,
        rttMs: milliseconds(pair?.currentRoundTripTime),
        availableOutgoingKbps: number(pair?.availableOutgoingBitrate) === null
          ? null : pair.availableOutgoingBitrate / 1000
      };
    });
    safely(() => addSelectedHostnames(rec.pc, rec.transports, byId));
    rec.previous = byId;
    rec.stats = stats;
    rec.sampledAt = new Date().toISOString();
    if (tab === "stats" || tab === "connections") dirty = true;
  }
  function sample(rec) {
    if (!active || rec.busy || rec.pc.signalingState === "closed") return;
    rec.busy = true;
    let promise;
    try { promise = Reflect.apply(nativeStats, rec.pc, []); }
    catch (_) { rec.busy = false; return; }
    Promise.resolve(promise).then(report => {
      if (!active) return;
      const stats = [];
      report.forEach(s => stats.push({ ...s }));
      derive(rec, stats);
      rec.statsError = null;
    }, error => {
      if (active) { rec.statsError = error?.name || "getStats failed"; dirty = true; }
    }).catch(() => {}).finally(() => { rec.busy = false; });
  }
  function attach(pc) {
    if (!active) return null;
    if (!(pc instanceof Native)) throw new TypeError("attach() needs a peer connection from this frame.");
    if (peerMap.has(pc)) return peerMap.get(pc);
    if (peers.length >= limits.peers) {
      if (!peerLimitNoted) { record({ kind: "peer-limit", limit: limits.peers }); peerLimitNoted = true; }
      return null;
    }
    const rec = { id: "pc" + (peers.length + 1), pc, streams: [], transports: [], stats: [],
      previous: new Map(), sampledAt: null, statsError: null, busy: false };
    peerMap.set(pc, rec); peers.push(rec);
    for (const name of ["connectionstatechange", "iceconnectionstatechange", "icegatheringstatechange", "signalingstatechange", "negotiationneeded"]) {
      listen(pc, name, () => safely(() => record({ kind: name, peerId: rec.id,
        connectionState: pc.connectionState, iceConnectionState: pc.iceConnectionState,
        signalingState: pc.signalingState })));
    }
    listen(pc, "datachannel", e => safely(() => attachChannel(e.channel, pc)));
    listen(pc, "track", e => safely(() => record({ kind: "track", peerId: rec.id, mediaKind: e.track.kind })));
    record({ kind: "peer-observed", peerId: rec.id });
    sample(rec);
    return rec;
  }
  function hexPreview(view) {
    return Array.from(view, byte => byte.toString(16).padStart(2, "0")).join(" ");
  }
  function readBlobPreview(blob, entry) {
    if (!blobSlice || !blobArrayBuffer || pendingBlobPreviews >= limits.pendingBlobPreviews) return;
    pendingBlobPreviews++;
    Promise.resolve().then(() => {
      if (!active || !events.includes(entry)) return null;
      const prefix = Reflect.apply(blobSlice, blob, [0, limits.previewBytes]);
      return Reflect.apply(blobArrayBuffer, prefix, []);
    }).then(buffer => {
      if (buffer === null || !active || !events.includes(entry)) return;
      entry.preview = hexPreview(new Uint8Array(buffer));
      entry.truncated = entry.bytes > buffer.byteLength;
      dirty = true;
    }).catch(() => {}).finally(() => { pendingBlobPreviews--; });
  }
  // Do not coerce unknown objects: native send() already performs its own Web IDL conversion.
  function describe(data) {
    if (typeof data === "string") {
      let bytes = null;
      if (data.length <= 65536) {
        bytes = 0;
        for (let i = 0; i < data.length; i++) {
          const c = data.charCodeAt(i);
          if (c < 128) bytes++;
          else if (c < 2048) bytes += 2;
          else if (c >= 0xd800 && c <= 0xdbff && data.charCodeAt(i + 1) >= 0xdc00 && data.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; }
          else bytes += 3;
        }
      }
      const result = { format: "text", bytes, chars: data.length };
      if (payloadCapture) {
        const encoded = encoder.encode(data.slice(0, limits.previewBytes));
        let end = Math.min(encoded.length, limits.previewBytes);
        // Keep a UTF-8 prefix, without cutting through a multi-byte character.
        if (end < encoded.length) while (end > 0 && (encoded[end] & 192) === 128) end--;
        result.preview = decoder.decode(encoded.subarray(0, end));
        result.truncated = bytes === null || bytes > end;
      }
      return result;
    }
    let view;
    if (ArrayBuffer.isView(data)) view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else if (data instanceof ArrayBuffer) view = new Uint8Array(data);
    if (view) {
      const result = { format: "binary", bytes: view.byteLength };
      if (payloadCapture) {
        result.preview = hexPreview(view.subarray(0, limits.previewBytes));
        result.truncated = view.byteLength > limits.previewBytes;
      }
      return result;
    }
    if (typeof Blob !== "undefined" && data instanceof Blob) return { format: "blob", bytes: data.size };
    return { format: "uninspected", bytes: null };
  }
  function observeMessage(rec, direction, data) {
    if (!active) return;
    const detail = describe(data);
    const outgoing = direction === "out";
    rec[outgoing ? "sent" : "received"]++;
    if (detail.bytes !== null) rec[outgoing ? "bytesSent" : "bytesReceived"] += detail.bytes;
    else rec[outgoing ? "unknownSizeSent" : "unknownSizeReceived"]++;
    const entry = record(Object.assign({ kind: "message", peerId: rec.peerId, channelId: rec.id, direction }, detail));
    if (payloadCapture && detail.format === "blob") readBlobPreview(data, entry);
  }
  function attachChannel(dc, pc) {
    if (!active) return null;
    if (!dc || typeof dc.send !== "function" || typeof dc.addEventListener !== "function")
      throw new TypeError("attachChannel() needs an RTCDataChannel.");
    const peer = pc ? attach(pc) : null;
    if (channelMap.has(dc)) {
      const found = channelMap.get(dc);
      if (peer) found.peerId = peer.id;
      return found;
    }
    if (channels.length >= limits.channels) {
      if (!channelLimitNoted) { record({ kind: "channel-limit", limit: limits.channels }); channelLimitNoted = true; }
      return null;
    }
    const rec = { id: "dc" + (channels.length + 1), dc, peerId: peer?.id || null,
      sent: 0, received: 0, bytesSent: 0, bytesReceived: 0, unknownSizeSent: 0, unknownSizeReceived: 0 };
    channelMap.set(dc, rec); channels.push(rec);
    listen(dc, "message", e => safely(() => observeMessage(rec, "in", e.data)));
    for (const name of ["open", "close", "error", "closing"]) {
      listen(dc, name, () => safely(() => record({ kind: "channel-" + name, peerId: rec.peerId, channelId: rec.id })));
    }
    record({ kind: "channel-observed", peerId: rec.peerId, channelId: rec.id });
    return rec;
  }
  function setPayloadCapture(enabled) {
    payloadCapture = Boolean(enabled);
    if (payloadInput) payloadInput.checked = payloadCapture;
    dirty = true;
  }
  function snapshot() {
    return {
      version, active, startedAt, capturedAt: new Date().toISOString(),
      page: { origin: location.origin, url: location.href, title: document.title }, limits: Object.assign({}, limits), payloadCapture, eventsDropped,
      peers: peers.map(rec => {
        const pc = rec.pc;
        const result = { id: rec.id, connectionState: pc.connectionState || "unknown",
          iceConnectionState: pc.iceConnectionState, iceGatheringState: pc.iceGatheringState,
          signalingState: pc.signalingState, sampledAt: rec.sampledAt,
          statsError: rec.statsError, stats: structuredClone(rec.stats),
          sdp: { local: pc.localDescription?.sdp || null, remote: pc.remoteDescription?.sdp || null },
          streams: rec.streams.map(s => Object.assign({}, s)),
          transports: structuredClone(rec.transports),
          channels: channels.filter(c => c.peerId === rec.id).map(c => c.id) };
        return result;
      }),
      channels: channels.map(rec => ({ id: rec.id, peerId: rec.peerId,
        label: rec.dc.label, protocol: rec.dc.protocol, readyState: rec.dc.readyState,
        sent: rec.sent, received: rec.received, bytesSent: rec.bytesSent, bytesReceived: rec.bytesReceived,
        unknownSizeSent: rec.unknownSizeSent, unknownSizeReceived: rec.unknownSizeReceived })),
      events: events.map(e => Object.assign({}, e))
    };
  }
  function download() {
    const blob = new Blob([JSON.stringify(snapshot(), null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url; a.download = "webrtc-devtools-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json";
    (document.body || document.documentElement).appendChild(a); a.click(); a.remove();
    w.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function el(tag, text, parent) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (parent) parent.appendChild(node);
    return node;
  }
  function button(text, parent, fn) {
    const node = el("button", text, parent); node.type = "button";
    node.addEventListener("click", fn); return node;
  }
  function display(n, decimals) { return number(n) === null ? "—" : n.toFixed(decimals || 0); }
  function endpointAddress(endpoint) {
    if (!endpoint) return "Candidate details unavailable";
    const { address, port, addressKind, mdnsHostname } = endpoint;
    const portText = port === null ? "" : ":" + port;
    if (mdnsHostname) return mdnsHostname + portText + " (mDNS hostname from selected ICE transport)";
    if (!address) return port === null ? "Address unavailable" : "Address unavailable · port " + port;
    const host = port !== null && address.includes(":") && !address.startsWith("[") ? "[" + address + "]" : address;
    const label = addressKind === "mdns" ? " (mDNS hostname)" : addressKind === "unspecified" ? " (unspecified address)" : "";
    return host + portText + label;
  }
  function table(headers, rows, parent) {
    const wrap = el("div", undefined, parent); wrap.className = "scroll";
    const t = el("table", undefined, wrap), head = el("tr", undefined, el("thead", undefined, t));
    for (const h of headers) el("th", h, head);
    const tbody = el("tbody", undefined, t);
    for (const row of rows) {
      const tr = el("tr", undefined, tbody);
      for (const cell of row) el("td", cell == null ? "—" : String(cell), tr);
    }
  }
  function renderConnections() {
    if (!peers.length) {
      el("p", "No peer connections observed yet.", body);
      return;
    }
    el("p", "These are the network endpoints reported for selected WebRTC routes. The remote endpoint can be a host, a NAT address, or a TURN relay.", body);
    for (const rec of peers) {
      const { pc, transports } = rec;
      const section = el("section", undefined, body);
      el("h3", rec.id + " · " + (pc.connectionState || "unknown") + " · ICE connection " + (pc.iceConnectionState || "unknown"), section);
      if (pc.signalingState === "closed" || rec.statsError) el("p", "Showing the last successful sample, when available.", section);
      const noRoute = pc.iceConnectionState === "new" || pc.iceConnectionState === "checking"
        ? "No selected ICE route reported. ICE may still be connecting."
        : "No selected ICE route reported. This view needs the browser to identify a selected pair in its statistics.";
      if (!transports.length) el("p", noRoute, section);
      transports.forEach((path, index) => {
        const { localEndpoint, remoteEndpoint } = path;
        el("h4", "Transport " + (index + 1) + (path.selectedPairId ? " · Selected ICE route" : ""), section);
        const state = [path.iceState && "ICE transport " + path.iceState, path.dtlsState && "DTLS " + path.dtlsState,
          path.candidatePairState && "Candidate pair " + path.candidatePairState,
          path.rttMs !== null && "ICE RTT " + display(path.rttMs, 1) + " ms"].filter(Boolean).join(" · ");
        if (state) el("p", state, section);
        if (!path.selectedPairId) {
          el("p", noRoute, section);
          return;
        }
        table(["Endpoint", "Address and port", "ICE type", "Protocol"], [
          ["Local endpoint", endpointAddress(localEndpoint), localEndpoint?.candidateType, localEndpoint?.protocol?.toUpperCase()],
          ["Remote endpoint", endpointAddress(remoteEndpoint), remoteEndpoint?.candidateType, remoteEndpoint?.protocol?.toUpperCase()]
        ], section);
        const endpoints = [localEndpoint, remoteEndpoint];
        if (endpoints.includes(null)) el("p", "The browser reported a selected pair, but some candidate details are missing from this stats sample.", section);
        if (endpoints.some(endpoint => endpoint?.addressKind === "unavailable" && !endpoint.mdnsHostname))
          el("p", "Address unavailable means the browser left the address out of its stats. It can do this for privacy even when the connection works.", section);
        if (endpoints.some(endpoint => endpoint?.addressKind === "mdns" || endpoint?.mdnsHostname))
          el("p", "An mDNS hostname is a privacy-preserving name the browser reports in place of a local IP address.", section);
        if (localEndpoint?.iceServerUrl) el("p", "Local ICE server " + localEndpoint.iceServerUrl, section);
        if (localEndpoint?.relayProtocol) el("p", "Local TURN server protocol " + localEndpoint.relayProtocol.toUpperCase(), section);
      });
    }
  }
  function render() {
    if (!active || !body || hidden || (!dirty && tab !== "sdp")) return;
    const sdp = tab === "sdp" ? peers.map(({ pc }) => [
      pc.localDescription?.sdp || "Not available",
      pc.remoteDescription?.sdp || "Not available"
    ]) : null;
    if (dirty) status.textContent = peers.length + " peers · " + channels.length + " channels · " + events.length + " events";
    dirty = false;
    // Preserve the user's reading position and selection between SDP changes.
    if (sdp && renderedSdp?.length === sdp.length && sdp.every(([local, remote], i) =>
      local === renderedSdp[i][0] && remote === renderedSdp[i][1])) return;
    renderedSdp = sdp;
    const scrollTop = renderedTab === tab ? body.scrollTop : 0;
    renderedTab = tab;
    body.textContent = "";
    if (tab === "stats") {
      if (!peers.length) el("p", "Waiting for a peer connection. Start a call after activating this bookmarklet, or attach a known connection from the console.", body);
      for (const rec of peers) {
        const pc = rec.pc, section = el("section", undefined, body);
        el("h3", rec.id + " · " + (pc.connectionState || pc.iceConnectionState) + " · signaling " + pc.signalingState, section);
        const selectedRoutes = rec.transports.filter(path => path.selectedPairId);
        for (const { remoteEndpoint, rttMs } of selectedRoutes) {
          const route = ["Remote endpoint " + endpointAddress(remoteEndpoint), remoteEndpoint?.candidateType,
            remoteEndpoint?.protocol?.toUpperCase(), rttMs !== null && "ICE RTT " + display(rttMs, 1) + " ms"];
          el("p", route.filter(Boolean).join(" · "), section);
        }
        if (!selectedRoutes.length) el("p", "No selected ICE route reported.", section);
        if (rec.streams.length) table(["RTP stream", "Codec", "kbit/s", "Packets", "Lost total", "Δ loss %", "Jitter ms", "Media RTT ms"],
          rec.streams.map(s => [ (s.type === "inbound-rtp" ? "↓ " : "↑ ") + s.kind,
            s.codec, display(s.bitrateKbps, 1), display(s.packets), display(s.lost),
            display(s.lossPercent, 2), display(s.jitterMs, 1), display(s.rttMs, 1)]), section);
        else el("p", "No RTP streams reported. Data-only connections appear below.", section);
        if (rec.statsError) el("p", "Stats: " + rec.statsError, section);
        if (pc.signalingState === "closed") el("p", "Closed; showing last recorded statistics.", section);
      }
      if (channels.length) {
        el("h3", "Data channels · observed application messages", body);
        table(["Channel", "Peer", "State", "Send accepted", "Received"], channels.map(c =>
          [c.id + " · " + c.dc.label, c.peerId, c.dc.readyState, c.sent, c.received]), body);
      }
      el("p", "RTP bitrate excludes transport headers. Δ loss is an interval estimate. — means unavailable. First rates need two samples.", body);
    } else if (tab === "connections") {
      renderConnections();
      body.scrollTop = scrollTop;
    } else if (tab === "sdp") {
      if (!peers.length) el("p", "No peer connections observed yet.", body);
      peers.forEach((rec, i) => {
        const [local, remote] = sdp[i];
        el("h3", rec.id + " · local SDP", body); el("pre", local, body);
        el("h3", rec.id + " · remote SDP", body); el("pre", remote, body);
      });
    } else {
      const selected = events.filter(e => tab !== "messages" || e.kind === "message");
      if (tab === "messages") el("p", payloadCapture ? "Text and hex previews are on, up to 1 KiB per data-channel message. Blob previews load separately." : "Capture is off for new messages. Turn it on to record text and hex previews. Earlier previews stay in the log.", body);
      if (!selected.length) el("p", "No matching events yet.", body);
      for (const e of selected.slice(-100).reverse()) {
        const box = el("section", undefined, body);
        el("div", e.time.slice(11, 23) + " · " + (e.peerId || "unassigned") + (e.channelId ? " / " + e.channelId : "") + " · " + e.kind +
          (e.direction ? " " + (e.direction === "out" ? "↑ send accepted" : "↓ received") : "") +
          (e.format ? " · " + e.format + " · " + (e.bytes == null ? "unknown bytes" : e.bytes + " B") : ""), box);
        if (e.preview !== undefined) el("pre", e.preview + (e.truncated ? "\n… [truncated]" : ""), box);
        if (e.connectionState) el("small", e.connectionState + " · ICE " + e.iceConnectionState + " · " + e.signalingState, box);
      }
      el("p", "Showing newest 100 matching events. Export retains up to " + limits.events + "; " + eventsDropped + " older events dropped.", body);
    }
  }
  function mount() {
    renderedSdp = null;
    renderedTab = null;
    host = el("div"); host.id = "__webrtc-devtools-panel";
    host.style.cssText = "all:initial!important;position:fixed!important;right:12px!important;bottom:12px!important;z-index:2147483647!important;display:block!important;max-width:calc(100vw - 24px)!important";
    root = host.attachShadow({ mode: "open" });
    el("style", ":host{color-scheme:dark}*{box-sizing:border-box}.panel{width:760px;max-width:calc(100vw - 24px);max-height:78vh;display:flex;flex-direction:column;background:#111a27;color:#e6edf6;border:1px solid #42516a;border-radius:12px;box-shadow:0 14px 55px #0008;font:13px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace}header,.bar,nav{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:10px 12px;border-bottom:1px solid #304057}header strong{color:#7de2cd;font-size:15px}header small{flex:1}.notice{padding:8px 12px;margin:0;color:#bccadd;font-size:11px}button{font:inherit;cursor:pointer;color:#edf4ff;background:#26384f;border:1px solid #4a607d;border-radius:5px;padding:4px 9px}button:hover,button:focus-visible{background:#375371;outline:2px solid #7de2cd}button[aria-pressed=true]{background:#1b4040;border-color:#7de2cd;color:#b4f1e4}label{display:flex;align-items:center;gap:4px;font-size:11px}input{accent-color:#66dcc2}main{padding:4px 12px 12px;overflow:auto;min-height:70px}h3{font-size:12px;margin:10px 0 5px;color:#7de2cd}h4{font-size:11px;margin:10px 0 3px}p{font-size:11px;color:#b8c8da;margin:7px 0}section{padding:4px 0 8px;border-bottom:1px solid #2b3c50;overflow-wrap:anywhere}small{font-size:10px;color:#b8c8da}.scroll{overflow:auto}table{border-collapse:collapse;width:100%;font-size:10px}th,td{text-align:left;padding:5px 7px;border-bottom:1px solid #2b3c50;vertical-align:top}th{color:#b8c8da;white-space:nowrap}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#0a111b;padding:9px;border-radius:5px;font:11px/1.5 ui-monospace,monospace;max-height:260px;overflow:auto;margin:6px 0}", root);
    const panel = el("div", undefined, root); panel.className = "panel";
    panel.setAttribute("role", "region"); panel.setAttribute("aria-label", "WebRTC DevTools inspector");
    const head = el("header", undefined, panel);
    el("strong", "WebRTC DevTools", head); status = el("small", "", head);
    button("Hide", head, () => { hidden = true; host.style.setProperty("display", "none", "important"); });
    button("Stop", head, stop);
    el("p", "Run before creating connections in this frame. Open Messages for data-channel previews. Hide keeps recording. Stop detaches.", panel).className = "notice";
    const bar = el("div", undefined, panel); bar.className = "bar";
    const payloadLabel = el("label", undefined, bar);
    payloadInput = el("input", undefined, payloadLabel); payloadInput.type = "checkbox"; payloadInput.checked = payloadCapture;
    payloadLabel.appendChild(document.createTextNode("Capture payload previews"));
    payloadInput.addEventListener("change", () => { setPayloadCapture(payloadInput.checked); render(); });
    button("Export JSON", bar, download);
    button("Clear events", bar, () => { clear(); render(); });
    nav = el("nav", undefined, panel);
    nav.setAttribute("aria-label", "Inspector views");
    for (const [id, name] of views) {
      const control = button(name, nav, () => show(id));
      control.setAttribute("data-view", id);
      control.setAttribute("aria-pressed", String(tab === id));
    }
    body = el("main", undefined, panel);
    (document.body || document.documentElement).appendChild(host);
  }
  function show(view) {
    if (!active) return;
    if (views.has(view)) tab = view;
    if (!document.documentElement) return;
    if (!host?.isConnected) mount();
    nav.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
    nav.querySelector('[data-view="' + tab + '"]').setAttribute("aria-pressed", "true");
    hidden = false; host.style.setProperty("display", "block", "important"); dirty = true; render();
  }
  function clear() { events.length = 0; eventsDropped = 0; dirty = true; }
  function stop() {
    if (!active) return;
    active = false;
    w.clearInterval(timer);
    for (const remove of removers.splice(0)) safely(remove);
    for (const restore of restores.splice(0).reverse()) safely(restore);
    host?.remove();
  }

  const api = { version, get active() { return active; }, attach: pc => attach(pc)?.id || null,
    attachChannel: (dc, pc) => attachChannel(dc, pc)?.id || null,
    snapshot, export: download, stop, show, clear, setPayloadCapture };
  try {
    w[key] = api;
    if (w[key] !== api) throw new Error("Namespace unavailable");
  } catch (_) {
    w.alert("WebRTC DevTools: window.__webrtcDevTools is unavailable. No hooks were installed.");
    return;
  }

  // A Proxy retains native construction semantics, subclassing, static methods, and instanceof.
  patch(w, "RTCPeerConnection", Original => new Proxy(Original, {
    construct(target, args, newTarget) {
      const pc = Reflect.construct(target, args, newTarget);
      if (active) safely(() => attach(pc));
      return pc;
    }
  }));
  for (const name of ["createOffer", "createAnswer", "setLocalDescription", "setRemoteDescription", "addIceCandidate", "createDataChannel", "addTrack", "addTransceiver", "removeTrack", "restartIce", "getStats", "close"]) {
    patch(Native.prototype, name, original => function () {
      const pc = this;
      if (active) safely(() => attach(pc));
      const result = Reflect.apply(original, pc, arguments);
      if (active) safely(() => {
        if (name === "createDataChannel") attachChannel(result, pc);
        else if (name !== "getStats") record({ kind: name, peerId: peerMap.get(pc)?.id || null });
      });
      return result;
    });
  }
  if (w.RTCDataChannel) patch(w.RTCDataChannel.prototype, "send", original => function (data) {
    const result = Reflect.apply(original, this, arguments);
    if (active) safely(() => { const rec = attachChannel(this); if (rec) observeMessage(rec, "out", data); });
    return result;
  });

  // At document-start the root may not exist yet; install hooks now and mount later.
  if (document.documentElement) safely(mount);
  else listen(document, "DOMContentLoaded", () => safely(show));
  timer = w.setInterval(() => {
    if (!active) return;
    for (const rec of peers) safely(() => sample(rec));
    safely(render);
  }, 1000);
  safely(render);
})();
