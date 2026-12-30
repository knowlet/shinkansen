import { test } from '@playwright/test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const root = path.resolve(process.env.TEST_TREE || path.join(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const require = createRequire(path.join(root, 'package.json'));
const { JSDOM } = require('jsdom');
const flush = () => new Promise(resolve => setImmediate(resolve));
const defer = () => {
  let resolve, reject;
  const promise = new Promise((a,b) => { resolve=a; reject=b; });
  return {promise,resolve,reject};
};
let id = 0;
async function setup(fn, { delayLocal = false, apiKey = 'fixture' } = {}) {
  const dom = new JSDOM(fs.readFileSync(path.join(root, 'shinkansen/popup/popup.html'), 'utf8'));
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  const calls = [];
  const initLocal = defer();
  const listenerErrors = [];
  const btn = dom.window.document.getElementById('clear-cache-btn');
  const nativeAdd = btn.addEventListener.bind(btn);
  btn.addEventListener = (type, listener, options) => nativeAdd(type, function (event) {
    try {
      Promise.resolve(listener.call(this, event)).catch(error => listenerErrors.push(error));
    } catch (error) { listenerErrors.push(error); }
  }, options);
  const pending = {CACHE_STATS: [], CLEAR_CACHE: []};
  let confirmCount = 0, confirmed = true;
  globalThis.confirm = () => {confirmCount++; return confirmed;};
  globalThis.chrome = {
    runtime: {
      getManifest: () => ({version:'1.0'}),
      sendMessage: msg => {
        calls.push(msg.type);
        if (msg.type === 'USAGE_STATS') return Promise.resolve({ok:true});
        const d=defer(); pending[msg.type].push(d); return d.promise;
      },
    },
    commands: {getAll:async()=>[]},
    tabs: {query:async()=>[{id:1, url:'https://example.test'}], sendMessage:async()=>({})},
    storage:{sync:{get:async()=>({})},local:{get:async()=> delayLocal ? initLocal.promise : {apiKey}}},
  };
  try {
    await import(pathToFileURL(path.join(root, 'shinkansen/popup/popup.js')).href+'?test='+ ++id);
    await flush();
    const el = x=>document.getElementById(x);
    await fn({el,pending,calls,listenerErrors,finishInit:()=>initLocal.resolve({apiKey}),count:()=>confirmCount,cancel:()=>{confirmed=false},allow:()=>{confirmed=true}});
    await flush();
  } finally {
    dom.window.close();
    delete globalThis.chrome; delete globalThis.document; delete globalThis.window; delete globalThis.confirm;
  }
}
test('duplicate click while a clear is in flight prompts and dispatches only once', async()=>setup(async({el,pending,count})=>{
  const btn=el('clear-cache-btn');
  pending.CACHE_STATS[0].resolve({ok:true,count:10,bytes:1024}); await flush();
  btn.click(); btn.click();
  assert.equal(count(),1);
  assert.equal(pending.CLEAR_CACHE.length,1);
  assert.equal(btn.disabled,true);
  pending.CLEAR_CACHE[0].resolve({ok:true,removed:10}); await flush();
  assert.equal(btn.disabled,false);
  assert.match(el('status').textContent,/已清除 10/);
  pending.CACHE_STATS[1].resolve({ok:true,count:0,bytes:0}); await flush();
  assert.match(el('cache-info').textContent,/0 段/);
}));
test('old initial stats must not overwrite newer successful clear stats', async()=>setup(async({el,pending})=>{
  el('clear-cache-btn').click();
  pending.CLEAR_CACHE[0].resolve({ok:true,removed:10}); await flush();
  pending.CACHE_STATS[1].resolve({ok:true,count:0,bytes:0}); await flush();
  pending.CACHE_STATS[0].resolve({ok:true,count:10,bytes:1024}); await flush();
  assert.match(el('cache-info').textContent,/0 段 \/ 0 B/);
}));
test('old rejected refresh must not overwrite successful newer stats', async()=>setup(async({el,pending})=>{
  el('clear-cache-btn').click();
  pending.CLEAR_CACHE[0].resolve({ok:true,removed:5}); await flush();
  pending.CACHE_STATS[1].resolve({ok:true,count:0,bytes:0}); await flush();
  pending.CACHE_STATS[0].reject(new Error('old disconnected request')); await flush();
  assert.match(el('cache-info').textContent,/0 段 \/ 0 B/);
}));
test('runtime rejection reports unknown result and permits retry', async()=>setup(async({el,pending,listenerErrors})=>{
  const btn=el('clear-cache-btn');
  btn.click();
  pending.CLEAR_CACHE[0].reject(new Error('message port closed')); await flush();
  assert.equal(listenerErrors.length,0);
  assert.match(el('status').textContent,/無法確認清除結果/);
  assert.equal(btn.disabled,false);
  btn.click(); assert.equal(pending.CLEAR_CACHE.length,2);
  pending.CLEAR_CACHE[1].resolve({ok:true,removed:3}); await flush();
  assert.match(el('status').textContent,/已清除 3/);
}));
test('server failure is shown, re-enables button, refreshes possible partial state',async()=>setup(async({el,pending})=>{
  el('clear-cache-btn').click();
  pending.CLEAR_CACHE[0].resolve({ok:false,error:'cache backend error'}); await flush();
  assert.match(el('status').textContent,/cache backend error/);
  assert.equal(el('clear-cache-btn').disabled,false);
  assert.equal(pending.CACHE_STATS.length,2);
  pending.CACHE_STATS[1].resolve({ok:true,count:4,bytes:512}); await flush();
  pending.CACHE_STATS[0].resolve({ok:true,count:10,bytes:1024}); await flush();
  assert.match(el('cache-info').textContent,/4 段 \/ 512 B/);
}));
test('cancel does not dispatch or disable button',async()=>setup(async({el,pending,cancel,allow,count})=>{
  cancel(); el('clear-cache-btn').click();
  assert.equal(pending.CLEAR_CACHE.length,0);
  assert.equal(el('clear-cache-btn').disabled,false);
  allow(); el('clear-cache-btn').click();
  assert.equal(count(),2); assert.equal(pending.CLEAR_CACHE.length,1);
  pending.CLEAR_CACHE[0].resolve({ok:true,removed:0}); await flush();
}));

for (const [name, response] of [['missing',undefined],['null',null],['empty',{}],['missing count',{ok:true}],['negative count',{ok:true,removed:-1}],['string count',{ok:true,removed:'2'}]]) {
  test('unknown result for ' + name + ' acknowledgement',async()=>setup(async({el,pending,listenerErrors})=>{
    el('clear-cache-btn').click();
    pending.CLEAR_CACHE[0].resolve(response); await flush();
    assert.equal(listenerErrors.length,0);
    assert.match(el('status').textContent,/無法確認清除結果/);
    assert.equal(el('clear-cache-btn').disabled,false);
    assert.equal(pending.CACHE_STATS.length,2);
    pending.CACHE_STATS[1].resolve({ok:true,count:0,bytes:0}); await flush();
    assert.match(el('cache-info').textContent,/0 段/);
  }));
}

test('slow initialization does not overwrite completed clear or its status', async()=>setup(async({el,pending,finishInit})=>{
  assert.equal(pending.CACHE_STATS.length,0);
  el('clear-cache-btn').click();
  pending.CLEAR_CACHE[0].resolve({ok:true,removed:2}); await flush();
  pending.CACHE_STATS[0].resolve({ok:true,count:0,bytes:0}); await flush();
  assert.match(el('status').textContent,/已清除 2/);
  finishInit(); await flush();
  assert.match(el('status').textContent,/已清除 2/);
  assert.equal(pending.CACHE_STATS.length,2);
  pending.CACHE_STATS[1].resolve({ok:true,count:0,bytes:0}); await flush();
  assert.match(el('cache-info').textContent,/0 段/);
}, {delayLocal:true,apiKey:''}));
test('untouched popup still warns about missing key', async()=>setup(async({el})=>{
  assert.match(el('status').textContent,/尚未設定 API Key/);
}, {apiKey:''}));
