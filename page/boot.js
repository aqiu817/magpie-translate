// 带路页：把 magpie 页面所在的框架直接导航到本插件的服务。
//
// 必须"直接跳"，不能先探测 —— 页面 CSP 是 connect-src 'none'，fetch/XHR/WebSocket
// 全被禁止，连 no-cors 都会被拒（page-chat 踩过的坑）。跳转失败时框架会停在
// 本页，所以 5 秒后本文档还活着就换成可操作的提示。
//
// 端口与 index.mjs / package.json 的 magpie.page.service 读同一个 option（port）。
// magpie 给了 magpie.service（magpie web 的转发路径）就走它，远程也能用。
// **实际端口可能漂移**：配置端口被占时服务顺延到 +1..+3。服务每次绑定成功都把
// 实际端口写进本目录 port.json，这里经 magpie 页面桥的 asset 通道读它（宿主窗口
// 代页面取页内文件，CSP 拦不住宿主自己的 fetch；先试直连 fetch，宿主放开就更快）。
// 读不到（服务没起过/只读安装）就用配置端口。
// 窗口的设计令牌（含用户自定义主题）经 ?tokens= 带过去，翻译页和窗口同观感；
// 翻译页还会自己 follow 窗口后续的深浅色切换（postMessage）。
(async () => {
  var DEFAULT_PORT = 3481;
  var port = DEFAULT_PORT;
  var theme = "";
  var lang = "";
  var service = "";
  var tokens = null;

  try {
    var t = await window.magpie && window.magpie.ready;
    if (t) {
      if (typeof t.dark === "boolean") theme = t.dark ? "dark" : "light";
      if (t.lang) lang = String(t.lang);
      if (t.tokens && typeof t.tokens === "object") tokens = t.tokens;
    }
  } catch (e) { /* 没有 bridge 就退回默认 */ }

  try {
    var s = window.magpie && window.magpie.service;
    if (typeof s === "string" && /^https?:\/\//.test(s)) service = s;
  } catch (e) { /* 旧版 magpie 没有 service */ }

  try {
    var o = await window.magpie && window.magpie.options && window.magpie.options.get();
    if (o && Number(o.port) > 0) port = Number(o.port);
  } catch (e) { /* 读不到就用默认端口 */ }

  // 读实际端口：服务绑定成功时写的页内文件。asset 通道照 purge 的 hostread 手法。
  function readPortHint() {
    var ASSET_TIMEOUT = 2500;
    return new Promise(function (resolve) {
      var done = false;
      var finish = function (v) { if (!done) { done = true; resolve(v); } };
      var url = new URL("port.json?t=" + Date.now(), location.href).href;
      // 1) 直连 fetch（宿主哪天放开 connect-src 就走这条）
      fetch(url, { cache: "no-store" })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) { if (j && Number(j.port) > 0) finish(Number(j.port)); })
        .catch(function () {});
      // 2) 宿主代取（asset 消息）
      var id = "mt-port-" + Date.now();
      var timer = setTimeout(function () { finish(null); }, ASSET_TIMEOUT);
      function onMsg(ev) {
        var m = ev.data;
        if (!m || m.magpie !== 1 || m.id !== id) return;
        removeEventListener("message", onMsg);
        clearTimeout(timer);
        try {
          var data = m.result && m.result.data;
          var text = typeof data === "string" ? data : data ? new TextDecoder("utf-8").decode(data) : "";
          var j = JSON.parse(text);
          finish(j && Number(j.port) > 0 ? Number(j.port) : null);
        } catch (e) { finish(null); }
      }
      addEventListener("message", onMsg);
      try {
        parent.postMessage({ magpie: 1, id: id, method: "asset", params: { url: url } }, "*");
      } catch (e) { /* 没有桥：等直连分支或超时 */ }
      // 兜底：两条通道都没结果就按配置端口走
      setTimeout(function () { finish(null); }, ASSET_TIMEOUT + 500);
    });
  }

  var q = [];
  if (theme) q.push("theme=" + encodeURIComponent(theme));
  if (lang) q.push("lang=" + encodeURIComponent(lang));
  if (tokens) {
    try {
      // 只留非空令牌，压成短串；键就是 magpie 的 CSS 变量名（可带 -- 前缀）
      var slim = {};
      for (var k in tokens) {
        var v = tokens[k];
        if (typeof v === "string" && v.trim()) slim[k] = v.trim();
      }
      if (Object.keys(slim).length) {
        q.push("tokens=" + encodeURIComponent(btoa(unescape(encodeURIComponent(JSON.stringify(slim))))));
      }
    } catch (e) { /* 编码不了就只带主题 */ }
  }
  var qs = q.length ? "?" + q.join("&") : "";

  function armTimeout(p) {
    setTimeout(function () {
      var said = document.getElementById("said");
      if (!said) return;
      said.innerHTML = "";
      var p1 = document.createElement("p");
      p1.textContent = "本地翻译服务没有在运行（127.0.0.1:" + p + "）。";
      var p2 = document.createElement("p");
      p2.textContent = "在 magpie 里把本插件关一下再开，或到插件目录运行 scripts/start-server.cmd 手动启动。";
      said.appendChild(p1);
      said.appendChild(p2);
      var btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "重试";
      btn.addEventListener("click", function () { location.reload(); });
      said.appendChild(btn);
      var spin = document.getElementById("spin");
      if (spin) spin.style.display = "none";
    }, 5000);
  }

  if (service) {
    armTimeout(port);
    location.replace(service + qs);
    return;
  }

  // 先问 port.json（服务可能在顺延端口上），拿到真实端口再跳
  var real = await readPortHint();
  if (real && real !== port) port = real;

  armTimeout(port);
  location.replace("http://127.0.0.1:" + port + "/" + qs);
})();
