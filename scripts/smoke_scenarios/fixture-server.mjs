/** 本地夹具 HTTP 服务：供 mcp-smoke 的浏览器场景使用，不依赖思源客户端/内核。 */
import { createServer } from 'node:http';

function fixtureHtml(second = false) {
  if (second) {
    return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Second</title></head><body><h1>第二页</h1><a id="back-link" href="/fixture.html">返回夹具</a></body></html>';
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fixture</title>
<link rel="stylesheet" href="/fixture.css">
<style>
  body { margin: 0; font-family: sans-serif; }
  #switch-host { position: relative; width: 40px; height: 24px; margin: 20px; background: #ddd; }
  #switch-host::after { content: ''; position: absolute; width: 18px; height: 18px; left: 26px; top: 10px; transform: translate(-9px, -9px); background: #00f; }
  #nogen { position: relative; width: 40px; height: 24px; margin: 20px; background: #eee; }
  #nogen::before { content: none; position: absolute; width: 10px; height: 10px; left: 20px; top: 5px; }
  #modal-wrap { width: 1208px; height: 0; }
  #modal-panel { position: fixed; left: 100px; top: 100px; width: 300px; height: 200px; background: #fff; border: 1px solid #ccc; }
  #key-button::before { content: ""; display: inline-block; width: 1px; }
  #hover-target, #drag-from, #drag-to, #open-dialog, #key-button, #native-confirm, #native-prompt, #delayed-dialog, #delayed-prompt, #semantic-block { display: inline-block; padding: 4px 8px; border: 1px solid #999; }
  :root { --fixture-brand: rgb(10, 20, 30); --fixture-losing: rgb(200, 0, 0); }
  .losing-var { color: var(--fixture-losing); }
  #css-var-target { color: var(--fixture-brand); }
  #protyle-like { width: 300px; min-height: 40px; margin: 8px 0; border: 1px solid #888; }
</style>
</head>
<body>
<h1>交互夹具</h1>
<div id="switch-host"></div>
<div id="nogen"></div>
<button id="key-button">按键目标</button>
<button id="open-dialog">打开弹窗</button>
<button id="native-confirm">原生确认</button>
<button id="native-prompt">原生输入</button>
<button id="delayed-dialog">延迟弹窗</button>
<button id="delayed-prompt">延迟输入</button>
<div id="semantic-block" data-node-id="20241222-smoke-block" data-type="NodeParagraph">思源语义块</div>
<div id="css-var-target" class="losing-var">CSS 变量测试</div>
<span id="inline-strong" data-type="strong">内联格式加粗</span>
<div id="split-inline"><span>跨节点</span><span>文本匹配</span></div>
<div id="case-text">CaseSensitiveText</div>
<div id="protyle-like" class="protyle-wysiwyg" contenteditable="true" aria-label="富文本">初始</div>
<input type="file" id="file-input" aria-label="文件输入" />
<input type="file" id="chooser-input" style="position:fixed;left:-9999px;top:0;width:2px;height:2px" />
<button id="file-trigger">打开文件选择</button>
<div id="shadow-host"></div>
<div id="hover-target">Hover target</div><span id="hovered">no</span>
<input id="text-input" aria-label="测试输入" />
<select id="select-input" aria-label="测试下拉"><option value="a">Alpha</option><option value="b">Beta</option></select>
<div id="drag-from" draggable="true">drag from</div><div id="drag-to" draggable="true">drag to</div><span id="drop-result">not-dropped</span>
<span id="hidden-text" style="display:none">隐藏文本</span>
<a id="next-link" href="/second.html">下一页</a>
<script>
  console.log('fixture-console');
  console.error(new Error('fixture-console-error'));
  fetch('/api/ping').then((response) => response.json()).then((data) => { window.__ping = data.pong; }).catch(() => {});
  window.__keyCount = 0;
  window.__nativeConfirmResults = [];
  window.__nativePromptValues = [];
  window.__semanticClicks = 0;
  window.__delayedResults = [];
  window.__delayedPromptResults = [];
  window.__protyleInputs = [];
  window.__inputFiles = [];
  window.__chooserFiles = [];
  window.__shadowClicks = 0;
  const shadowRoot = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
  shadowRoot.innerHTML = '<style>button{padding:4px 8px}</style><button data-node-id="shadow-btn-1" data-type="NodeButton">Shadow 按钮</button>';
  shadowRoot.querySelector('button').addEventListener('click', () => { window.__shadowClicks += 1; });
  document.getElementById('protyle-like').addEventListener('input', (event) => {
    window.__protyleInputs.push(event.inputType + ':' + document.getElementById('protyle-like').textContent);
  });
  document.getElementById('file-input').addEventListener('change', (event) => {
    window.__inputFiles.push(...Array.from(event.target.files).map((file) => file.name));
  });
  document.getElementById('chooser-input').addEventListener('change', (event) => {
    window.__chooserFiles.push(...Array.from(event.target.files).map((file) => file.name));
  });
  document.getElementById('file-trigger').addEventListener('click', () => {
    document.getElementById('chooser-input').click();
  });
  window.addEventListener('keydown', (event) => {
    if (event.key === 'k') window.__keyCount += 1;
  });
  document.getElementById('native-confirm').addEventListener('click', () => {
    window.__nativeConfirmResults.push(window.confirm('原生确认'));
  });
  document.getElementById('native-prompt').addEventListener('click', () => {
    window.__nativePromptValues.push(window.prompt('原生输入', '默认值'));
  });
  document.getElementById('delayed-dialog').addEventListener('click', () => {
    setTimeout(() => { window.__delayedResults.push(window.confirm('延迟确认')); }, 400);
  });
  document.getElementById('delayed-prompt').addEventListener('click', () => {
    setTimeout(() => { window.__delayedPromptResults.push(window.prompt('延迟输入标题', '默认提示')); }, 400);
  });
  document.getElementById('semantic-block').addEventListener('click', () => {
    window.__semanticClicks += 1;
  });
  document.getElementById('hover-target').addEventListener('mouseenter', () => {
    document.getElementById('hovered').textContent = 'yes';
  });
  document.getElementById('open-dialog').addEventListener('click', () => {
    if (document.getElementById('modal-wrap')) return;
    const wrap = document.createElement('div');
    wrap.id = 'modal-wrap';
    wrap.className = 'b3-dialog--open';
    const panel = document.createElement('div');
    panel.id = 'modal-panel';
    panel.className = 'config__panel';
    const button = document.createElement('button');
    button.textContent = '弹窗按钮';
    const text = document.createElement('p');
    text.textContent = '设置页文字';
    panel.appendChild(button);
    panel.appendChild(text);
    wrap.appendChild(panel);
    document.body.appendChild(wrap);
  });
  document.getElementById('drag-from').addEventListener('dragstart', (event) => {
    event.dataTransfer.setData('text/plain', 'drag');
    event.dataTransfer.effectAllowed = 'move';
  });
  document.getElementById('drag-to').addEventListener('dragover', (event) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  });
  document.getElementById('drag-to').addEventListener('drop', (event) => {
    event.preventDefault();
    document.getElementById('drop-result').textContent = 'dropped';
  });
</script>
</body>
</html>`;
}

function renderLabHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Render Lab Fixture</title>
<style>
  body { margin: 0; font-family: sans-serif; background: #fff; }
  #menu-clip { position: relative; width: 180px; height: 90px; overflow: hidden; margin: 40px; background: #f2f2f2; }
  #moving-menu { position: absolute; left: 0; top: 10px; width: 120px; height: 40px; background: #357ab7; color: #fff; border: 0; }
  #late-clip { position: relative; width: 150px; height: 60px; overflow: hidden; margin: 20px 40px; background: #eee; }
  #anim-target { width: 50px; height: 50px; margin: 30px 40px; background: #c33; animation: labSpin 2s linear infinite; }
  @keyframes labSpin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
  #trigger-menu, #spawn-delayed { margin: 10px 40px; padding: 6px 12px; display: block; }
</style>
</head>
<body>
<h1>渲染实验室夹具</h1>
<div id="menu-clip"><button id="moving-menu" class="b3-menu" data-node-id="20241222-render-menu" data-type="NodeButton">菜单项</button></div>
<button id="trigger-menu">触发菜单双峰运动</button>
<div id="late-clip"></div>
<button id="spawn-delayed">延迟创建并替换</button>
<div id="anim-target"></div>
<div id="abs-wrap" style="position:static;overflow:hidden;width:100px;height:60px;margin-left:40px;background:#eef">
  <div id="abs-esc" style="position:absolute;left:120px;top:5px;width:52px;height:20px;background:#c5c">abs</div>
</div>
<div id="waapi-box" style="width:40px;height:40px;margin:20px 40px;background:#8c3"></div>
<div id="css-tr" style="width:50px;height:20px;margin:10px 40px;background:#59c;transition:width 800ms linear"></div>
<script>
  document.getElementById('trigger-menu').addEventListener('click', () => {
    const el = document.getElementById('moving-menu');
    // 两个分离的裁剪峰（0.15~0.30 与 0.65~0.80 处 translateX=140px 被右缘裁掉约 80px），中间 0.50 完全回到无裁剪
    el.animate([
      { transform: 'translateX(0px)', offset: 0 },
      { transform: 'translateX(140px)', offset: 0.15 },
      { transform: 'translateX(140px)', offset: 0.30 },
      { transform: 'translateX(0px)', offset: 0.50 },
      { transform: 'translateX(140px)', offset: 0.65 },
      { transform: 'translateX(140px)', offset: 0.80 },
      { transform: 'translateX(0px)', offset: 1 }
    ], { duration: 1200, easing: 'linear' });
  });
  document.getElementById('spawn-delayed').addEventListener('click', () => {
    const host = document.getElementById('late-clip');
    setTimeout(() => {
      const a = document.createElement('div');
      a.id = 'delayed-item';
      a.textContent = 'late-v1';
      a.style.cssText = 'width:80px;height:30px;background:#4a4;';
      host.appendChild(a);
      setTimeout(() => {
        const b = document.createElement('div');
        b.id = 'delayed-item';
        b.textContent = 'late-v2';
        b.style.cssText = 'width:80px;height:30px;background:#44a;';
        a.replaceWith(b);
      }, 350);
    }, 250);
  });
</script>
</body>
</html>`;
}

export async function startFixtureServer() {
  let once = 0;
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (path === '/once') {
      const n = ++once;
      setTimeout(() => {
        response.writeHead(n === 1 ? 200 : 410, { 'content-type': 'text/html' });
        response.end('<title>request-' + n + '</title>');
      }, 2100);
      return;
    }
    if (path === '/fixture.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(fixtureHtml(false));
      return;
    }
    if (path === '/render-lab.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(renderLabHtml());
      return;
    }
    if (path === '/second.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(fixtureHtml(true));
      return;
    }
    if (path === '/fixture.css') {
      response.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
      response.end('/* fixture stylesheet */\n#hover-target { color: rgb(1, 2, 3); }\n');
      return;
    }
    if (path === '/api/ping') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end('{"pong":true}');
      return;
    }
    if (path === '/api/large') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ data: 'x'.repeat(12_000) }));
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('not found');
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    fixtureUrl: `http://127.0.0.1:${port}/fixture.html`,
    secondUrl: `http://127.0.0.1:${port}/second.html`,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}
