import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright';

const root=fileURLToPath(new URL('../',import.meta.url));
const source=await readFile(resolve(root,'src/inspector.js'),'utf8');
const bookmarklet=(await readFile(resolve(root,'dist/webrtc-devtools.bookmarklet.txt'),'utf8')).trim();
const mime={'.html':'text/html','.js':'text/javascript','.txt':'text/plain','.css':'text/css'};
const server=createServer(async(req,res)=>{
  try {
    const pathname=decodeURIComponent(new URL(req.url,'http://localhost').pathname);
    if(pathname==='/fixture') {
      res.writeHead(200,{'content-type':'text/html'});
      res.end('<!doctype html><html><head><meta charset="utf-8"><title>Fixture</title></head><body><h1>Browser test fixture</h1></body></html>');
      return;
    }
    const filename=resolve(root,'.'+(pathname==='/'?'/index.html':pathname));
    if(!filename.startsWith(root.endsWith(sep)?root:root+sep)) throw new Error('invalid path');
    const data=await readFile(filename);
    res.writeHead(200,{'content-type':mime[extname(filename)]||'application/octet-stream'});res.end(data);
  } catch {res.writeHead(404);res.end('Not found');}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin=`http://127.0.0.1:${server.address().port}`;
const siteUrl=process.env.SITE_URL?.replace(/\/+$/, '') || origin;
const engines={chromium,firefox,webkit};
const names=(process.env.BROWSERS||'chromium,firefox,webkit').split(',');
const scenarios=[
  { mode: 'mixed', media: ['audio', 'video'], data: true },
  { mode: 'data', media: [], data: true },
  { mode: 'audio', media: ['audio'], data: false },
  { mode: 'video', media: ['video'], data: false }
];
const endpointSides = ['local', 'remote'];
const mdnsHostnamePattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+local\.?$/i;
const unspecifiedAddress = /^(?:0\.0\.0\.0|::|(?:0{1,4}:){7}0{1,4})$/;

function statsAddress(candidate) {
  return Object.hasOwn(candidate, 'address') ? candidate.address : candidate.ip;
}

function sameRoute(statsPath, nativePair) {
  return endpointSides.every(side => {
    const fromStats = statsPath[side];
    const fromIce = nativePair[side];
    if (!fromStats?.candidateType || !fromStats.protocol || !fromStats.port || !fromIce) return false;
    if (fromStats.port !== fromIce.port || fromStats.candidateType !== fromIce.type ||
        fromStats.protocol.toLowerCase() !== fromIce.protocol?.toLowerCase()) return false;
    const address = statsAddress(fromStats)?.trim();
    const hostname = value => value.trim().toLowerCase().replace(/\.$/, '');
    if (address && !unspecifiedAddress.test(address) && fromIce.address &&
        hostname(address) !== hostname(fromIce.address)) return false;
    return ['foundation', 'usernameFragment', 'tcpType'].every(field => {
      const statsValue = fromStats[field]?.trim();
      const nativeValue = fromIce[field]?.trim();
      return !statsValue || !nativeValue || statsValue === nativeValue;
    });
  });
}

async function checkConnectedMode(page, { mode, media, data }) {
  try {
    await page.waitForFunction(({ media, data }) => {
      const demo = window.__webrtcDemo;
      const snapshot = window.__webrtcDevTools?.snapshot();
      // WebKit can keep the aggregate connectionState at "connecting" after ICE,
      // the selected DTLS route, and application traffic are all working.
      if (demo?.peers.length !== 2 || !demo.peers.every(peer => ['connected', 'completed'].includes(peer.iceConnectionState))) return false;
      if (data && demo.dataChannel?.readyState !== 'open') return false;
      if (snapshot?.peers.length !== 2 || !snapshot.peers.every(peer => peer.transports.some(route => route.selectedPairId))) return false;
      const streams = snapshot.peers.flatMap(peer => peer.streams);
      return media.every(kind => ['inbound-rtp', 'outbound-rtp'].every(type =>
        streams.some(stream => stream.kind === kind && stream.type === type && stream.bytes > 0 && stream.bitrateKbps > 0)
      ));
    }, { media, data }, { timeout: 25000, polling: 150 });
  } catch (error) {
    const observed = await page.evaluate(() => ({
      status: document.querySelector('#status')?.textContent,
      channel: window.__webrtcDemo?.dataChannel?.readyState,
      peers: window.__webrtcDevTools?.snapshot().peers.map(peer => ({
        ice: peer.iceConnectionState,
        connection: peer.connectionState,
        selected: peer.transports.some(route => route.selectedPairId),
        streams: peer.streams.map(({ kind, type, bytes, bitrateKbps }) => ({ kind, type, bytes, bitrateKbps }))
      }))
    }));
    throw new Error(`${mode} loopback did not report the expected traffic: ${JSON.stringify(observed)}`, { cause: error });
  }

  const { snapshot, hasData, browserIce } = await page.evaluate(() => {
    const devtools = window.__webrtcDevTools;
    const demo = window.__webrtcDemo;
    const pickCandidate = candidate => {
      if (!candidate) return null;
      const { address, port, protocol, type, foundation, usernameFragment, tcpType } = candidate;
      return { address, port, protocol, type, foundation, usernameFragment, tcpType };
    };
    const browserIce = Object.fromEntries(demo.peers.map(peer => {
      const dtls = [peer.sctp?.transport, ...peer.getSenders().map(sender => sender.transport),
        ...peer.getReceivers().map(receiver => receiver.transport)];
      const iceTransports = new Set(dtls.map(transport => transport?.iceTransport).filter(Boolean));
      const selectedPairs = [];
      let canReadSelectedPair = false;
      for (const transport of iceTransports) {
        if (typeof transport.getSelectedCandidatePair !== 'function') continue;
        canReadSelectedPair = true;
        const pair = transport.getSelectedCandidatePair();
        if (pair) selectedPairs.push({ local: pickCandidate(pair.local), remote: pickCandidate(pair.remote) });
      }
      return [devtools.attach(peer), { canReadSelectedPair, selectedPairs }];
    }));
    return { snapshot: devtools.snapshot(), hasData: Boolean(demo.dataChannel), browserIce };
  });
  assert.equal(snapshot.peers.length, 2, `${mode} peer count`);
  assert.equal(hasData, data, `${mode} data-channel presence`);
  assert.equal(snapshot.channels.length, data ? 2 : 0, `${mode} inspector channel count`);
  const actualKinds = new Set(snapshot.peers.flatMap(peer => peer.streams)
    .filter(stream => stream.bytes > 0).map(stream => stream.kind));
  assert.deepEqual([...actualKinds].sort(), [...media].sort(), `${mode} live RTP kinds`);

  const aliases = [];
  for (const peer of snapshot.peers) {
    const raw = new Map(peer.stats.map(stat => [stat.id, stat]));
    const selected = peer.transports.filter(route => route.selectedPairId);
    assert.ok(selected.length > 0, `${mode} selected route on ${peer.id}`);
    const selectedStatsPaths = selected.map(route => {
      assert.equal(route.selectedPairId, raw.get(route.id)?.selectedCandidatePairId);
      const pair = raw.get(route.selectedPairId);
      assert.equal(pair?.type, 'candidate-pair');
      if (pair.state) assert.equal(route.candidatePairState, pair.state);
      return { route, local: raw.get(pair.localCandidateId), remote: raw.get(pair.remoteCandidateId) };
    });
    assert.ok(browserIce[peer.id], `${mode} observed native peer ${peer.id}`);
    for (const statsPath of selectedStatsPaths) {
      const matchingPairs = browserIce[peer.id].selectedPairs.filter(pair => sameRoute(statsPath, pair));
      const [nativePair] = matchingPairs;
      const matchesOneStatsPair = nativePair && selectedStatsPaths.every(path =>
        path.route.selectedPairId === statsPath.route.selectedPairId || !sameRoute(path, nativePair)
      );
      const matched = matchingPairs.length === 1 && matchesOneStatsPair ? nativePair : null;
      for (const side of endpointSides) {
        const candidate = statsPath[side];
        const endpoint = statsPath.route[`${side}Endpoint`];
        if (!candidate) {
          assert.equal(endpoint, null);
          continue;
        }
        assert.equal(candidate.type, `${side}-candidate`);
        assert.ok(endpoint, `${mode} ${side} endpoint`);
        assert.ok(['reported', 'mdns', 'unspecified', 'unavailable'].includes(endpoint.addressKind));
        const address = statsAddress(candidate)?.trim() || null;
        assert.ok(endpoint.address === address, `${mode} ${side} endpoint keeps its original stats address`);
        if (candidate.port > 0) assert.equal(endpoint.port, candidate.port);
        if (candidate.candidateType) assert.equal(endpoint.candidateType, candidate.candidateType);
        const nativeAddress = matched?.[side].address?.trim();
        const expectedAlias = !address && nativeAddress?.replace(/\.$/, '').length <= 253 &&
          mdnsHostnamePattern.test(nativeAddress) ? nativeAddress : null;
        assert.ok(endpoint.mdnsHostname === expectedAlias, `${mode} ${side} alias must match one exact native pair`);
        const expectedSource = expectedAlias ? 'selected-ice-transport' : address ? 'stats' : null;
        assert.equal(endpoint.addressSource, expectedSource, `${mode} ${side} address source`);
        if (expectedAlias) {
          assert.equal(endpoint.addressKind, 'unavailable');
          aliases.push(expectedAlias);
        }
      }
    }
  }

  const inspector = page.locator('#__webrtc-devtools-panel');
  await inspector.getByRole('button', { name: 'Connections', exact: true }).click();
  await inspector.getByText(/^local endpoint\b/i).first().waitFor();
  await inspector.getByText(/^remote endpoint\b/i).first().waitFor();
  if (aliases.length) {
    const label = '(mDNS hostname from selected ICE transport)';
    await inspector.getByText(label).first().waitFor();
    const display = await inspector.locator('main').textContent();
    assert.ok(aliases.every(alias => display.includes(alias)), `${mode} shows the confirmed aliases in Connections`);
  }
  const availability = Object.values(browserIce).some(peer => peer.canReadSelectedPair)
    ? `${aliases.length} exact native mDNS aliases` : 'native selected-pair API unavailable';
  console.log(`INFO ${mode}: ${availability}`);
}

let failed=0;
try {
  for(const name of names) {
    let browser;
    try {
      assert.ok(engines[name],`unknown BROWSERS entry ${name}`);
      const options={headless:true};
      if(name==='chromium' && process.env.CHROMIUM_EXECUTABLE) {
        options.executablePath=process.env.CHROMIUM_EXECUTABLE;
        options.args=process.env.CHROMIUM_ARGS ? JSON.parse(process.env.CHROMIUM_ARGS) : ['--no-sandbox','--disable-dev-shm-usage'];
      }
      browser=await engines[name].launch(options);
      const context=await browser.newContext({viewport:{width:1280,height:900}});
      const page=await context.newPage();
      const errors=[];
      page.on('pageerror',error=>errors.push(error.message));

      await page.goto(origin+'/fixture');
      await page.evaluate(()=>{
        window.__original={constructor:RTCPeerConnection,send:RTCDataChannel.prototype.send,offer:RTCPeerConnection.prototype.createOffer};
        window.__earlyPc=new RTCPeerConnection({iceServers:[]});
        window.__earlyDc=__earlyPc.createDataChannel('early-channel');
        const native=RTCPeerConnection.prototype.createOffer;
        RTCPeerConnection.prototype.createOffer=function(...args){const result=Reflect.apply(native,this,args);window.__nativeOfferPromise=result;return result;};
      });
      await page.addScriptTag({content:source});
      let result=await page.evaluate(()=>{
        __webrtcDevTools.attach(__earlyPc);__webrtcDevTools.attach(__earlyPc);__webrtcDevTools.attachChannel(__earlyDc,__earlyPc);
        const promise=__earlyPc.createOffer();promise.catch(()=>{});
        return {peers:__webrtcDevTools.snapshot().peers.length,channels:__webrtcDevTools.snapshot().channels.length,identity:promise===__nativeOfferPromise};
      });
      assert.equal(result.peers,1);assert.equal(result.channels,1);assert.equal(result.identity,true);
      await page.evaluate(()=>{window.__firstApi=__webrtcDevTools;window.__firstConstructor=RTCPeerConnection;});
      await page.addScriptTag({content:source});
      assert.equal(await page.evaluate(()=>__firstApi===__webrtcDevTools && __firstConstructor===RTCPeerConnection && document.querySelectorAll('#__webrtc-devtools-panel').length===1),true);
      result=await page.evaluate(async()=>{
        await __earlyPc.setLocalDescription(await __earlyPc.createOffer());
        const failures=[];
        for(const send of [__original.send,__earlyDc.send]) {
          try {Reflect.apply(send,__earlyDc,['while connecting']);failures.push('no error');}
          catch(error) {failures.push(error.name+':'+error.message);}
        }
        const event=new MessageEvent('message',{data:'<img src=x onerror="window.__fixtureExecuted=true">'});
        let sameEvent=false;
        __earlyDc.onmessage=actual=>{sameEvent=actual===event;};
        __earlyDc.dispatchEvent(event);
        return {failures,sameEvent,snapshot:__webrtcDevTools.snapshot()};
      });
      assert.equal(result.failures[0],result.failures[1]);
      assert.match(result.failures[0],/^InvalidStateError:/);
      assert.equal(result.sameEvent,true);
      assert.equal(result.snapshot.payloadCapture,true);
      assert.ok(result.snapshot.peers[0].sdp.local.startsWith('v=0'));
      assert.ok(Array.isArray(result.snapshot.peers[0].stats));
      await page.locator('#__webrtc-devtools-panel').getByRole('button',{name:'Messages',exact:true}).click();
      assert.equal(await page.locator('#__webrtc-devtools-panel').locator('img').count(),0);
      assert.equal(await page.evaluate(()=>window.__fixtureExecuted===true),false);
      const downloaded=page.waitForEvent('download');
      await page.locator('#__webrtc-devtools-panel').getByRole('button',{name:'Export JSON',exact:true}).click();
      const download=await downloaded;
      const exported=JSON.parse(await readFile(await download.path(),'utf8'));
      assert.ok(exported.peers[0].sdp.local.startsWith('v=0'));
      assert.ok(exported.events.some(e=>e.preview?.includes('<img src=x')));
      await page.locator('#__webrtc-devtools-panel').getByRole('button',{name:'Hide',exact:true}).click();
      assert.equal(await page.locator('#__webrtc-devtools-panel').isVisible(),false);
      await page.addScriptTag({content:source});
      assert.equal(await page.locator('#__webrtc-devtools-panel').isVisible(),true);
      if(process.env.BROWSER_SCREENSHOT) await page.screenshot({path:process.env.BROWSER_SCREENSHOT});
      await page.evaluate(()=>{__earlyPc.close();__webrtcDevTools.stop();});

      if(!process.env.BROWSER_SMOKE_ONLY) {
      await page.goto(siteUrl+'/demo.html');
      const mediaSupport = await page.evaluate(() => ({
        audio: typeof window.AudioContext === 'function' || typeof window.webkitAudioContext === 'function',
        video: typeof HTMLCanvasElement.prototype.captureStream === 'function'
      }));
      const mixed = scenarios[0];
      assert.equal(await page.locator('#mode').inputValue(), mixed.mode);
      const mixedSupported = mixed.media.every(kind => mediaSupport[kind]);
      const primary = mixedSupported ? mixed : scenarios[1];
      if (!mixedSupported) {
        console.log(`NOTE ${name}: mixed mode skipped because the browser lacks the ${mixed.media.filter(kind => !mediaSupport[kind]).join(' and ')} source API. Running the main data-channel checks in data mode.`);
        await page.selectOption('#mode', primary.mode);
      }
      await page.click('#start');
      await checkConnectedMode(page, primary);
      console.log(`PASS ${name}: ${primary.mode} loopback and selected ICE endpoints`);
      const inspector = page.locator('#__webrtc-devtools-panel');
      const capture = inspector.getByRole('checkbox', { name: 'Capture payload previews', exact: true });
      assert.equal(await capture.isChecked(), true);
      const previewText = '<img src=x onerror="window.__payloadExecuted=true">';
      result=await page.evaluate(async text=>{
        const dc=__webrtcDemo.dataChannel;
        const got=[];
        let returned;
        await new Promise((resolve,reject)=>{
          const handler=e=>{
            got.push(typeof e.data==='string'?e.data:Array.from(new Uint8Array(e.data)));
            if(got.length===3){clearTimeout(timer);dc.removeEventListener('message',handler);resolve();}
          };
          const timer=setTimeout(()=>{dc.removeEventListener('message',handler);reject(new Error('Text/binary echo timed out after 8 seconds.'));},8000);
          dc.addEventListener('message',handler);
          try {
            returned=dc.send(text);
            dc.send(new Uint8Array([0xaa,0xbb,0xcc,0xdd]).subarray(1,3));
            dc.send(new Blob([new Uint8Array([0xfa,0xce,0x01])]));
          } catch(error) {clearTimeout(timer);dc.removeEventListener('message',handler);reject(error);}
        });
        return {got,snapshot:__webrtcDevTools.snapshot(),returned:returned===undefined};
      }, previewText);
      assert.equal(result.returned,true);
      assert.equal(result.snapshot.payloadCapture,true);
      assert.deepEqual(result.got,[previewText,[0xbb,0xcc],[0xfa,0xce,0x01]]);
      for (const direction of ['in', 'out']) {
        assert.ok(result.snapshot.events.some(event => event.direction === direction && event.preview === previewText));
        assert.ok(result.snapshot.events.some(event => event.direction === direction && event.bytes === 2 && event.preview === 'bb cc'));
      }
      await page.waitForFunction(() => window.__webrtcDevTools.snapshot().events.some(event =>
        event.direction === 'out' && event.format === 'blob' && event.bytes === 3 && event.preview === 'fa ce 01'
      ));
      await inspector.getByRole('button', { name: 'Messages', exact: true }).click();
      await inspector.getByText(previewText, { exact: true }).first().waitFor();
      assert.equal(await inspector.locator('img').count(),0);
      assert.equal(await page.evaluate(() => window.__payloadExecuted === true), false);

      await capture.uncheck();
      const uncapturedText = 'TEST_PAYLOAD_CAPTURE_DISABLED_6175';
      result=await page.evaluate(async text=>{
        const dc=__webrtcDemo.dataChannel;
        const before=__webrtcDevTools.snapshot().events.length;
        await new Promise((resolve,reject)=>{
          const handler=e=>{if(e.data===text){clearTimeout(timer);dc.removeEventListener('message',handler);resolve();}};
          const timer=setTimeout(()=>{dc.removeEventListener('message',handler);reject(new Error('Capture-disabled text echo timed out after 8 seconds.'));},8000);
          dc.addEventListener('message',handler);
          try {dc.send(text);}
          catch(error) {clearTimeout(timer);dc.removeEventListener('message',handler);reject(error);}
        });
        const snapshot=__webrtcDevTools.snapshot();
        return {snapshot,newMessages:snapshot.events.slice(before).filter(event=>event.kind==='message')};
      }, uncapturedText);
      assert.equal(result.snapshot.payloadCapture,false);
      const directions = new Set(result.newMessages.map(event => event.direction));
      assert.deepEqual(directions, new Set(['in', 'out']));
      assert.ok(result.newMessages.every(event=>event.bytes===uncapturedText.length && event.preview===undefined));

      await inspector.getByRole('button', { name: 'Connections', exact: true }).click();
      await inspector.getByRole('button', { name: 'Hide', exact: true }).click();
      await page.getByRole('button', { name: 'Show messages', exact: true }).click();
      assert.equal(await inspector.getByRole('button', { name: 'Messages', exact: true }).getAttribute('aria-pressed'), 'true');
      assert.equal(await capture.isChecked(), false);

      const payloadDownload = page.waitForEvent('download');
      await inspector.getByRole('button', { name: 'Export JSON', exact: true }).click();
      const payloadExport = JSON.parse(await readFile(await (await payloadDownload).path(), 'utf8'));
      assert.equal(payloadExport.payloadCapture,false);
      assert.ok(payloadExport.peers.every(peer => peer.sdp.local.startsWith('v=0') && peer.stats.length > 0));
      for (const direction of ['in', 'out']) {
        assert.ok(payloadExport.events.some(event => event.direction === direction && event.preview === previewText));
        assert.ok(payloadExport.events.some(event => event.direction === direction && event.preview === 'bb cc'));
      }
      assert.ok(payloadExport.events.some(event => event.format === 'blob' && event.bytes === 3 && event.preview === 'fa ce 01'));
      assert.ok(!JSON.stringify(payloadExport).includes(uncapturedText));

      result=await page.evaluate(()=>{
        const dc=__webrtcDemo.dataChannel;
        const oldSend=RTCDataChannel.prototype.send;
        const otherTool=function(...args){return Reflect.apply(oldSend,this,args);};
        RTCDataChannel.prototype.send=otherTool;
        const before=__webrtcDevTools.snapshot().channels.map(c=>({sent:c.sent,received:c.received}));
        __webrtcDevTools.stop();dc.send('after-inspector-stop');
        return {preserved:RTCDataChannel.prototype.send===otherTool,open:dc.readyState,before,after:__webrtcDevTools.snapshot().channels.map(c=>({sent:c.sent,received:c.received}))};
      });
      assert.equal(result.preserved,true);assert.equal(result.open,'open');assert.deepEqual(result.after,result.before);
      await page.evaluate(()=>__webrtcDemo.stop());
      await page.waitForFunction(()=>__webrtcDemo.peers.length===0);

      for (const scenario of scenarios.slice(1)) {
        if (scenario.mode === primary.mode) continue;
        if (scenario.media.some(kind => !mediaSupport[kind])) {
          console.log(`NOTE ${name}: ${scenario.mode} mode skipped because the browser lacks the media source API.`);
          continue;
        }
        await page.goto(siteUrl+'/demo.html');
        await page.selectOption('#mode', scenario.mode);
        await page.click('#start');
        await checkConnectedMode(page, scenario);
        if (scenario.data) {
          await page.locator('#__webrtc-devtools-panel').getByRole('button', { name: 'Hide', exact: true }).click();
          await page.click('#send-text');
          await page.click('#send-binary');
          await page.waitForFunction(() => {
            const log = document.querySelector('#log').textContent;
            return log.includes('B → A (echo): {"type":"hello"') && log.includes('B → A (echo): 16 binary bytes');
          });
        } else {
          assert.ok(await page.locator('#send-text').isDisabled());
          assert.ok(await page.locator('#send-binary').isDisabled());
          assert.ok(await page.locator('#show-messages').isHidden());
        }
        await page.evaluate(() => window.__webrtcDemo.stop());
        await page.waitForFunction(() => window.__webrtcDemo.peers.length === 0);
        console.log(`PASS ${name}: ${scenario.mode} loopback and selected ICE endpoints`);
      }
      }
      await page.goto(siteUrl+'/');
      const installUrl = await page.locator('#bookmarklet').getAttribute('href');
      assert.equal(installUrl, bookmarklet);
      await page.goto(siteUrl+'/demo.html?bookmarklet=1');
      const demoTitle = await page.title();
      await page.click('#show-inspector');
      await page.click('#start');
      assert.equal(await page.evaluate(() => !!window.__webrtcDevTools), false);
      assert.equal(await page.evaluate(() => window.__webrtcDemo.peers.length), 0);
      // Navigate a real javascript: URL from a user-action link. This tests URI decoding
      // and the bookmarklet's completion value on the manual demo.
      await page.evaluate(url=>{
        const a=document.createElement('a');a.id='run-bookmarklet';a.href=url;a.textContent='Run bookmarklet';document.body.append(a);
      },installUrl);
      await page.click('#run-bookmarklet');
      await page.waitForFunction(()=>!!window.__webrtcDevTools?.active);
      assert.equal(await page.title(), demoTitle);
      assert.ok(await page.locator('#start').isVisible());
      assert.equal(await page.evaluate(() => window.__webrtcDevTools.snapshot().payloadCapture), true);
      if (!process.env.BROWSER_SMOKE_ONLY) {
        await page.selectOption('#mode', 'data');
        await page.click('#start');
        await page.waitForFunction(() =>
          window.__webrtcDemo?.dataChannel?.readyState === 'open' &&
          window.__webrtcDevTools.snapshot().peers.length === 2, null, { timeout: 25000 });
        await page.evaluate(() => __webrtcDemo.stop());
      }
      await page.evaluate(()=>__webrtcDevTools.stop());
      assert.deepEqual(errors,[]);
      console.log(`PASS ${name} ${browser.version()}: ${process.env.BROWSER_SMOKE_ONLY ? 'SMOKE ONLY (loopback deliberately excluded): singleton, manual attach, native Promise/error preservation, safe DOM, JSON download, hide/show, bookmarklet URL' : 'loopback, selected ICE endpoints, text/binary echo, supported RTP modes, default previews, capture toggle and retained JSON export, safe DOM, singleton, manual attach, Promise identity, stop/restore, bookmarklet URL'}`);
      await context.close();
    } catch(error) {
      failed++;
      console.error(`FAIL ${name}: ${error.stack || error}`);
    } finally {await browser?.close();}
  }
} finally {await new Promise(resolve=>server.close(resolve));}
if(failed)process.exitCode=1;
