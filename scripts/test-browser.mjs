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
const engines={chromium,firefox,webkit};
const names=(process.env.BROWSERS||'chromium,firefox,webkit').split(',');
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
        __webrtcDevTools.setPayloadCapture(true);
        const event=new MessageEvent('message',{data:'<img src=x onerror="window.__fixtureExecuted=true">'});
        let sameEvent=false;
        __earlyDc.onmessage=actual=>{sameEvent=actual===event;};
        __earlyDc.dispatchEvent(event);
        return {failures,sameEvent,snapshot:__webrtcDevTools.snapshot()};
      });
      assert.equal(result.failures[0],result.failures[1]);
      assert.match(result.failures[0],/^InvalidStateError:/);
      assert.equal(result.sameEvent,true);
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
      await page.goto(origin+'/demo.html');
      await page.click('#start');
      await page.waitForFunction(()=>window.__webrtcDemo?.dataChannel?.readyState==='open',null,{timeout:25000});
      result=await page.evaluate(async()=>{
        const dc=__webrtcDemo.dataChannel, secret='PRIVATE_MESSAGE_DEFAULT_6175';
        let returned;
        const echoed=new Promise((resolve,reject)=>{
          const handler=e=>{if(e.data===secret){clearTimeout(timer);dc.removeEventListener('message',handler);resolve(e.data);}};
          const timer=setTimeout(()=>{dc.removeEventListener('message',handler);reject(new Error('Text echo timed out after 8 seconds.'));},8000);
          dc.addEventListener('message',handler);
          try {returned=dc.send(secret);}
          catch(error) {clearTimeout(timer);dc.removeEventListener('message',handler);reject(error);}
        });
        const received=await echoed;
        return {returned:returned===undefined,received,defaultSnapshot:JSON.stringify(__webrtcDevTools.snapshot()),peers:__webrtcDevTools.snapshot().peers.length};
      });
      assert.equal(result.returned,true);assert.equal(result.received,'PRIVATE_MESSAGE_DEFAULT_6175');
      assert.ok(!result.defaultSnapshot.includes('PRIVATE_MESSAGE_DEFAULT_6175'));assert.equal(result.peers,2);

      result=await page.evaluate(async()=>{
        __webrtcDevTools.setPayloadCapture(true);
        const dc=__webrtcDemo.dataChannel;
        const text='<img src=x onerror="window.__payloadExecuted=true">';
        const got=[];
        await new Promise((resolve,reject)=>{
          const handler=e=>{
            got.push(typeof e.data==='string'?e.data:Array.from(new Uint8Array(e.data)));
            if(got.length===2){clearTimeout(timer);dc.removeEventListener('message',handler);resolve();}
          };
          const timer=setTimeout(()=>{dc.removeEventListener('message',handler);reject(new Error('Text/binary echo timed out after 8 seconds.'));},8000);
          dc.addEventListener('message',handler);
          try {
            dc.send(text);
            dc.send(new Uint8Array([0xaa,0xbb,0xcc,0xdd]).subarray(1,3));
          } catch(error) {clearTimeout(timer);dc.removeEventListener('message',handler);reject(error);}
        });
        return {got,snapshot:__webrtcDevTools.snapshot(),payloadExecuted:window.__payloadExecuted===true};
      });
      assert.equal(result.payloadExecuted,false);
      assert.deepEqual(result.got,['<img src=x onerror="window.__payloadExecuted=true">',[0xbb,0xcc]]);
      const outbound=result.snapshot.events.findLast(e=>e.direction==='out' && e.bytes===2);
      assert.ok(outbound);assert.match(outbound.preview,/bb\s*cc/i);assert.doesNotMatch(outbound.preview,/aa|dd/i);
      assert.equal(await page.locator('#__webrtc-devtools-panel').locator('img').count(),0);

      const mediaAvailable=await page.evaluate(()=>typeof document.querySelector('canvas').captureStream==='function');
      if(mediaAvailable) {
        await page.waitForFunction(()=>__webrtcDevTools.snapshot().peers.some(p=>p.streams.some(s=>s.type==='outbound-rtp' && s.bitrateKbps>0)),null,{timeout:12000});
      } else console.log(`NOTE ${name}: canvas.captureStream unavailable; transport tests cover data channels only.`);
      result=await page.evaluate(()=>{
        const full=__webrtcDevTools.snapshot();
        __webrtcDevTools.setPayloadCapture(false);
        return {full,retained:__webrtcDevTools.snapshot()};
      });
      if(mediaAvailable) assert.ok(result.full.peers.some(p=>p.streams.some(s=>s.bitrateKbps>0)));
      assert.ok(result.full.peers.every(p=>p.sdp && p.stats));
      assert.ok(JSON.stringify(result.full).includes('v=0'));
      assert.ok(result.retained.events.some(e=>e.preview!==undefined));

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

      }
      await page.goto(origin+'/');
      const installUrl = await page.locator('#bookmarklet').getAttribute('href');
      assert.equal(installUrl, bookmarklet);
      await page.goto(origin+'/demo.html?bookmarklet=1');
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
      if (!process.env.BROWSER_SMOKE_ONLY) {
        await page.click('#start');
        await page.waitForFunction(() =>
          window.__webrtcDemo?.dataChannel?.readyState === 'open' &&
          window.__webrtcDevTools.snapshot().peers.length === 2, null, { timeout: 25000 });
        await page.evaluate(() => __webrtcDemo.stop());
      }
      await page.evaluate(()=>__webrtcDevTools.stop());
      assert.deepEqual(errors,[]);
      console.log(`PASS ${name} ${browser.version()}: ${process.env.BROWSER_SMOKE_ONLY ? 'SMOKE ONLY (loopback deliberately excluded): singleton, manual attach, native Promise/error preservation, safe DOM, JSON download, hide/show, bookmarklet URL' : 'real loopback text/binary echo, media stats, payload privacy, safe DOM, singleton, manual attach, Promise identity, stop/restore, bookmarklet URL'}`);
      await context.close();
    } catch(error) {
      failed++;
      console.error(`FAIL ${name}: ${error.stack || error}`);
    } finally {await browser?.close();}
  }
} finally {await new Promise(resolve=>server.close(resolve));}
if(failed)process.exitCode=1;
