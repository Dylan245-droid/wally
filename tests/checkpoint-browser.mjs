// Run the checkpoint tests in an actual Chrome profile, including a browser restart.
import { createServer } from 'node:http';
import { readFile, mkdtemp, rm, statfs } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const chrome = process.env.CHROME_PATH ?? (process.platform === 'win32'
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : 'google-chrome');
const root = fileURLToPath(new URL('..', import.meta.url));
const profile = await mkdtemp(join(tmpdir(), 'wally-chrome-checkpoint-'));
const liveRoom = randomBytes(16).toString('hex');
const capacityGiB = Number(process.env.WALLY_CAPACITY_GIB ?? 0);
if (!Number.isInteger(capacityGiB) || capacityGiB < 0 || capacityGiB > 10) throw new Error('Invalid capacity test size');
if (dirname(resolve(profile)) !== resolve(tmpdir())) throw new Error('Unexpected temporary profile path');
let resolveResult;
let rejectResult;
const uiSizeMiB = 32;
// WALLY_LIVE_MIB overrides the live-relay transfer size for slow test links.
const liveSizeBytes = Math.max(1, Math.round(Number(process.env.WALLY_LIVE_MIB ?? 1) * 1024 * 1024));
const html = `<!doctype html><meta charset="utf-8"><script type="module">
import { CheckpointStore } from '/checkpoint-store.js';
import { createFileManifest, verifyFileChunk } from '/file-manifest.js';
import { WallySender, WallyReceiver } from '/client.js';
import { SecureTransfer, newTransferSecret, SECURE_FRAME_MAX } from '/shared/secure-transfer.js';
const check = (condition, msg) => { if (!condition) throw new Error(msg); };
const id = '0123456789abcdef0123456789abcdef';
try {
  if (location.search === '?benchmark') {
    const secret=newTransferSecret(), transferId='0123456789abcdef0123456789abcdef';
    const a=await SecureTransfer.create({id:transferId,secret,role:'sender'});
    const b=await SecureTransfer.create({id:transferId,secret,role:'receiver'});
    const presence=await a.open(await b.seal(new Uint8Array([3]))); a.adoptPeer(presence.epoch,presence.publicKey);
    const frame=new Uint8Array(SECURE_FRAME_MAX); frame.fill(7);
    let start=performance.now(); const seq=[];
    for(let i=0;i<2048;i++) seq.push(await a.seal(frame));
    const encryptSequential=performance.now()-start;
    start=performance.now(); const batched=[];
    for(let i=0;i<2048;i+=32) batched.push(...await Promise.all(Array.from({length:32},()=>a.seal(frame))));
    const encryptBatched=performance.now()-start;
    start=performance.now(); for(const packet of seq) check(await b.open(packet), 'sequential decrypt failed');
    const decryptSequential=performance.now()-start;
    start=performance.now();
    for(let i=0;i<batched.length;i+=32) check((await Promise.all(batched.slice(i,i+32).map(packet=>b.open(packet)))).every(Boolean), 'batched decrypt failed');
    const decryptBatched=performance.now()-start;
    await fetch('/progress',{method:'POST',body:JSON.stringify({encryptSequential,encryptBatched,decryptSequential,decryptBatched})});
  } else if (location.search === '?ui1' || location.search === '?ui2' || location.search === '?ui3' || location.search === '?uipause' || location.search === '?live' || location.search === '?live1' || location.search === '?live2' || location.search === '?capacity1' || location.search === '?capacity2') {
    const live=location.search.startsWith('?live');
    const capacity=location.search.startsWith('?capacity');
    const frame=document.createElement('iframe'); frame.src=live ? '/app-live' : '/app'; document.body.appendChild(frame);
    await new Promise(resolve => frame.onload=resolve);
    const win=frame.contentWindow, doc=frame.contentDocument;
    const waitFor=async (fn, label) => {
      for (let i=0; i<(capacity ? 6000 : live ? 3600 : 1200); i++) {
        const result=await fn(); if (result) return result;
        const host=doc.getElementById('host-status').textContent;
        const guest=doc.getElementById('guest-status').textContent;
        if (host === 'Failed' || guest === 'Failed') throw new Error('UI failed while waiting for '+label+' / '+host+' / '+guest+' / '+doc.getElementById('log').textContent.slice(-1000));
        if (capacity && i && i%600 === 0) await fetch('/progress',{method:'POST',body:'waiting for '+label+' / '+host+' / '+guest});
        await new Promise(r=>setTimeout(r,50));
      }
      throw new Error('UI timeout: '+label+' / '+doc.getElementById('host-status').textContent+' / '+doc.getElementById('guest-status').textContent+' / '+doc.getElementById('log').textContent.slice(-700));
    };
    const sendStore=await CheckpointStore.open('wally-sender-checkpoints-v1');
    const recvStore=await CheckpointStore.open('wally-receiver-checkpoints-v1');
    if (location.search === '?ui3') {
      await waitFor(() => !doc.getElementById('recover-file-btn').classList.contains('hidden'), 'recover button');
      doc.getElementById('recover-file-btn').click();
      await waitFor(() => win.testSaved, 'offline UI recovery');
      check(win.testSaved === ${uiSizeMiB}*1024*1024, 'offline UI output size mismatch');
    } else {
      const resume=location.search === '?ui2' || location.search === '?live2' || location.search === '?capacity2';
      let checkpoint;
      if (resume) {
        checkpoint=(await sendStore.listSessions())[0]; check(checkpoint, 'UI sender checkpoint missing');
        await waitFor(() => [...doc.getElementById('resume-select').options].some(o=>o.value===checkpoint.id), 'resume choice');
        doc.getElementById('resume-select').value=checkpoint.id;
      }
      let input;
      if (capacity) {
        const block=new Uint8Array(8*1024*1024);
        for(let i=0;i<block.length;i++) block[i]=(i*31+(i>>>8))%251;
        const part=new win.Blob([block]);
        input=new win.File(Array(${capacityGiB}*128).fill(part), 'capacity.bin');
      } else {
        const bytes=new Uint8Array(location.search.startsWith('?live') ? ${liveSizeBytes} : ${uiSizeMiB}*1024*1024);
        for (let i=0;i<bytes.length;i++) bytes[i]=(i*31+(i>>>8))%251;
        input=new win.File([bytes], 'ui-resume.bin');
      }
      const selection=new win.DataTransfer(); selection.items.add(input);
      const fileInput=doc.getElementById('file-input'); fileInput.files=selection.files;
      fileInput.dispatchEvent(new win.Event('change', {bubbles:true}));
      doc.getElementById('start-transfer-btn').click();
      const roomUrl=await waitFor(() => doc.getElementById('room-url').value, 'room URL');
      doc.getElementById('join-url').value=roomUrl; doc.getElementById('verify-code').checked=true;
      doc.getElementById('join-url-btn').click();
      if (!resume && (location.search !== '?live')) {
        const id=await waitFor(async () => (await sendStore.listSessions())[0]?.id, 'sender checkpoint');
        if (capacity) {
          const target=${capacityGiB}*64; let last=-1;
          for (;;) {
            const count=(await recvStore.listWaves(id)).length;
            if (count !== last && (count % 8 === 0 || count >= target)) {
              last=count; await fetch('/progress',{method:'POST',body:'durable waves '+count+'/'+(${capacityGiB}*128)});
            }
            if (count >= target) break;
            if (doc.getElementById('host-status').textContent === 'Failed' || doc.getElementById('guest-status').textContent === 'Failed') throw new Error('capacity transfer failed: '+doc.getElementById('log').textContent.slice(-1000));
            await new Promise(r=>setTimeout(r,1000));
          }
        } else await waitFor(async () => (await recvStore.listWaves(id)).includes(0), 'durable first wave');
        if (location.search === '?uipause') {
          doc.getElementById('cancel-transfer-btn').click();
          await waitFor(() => doc.getElementById('host-status').textContent === 'Paused' &&
            doc.getElementById('guest-status').textContent === 'Paused — reconnect to resume', 'acknowledged UI pause');
        }
      } else {
        if (capacity) {
          let last=-1;
          for (;;) {
            const count=(await recvStore.listWaves(checkpoint.id)).length;
            if (count !== last && (count % 8 === 0 || count === ${capacityGiB}*128)) {
              last=count; await fetch('/progress',{method:'POST',body:'resumed durable waves '+count+'/'+(${capacityGiB}*128)});
            }
            if (doc.getElementById('host-status').textContent === 'Complete' && doc.getElementById('guest-status').textContent === 'Complete!') break;
            if (doc.getElementById('host-status').textContent === 'Failed' || doc.getElementById('guest-status').textContent === 'Failed') throw new Error('capacity resume failed: '+doc.getElementById('log').textContent.slice(-1000));
            await new Promise(r=>setTimeout(r,1000));
          }
        } else await waitFor(() => doc.getElementById('host-status').textContent === 'Complete' && doc.getElementById('guest-status').textContent === 'Complete!', 'resumed UI transfer');
        if (!capacity) {
          await waitFor(() => win.__lastDownload?.name === input.name && win.__lastDownload?.size === input.size, 'automatic download');
          check(win.__downloadError === undefined, 'automatic download failed: ' + win.__downloadError);
          const recoverOptions = Array.from(doc.getElementById('recover-select').options).map(o => o.value);
          const activeId = (typeof checkpoint !== 'undefined' && checkpoint) ? checkpoint.id : null;
          check(activeId ? !recoverOptions.includes(activeId) : doc.getElementById('recover-label').classList.contains('hidden'),
            'active result duplicates the recovery panel');
        }
        doc.getElementById('save-file-btn').click();
        await waitFor(() => win.testSaved, 'UI streamed save');
        check(win.testSaved === input.size, 'UI saved file size mismatch');
        if (capacity) {
          await fetch('/progress',{method:'POST',body:'verifying the saved file from disk'});
          const directory=await navigator.storage.getDirectory();
          const handle=await directory.getFileHandle('capacity-output');
          const saved=await handle.getFile();
          const record=await recvStore.loadSession(checkpoint.id);
          const actual=await createFileManifest(saved);
          check(saved.size === input.size && actual.root === record.meta.manifestRoot, 'saved file failed full manifest verification');
        }
      }
    }
    sendStore.close(); recvStore.close();
  } else if (location.search === '?transfer1' || location.search === '?transfer2') {
    const pairs = new Map();
    class FakeTransport {
      constructor(url) {
        const u = new URL(url); this.key = u.host + '|' + u.searchParams.get('room');
        const pair = pairs.get(this.key) ?? []; this.index = pair.length; pair.push(this); pairs.set(this.key, pair);
        this.queue = []; this.waiters = []; this.stopped = false; this.ready = Promise.resolve(); this.closed = new Promise(() => {});
        this.datagrams = {
          writable: { getWriter: () => ({ write: async data => { const peer = pairs.get(this.key)?.[1-this.index]; if (peer && !peer.stopped) peer.deliver(data); }, releaseLock() {} }) },
          readable: { getReader: () => ({ read: async () => {
            if (this.stopped) return { done:true };
            if (this.queue.length) return { done:false, value:this.queue.shift() };
            return new Promise(resolve => this.waiters.push(resolve));
          } }) },
        };
      }
      deliver(data) { const waiter=this.waiters.shift(); if (waiter) waiter({done:false,value:data}); else this.queue.push(data); }
      close() { this.stopped=true; for (const waiter of this.waiters.splice(0)) waiter({done:true}); }
    }
    window.WebTransport = FakeTransport;
    const sendStore = await CheckpointStore.open('wally-browser-sender');
    const receiveStore = await CheckpointStore.open('wally-browser-receiver');
    const resume = location.search === '?transfer2';
    const saved = resume ? (await sendStore.listSessions())[0] : null;
    check(!resume || saved, 'sender checkpoint missing after restart');
    if (resume) check((await receiveStore.listWaves(saved.id)).join(',') === '0', 'receiver wave missing after restart');
    const input = new Uint8Array(9*1024*1024);
    for (let i=0; i<input.length; i++) input[i] = (i * 31 + (i >>> 8)) % 251;
    const file = new Blob([input]); const roomId = 'browser-resume'; let result; let sender;
    sender = new WallySender({ filename:'resume.bin', checkpoint: { store:sendStore, roomId, ...(saved ? {transferId:saved.id} : {}) },
      onProgress: p => { if (!resume && p.wave === 1) sender.cancel(); } });
    const receiver = new WallyReceiver({ checkpoint:{ store:receiveStore, roomId }, onResult: r => { result=r; } });
    await sender.connect('https://fake', roomId); await receiver.connect('https://fake', roomId);
    const reading = receiver.receiveLoop().catch(e => e);
    let aborted = false;
    try { await sender.sendPayload(file); } catch (e) { if (!resume && e.name === 'AbortError') aborted = true; else throw e; }
    if (!resume) check(aborted, 'first transfer was not interrupted');
    else {
      for (let i=0; i<200 && !result; i++) await new Promise(resolve => setTimeout(resolve, 25));
      check(result?.saveTo, 'resumed transfer did not complete');
      check(receiver.waves.get(0)?.dec === undefined, 'saved wave was not restored');
      let offset=0, closed=false;
      await result.saveTo({ createWritable:async () => ({
        write:async bytes => { for (let i=0; i<bytes.length; i++) if (bytes[i] !== input[offset+i]) throw new Error('output differs'); offset += bytes.length; },
        close:async () => { closed=true; }, abort:async () => {},
      }) });
      check(closed && offset === input.length, 'saved output is incomplete');
      const durable = await receiveStore.loadSession(saved.id);
      check(durable?.complete, 'completed checkpoint marker missing');
    }
    await receiver.close(); await sender.close(); await reading;
    sendStore.close(); receiveStore.close();
  } else {
  const store = await CheckpointStore.open('wally-checkpoint-browser-test');
  if (location.search === '?write') {
    const file = new Blob([new Uint8Array([1,2,3,4,5,6,7])]);
    const manifest = await createFileManifest(file, { chunkSize: 3 });
    check(manifest.hashes.length === 3, 'incorrect chunk count');
    check(await verifyFileChunk(file, manifest, 1), 'original chunk rejected');
    check(!await verifyFileChunk(new Blob([new Uint8Array([1,2,3,9,5,6,7])]), manifest, 1), 'changed chunk accepted');
    await store.saveSession(id, { filename: 'confidential.bin', manifest, role:'receiver', complete:true,
      meta:{ resumable:true, payloadLength:7, totalWaves:3, waveLen:3, manifestRoot:manifest.root } });
    await store.saveWave(id, 0, new Uint8Array([1,2,3]));
    await store.saveWave(id, 1, new Uint8Array([4,5,6]));
    await store.saveWave(id, 2, new Uint8Array([7]));
  } else {
    const session = await store.loadSession(id);
    check(session?.filename === 'confidential.bin', 'session did not survive browser restart');
    check((await store.listSessions()).some(s => s.id === id), 'checkpoint list is incomplete');
    check((await store.listWaves(id)).join(',') === '0,1,2', 'wave index is incomplete');
    const bytes = await store.loadWave(id, 1);
    check(bytes?.join(',') === '4,5,6', 'wave did not survive browser restart');
    const saved=[]; let savedClosed=false;
    await store.saveCompletedFile(id, { createWritable:async () => ({ write:async b=>saved.push(...b), close:async()=>{savedClosed=true;}, abort:async()=>{} }) });
    check(savedClosed && saved.join(',') === '1,2,3,4,5,6,7', 'offline completed file recovery failed');
    const tx = store.db.transaction('waves', 'readwrite');
    const os = tx.objectStore('waves');
    const record = await new Promise((resolve, reject) => { const r=os.get([id,1]); r.onsuccess=()=>resolve(r.result); r.onerror=()=>reject(r.error); });
    const changed = new Uint8Array(record.ciphertext); changed[0] ^= 1;
    os.put({ ...record, ciphertext: changed.buffer }, [id, 1]);
    await new Promise((resolve, reject) => { tx.oncomplete=resolve; tx.onerror=()=>reject(tx.error); });
    let rejected = false; try { await store.loadWave(id, 1); } catch { rejected = true; }
    check(rejected, 'tampered checkpoint was accepted');
    await store.removeTransfer(id);
    check(await store.loadSession(id) === null && await store.loadWave(id, 1) === null, 'checkpoint removal failed');
  }
  store.close();
  }
  await fetch('/result', { method: 'POST', body: 'OK' });
} catch (e) { await fetch('/result', { method: 'POST', body: 'FAIL: ' + (e.stack || e.message) }); }
</script>`;

const server = createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/result') {
    let body = ''; for await (const chunk of req) body += chunk;
    res.end('received');
    body === 'OK' ? resolveResult() : rejectResult(new Error(body));
    return;
  }
  if (req.method === 'POST' && req.url === '/progress') {
    let body=''; for await (const chunk of req) body+=chunk;
    console.log(body); res.end('received'); return;
  }
  if (req.url.startsWith('/?')) { res.setHeader('content-type', 'text/html'); res.end(html); return; }
  if (req.url === '/api/rooms' && req.method === 'POST') {
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({roomId:liveRoom})); return;
  }
  if (req.url === '/app' || req.url === '/app-live') {
    let source = await readFile(join(root, 'web/index.html'), 'utf8');
    const live = req.url === '/app-live';
    if (live) source = source.replace('https://127.0.0.1:4443', 'https://wally.nounconcept.com');
    const fake = `<script>
    (() => {
      window.__lastDownload = null;
      const realClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function() {
        if (this.hasAttribute('download')) {
          const href = this.href, name = this.download;
          fetch(href).then(r => r.blob()).then(b => { window.__lastDownload = { name, size: b.size }; })
            .catch(e => { window.__downloadError = String(e); });
          return;
        }
        return realClick.call(this);
      };
      ${live ? '' : 'window.__WALLY_NO_WORKER = true;'}
      const pairs=new Map();
      ${live ? '/* Use real WebTransport. */' : ''}
      ${live ? 'if (false)' : ''}
      window.WebTransport=class {
        constructor(url) {
          const u=new URL(url); this.key=u.host+'|'+u.searchParams.get('room'); const pair=pairs.get(this.key)??[];
          this.index=pair.length; pair.push(this); pairs.set(this.key,pair); this.queue=[]; this.waiters=[]; this.stopped=false;
          this.ready=Promise.resolve(); this.closed=new Promise(()=>{});
          this.datagrams={ writable:{getWriter:()=>({write:async data=>{const peer=pairs.get(this.key)?.[1-this.index]; if(peer&&!peer.stopped){${capacityGiB ? 'while(peer.queue.length>512)await new Promise(r=>setTimeout(r,1));' : ''}peer.deliver(data);}},releaseLock(){}})},
            readable:{getReader:()=>({read:async()=>{if(this.stopped)return {done:true}; if(this.queue.length)return {done:false,value:this.queue.shift()}; return new Promise(r=>this.waiters.push(r));}})} };
        }
        deliver(data){const waiter=this.waiters.shift();if(waiter)waiter({done:false,value:data});else this.queue.push(data);}
        close(){this.stopped=true;for(const waiter of this.waiters.splice(0))waiter({done:true});}
      };
      window.showSaveFilePicker=async()=>({createWritable:async()=>{let offset=0;
        const output=${capacityGiB ? "await (await (await navigator.storage.getDirectory()).getFileHandle('capacity-output',{create:true})).createWritable()" : 'null'};
        return {
        write:async bytes=>{for(let i=0;i<bytes.length;i++){const n=${capacityGiB ? '(offset+i)%(8*1024*1024)' : 'offset+i'};if(bytes[i]!==((n*31+(n>>>8))%251))throw new Error('saved bytes differ');}if(output)await output.write(bytes);offset+=bytes.length;},
        close:async()=>{if(output)await output.close();window.testSaved=offset;},abort:async()=>{if(output)await output.abort();} };}});
    })();
    <\/script>`;
    res.setHeader('content-type', 'text/html'); res.end(source.replace('<script type="module">', fake+'<script type="module">')); return;
  }
  const path = req.url === '/checkpoint-store.js' ? 'web/checkpoint-store.js'
    : req.url === '/client.js' ? 'web/client.js'
    : req.url === '/worker-client.js' ? 'web/worker-client.js'
    : req.url === '/transfer-worker.js' ? 'web/transfer-worker.js'
    : req.url === '/webrtc.js' ? 'web/webrtc.js'
    : (req.url === '/file-manifest.js' || req.url === '/shared/file-manifest.js') ? 'shared/file-manifest.js'
    : req.url === '/shared/frames.js' ? 'shared/frames.js'
    : req.url === '/shared/secure-transfer.js' ? 'shared/secure-transfer.js'
    : req.url === '/pkg/orbit_wasm.js' ? 'web/pkg/orbit_wasm.js'
    : req.url === '/pkg/orbit_wasm_bg.wasm' ? 'web/pkg/orbit_wasm_bg.wasm' : null;
  if (!path) { res.writeHead(404).end(); return; }
  res.setHeader('content-type', path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript');
  let content=await readFile(join(root, path));
  if (capacityGiB && path === 'web/client.js') content=Buffer.from(content.toString()
    .replace('const PUMP_RATE_CAP = 1536;', 'const PUMP_RATE_CAP = 8192;')
    .replace('this.rate = this.opts.rate ?? 512;', 'this.rate = 8192;')
    .replace('onReceiverProgress(p) {', 'onReceiverProgress(p) { return;'));
  res.end(content);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
async function run(phase) {
  const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  const child = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--disable-background-networking', `--user-data-dir=${profile}`, `http://127.0.0.1:${server.address().port}/?${phase}`],
    { stdio: 'ignore', windowsHide: true });
  const timeout = setTimeout(() => rejectResult(new Error(`Chrome ${phase} timed out`)), capacityGiB ? 7200000 : 120000);
  const diskGuard = capacityGiB ? setInterval(async () => {
    try { const s=await statfs(profile); if (s.bavail*s.bsize < 4*1024*1024*1024) rejectResult(new Error('Capacity test stopped: less than 4 GiB free')); }
    catch (e) { rejectResult(e); }
  }, 5000) : null;
  child.on('error', rejectResult);
  child.on('exit', code => { if (code !== null && code !== 0) rejectResult(new Error(`Chrome exited: ${code}`)); });
  try { await result; } finally {
    clearTimeout(timeout);
    if (diskGuard) clearInterval(diskGuard);
    child.kill();
    if (child.exitCode === null && child.signalCode === null) await new Promise(resolve => child.once('exit', resolve));
  }
}
try {
  if (capacityGiB) {
    await run('capacity1');
    await run('capacity2');
    console.log(`Chrome ${capacityGiB} GiB simulated transfer and restart passed`);
  } else if (process.env.WALLY_CRYPTO_BENCH === '1') {
    await run('benchmark');
    console.log('Chrome authenticated datagram benchmark completed');
  } else if (process.env.WALLY_BROWSER_LIVE === 'restart') {
    await run('live1');
    await run('live2');
    console.log('Chrome live relay restart and resume test passed');
  } else if (process.env.WALLY_BROWSER_LIVE === '1') {
    await run('live');
    console.log('Chrome live relay transfer test passed');
  } else {
    await run('write');
    await run('read');
    await run('transfer1');
    await run('transfer2');
    await run('ui1');
    await run('ui2');
    await run('ui3');
    await run('uipause');
    await run('ui2');
    console.log('Chrome checkpoint restart and transfer resume tests passed');
  }
} finally {
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
