// magpie-translate 翻译页逻辑（零依赖；不依赖 rAF——内嵌 webview 的 rAF 可能不被调度）
//
// 主题：带路页把 magpie 窗口的设计令牌经 ?tokens= 传进来挂到 :root，
// 并通过 postMessage 跟随窗口的深浅色切换（与 @magpie-community/page-chat 同协议）。
// 独立打开（无参数）时：先按系统偏好，/api/config 返回 magpie 的主题设定后覆盖。
// 交互：语言/模型是 page-chat 式 pill + pop 弹层（品牌图标 + 供应商标注）；
// 设置面板可改默认语言/默认模型/端口/调试日志，保存写回插件配置触发热重载。
(async () => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const root = document.documentElement;

  // 服务口令：伴侣服务在页面 HTML 的 <head> 里注入（那份 HTML 不带 CORS 头，
  // 别的页面读不到它）；每个 /api 请求带上，服务端 timingSafeEqual 校验。
  const SERVER_TOKEN =
    (document.querySelector('meta[name="magpie-translate-token"]') || {}).content || "";
  const apiHeaders = () => (SERVER_TOKEN ? { "x-magpie-translate-token": SERVER_TOKEN } : {});

  // ---------- 主题令牌 ----------

  function applyTokens(tokens) {
    if (!tokens || typeof tokens !== "object") return;
    const seen = Object.create(null);
    Object.keys(tokens).forEach((key) => {
      const value = tokens[key];
      if (typeof value !== "string" || !value.trim()) return;
      const name = String(key).replace(/^--/, "").trim();
      if (!/^[A-Za-z0-9-]+$/.test(name)) return;
      seen[name] = true;
      try {
        root.style.setProperty("--" + name, value.trim());
      } catch {}
    });
    try {
      if (!seen["red-soft"]) root.style.setProperty("--red-soft", "color-mix(in srgb, var(--red) 14%, var(--bg))");
      if (!seen["green-soft"]) root.style.setProperty("--green-soft", "color-mix(in srgb, var(--green) 14%, var(--bg))");
    } catch {}
  }

  (function initTheme() {
    try {
      const params = new URLSearchParams(location.search);
      const theme = (params.get("theme") || "").trim().toLowerCase();
      if (theme === "dark" || theme === "light") root.dataset.theme = theme;
      else if (matchMedia("(prefers-color-scheme: dark)").matches) root.dataset.theme = "dark";
      const raw = params.get("tokens") || "";
      if (raw) {
        try {
          applyTokens(JSON.parse(decodeURIComponent(escape(atob(raw)))));
        } catch {}
      }
    } catch {}
  })();

  // 跟随 magpie 窗口的主题变化（postMessage 跨源可用，只认父窗口）
  (function followWindowTheme() {
    function apply(data) {
      if (!data || typeof data !== "object") return;
      if (typeof data.dark === "boolean") root.dataset.theme = data.dark ? "dark" : "light";
      applyTokens(data.tokens);
    }
    window.addEventListener("message", (ev) => {
      if (ev.source !== window.parent) return;
      const m = ev.data;
      if (!m || m.magpie !== 1) return;
      if (m.event === "theme") apply(m.data);
      else if (m.method === "theme" && m.result) apply(m.result);
    });
    try {
      window.parent.postMessage({ magpie: 1, id: 0, method: "theme" }, "*");
    } catch {}
  })();

  // ---------- 元素 ----------

  const el = {
    app: $("app"),
    status: $("status-text"),
    dot: document.querySelector("#status .dot"),
    // composer
    langBtn: $("langBtn"),
    langLabel: $("langLabel"),
    langPop: $("langPop"),
    modelBtn: $("modelBtn"),
    modelLabel: $("modelLabel"),
    modelLogo: $("modelLogo"),
    modelPop: $("modelPop"),
    tabText: $("tab-text"),
    tabImage: $("tab-image"),
    textWrap: $("text-wrap"),
    imageWrap: $("image-wrap"),
    clear: $("clear"),
    source: $("source"),
    srcCount: $("src-count"),
    drop: $("drop"),
    thumb: $("thumb"),
    dropHint: $("drop-hint"),
    pick: $("pick"),
    file: $("file"),
    output: $("output"),
    error: $("error"),
    translateBtn: $("translate-btn"),
    copy: $("copy"),
    modelHint: $("model-hint"),
    reloadBanner: $("reload-banner"),
    reloadText: $("reload-text"),
    // 历史记录
    historyBtn: $("historyBtn"),
    historyPop: $("historyPop"),
    // 设置面板
    openSettings: $("open-settings"),
    closeSettings: $("close-settings"),
    drawer: $("drawer"),
    drawerMask: $("drawer-mask"),
    setLangBtn: $("set-lang-btn"),
    setLangLabel: $("setLangLabel"),
    setLangPop: $("setLangPop"),
    setPageBtn: $("set-page-btn"),
    setPageLabel: $("setPageLabel"),
    setPagePop: $("setPagePop"),
    setPort: $("set-port"),
    debugSw: $("set-debug-sw"),
    saveSettings: $("save-settings"),
    saveNote: $("save-note"),
  };

  const LANGS = [
    ["zh-CN", "简体中文"],
    ["zh-TW", "繁体中文"],
    ["en", "English"],
    ["ja", "日本語"],
    ["ko", "한국어"],
    ["fr", "Français"],
    ["de", "Deutsch"],
    ["ru", "Русский"],
    ["es", "Español"],
  ];
  const langName = (v) => {
    const hit = LANGS.find(([x]) => x === v);
    return hit ? hit[1] : v;
  };

  // 翻译历史（localStorage；跳出侧栏后是真源页面，可用）。
  // 常量必须在 state 之前声明：state 初始化会调 loadHistory()，
  // const 在声明前不可访问（TDZ），放后面会 ReferenceError 被
  // loadHistory 的 try/catch 静默吞掉，表现为"历史永远为空"。
  const HISTORY_KEY = "magpie-translate-history";
  const HISTORY_CAP = 30;

  function loadHistory() {
    try {
      const v = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
      return Array.isArray(v) ? v.filter((h) => h && typeof h.src === "string" && typeof h.out === "string") : [];
    } catch {
      return [];
    }
  }

  const state = {
    mode: "text",
    imageDataUrl: null,
    busy: false,
    controller: null,
    models: [],
    config: null,
    history: loadHistory(),
    lang: "zh-CN", // 翻译目标语言（页面级，保存后成为默认值）
    pageModel: "", // "" = 自动选择
    pop: "", // 当前打开的 pop id
    // 设置面板草稿（打开面板时从 config 复制，保存时写回）
    draftLang: "zh-CN",
    draftPageModel: "",
    draftDebug: false,
  };

  // ---------- 小工具 ----------

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function setStatus(ok, text) {
    el.status.textContent = text;
    el.dot.className = "dot " + (ok ? "ok" : "bad");
  }
  function showReload(text) {
    el.reloadText.textContent = text;
    el.reloadBanner.classList.remove("hidden");
  }
  function hideReload() {
    el.reloadBanner.classList.add("hidden");
  }
  // 译文区空态/翻译中占位由 CSS ::after 呈现（.pane-output.empty）
  function syncSend() {
    const has = state.mode === "text" ? !!el.source.value.trim() : !!state.imageDataUrl;
    el.translateBtn.disabled = !has && !state.busy;
  }
  function providerOf(id) {
    const i = String(id).indexOf("/");
    return i > 0 ? String(id).slice(0, i) : "";
  }  function modelMeta(m) {
    const tags = [];
    if (m.images) tags.push("可图片");
    if (m.reasoning) tags.push("可思考");
    return [providerOf(m.id)].concat(tags).filter(Boolean).join(" · ") || m.id;
  }
  function modelName(id) {
    const m = state.models.find((x) => x.id === id);
    if (m && m.name && m.name !== m.id) return m.name;
    return id;
  }
  // 顶栏模型 pill 常驻显示：钉了模型显示它，自动选择时显示服务端实际用的模型
  function setModelPill(id) {
    if (!id) {
      el.modelLabel.textContent = "（自动选择）";
      el.modelLogo.hidden = true;
      return;
    }
    el.modelLabel.textContent = modelName(id);
    applyLogo(el.modelLogo, id);
  }

  // ---------- 翻译历史：保存 / 弹层 ----------
  function saveHistory() {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history.slice(0, HISTORY_CAP)));
    } catch {
      /* 隐身模式等存不了就算了 */
    }
  }
  function pushHistory(entry) {
    state.history = [entry].concat(state.history.filter((h) => h.src !== entry.src)).slice(0, HISTORY_CAP);
    saveHistory();
  }
  function fmtTime(t) {
    const d = new Date(t);
    const now = new Date();
    const hm = ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2);
    if (d.toDateString() === now.toDateString()) return hm;
    return d.getMonth() + 1 + "/" + d.getDate() + " " + hm;
  }
  function renderHistoryPop() {
    const box = el.historyPop;
    box.innerHTML = "";
    if (!state.history.length) {
      const d = document.createElement("div");
      d.className = "set-empty";
      d.textContent = "还没有翻译记录";
      box.appendChild(d);
      return;
    }
    state.history.forEach((h) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "hist-item";
      const src = document.createElement("span");
      src.className = "h-src";
      src.textContent = h.src;
      src.title = h.src;
      const meta = document.createElement("span");
      meta.className = "h-meta";
      meta.textContent = [fmtTime(h.t), langName(h.lang), h.model ? modelName(h.model) : ""].filter(Boolean).join(" · ");
      b.appendChild(src);
      b.appendChild(meta);
      b.addEventListener("click", () => {
        el.source.value = h.src === "（图片翻译）" ? "" : h.src;
        el.srcCount.textContent = el.source.value.length + " 字";
        if (h.src === "（图片翻译）") setMode("image");
        else setMode("text");
        setResult(h.out);
        hideError();
        if (h.lang && LANGS.some(([v]) => v === h.lang)) {
          state.lang = h.lang;
          el.langLabel.textContent = langName(h.lang);
        }
        el.modelHint.textContent = "历史记录" + (h.model ? " · " + modelName(h.model) : "");
        syncSend();
        closePop();
      });
      box.appendChild(b);
    });
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "mini";
    clear.style.margin = "6px 8px 4px";
    clear.textContent = "清空历史";
    clear.addEventListener("click", () => {
      state.history = [];
      saveHistory();
      renderHistoryPop();
    });
    box.appendChild(clear);
  }

  // ---------- 模型品牌图标（mask 上色，图标取自 @lobehub/icons） ----------

  const MODEL_BRANDS = [
    [/chatgpt|gpt|(?:^|[/_-])o[1345](?!\d)|openai/i, "openai"],
    [/claude|anthropic/i, "claude"],
    [/gemini|google|palm|brad/i, "google"],
    [/deepseek/i, "deepseek"],
    [/qwen|tongyi|qianwen|dashscope/i, "qwen"],
    [/kimi|moonshot/i, "kimi"],
    [/glm|chatglm|zhipu/i, "zhipu"],
    [/minimax|abab/i, "minimax"],
    [/mimo|xiaomi/i, "xiaomimimo"],
    [/cohere|command-r/i, "cohere"],
    [/mistral|mixtral|codestral/i, "mistral"],
    [/llama|meta-/i, "meta"],
    [/grok/i, "grok"],
    [/xai/i, "xai"],
    [/copilot|phi-/i, "microsoft"],
    [/nvidia|nemotron/i, "nvidia"],
    [/ernie|wenxin|baidu/i, "baidu"],
    [/doubao|bytedance|seed-/i, "bytedance"],
    [/sensenova|sense-nova/i, "sensenova"],
    [/^yi-|01-ai/i, "yi"],
    [/baichuan/i, "baichuan"],
    [/groq/i, "groq"],
  ];
  function modelBrandIcon(id, provider) {
    const hay = String(id) + " " + String(provider || "");
    for (const [re, brand] of MODEL_BRANDS) {
      if (re.test(hay)) return brand;
    }
    return "";
  }
  function applyLogo(span, id) {
    const brand = modelBrandIcon(id);
    if (!brand) {
      span.hidden = true;
      return;
    }
    const url = 'url("icons/models/' + brand + '.svg")';
    try {
      span.style.webkitMaskImage = url;
      span.style.maskImage = url;
      span.hidden = false;
    } catch {
      span.hidden = true;
    }
  }

  // ---------- pop 弹层 ----------

  function closePop() {
    if (!state.pop) return;
    const pop = $(state.pop);
    if (pop) pop.hidden = true;
    document.querySelectorAll('[data-pop="' + state.pop + '"]').forEach((b) => {
      b.classList.remove("on");
      b.setAttribute("aria-expanded", "false");
    });
    state.pop = "";
  }

  // pop 定位：统一向下弹，fixed 定位挂 body（避免被任何容器裁剪）。
  // 设置抽屉开合有 transform 过渡；被节流的标签页里过渡可能走得很慢，
  // 直接量 getBoundingClientRect 会拿到滑动途中的坐标——
  // 这里把抽屉当前的位移补偿掉，按"落定后"的位置算。
  function settledRect(node) {
    const r = node.getBoundingClientRect();
    const host = node.closest(".drawer");
    if (host) {
      const m = getComputedStyle(host).transform;
      if (m && m.indexOf("matrix") === 0) {
        const p = m.replace(/[^0-9.,-]/g, "").split(",").map(parseFloat);
        const tx = p[4] || 0;
        const ty = p[5] || 0;
        if (tx || ty) {
          return {
            left: r.left - tx,
            right: r.right - tx,
            top: r.top - ty,
            bottom: r.bottom - ty,
          };
        }
      }
    }
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  }
  function positionBelow(pop, btn) {
    const r = settledRect(btn);
    pop.style.position = "fixed";
    pop.style.top = Math.round(r.bottom + 4) + "px";
    pop.style.right = Math.round(window.innerWidth - r.right) + "px";
    pop.style.left = "auto";
    pop.style.bottom = "auto";
    pop.style.maxHeight = Math.max(160, Math.min(380, window.innerHeight - r.bottom - 16)) + "px";
  }

  function openPop(id, btn) {
    closePop();
    const pop = $(id);
    if (!pop) return;
    if (id === "langPop") renderLangPop();
    else if (id === "modelPop") renderModelPop();
    else if (id === "historyPop") renderHistoryPop();
    else if (id === "setLangPop") renderSetLangPop();
    else if (id === "setPagePop") renderSingleModelPop(el.setPagePop, state.draftPageModel, (v) => {
      state.draftPageModel = v;
      el.setPageLabel.textContent = v ? modelName(v) : "（不钉模型，用时再选）";
    }, true);
    pop.hidden = false;
    btn.classList.add("on");
    btn.setAttribute("aria-expanded", "true");
    state.pop = id;
    positionBelow(pop, btn);
  }

  function togglePop(id, btn) {
    if (state.pop === id) closePop();
    else openPop(id, btn);
  }

  function popItem(opts) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "pop-item" + (opts.sel ? " sel" : "");
    b.setAttribute("role", "menuitem");
    if (opts.title) b.title = opts.title;
    if (opts.logo) {
      const s = document.createElement("span");
      s.className = "model-logo";
      applyLogo(s, opts.logo);
      if (!s.hidden) b.appendChild(s);
    }
    const v = document.createElement("span");
    v.className = "v";
    v.textContent = opts.label;
    b.appendChild(v);
    if (opts.meta) {
      const n = document.createElement("span");
      n.className = "n";
      n.textContent = opts.meta;
      b.appendChild(n);
    }
    if (opts.sel) {
      const c = document.createElement("span");
      c.className = "check";
      c.textContent = "✓";
      b.appendChild(c);
    }
    b.addEventListener("click", () => {
      opts.onPick();
      if (!opts.keepOpen) closePop();
    });
    return b;
  }

  function popEmpty(box, text) {
    const d = document.createElement("div");
    d.className = "set-empty";
    d.textContent = text;
    box.appendChild(d);
  }

  // 模型搜索框：sticky 置顶（.pop 本身滚动），输入只重渲染下方列表。
  // Escape 放行给全局关闭 pop；其他键不冒泡，避免将来全局快捷键误触发。
  function modelSearchInput(onInput) {
    const wrap = document.createElement("div");
    wrap.className = "pop-search";
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = "搜索模型…";
    input.setAttribute("autocomplete", "off");
    input.setAttribute("spellcheck", "false");
    input.addEventListener("input", onInput);
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") e.stopPropagation();
    });
    wrap.appendChild(input);
    return { wrap, input };
  }

  // 按 id / 名称子串过滤（不分大小写）；空查询返回全部
  function modelHits(query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return state.models;
    return state.models.filter(
      (m) => m.id.toLowerCase().includes(q) || (m.name && m.name.toLowerCase().includes(q)),
    );
  }

  function renderLangPop() {
    const box = el.langPop;
    box.innerHTML = "";
    LANGS.forEach(([v, name]) => {
      box.appendChild(popItem({
        label: name,
        sel: state.lang === v,
        onPick: () => {
          state.lang = v;
          el.langLabel.textContent = name;
        },
      }));
    });
  }

  function renderModelPop() {
    const box = el.modelPop;
    box.innerHTML = "";
    const list = document.createElement("div");
    const renderList = (raw) => {
      list.innerHTML = "";
      const q = raw.trim();
      // 「自动选择」只在无过滤词时出现：服务端按需挑（带图挑视觉模型）
      if (!q) {
        list.appendChild(popItem({
          label: "（自动选择）",
          meta: "",
          sel: state.pageModel === "",
          onPick: () => {
            state.pageModel = "";
            setModelPill("");
          },
        }));
      }
      if (!state.models.length) {
        popEmpty(list, q ? "没有匹配的模型" : "网关没有返回模型");
        return;
      }
      const hits = modelHits(q);
      if (!hits.length) {
        popEmpty(list, "没有匹配的模型");
        return;
      }
      hits.forEach((m) => {
        list.appendChild(popItem({
          label: m.name && m.name !== m.id ? m.name : m.id,
          meta: modelMeta(m),
          title: m.id,
          logo: m.id,
          sel: state.pageModel === m.id,
          onPick: () => {
            state.pageModel = m.id;
            setModelPill(m.id);
          },
        }));
      });
    };
    const { wrap, input } = modelSearchInput(() => renderList(input.value));
    box.appendChild(wrap);
    box.appendChild(list);
    renderList("");
    input.focus();
  }

  // 通用单选模型 pop（设置面板用；withNone = 是否带"不钉"项）
  function renderSingleModelPop(box, current, onPick, withNone) {
    box.innerHTML = "";
    const list = document.createElement("div");
    const renderList = (raw) => {
      list.innerHTML = "";
      const q = raw.trim();
      if (withNone && !q) {
        list.appendChild(popItem({
          label: "（不钉模型，用时再选）",
          sel: current === "",
          onPick: () => onPick(""),
        }));
      }
      if (!state.models.length) {
        popEmpty(list, q ? "没有匹配的模型" : "网关没有返回模型");
        return;
      }
      const hits = modelHits(q);
      if (!hits.length) {
        popEmpty(list, "没有匹配的模型");
        return;
      }
      hits.forEach((m) => {
        list.appendChild(popItem({
          label: m.name && m.name !== m.id ? m.name : m.id,
          meta: modelMeta(m),
          title: m.id,
          logo: m.id,
          sel: current === m.id,
          onPick: () => onPick(m.id),
        }));
      });
    };
    const { wrap, input } = modelSearchInput(() => renderList(input.value));
    box.appendChild(wrap);
    box.appendChild(list);
    renderList("");
    input.focus();
  }

  function renderSetLangPop() {
    const box = el.setLangPop;
    box.innerHTML = "";
    LANGS.forEach(([v, name]) => {
      box.appendChild(popItem({
        label: name,
        sel: state.draftLang === v,
        onPick: () => {
          state.draftLang = v;
          el.setLangLabel.textContent = name;
        },
      }));
    });
  }

  // ---------- 设置面板（草稿态） ----------

  function setSwitch(btn, on) {
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-checked", on ? "true" : "false");
  }

  function fillSettingsPanel(cfg) {
    state.draftLang = LANGS.some(([v]) => v === cfg.targetLang) ? cfg.targetLang : "zh-CN";
    state.draftPageModel = cfg.pageModel || "";
    state.draftDebug = cfg.debug === true;
    el.setLangLabel.textContent = langName(state.draftLang);
    el.setPageLabel.textContent = state.draftPageModel ? modelName(state.draftPageModel) : "（不钉模型，用时再选）";
    el.setPort.value = String(cfg.port || 3481);
    setSwitch(el.debugSw, state.draftDebug);
  }

  function openDrawer() {
    closePop();
    el.drawer.classList.add("open");
    el.drawerMask.classList.add("open");
    if (state.config) fillSettingsPanel(state.config);
    el.saveNote.textContent = "";
    el.saveNote.className = "save-note";
  }
  function closeDrawer() {
    el.drawer.classList.remove("open");
    el.drawerMask.classList.remove("open");
  }
  el.openSettings.addEventListener("click", openDrawer);
  el.closeSettings.addEventListener("click", closeDrawer);
  el.drawerMask.addEventListener("click", closeDrawer);

  el.debugSw.addEventListener("click", () => {
    state.draftDebug = !state.draftDebug;
    setSwitch(el.debugSw, state.draftDebug);
  });

  el.saveSettings.addEventListener("click", async () => {
    const patch = {
      targetLang: state.draftLang,
      pageModel: state.draftPageModel,
      port: Number(el.setPort.value) || 3481,
      debug: state.draftDebug,
    };
    el.saveSettings.disabled = true;
    el.saveNote.textContent = "保存中…";
    el.saveNote.className = "save-note";
    try {
      const res = await fetch("/api/options", {
        method: "POST",
        headers: { "content-type": "application/json", ...apiHeaders() },
        body: JSON.stringify(patch),
      });
      const j = await res.json().catch(() => ({}));
      if (!j.saved) {
        el.saveNote.textContent = j.error || "保存失败";
        el.saveNote.className = "save-note err";
        return;
      }
      el.saveNote.textContent = "已保存";
      el.saveNote.className = "save-note ok";
      waitForReload(patch);
    } catch (err) {
      el.saveNote.textContent = "保存失败：" + String((err && err.message) || err);
      el.saveNote.className = "save-note err";
    } finally {
      el.saveSettings.disabled = false;
    }
  });

  // 保存会改 plugins.json → magpie 热重载宿主 → 本服务随宿主重启（端口可能变）。
  // 轮询到"新服务已就绪"再刷新/跳转：新页面从自己的 HTML 里取新口令。
  // 新实例的判据是 /api/ping 的 boot（启动毫秒数）——实测 magpie 热重载宿主时
  // TOKEN 可能不轮换（模块缓存复用，旧口令一直 200），口令判定会永远等不到。
  // 端口可能漂移（配置端口被占顺延 +1..+3）：轮询会扫配置端口起 4 个，谁先 ping 通
  // 就认谁——boot 不同（或端口不同）即新实例，页面跟着跳过去。
  function waitForReload(patch) {
    closeDrawer();
    const basePort = Number(patch.port) || 3481;
    const candidates = [basePort, basePort + 1, basePort + 2, basePort + 3];
    const originOf = (p) => location.protocol + "//" + location.hostname + ":" + p;
    const currentPort = Number(location.port || (location.protocol === "https:" ? "443" : "80"));
    // 记下保存时在跑实例的 boot：之后 ping 到不同的 boot = 服务确实重启过
    let oldBoot = null;
    fetch(location.origin + "/api/ping", { signal: AbortSignal.timeout(1500) })
      .then((r) => r.json())
      .then((j) => { oldBoot = j && j.boot; })
      .catch(() => {});
    showReload("已保存，正在等待 magpie 重载插件…");
    let attempts = 0;
    const timer = setInterval(async () => {
      attempts++;
      for (const p of candidates) {
        const origin = originOf(p);
        try {
          // /api/ping 在豁免清单里（不带口令、带 ACAO:* 跨源放行）
          const j = await fetch(origin + "/api/ping", { signal: AbortSignal.timeout(1200) }).then((r) => r.json());
          if (!(j && j.ok && j.name === "magpie-translate")) continue;
          // 服务换了端口 = 新实例；同端口按 boot 判新旧；首查没拿到 boot 时保守等
          const fresh = p !== currentPort || (oldBoot !== null && j.boot !== oldBoot);
          if (fresh) {
            clearInterval(timer);
            hideReload();
            if (p !== currentPort) location.replace(origin + "/");
            else location.reload();
            return;
          }
          // 同端口且 boot 相同：宿主还没重启完，继续等
          break;
        } catch {
          /* 这个端口没服务：扫下一个 */
        }
      }
      showReload("已保存，正在等待 magpie 重载插件…（" + attempts + "）");
      if (attempts > 40) {
        // 兜底：设置早已写盘，重载一次必然拿到新配置（boot 页也会按 port.json 跳对端口）
        clearInterval(timer);
        hideReload();
        location.reload();
      }
    }, 1500);
  }

  // ---------- pop 触发与全局关闭 ----------

  [
    [el.langBtn, "langPop"],
    [el.modelBtn, "modelPop"],
    [el.historyBtn, "historyPop"],
    [el.setLangBtn, "setLangPop"],
    [el.setPageBtn, "setPagePop"],
  ].forEach(([btn, id]) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      togglePop(id, btn);
    });
  });
  // pop 内部点击不冒泡（否则点列表会立刻被全局关闭逻辑关掉）
  document.querySelectorAll(".pop").forEach((p) => {
    p.addEventListener("click", (e) => e.stopPropagation());
  });
  document.addEventListener("click", () => {
    if (state.pop) closePop();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closePop();
  });

  // ---------- 模式切换 ----------

  function setMode(mode) {
    state.mode = mode;
    el.tabText.classList.toggle("active", mode === "text");
    el.tabImage.classList.toggle("active", mode === "image");
    el.textWrap.classList.toggle("hidden", mode !== "text");
    el.imageWrap.classList.toggle("hidden", mode !== "image");
    syncSend();
  }
  el.tabText.addEventListener("click", () => setMode("text"));
  el.tabImage.addEventListener("click", () => setMode("image"));

  // ---------- 图片 ----------

  function setImage(dataUrl) {
    state.imageDataUrl = dataUrl;
    el.thumb.src = dataUrl;
    el.thumb.classList.remove("hidden");
    el.dropHint.classList.add("hidden");
    setMode("image");
  }
  function clearImage() {
    state.imageDataUrl = null;
    el.thumb.removeAttribute("src");
    el.thumb.classList.add("hidden");
    el.dropHint.classList.remove("hidden");
    el.file.value = "";
    syncSend();
  }
  function readImageFile(file) {
    if (!file || !/^image\//.test(file.type)) return;
    if (file.size > 15 * 1024 * 1024) {
      showError("图片超过 15MB，请压缩后再试。");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setImage(String(reader.result));
    reader.readAsDataURL(file);
  }

  el.pick.addEventListener("click", () => el.file.click());
  el.file.addEventListener("change", () => readImageFile(el.file.files && el.file.files[0]));
  document.addEventListener("paste", (e) => {
    const items = (e.clipboardData && e.clipboardData.items) || [];
    for (const it of items) {
      if (it.type && it.type.startsWith("image/")) {
        readImageFile(it.getAsFile());
        e.preventDefault();
        return;
      }
    }
  });
  document.addEventListener("dragover", (e) => {
    e.preventDefault();
    el.drop.classList.add("over");
  });
  document.addEventListener("dragleave", () => el.drop.classList.remove("over"));
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    el.drop.classList.remove("over");
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) readImageFile(f);
  });

  // ---------- 文本 ----------

  el.source.addEventListener("input", () => {
    el.srcCount.textContent = el.source.value.length + " 字";
    syncSend();
  });
  el.source.addEventListener("keydown", (e) => {
    // Enter 换行；Ctrl/Cmd+Enter 翻译
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      translate();
    }
  });

  el.clear.addEventListener("click", () => {
    el.source.value = "";
    el.srcCount.textContent = "0 字";
    clearImage();
    setResult("");
    hideError();
    syncSend();
  });

  // ---------- 翻译 ----------

  async function translate() {
    if (state.busy) return;
    const text = state.mode === "text" ? el.source.value.trim() : "";
    const imageDataUrl = state.mode === "image" ? state.imageDataUrl : null;
    if (!text && !imageDataUrl) return;
    const srcForHistory = state.mode === "image" ? "（图片翻译）" : text;
    const langForHistory = state.lang;

    state.busy = true;
    el.app.classList.add("busy");
    setResult("");
    hideError();
    state.controller = new AbortController();
    let got = false;

    try {
      const res = await fetch("/api/translate", {
        method: "POST",
        headers: { "content-type": "application/json", ...apiHeaders() },
        body: JSON.stringify({
          text,
          imageDataUrl,
          targetLang: state.lang || "zh-CN",
          model: state.pageModel || "",
        }),
        signal: state.controller.signal,
      });
      if (res.status === 403) {
        // 守卫拒了：多半是伴侣服务进程重拉过、页面还揣着旧口令（iframe 不重载，
        // 插件更新/宿主重启都会换 TOKEN）。拉一份新 HTML 拿新口令再重载本页，
        // 只对 403 做（别的状态码重载也没用），并防抖避免连续失败刷循环。
        if (!state._tokenRecovering) {
          state._tokenRecovering = true;
          try {
            const fresh = await fetch("/", { cache: "no-store" });
            if (fresh.ok) {
              const html = await fresh.text();
              const m = html.match(/magpie-translate-token" content="([a-f0-9]+)"/);
              if (m && m[1] && m[1] !== SERVER_TOKEN) {
                location.reload();
                return;
              }
            }
          } catch { /* 拉不到就按普通错误走 */ }
          state._tokenRecovering = false;
        }
      }
      if (!res.ok || !res.body) throw new Error("服务返回 " + res.status);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let usedModel = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, "");
          buf = buf.slice(i + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          let ev;
          try {
            ev = JSON.parse(data);
          } catch {
            continue;
          }
          if (ev.model || ev.modelHint) {
            usedModel = ev.model || usedModel;
            el.modelHint.textContent = usedModel ? "使用模型：" + usedModel : "";
            setModelPill(usedModel); // 常驻：自动选择时也能看到实际用的模型
          }
          if (ev.progress) {
            el.modelHint.textContent = "翻译中 " + ev.progress + "…";
          }
          if (typeof ev.delta === "string" && ev.delta) {
            got = true;
            appendResult(ev.delta);
          }
          if (ev.error) showError(ev.error);
          if (ev.done) {
            if (usedModel) el.modelHint.textContent = "使用模型：" + usedModel;
            if (got && el.error.classList.contains("hidden")) {
              pushHistory({
                src: srcForHistory,
                out: el.output.textContent,
                lang: langForHistory,
                model: usedModel,
                t: Date.now(),
              });
            }
            if (!got && el.error.classList.contains("hidden")) {
              setResult("（上游没有返回内容）");
            }
          }
        }
      }
    } catch (err) {
      if (err && err.name === "AbortError") {
        appendResult("\n（已停止）");
      } else {
        showError(String((err && err.message) || err));
      }
    } finally {
      state.busy = false;
      state.controller = null;
      el.app.classList.remove("busy");
      syncSend();
    }
  }

  // 翻译按钮双用途：空闲 = 翻译，进行中 = 停止
  el.translateBtn.addEventListener("click", () => {
    if (state.busy && state.controller) state.controller.abort();
    else translate();
  });

  // ---------- 输出 ----------

  function setResult(text) {
    el.output.textContent = text;
    el.output.classList.toggle("empty", !text);
  }
  function appendResult(piece) {
    el.output.classList.remove("empty");
    el.output.textContent += piece;
    el.output.scrollTop = el.output.scrollHeight;
  }
  function showError(msg) {
    el.error.textContent = msg;
    el.error.classList.remove("hidden");
  }
  function hideError() {
    el.error.classList.add("hidden");
  }

  el.copy.addEventListener("click", async () => {
    const text = el.output.textContent || "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      flashCopy();
    } catch {
      const range = document.createRange();
      range.selectNodeContents(el.output);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      flashCopy();
    }
  });
  function flashCopy() {
    const old = el.copy.textContent;
    el.copy.textContent = "已复制";
    setTimeout(() => (el.copy.textContent = old), 1200);
  }

  // ---------- 初始化 ----------

  async function init() {
    syncSend();

    let cfg = null;
    try {
      cfg = await fetch("/api/config", { headers: apiHeaders() }).then((r) => r.json());
      setStatus(true, "服务正常");
    } catch {
      setStatus(false, "服务异常");
    }
    state.config = cfg;
    if (cfg) {
      // magpie 的主题设定（settings.json theme）显式覆盖系统偏好；
      // null（system/读不到）→ 保持现状
      if (typeof cfg.dark === "boolean") root.dataset.theme = cfg.dark ? "dark" : "light";
      state.lang = LANGS.some(([v]) => v === cfg.targetLang) ? cfg.targetLang : "zh-CN";
      el.langLabel.textContent = langName(state.lang);
      fillSettingsPanel(cfg);
    }

    try {
      const r = await fetch("/api/models", { headers: apiHeaders() }).then((r) => r.json());
      state.models = Array.isArray(r.models) ? r.models : [];
      if (r.error) setStatus(false, "网关异常");
      setModelPill(state.pageModel);
    } catch {
      setModelPill("");
      setStatus(false, "网关异常");
    }
  }

  init();
})();
