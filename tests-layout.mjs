// 用本机 Chrome 和 Node.js 22+ 的内置 DevTools WebSocket 客户端复查响应式布局。
// 不依赖浏览器驱动、第三方测试包或已登录的浏览器配置。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const chrome = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe')
].find(p => p && existsSync(p));
assert.ok(chrome, '请将 CHROME_PATH 设为本机 Chrome 可执行文件的完整路径。');
const html = await readFile(new URL('./index.html', import.meta.url));
const server = createServer((req, res) => {
  if (req.url !== '/') { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = 'http://127.0.0.1:' + server.address().port + '/';
const profile = await mkdtemp(join(tmpdir(), 'chipdesk-layout-'));
const browser = spawn(chrome, ['--headless', '--disable-gpu', '--no-first-run',
  '--no-default-browser-check', '--remote-debugging-port=0', '--user-data-dir=' + profile,
  'about:blank'], { stdio: 'ignore' });

async function waitFor(probe, description) {
  const until = Date.now() + 12000;
  while (Date.now() < until) {
    const value = await probe();
    if (value) return value;
    await delay(40);
  }
  throw Error('等待超时：' + description);
}

let socket;
try {
  const port = await waitFor(async () => {
    try { return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; }
    catch { return null; }
  }, '启动独立浏览器');
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  socket = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);
  await once(socket, 'open');
  const pending = new Map(), runtimeErrors = [];
  let sequence = 0;
  socket.addEventListener('message', event => {
    const reply = JSON.parse(event.data);
    if (reply.method === 'Runtime.exceptionThrown') runtimeErrors.push(reply.params.exceptionDetails.text);
    if (!pending.has(reply.id)) return;
    const { resolve, reject } = pending.get(reply.id);
    pending.delete(reply.id);
    if (reply.error) reject(Error(reply.error.message)); else resolve(reply.result);
  });
  function send(method, params = {}) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression) {
    const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text);
    return reply.result.value;
  }
  async function press(selector, touch) {
    const { x, y } = await evaluate(`(() => {
      const button = document.querySelector(${JSON.stringify(selector)});
      button.scrollIntoView({block:'nearest'});
      const rect = button.getBoundingClientRect();
      const x = rect.x + rect.width/2, y = rect.y + rect.height/2;
      if (!button.contains(document.elementFromPoint(x,y))) throw Error('按钮被遮挡：'+button.textContent);
      return {x, y};
    })()`);
    if (touch) {
      await send('Input.dispatchTouchEvent', { type:'touchStart', touchPoints:[{ x, y }] });
      await send('Input.dispatchTouchEvent', { type:'touchEnd', touchPoints:[] });
    } else {
      for (const type of ['mousePressed','mouseReleased'])
        await send('Input.dispatchMouseEvent', { type, x, y, button:'left', clickCount:1 });
    }
  }
  await send('Page.enable');
  await send('Runtime.enable');
  // 此脚本只运行在刚创建的临时浏览器配置内。每组尺寸从新牌局开始。
  await send('Page.addScriptToEvaluateOnNewDocument', { source:'localStorage.clear();' });
  const cases = [
    [320,568,2,true], [375,667,3,true], [390,844,4,true], [412,915,5,true],
    [844,390,6,true], [932,430,7,true], [768,1024,8,true], [820,1180,9,true],
    [1024,768,10,true], [1280,720,10,false], [1440,900,6,false], [1600,1000,10,false],
    [844,390,10,false]
  ];
  for (const [width, height, seats, touch] of cases) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor:1, mobile:touch });
    await send('Emulation.setTouchEmulationEnabled', { enabled:touch });
    await send('Page.navigate', { url });
    await waitFor(() => evaluate("Boolean(document.querySelector('.start-submit'))"), '新建牌局页面');
    await evaluate(`(() => {
      const q=s=>document.querySelector(s), count=()=>document.querySelectorAll('.start-seat-number').length;
      while(count()<${seats}) q('[data-act=add]').click();
      if(count()>${seats}){
        q('[data-act=edit]').click();
        while(count()>${seats}) q('[data-act=remove]').click();
        q('[data-act=edit]').click();
      }
      q('.start-submit').click();
    })()`);
    await waitFor(() => evaluate("Boolean(document.querySelector('.player.active'))"), '开局');
    const layout = await evaluate(`(() => {
      const q=s=>document.querySelector(s), dock=q('.control-box'), rect=dock.getBoundingClientRect();
      const wide=[...document.querySelectorAll('main *')].filter(e=>{
        const r=e.getBoundingClientRect();return r.width && (r.right>innerWidth+1||r.left< -1);
      }).map(e=>e.className);
      return {cards:document.querySelectorAll('.player').length, columns:getComputedStyle(q('.player-grid')).gridTemplateColumns.split(' ').length,
        fullWidth:document.documentElement.scrollWidth, width:innerWidth, wide, bottom:rect.bottom, height:innerHeight,
        fixed:getComputedStyle(dock).position==='fixed', keyboard:q('#order-target').inputMode};
    })()`);
    const phone = width<=760 || (height<=520 && width<=1000);
    assert.equal(layout.cards, seats);
    assert.equal(layout.columns, phone ? 2 : width>=1480 || (width>=1240 && seats>8) ? 4 : 3);
    assert.equal(layout.width, layout.fullWidth);
    assert.deepEqual(layout.wide, []);
    assert.equal(layout.fixed, phone);
    if (phone) assert.ok(Math.abs(layout.bottom-layout.height)<1);
    assert.equal(layout.keyboard, 'numeric');
    const actor = await evaluate("document.querySelector('.player.active .seat-no').textContent");
    await press('[data-command=call]',touch);
    await waitFor(() => evaluate("document.querySelector('.player.active .seat-no').textContent").then(v=>v!==actor),'跟注后的下一座位');
    await press('[data-command=undo]',touch);
    assert.equal(await evaluate("document.querySelector('.player.active .seat-no').textContent"), actor);
    await press('[data-command=allin]',touch);
    await waitFor(() => evaluate("document.querySelector('#modal').open"),'全下确认');
    await press('#modal-close',touch);
    await press('#theme',touch);
    assert.equal(await evaluate('document.documentElement.dataset.theme'),'dark');
    console.log('通过', width+'×'+height, seats+' 席', layout.columns+' 列', touch?'触控':'鼠标');
  }
  // Observe feedback in the real page, including the case where a call
  // replaces its own button before the next frame.
  for (const reduced of [false, true]) {
    await send('Emulation.setEmulatedMedia', { features: [
      { name:'prefers-reduced-motion', value:reduced ? 'reduce' : 'no-preference' }
    ] });
    await send('Page.navigate', { url });
    await waitFor(() => evaluate("Boolean(document.querySelector('.start-submit'))"), '开局页');
    await evaluate(`window.feedbackSamples = [];
      new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) {
          if (node.classList?.contains('press-mark'))
            feedbackSamples.push(getComputedStyle(node).animationName);
        }
      }).observe(document.body,{subtree:true,childList:true});`);
    await press('.start-submit',false);
    await waitFor(() => evaluate("Boolean(document.querySelector('.control-box'))"), '行动控制');
    await evaluate('feedbackSamples.length=0');
    await press('[data-command=call]',false);
    await waitFor(() => evaluate('feedbackSamples.length'), '跟注反馈');
    const expected = reduced ? 'none' : 'control-feedback';
    assert.ok((await evaluate('feedbackSamples')).includes(expected));
    const steps = await evaluate(`(() => {
      let actions=0;
      while (!document.querySelector('.phase-advanced') && actions<10) {
        const legal=document.querySelector('[data-command="call"]:enabled,[data-command="check"]:enabled');
        if (!legal) break;
        legal.click();
        actions++;
      }
      const pin=document.querySelector('.phase-advanced .street-pin');
      return {actions, animation:pin && getComputedStyle(pin).animationName};
    })()`);
    assert.ok(steps.actions>0 && steps.actions<10);
    assert.equal(steps.animation,reduced?'none':'street-advance');
    console.log('通过',reduced?'减少动态效果':'标准动效','行动按钮反馈与跨轮推进');
  }
  assert.deepEqual(runtimeErrors,[]);
} finally {
  socket?.close();
  if (browser.exitCode === null && browser.signalCode === null) {
    const closed = once(browser, 'close');
    browser.kill();
    await closed;
  }
  server.closeAllConnections();
  server.close();
  await rm(profile, { recursive:true, force:true, maxRetries:4, retryDelay:150 });
}
