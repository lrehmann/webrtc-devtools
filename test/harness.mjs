import vm from 'node:vm';

class Target {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
  }
  removeEventListener(type, handler) { this.listeners.get(type)?.delete(handler); }
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    for (const fn of this.listeners.get(event.type) || []) fn.call(this, event);
    this[`on${event.type}`]?.call(this, event);
    return true;
  }
}

class Element extends Target {
  constructor(tag, ownerDocument) {
    super();
    this.tagName = tag.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.childNodes = this.children;
    this.parentNode = null;
    this.attributes = {};
    this.dataset = {};
    this.style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } };
    this.classList = { add() {}, remove() {}, toggle() {} };
    this._text = '';
  }
  get id() { return this.attributes.id || ''; }
  set id(v) { this.attributes.id = v; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  set textContent(v) { this._text = String(v); for (const c of this.children) c.parentNode = null; this.children.splice(0); }
  get innerHTML() { return this.textContent; }
  set innerHTML(v) { throw new Error(`Unsafe innerHTML assignment in inspector: ${String(v).slice(0,50)}`); }
  get isConnected() { return !!this.parentNode || this.tagName === 'HTML'; }
  appendChild(child) { child.remove?.(); child.parentNode = this; this.children.push(child); return child; }
  append(...children) { for (const c of children) this.appendChild(typeof c === 'string' ? this.ownerDocument.createTextNode(c) : c); }
  prepend(...children) { for (const c of children.reverse()) { c.remove?.(); c.parentNode = this; this.children.unshift(c); } }
  removeChild(child) { const i = this.children.indexOf(child); if(i >= 0) this.children.splice(i,1); child.parentNode = null; return child; }
  replaceChildren(...children) { this.textContent=''; this.append(...children); }
  remove() { if(this.parentNode) this.parentNode.removeChild(this); }
  setAttribute(k, v) { this.attributes[k] = String(v); if(k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g,(_,c)=>c.toUpperCase())] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  removeAttribute(k) { delete this.attributes[k]; }
  attachShadow() { const shadow = new Element('shadow-root', this.ownerDocument); shadow.host = this; shadow.parentNode = this; this.shadowRoot = shadow; return shadow; }
  querySelectorAll(selector) {
    const result = [];
    const match = el => selector[0] === '#' ? el.id === selector.slice(1) : selector[0] === '.' ? (el.className||'').split(' ').includes(selector.slice(1)) : /^\[([^\]=]+)(?:=["']?([^"'\]]+)["']?)?\]$/.test(selector) ? (()=>{ const m=selector.match(/^\[([^\]=]+)(?:=["']?([^"'\]]+)["']?)?\]$/); return m[2] ? el.getAttribute(m[1]) === m[2] : el.getAttribute(m[1]) !== null; })() : el.tagName === selector.toUpperCase();
    const visit = el => { for (const child of el.children) { if(match(child)) result.push(child); visit(child); } };
    visit(this); return result;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  focus() { this.ownerDocument.activeElement = this; }
  click() { this.dispatchEvent({type:'click'}); }
  select() {}
  scrollIntoView() {}
  getBoundingClientRect() { return {x:0,y:0,width:900,height:700,top:0,left:0,right:900,bottom:700}; }
}

export function makeHarness(source) {
  const document = new Target();
  document.createElement = tag => new Element(tag,document);
  document.createTextNode = text => { const n=new Element('#text',document); n.textContent=text; return n; };
  document.documentElement = document.createElement('html');
  document.head = document.createElement('head');
  document.body = document.createElement('body');
  document.documentElement.append(document.head,document.body);
  document.getElementById = id => document.documentElement.querySelector('#'+id);
  document.querySelector = selector => document.documentElement.querySelector(selector);
  document.querySelectorAll = selector => document.documentElement.querySelectorAll(selector);
  document.title='Fixture title';
  document.visibilityState='visible';
  document.hidden=false;
  document.execCommand=()=>true;

  class DataChannel extends Target {
    constructor(label='test') { super(); this.label=label; this.protocol='test'; this.readyState='open'; this.id=0; this.bufferedAmount=0; this.ordered=true; this.binaryType='arraybuffer'; this.messages=[]; }
    send(data) { if(this.throwOnSend) throw this.throwOnSend; this.messages.push(data); return undefined; }
    close() { this.readyState='closed'; this.dispatchEvent({type:'close'}); }
  }
  class PeerConnection extends Target {
    constructor(config) {
      super(); this.config=config; this.connectionState='new'; this.iceConnectionState='new'; this.signalingState='stable'; this.iceGatheringState='new'; this.localDescription=null; this.remoteDescription=null; this.stats=[]; this.channels=[]; this.offerPromise=Promise.resolve({type:'offer',sdp:'private-sdp'});
    }
    createOffer() { return this.offerPromise; }
    createAnswer() { return this.offerPromise; }
    setLocalDescription(d) { this.localDescription=d; return this.offerPromise; }
    setRemoteDescription(d) { this.remoteDescription=d; return this.offerPromise; }
    addIceCandidate() { return this.offerPromise; }
    createDataChannel(label) { const dc=new DataChannel(label); this.channels.push(dc); return dc; }
    getStats() { this.getStatsCalls=(this.getStatsCalls||0)+1; return this.statsPromise || Promise.resolve(new Map(this.stats.map(s=>[s.id,s]))); }
    getSenders() { return []; }
    getReceivers() { return []; }
    getTransceivers() { return []; }
    addTrack(track) { return {track}; }
    removeTrack() {}
    addTransceiver() { return {}; }
    restartIce() {}
    getConfiguration() { return this.config; }
    close() { this.connectionState='closed'; this.iceConnectionState='closed'; this.signalingState='closed'; }
  }
  const intervals=new Map(), timeouts=new Map(); let timerId=0;
  const win = new Target();
  const globals = {
    document, location:{origin:'https://fixture.example',href:'https://fixture.example/private?token=secret#hash'}, navigator:{userAgent:'test fixture',clipboard:{writeText:async()=>{}}},
    RTCPeerConnection:PeerConnection, RTCDataChannel:DataChannel,
    Map, Set, WeakMap, WeakSet, Promise, Proxy, Reflect, Object, Array, ArrayBuffer, Uint8Array, Uint16Array, DataView, Blob, TextEncoder, TextDecoder, Date, Math, Number, String, JSON, Error, TypeError,
    performance, console:{log(){},warn(){},error(){}}, alert(){}, confirm(){return true;}, URL:{createObjectURL:()=> 'blob:test',revokeObjectURL(){}},
    setInterval(fn){const id=++timerId;intervals.set(id,fn);return id;}, clearInterval(id){intervals.delete(id);},
    setTimeout(fn){const id=++timerId;timeouts.set(id,fn);return id;}, clearTimeout(id){timeouts.delete(id);},
    requestAnimationFrame(fn){const id=++timerId;timeouts.set(id,fn);return id;}, cancelAnimationFrame(id){timeouts.delete(id);},
    queueMicrotask, structuredClone, isSecureContext:true, innerWidth:1200, innerHeight:800,
    addEventListener:win.addEventListener.bind(win),removeEventListener:win.removeEventListener.bind(win)
  };
  globals.window=globals; globals.self=globals; globals.globalThis=globals;
  const context=vm.createContext(globals);
  function run(code=source){ return vm.runInContext(code,context,{timeout:3000}); }
  async function tick() {
    for(let i=0;i<8;i++) await Promise.resolve();
    for(const fn of [...intervals.values()]) fn();
    for(const [id,fn] of [...timeouts]) { timeouts.delete(id); fn(); }
    for(let i=0;i<8;i++) await Promise.resolve();
  }
  return {context,document,run,tick,PeerConnection,DataChannel,intervals,timeouts,get api(){return context.__webrtcDevTools;},snapshot(options){return JSON.parse(JSON.stringify(context.__webrtcDevTools.snapshot(options)));}};
}
