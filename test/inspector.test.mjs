import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { makeHarness } from './harness.mjs';

const source=await readFile(new URL('../src/inspector.js',import.meta.url),'utf8');
const plain=value=>JSON.parse(JSON.stringify(value));
function setup(t) { const h=makeHarness(source); h.run(); t.after(()=>h.api?.stop()); return h; }
function mediaStats(timestamp,bytes,packets,lost=0) { return [{id:'inbound-video',type:'inbound-rtp',kind:'video',timestamp,ssrc:100,bytesReceived:bytes,packetsReceived:packets,packetsLost:lost,jitter:.012},{id:'outbound-video',type:'outbound-rtp',kind:'video',timestamp,ssrc:200,bytesSent:bytes*2,packetsSent:packets*2}]; }

test('source parses without executing code',()=>{new vm.Script(source);});

test('repeated invocation reuses the active inspector and preserves constructor behavior',t=>{
  const h=setup(t), api=h.api, Constructor=h.context.RTCPeerConnection;
  const pc=new Constructor({iceServers:[]});
  assert.ok(pc instanceof h.PeerConnection);
  assert.ok(pc instanceof Constructor);
  assert.equal(Constructor.prototype,h.PeerConnection.prototype);
  class Derived extends Constructor {};
  assert.ok(new Derived() instanceof Derived);
  h.run();
  assert.equal(h.api,api);
  assert.equal(h.context.RTCPeerConnection,Constructor);
  assert.equal(h.document.querySelectorAll('#__webrtc-devtools-panel').length,1);
});

test('manual attach discovers earlier peers without replacing their native Promises',t=>{
  const h=makeHarness(source), pc=new h.PeerConnection(); h.run(); t.after(()=>h.api.stop());
  h.api.attach(pc); h.api.attach(pc);
  assert.equal(h.snapshot().peers.length,1);
  assert.equal(pc.createOffer(),pc.offerPromise);
  assert.equal(pc.setLocalDescription({type:'offer',sdp:'secret-sdp'}),pc.offerPromise);
});

test('a retained native constructor can be observed through a later instrumented method',t=>{
  const h=makeHarness(source), Native=h.PeerConnection; h.run(); t.after(()=>h.api.stop());
  const pc=new Native();
  pc.createOffer();
  assert.equal(h.snapshot().peers.length,1);
});

test('data channel send passes values, return values and thrown errors through unchanged',t=>{
  const h=setup(t), pc=new h.context.RTCPeerConnection(), dc=pc.createDataChannel('pass-through');
  const value=new Uint8Array([1,2,3]);
  assert.equal(dc.send(value),undefined);
  assert.equal(dc.messages[0],value);
  const nativeError=new Error('native send error'); dc.throwOnSend=nativeError;
  assert.throws(()=>dc.send('bad'),e=>e===nativeError);
});

test('message event observers leave application handlers and event data unchanged',t=>{
  const h=setup(t), pc=new h.context.RTCPeerConnection(), dc=pc.createDataChannel('incoming');
  let called=0; const data=new ArrayBuffer(8), event={type:'message',data};
  dc.onmessage=actual=>{called++;assert.equal(actual,event);assert.equal(actual.data,data);};
  dc.dispatchEvent(event);
  assert.equal(called,1);
  assert.equal(h.snapshot().channels[0].received,1);
});

test('payload previews start enabled and stay bounded; disabling keeps earlier previews',async t=>{
  const h=setup(t), pc=new h.context.RTCPeerConnection(), dc=pc.createDataChannel('privacy');
  const root=h.document.getElementById('__webrtc-devtools-panel').shadowRoot;
  const checkbox=root.querySelector('input');
  assert.equal(checkbox.checked,true);
  assert.equal(h.snapshot().payloadCapture,true);
  const secret='UNIQUE_PAYLOAD_SECRET';
  dc.send(secret);
  assert.ok(JSON.stringify(h.snapshot()).includes(secret));
  dc.send('x'.repeat(10000));
  const previews=h.snapshot().events.filter(e=>typeof e.preview==='string');
  assert.equal(previews.findLast(e=>e.direction==='out').preview.length,1024);
  h.api.show('messages');
  assert.match(root.querySelector('main').textContent,/UNIQUE_PAYLOAD_SECRET/);
  checkbox.checked=false;
  checkbox.dispatchEvent({type:'change'});
  assert.equal(h.snapshot().payloadCapture,false);
  dc.send('FUTURE_UNCAPTURED_SECRET'); await h.tick();
  assert.ok(JSON.stringify(h.snapshot()).includes(secret));
  assert.ok(!JSON.stringify(h.snapshot()).includes('FUTURE_UNCAPTURED_SECRET'));
  h.api.clear();
  assert.equal(h.snapshot().events.length,0);
});

test('binary preview respects typed array byte offset and length',t=>{
  const h=setup(t), pc=new h.context.RTCPeerConnection(), dc=pc.createDataChannel('binary');
  h.api.setPayloadCapture(true);
  dc.send(new Uint8Array([0xaa,0xbb,0xcc,0xdd]).subarray(1,3));
  const event=h.snapshot().events.findLast(e=>e.direction==='out');
  assert.equal(event.bytes,2);
  assert.match(event.preview,/bb\s*cc/i);
  assert.doesNotMatch(event.preview,/aa|dd/i);
});

test('Blob previews read only a bounded prefix and leave the native payload intact',async t=>{
  const h=setup(t), pc=new h.context.RTCPeerConnection(), dc=pc.createDataChannel('blob');
  const payload=new Blob([new Uint8Array(1024).fill(0xab),new Uint8Array([0xfe,0xff])]);
  dc.send(payload);
  assert.equal(dc.messages[0],payload);
  assert.equal(h.snapshot().events.findLast(e=>e.kind==='message').preview,undefined);
  await new Promise(setImmediate);
  await h.tick();
  const event=h.snapshot().events.findLast(e=>e.kind==='message');
  assert.equal(event.format,'blob');
  assert.equal(event.bytes,1026);
  assert.equal(event.truncated,true);
  assert.equal(event.preview,Array(1024).fill('ab').join(' '));
});

test('Blob preview work stays bounded and leaves cleared or stopped sessions alone',async t=>{
  const h=makeHarness(source), reads=[];
  class HeldBlob extends Blob {
    arrayBuffer() { return new Promise(resolve=>reads.push(resolve)); }
  }
  h.context.Blob=HeldBlob;
  h.run();
  t.after(()=>h.api.stop());
  const pc=new h.context.RTCPeerConnection(), dc=pc.createDataChannel('held-blob');
  const payload=new HeldBlob(['a']);
  h.api.setPayloadCapture(false);
  dc.send(payload);
  await h.tick();
  assert.equal(reads.length,0);
  h.api.setPayloadCapture(true);
  for(let index=0;index<30;index++) dc.send(payload);
  await h.tick();
  assert.equal(reads.length,16);
  h.api.clear();
  for(const resolve of reads.splice(0)) resolve(new Uint8Array([0x61]).buffer);
  await h.tick();
  assert.equal(h.snapshot().events.length,0);

  dc.send(payload);
  await h.tick();
  assert.equal(reads.length,1);
  h.api.stop();
  reads[0](new Uint8Array([0x61]).buffer);
  await h.tick();
  assert.equal(h.snapshot().events.findLast(e=>e.kind==='message').preview,undefined);
});

test('text previews preserve a leading U+FEFF character', t => {
  const h = setup(t);
  const pc = new h.context.RTCPeerConnection();
  const dc = pc.createDataChannel('unicode');
  const text = '\uFEFFhello';
  h.api.setPayloadCapture(true);
  dc.send(text);
  const event = h.snapshot().events.findLast(entry => entry.direction === 'out');
  assert.equal(event.preview, text);
  assert.equal(event.bytes, 8);
  assert.equal(event.truncated, false);
});

test('untrusted message text is never parsed as HTML',async t=>{
  const h=setup(t), pc=new h.context.RTCPeerConnection(), dc=pc.createDataChannel('<img src=x>');
  h.api.setPayloadCapture(true); dc.send('<img src=x onerror="window.__pwned=true">'); await h.tick();
  assert.equal(h.context.__pwned,undefined);
  assert.equal(h.document.getElementById('__webrtc-devtools-panel').shadowRoot.querySelectorAll('img').length,0);
});

test('default export preserves SDP, candidate addresses and raw reports',async t=>{
  const h=setup(t), pc=new h.context.RTCPeerConnection();
  pc.localDescription={type:'offer',sdp:'PRIVATE_SDP_112233'};
  pc.remoteDescription={type:'answer',sdp:'PRIVATE_SDP_445566'};
  pc.stats=[{id:'local',type:'local-candidate',timestamp:1000,address:'192.0.2.42',port:43210,candidateType:'host',protocol:'udp'},{id:'remote',type:'remote-candidate',timestamp:1000,address:'198.51.100.42',port:12345,candidateType:'host',protocol:'udp'},{id:'transport',type:'transport',timestamp:1000,selectedCandidatePairId:'pair'},{id:'pair',type:'candidate-pair',timestamp:1000,state:'succeeded',localCandidateId:'local',remoteCandidateId:'remote',currentRoundTripTime:0.022}];
  await h.tick();
  const full=JSON.stringify(h.snapshot());
  assert.ok(full.includes('PRIVATE_SDP_112233'));
  assert.ok(full.includes('192.0.2.42'));
  assert.ok(full.includes('198.51.100.42'));
  assert.ok(h.snapshot().peers[0].stats.length>0);
  assert.ok(full.includes('token=secret'));
  assert.ok(full.includes('Fixture title'));
});

test('shows and exports the selected ICE endpoints for a data-only peer',async t=>{
  const h=setup(t), pc=new h.context.RTCPeerConnection();
  pc.createDataChannel('data-only');
  pc.connectionState='connected'; pc.iceConnectionState='connected';
  pc.stats=[
    {id:'transport',type:'transport',selectedCandidatePairId:'selected',iceState:'completed',dtlsState:'connected'},
    {id:'selected',type:'candidate-pair',state:'succeeded',localCandidateId:'local',remoteCandidateId:'remote',currentRoundTripTime:.022},
    {id:'local',type:'local-candidate',address:'2001:db8::7',ip:'192.0.2.9',port:5001,candidateType:'relay',protocol:'udp',relayProtocol:'tls',url:'turns:turn.example:5349?transport=tcp'},
    {id:'remote',type:'remote-candidate',ip:'198.51.100.42',port:5002,candidateType:'srflx',protocol:'udp'},
    {id:'other',type:'remote-candidate',address:'203.0.113.99',port:5003,candidateType:'host',protocol:'udp'}
  ];
  await h.tick();
  const peer=h.snapshot().peers[0], route=peer.transports[0];
  assert.deepEqual(peer.streams,[]);
  assert.equal(route.selectedPairId,'selected');
  assert.equal(route.iceState,'completed');
  assert.equal(route.dtlsState,'connected');
  assert.equal(route.candidatePairState,'succeeded');
  assert.equal(route.rttMs,22);
  assert.deepEqual(route.localEndpoint,{
    address:'2001:db8::7',addressKind:'reported',mdnsHostname:null,addressSource:'stats',port:5001,candidateType:'relay',protocol:'udp',
    relayProtocol:'tls',iceServerUrl:'turns:turn.example:5349?transport=tcp'
  });
  assert.deepEqual(route.remoteEndpoint,{
    address:'198.51.100.42',addressKind:'reported',mdnsHostname:null,addressSource:'stats',port:5002,candidateType:'srflx',protocol:'udp',
    relayProtocol:null,iceServerUrl:null
  });
  assert.equal(peer.stats.find(s=>s.id==='other').address,'203.0.113.99');
  h.api.snapshot().peers[0].transports[0].localEndpoint.address='changed';
  assert.equal(h.snapshot().peers[0].transports[0].localEndpoint.address,'2001:db8::7');

  const root=h.document.getElementById('__webrtc-devtools-panel').shadowRoot;
  const view=root.querySelectorAll('button').find(b=>b.textContent==='Connections');
  view.click();
  const text=root.querySelector('main').textContent;
  assert.equal(view.getAttribute('aria-pressed'),'true');
  assert.match(text,/Local endpoint\[2001:db8::7\]:5001relayUDP/);
  assert.match(text,/Remote endpoint198\.51\.100\.42:5002srflxUDP/);
  assert.match(text,/ICE transport completed · DTLS connected · Candidate pair succeeded · ICE RTT 22\.0 ms/);
  assert.match(text,/Local ICE server turns:turn\.example:5349\?transport=tcp/);
  assert.match(text,/Local TURN server protocol TLS/);
  assert.doesNotMatch(text,/203\.0\.113\.99/);
});

test('reports mDNS and withheld addresses without deriving a peer address or showing credentialed ICE URLs',async t=>{
  const h=setup(t), pc=new h.context.RTCPeerConnection();
  pc.sctp={transport:{iceTransport:{}}};
  const server='turn:fixture-user:fixture-password@turn.example:3478';
  pc.stats=[
    {id:'transport',type:'transport',selectedCandidatePairId:'pair'},
    {id:'pair',type:'candidate-pair',localCandidateId:'local',remoteCandidateId:'remote'},
    {id:'local',type:'local-candidate',address:'example-obfuscated.LOCAL.',port:5001,candidateType:'relay',url:server},
    {id:'remote',type:'remote-candidate',address:null,ip:'198.51.100.42',port:5002,candidateType:'prflx'}
  ];
  await h.tick();
  const peer=h.snapshot().peers[0], route=peer.transports[0];
  assert.equal(route.localEndpoint.addressKind,'mdns');
  assert.equal(route.remoteEndpoint.addressKind,'unavailable');
  assert.equal(route.remoteEndpoint.address,null);
  assert.equal(route.remoteEndpoint.mdnsHostname,null);
  assert.equal(route.remoteEndpoint.addressSource,null);
  assert.equal(route.localEndpoint.iceServerUrl,null);
  assert.equal(peer.stats.find(s=>s.id==='local').url,server);
  assert.equal(route.rttMs,null);
  assert.equal(route.iceState,null);
  assert.equal(route.dtlsState,null);

  const root=h.document.getElementById('__webrtc-devtools-panel').shadowRoot;
  root.querySelectorAll('button').find(b=>b.textContent==='Connections').click();
  const text=root.querySelector('main').textContent;
  assert.match(text,/example-obfuscated\.LOCAL\.:5001 \(mDNS hostname\)/);
  assert.match(text,/Address unavailable · port 5002/);
  assert.match(text,/browser left the address out of its stats/);
  assert.match(text,/privacy even when the connection works/);
  assert.doesNotMatch(text,/198\.51\.100\.42|fixture-password/);
});

function aliasFixture() {
  const local={address:'Known-Local.LOCAL.',port:45101,protocol:'udp',foundation:'local-foundation',usernameFragment:'local-fragment'};
  const remote={port:45102,protocol:'udp',foundation:'remote-foundation',usernameFragment:'remote-fragment'};
  return {
    stats:[
      {id:'transport',type:'transport',selectedCandidatePairId:'pair'},
      {id:'pair',type:'candidate-pair',localCandidateId:'local',remoteCandidateId:'remote'},
      {id:'local',type:'local-candidate',candidateType:'host',...local},
      {id:'remote',type:'remote-candidate',candidateType:'host',address:null,ip:'203.0.113.42',...remote}
    ],
    nativePair:{
      local:{...local,type:'host',address:'known-local.local'},
      remote:{...remote,type:'host',address:'remote-alias.LOCAL.'}
    }
  };
}

test('shows and exports a uniquely matched native mDNS hostname without replacing raw stats',async t=>{
  const { stats, nativePair }=aliasFixture();
  const h=makeHarness(source);
  h.PeerConnection.prototype.getSenders=function(){return this.fixtureSenders || [];};
  h.PeerConnection.prototype.getReceivers=function(){return this.fixtureReceivers || [];};
  h.run();
  t.after(()=>h.api.stop());
  const pc=new h.PeerConnection();
  let reads=0;
  const transport={iceTransport:{getSelectedCandidatePair(){reads++; return nativePair;}}};
  pc.sctp={transport};
  pc.fixtureSenders=[{transport}];
  pc.fixtureReceivers=[{transport}];
  pc.stats=[...stats,{id:'bundled',type:'transport',selectedCandidatePairId:'pair'}];
  h.api.attach(pc);
  await Promise.resolve();
  assert.equal(reads,1);
  const peer=h.snapshot().peers[0];
  for(const route of peer.transports) {
    assert.equal(route.localEndpoint.address,'Known-Local.LOCAL.');
    assert.equal(route.localEndpoint.addressSource,'stats');
    assert.equal(route.localEndpoint.mdnsHostname,null);
    assert.equal(route.remoteEndpoint.address,null);
    assert.equal(route.remoteEndpoint.addressKind,'unavailable');
    assert.equal(route.remoteEndpoint.mdnsHostname,'remote-alias.LOCAL.');
    assert.equal(route.remoteEndpoint.addressSource,'selected-ice-transport');
  }
  assert.deepEqual(peer.stats,pc.stats);
  h.api.show('connections');
  const root=h.document.getElementById('__webrtc-devtools-panel').shadowRoot;
  assert.match(root.querySelector('main').textContent,/remote-alias\.LOCAL\.:45102 \(mDNS hostname from selected ICE transport\)/);

  // The media receiver reaches the same ICE transport when SCTP and senders are absent.
  pc.sctp=null;
  pc.fixtureSenders=[];
  await h.tick();
  assert.equal(reads,2);
  assert.equal(h.snapshot().peers[0].transports[0].remoteEndpoint.mdnsHostname,'remote-alias.LOCAL.');
});

test('requires a matching selected ICE pair and a valid mDNS alias',async t=>{
  const cases=[
    ['local port mismatch','local','port',59999],
    ['remote candidate type mismatch','remote','type','prflx'],
    ['remote protocol mismatch','remote','protocol','tcp'],
    ['known local address mismatch','local','address','other-local.local'],
    ['remote foundation mismatch','remote','foundation','wrong-foundation'],
    ['remote ICE generation mismatch','remote','usernameFragment','wrong-fragment'],
    ['literal remote IP','remote','address','203.0.113.71'],
    ['non-mDNS hostname','remote','address','host.example'],
    ['malformed local alias','remote','address','remote/alias.local']
  ];
  for(const [name,side,key,value] of cases) await t.test(name,async subtest=>{
    const h=setup(subtest), pc=new h.context.RTCPeerConnection();
    const { stats, nativePair }=aliasFixture();
    nativePair[side][key]=value;
    pc.stats=stats;
    pc.sctp={transport:{iceTransport:{getSelectedCandidatePair:()=>nativePair}}};
    await h.tick();
    const peer=h.snapshot().peers[0];
    assert.equal(peer.transports[0].remoteEndpoint.mdnsHostname,null);
    assert.equal(peer.transports[0].remoteEndpoint.addressSource,null);
    assert.deepEqual(peer.stats,stats);
  });
});

test('rejects multiple matching native transports or distinct selected stats pairs',async t=>{
  const h=makeHarness(source);
  h.PeerConnection.prototype.getSenders=function(){return this.fixtureSenders || [];};
  h.run();
  t.after(()=>h.api.stop());
  const pc=new h.context.RTCPeerConnection();
  const { stats, nativePair }=aliasFixture();
  const transport={iceTransport:{getSelectedCandidatePair:()=>nativePair}};
  const otherTransport={iceTransport:{getSelectedCandidatePair:()=>({...nativePair,remote:{...nativePair.remote,address:'other-alias.local'}})}};
  pc.stats=stats;
  pc.sctp={transport};
  pc.fixtureSenders=[{transport:otherTransport}];
  await h.tick();
  assert.equal(h.snapshot().peers[0].transports[0].remoteEndpoint.mdnsHostname,null);

  pc.fixtureSenders=[];
  pc.stats=[...stats,{id:'transport-2',type:'transport',selectedCandidatePairId:'pair-2'},{...stats[1],id:'pair-2'}];
  await h.tick();
  const routes=h.snapshot().peers[0].transports;
  assert.equal(routes.length,2);
  assert.ok(routes.every(route=>route.remoteEndpoint.mdnsHostname===null));
});

test('keeps nominated candidates separate when a transport has no selected pair or its record is missing',async t=>{
  const h=setup(t), pc=new h.context.RTCPeerConnection();
  pc.stats=[
    {id:'unselected',type:'transport',iceState:'checking'},
    {id:'missing',type:'transport',selectedCandidatePairId:'unreported-pair'},
    {id:'nominated',type:'candidate-pair',nominated:true,state:'succeeded',remoteCandidateId:'alternate'},
    {id:'alternate',type:'remote-candidate',address:'203.0.113.50',port:5002,candidateType:'host'}
  ];
  await h.tick();
  const [unselected,missing]=h.snapshot().peers[0].transports;
  assert.equal(unselected.selectedPairId,null);
  assert.equal(missing.selectedPairId,'unreported-pair');
  for(const route of [unselected,missing]) {
    assert.equal(route.localEndpoint,null);
    assert.equal(route.remoteEndpoint,null);
    assert.equal(route.candidatePairState,null);
  }
  const root=h.document.getElementById('__webrtc-devtools-panel').shadowRoot;
  root.querySelectorAll('button').find(b=>b.textContent==='Connections').click();
  const text=root.querySelector('main').textContent;
  assert.match(text,/No selected ICE route reported\./);
  assert.match(text,/Candidate details unavailable/);
  assert.doesNotMatch(text,/203\.0\.113\.50/);
});

test('RTP rates use report timestamps, interval loss, and correct second-to-ms conversions',async t=>{
  const h=setup(t), pc=new h.context.RTCPeerConnection();
  pc.stats=mediaStats(1000,1000,100,2); await h.tick();
  pc.stats=mediaStats(3000,5000,180,22); await h.tick();
  const streams=h.snapshot().peers[0].streams;
  const inbound=streams.find(s=>s.type==='inbound-rtp');
  assert.equal(inbound.bitrateKbps,16);
  assert.equal(inbound.lossPercent,20);
  assert.equal(inbound.jitterMs,12);
  assert.equal(streams.find(s=>s.type==='outbound-rtp').bitrateKbps,32);
});

test('first samples, counter resets, and repeated timestamps do not invent rates',async t=>{
  const h=setup(t), pc=new h.context.RTCPeerConnection();
  pc.stats=mediaStats(1000,1000,100,-2); await h.tick();
  let stream=h.snapshot().peers[0].streams[0];
  assert.equal(stream.bitrateKbps,null);
  assert.equal(stream.lost,-2,'raw negative lost counters are preserved');
  pc.stats=mediaStats(1000,2000,110,-1); await h.tick();
  assert.equal(h.snapshot().peers[0].streams[0].bitrateKbps,null);
  pc.stats=mediaStats(2000,50,2,0); await h.tick();
  assert.equal(h.snapshot().peers[0].streams[0].bitrateKbps,null);
});

test('event storage is bounded under sustained traffic',t=>{
  const h=setup(t), pc=new h.context.RTCPeerConnection(), dc=pc.createDataChannel('burst');
  for(let i=0;i<2000;i++) dc.send('m');
  const snap=h.snapshot();
  assert.ok(snap.events.length<=300);
  assert.ok(snap.eventsDropped>0);
  assert.equal(snap.channels[0].sent,2000);
});

test('stop restores patches, removes timers/listeners, and never closes the app connection',async t=>{
  const h=makeHarness(source), Native=h.context.RTCPeerConnection, nativeSend=h.DataChannel.prototype.send, nativeOffer=h.PeerConnection.prototype.createOffer;
  h.run();
  const api=h.api, pc=new h.context.RTCPeerConnection(), dc=pc.createDataChannel('stop');
  const before=plain(api.snapshot()); api.stop();
  assert.equal(h.context.RTCPeerConnection,Native);
  assert.equal(h.DataChannel.prototype.send,nativeSend);
  assert.equal(h.PeerConnection.prototype.createOffer,nativeOffer);
  assert.equal(pc.connectionState,'new');
  assert.equal(api.active,false);
  assert.equal(h.intervals.size,0);
  dc.send('after-stop'); dc.dispatchEvent({type:'message',data:'after-stop'}); await h.tick();
  assert.equal(api.snapshot().channels[0].sent,before.channels[0].sent);
  assert.equal(api.snapshot().channels[0].received,before.channels[0].received);
});

test('stop preserves another tool’s later wrappers and they remain pass-through',t=>{
  const h=setup(t), wrapped=h.DataChannel.prototype.send;
  const later=function(...args){ return Reflect.apply(wrapped,this,args); };
  h.DataChannel.prototype.send=later;
  h.api.stop();
  assert.equal(h.DataChannel.prototype.send,later);
  const dc=new h.DataChannel('after');
  dc.send('still works');
  assert.equal(dc.messages[0],'still works');
});

test('pending stats cannot mutate the stopped session',async t=>{
  const h=setup(t), pc=new h.context.RTCPeerConnection();
  let resolve; pc.statsPromise=new Promise(r=>resolve=r);
  await h.tick(); h.api.stop();
  const before=JSON.stringify(h.api.snapshot().peers);
  resolve(new Map([['late',{id:'late',type:'inbound-rtp',timestamp:9999,bytesReceived:1234,packetsReceived:12}]]));
  await h.tick();
  assert.equal(JSON.stringify(h.api.snapshot().peers),before);
});


test('document-start install mounts once the DOM exists',t=>{
  const h=makeHarness(source), html=h.document.documentElement, body=h.document.body;
  h.document.documentElement=null; h.document.body=null;
  h.run(); t.after(()=>h.api.stop());
  assert.equal(h.api.active,true);
  const pc=new h.context.RTCPeerConnection();
  assert.equal(h.snapshot().peers.length,1);
  h.document.documentElement=html; h.document.body=body;
  h.document.dispatchEvent({type:'DOMContentLoaded'});
  assert.ok(h.document.getElementById('__webrtc-devtools-panel'));
});

test('remount retains the payload capture checkbox state',t=>{
  const h=setup(t);
  h.api.setPayloadCapture(false);
  h.document.getElementById('__webrtc-devtools-panel').remove();
  h.api.show();
  const inputs=h.document.getElementById('__webrtc-devtools-panel').shadowRoot.querySelectorAll('input');
  assert.equal(inputs[0].checked,false);
});

test('show can select a known view and preserves it on later calls',t=>{
  const h=setup(t);
  const root=h.document.getElementById('__webrtc-devtools-panel').shadowRoot;
  const activeView=()=>root.querySelector('[aria-pressed="true"]').textContent;
  assert.equal(activeView(),'Stats');
  h.api.show('messages');
  assert.equal(activeView(),'Messages');
  h.api.show();
  h.api.show('unknown');
  assert.equal(activeView(),'Messages');
  h.api.show('connections');
  assert.equal(activeView(),'Connections');
});

test('an immutable occupied namespace leaves native APIs untouched',()=>{
  const h=makeHarness(source), Native=h.context.RTCPeerConnection, send=h.DataChannel.prototype.send, offer=h.PeerConnection.prototype.createOffer;
  Object.defineProperty(h.context,'__webrtcDevTools',{value:Object.freeze({occupied:true}),configurable:false,writable:false});
  assert.doesNotThrow(()=>h.run());
  assert.equal(h.context.RTCPeerConnection,Native);
  assert.equal(h.DataChannel.prototype.send,send);
  assert.equal(h.PeerConnection.prototype.createOffer,offer);
  assert.equal(h.intervals.size,0);
});

test('full snapshots retain every reported raw stats object and unfamiliar fields',async t=>{
  const h=setup(t), pc=new h.context.RTCPeerConnection();
  pc.stats=Array.from({length:600},(_,i)=>({id:'raw-'+i,type:'future-report',timestamp:1000,newBrowserMetric:i,nested:{future:true}}));
  await h.tick();
  const raw=h.snapshot().peers[0].stats;
  assert.equal(raw.length,600);
  assert.equal(raw[599].newBrowserMetric,599);
  assert.deepEqual(raw[599].nested,{future:true});
  const previousSnapshot = h.api.snapshot();
  previousSnapshot.peers[0].stats[599].nested.future = false;
  assert.deepEqual(h.snapshot().peers[0].stats[599].nested, { future: true });
});

test('SDP remains in place while its contents are unchanged', async t => {
  const h = setup(t);
  const pc = new h.context.RTCPeerConnection();
  pc.localDescription = { type: 'offer', sdp: 'v=0' };
  const panel = h.document.getElementById('__webrtc-devtools-panel').shadowRoot;
  panel.querySelectorAll('button').find(button => button.textContent === 'SDP').click();
  const local = panel.querySelector('pre');
  await h.tick();
  await h.tick();
  assert.equal(panel.querySelector('pre'), local);

  pc.localDescription.sdp += '\r\na=candidate:updated';
  await h.tick();
  assert.equal(panel.querySelector('pre').textContent, pc.localDescription.sdp);
});
