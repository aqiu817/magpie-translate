// magpie-translate 翻译页逻辑（零依赖；不依赖 rAF——内嵌 webview 的 rAF 可能不被调度）
//
// 主题：带路页把 magpie 窗口的设计令牌经 ?tokens= 传进来挂到 :root，
// 并通过 postMessage 跟随窗口的深浅色切换（与 @magpie-community/page-chat 同协议）。
// 独立打开（无参数）时：先按系统偏好，/api/config 返回 magpie 的主题设定后覆盖。
// 交互：语言/模型是 page-chat 式 pill + pop 弹层（品牌图标 + 供应商标注）；
// 设置面板里"英译中模型"是多选 chips（可添加/删除/清空=关闭）。
(async () => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const root = document.documentElement;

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
    modelChips: $("model-chips"),
    pickModels: $("pick-models"),
    clearModels: $("clear-models"),
    modelsPop: $("modelsPop"),
    engineSw: $("set-engine-sw"),
    openaiRow: $("row-openai-model"),
    openaiBtn: $("set-openai-btn"),
    openaiLabel: $("openaiLabel"),
    openaiPop: $("openaiPop"),
    setLangBtn: $("set-lang-btn"),
    setLangLabel: $("setLangLabel"),
    setLangPop: $("setLangPop"),
    setPageBtn: $("set-page-btn"),
    setPageLabel: $("setPageLabel"),
    setPagePop: $("setPagePop"),
    setToolBtn: $("set-tool-btn"),
    setToolLabel: $("setToolLabel"),
    setToolPop: $("setToolPop"),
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
    draftModels: [],
    draftEngineOpenai: false,
    draftOpenaiModel: "",
    draftLang: "zh-CN",
    draftPageModel: "",
    draftToolModel: "",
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
    else if (id === "modelsPop") renderModelsPop();
    else if (id === "openaiPop") renderSingleModelPop(el.openaiPop, state.draftOpenaiModel, (v) => {
      state.draftOpenaiModel = v;
      el.openaiLabel.textContent = v ? modelName(v) : "未选择";
    });
    else if (id === "setLangPop") renderSetLangPop();
    else if (id === "setPagePop") renderSingleModelPop(el.setPagePop, state.draftPageModel, (v) => {
      state.draftPageModel = v;
      el.setPageLabel.textContent = v ? modelName(v) : "（不钉模型，用时再选）";
    }, true);
    else if (id === "setToolPop") renderSingleModelPop(el.setToolPop, state.draftToolModel, (v) => {
      state.draftToolModel = v;
      el.setToolLabel.textContent = v ? modelName(v) : "（不钉模型，用时再选）";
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
    // 「自动选择」排最前：服务端按需挑（带图挑视觉模型）
    box.appendChild(popItem({
      label: "（自动选择）",
      meta: "",
      sel: state.pageModel === "",
      onPick: () => {
        state.pageModel = "";
        el.modelLabel.textContent = "（自动选择）";
        el.modelLogo.hidden = true;
      },
    }));
    if (!state.models.length) {
      popEmpty(box, "网关没有返回模型");
      return;
    }
    state.models.forEach((m) => {
      box.appendChild(popItem({
        label: m.name && m.name !== m.id ? m.name : m.id,
        meta: modelMeta(m),
        title: m.id,
        logo: m.id,
        sel: state.pageModel === m.id,
        onPick: () => {
          state.pageModel = m.id;
          el.modelLabel.textContent = m.name && m.name !== m.id ? m.name : m.id;
          applyLogo(el.modelLogo, m.id);
        },
      }));
    });
  }

  // 通用单选模型 pop（设置面板用；withNone = 是否带"不钉"项）
  function renderSingleModelPop(box, current, onPick, withNone) {
    box.innerHTML = "";
    if (withNone) {
      box.appendChild(popItem({
        label: "（不钉模型，用时再选）",
        sel: current === "",
        onPick: () => onPick(""),
      }));
    }
    if (!state.models.length) {
      if (!withNone) popEmpty(box, "网关没有返回模型");
      return;
    }
    state.models.forEach((m) => {
      box.appendChild(popItem({
        label: m.name && m.name !== m.id ? m.name : m.id,
        meta: modelMeta(m),
        title: m.id,
        logo: m.id,
        sel: current === m.id,
        onPick: () => onPick(m.id),
      }));
    });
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

  // 设置面板"英译中模型"多选 pop：点一个勾上/取消，pop 不关，可连续挑
  function renderModelsPop() {
    const box = el.modelsPop;
    box.innerHTML = "";
    if (!state.models.length) {
      popEmpty(box, "网关没有返回模型");
      return;
    }
    state.models.forEach((m) => {
      const sel = state.draftModels.indexOf(m.id) >= 0;
      const item = popItem({
        label: m.name && m.name !== m.id ? m.name : m.id,
        meta: modelMeta(m),
        title: m.id,
        logo: m.id,
        sel,
        keepOpen: true, // 多选：点一项不关弹层，可连续挑
        onPick: () => {
          const i = state.draftModels.indexOf(m.id);
          if (i >= 0) state.draftModels.splice(i, 1);
          else state.draftModels.push(m.id);
          renderChips();
          renderModelsPop(); // 重渲染勾选态
          if (state.pop === "modelsPop") {
            el.modelsPop.hidden = false;
            positionBelow(el.modelsPop, el.pickModels);
          }
        },
      });
      box.appendChild(item);
    });
  }

  // ---------- 设置面板（草稿态） ----------

  function setSwitch(btn, on) {
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-checked", on ? "true" : "false");
  }

  function renderChips() {
    const box = el.modelChips;
    box.innerHTML = "";
    if (!state.draftModels.length) {
      const d = document.createElement("span");
      d.className = "none";
      d.textContent = "未启用（清空列表 = 关闭思维链翻译）";
      box.appendChild(d);
      return;
    }
    state.draftModels.forEach((id) => {
      const chip = document.createElement("span");
      chip.className = "chip";
      const t = document.createElement("span");
      t.className = "t";
      t.textContent = id;
      t.title = id;
      const x = document.createElement("button");
      x.type = "button";
      x.className = "x";
      x.textContent = "✕";
      x.title = "移除 " + id;
      x.addEventListener("click", () => {
        const i = state.draftModels.indexOf(id);
        if (i >= 0) state.draftModels.splice(i, 1);
        renderChips();
      });
      chip.appendChild(t);
      chip.appendChild(x);
      box.appendChild(chip);
    });
  }

  function fillSettingsPanel(cfg) {
    state.draftModels = Array.isArray(cfg.models) ? cfg.models.slice() : [];
    state.draftEngineOpenai = cfg.engine === "openai";
    state.draftOpenaiModel = cfg.openaiModel || "";
    state.draftLang = LANGS.some(([v]) => v === cfg.targetLang) ? cfg.targetLang : "zh-CN";
    state.draftPageModel = cfg.pageModel || "";
    state.draftToolModel = cfg.toolModel || "";
    state.draftDebug = cfg.debug === true;
    renderChips();
    setSwitch(el.engineSw, state.draftEngineOpenai);
    el.openaiRow.classList.toggle("hidden", !state.draftEngineOpenai);
    el.openaiLabel.textContent = state.draftOpenaiModel ? modelName(state.draftOpenaiModel) : "未选择";
    el.setLangLabel.textContent = langName(state.draftLang);
    el.setPageLabel.textContent = state.draftPageModel ? modelName(state.draftPageModel) : "（不钉模型，用时再选）";
    el.setToolLabel.textContent = state.draftToolModel ? modelName(state.draftToolModel) : "（不钉模型，用时再选）";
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

  el.engineSw.addEventListener("click", () => {
    state.draftEngineOpenai = !state.draftEngineOpenai;
    setSwitch(el.engineSw, state.draftEngineOpenai);
    el.openaiRow.classList.toggle("hidden", !state.draftEngineOpenai);
  });
  el.debugSw.addEventListener("click", () => {
    state.draftDebug = !state.draftDebug;
    setSwitch(el.debugSw, state.draftDebug);
  });
  el.clearModels.addEventListener("click", () => {
    state.draftModels = [];
    renderChips();
  });

  el.saveSettings.addEventListener("click", async () => {
    const patch = {
      models: state.draftModels.slice(),
      engine: state.draftEngineOpenai ? "openai" : "google",
      openaiModel: state.draftOpenaiModel,
      targetLang: state.draftLang,
      pageModel: state.draftPageModel,
      toolModel: state.draftToolModel,
      port: Number(el.setPort.value) || 3481,
      debug: state.draftDebug,
    };
    el.saveSettings.disabled = true;
    el.saveNote.textContent = "保存中…";
    el.saveNote.className = "save-note";
    try {
      const res = await fetch("/api/options", {
        method: "POST",
        headers: { "content-type": "application/json" },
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
  // 轮询目标地址直到新配置生效，然后刷新/跳转。
  function waitForReload(patch) {
    closeDrawer();
    const portChanged = String(patch.port) !== String((location.port || (location.protocol === "https:" ? "443" : "80")));
    const targetOrigin = portChanged ? location.protocol + "//" + location.hostname + ":" + patch.port : location.origin;
    const saved = JSON.stringify({ m: patch.models, e: patch.engine, o: patch.openaiModel, t: patch.targetLang, d: patch.debug });
    showReload("已保存，正在等待 magpie 重载插件…");
    let attempts = 0;
    const timer = setInterval(async () => {
      attempts++;
      try {
        const cfg = await fetch(targetOrigin + "/api/config", { signal: AbortSignal.timeout(1500) }).then((r) => r.json());
        const now = JSON.stringify({ m: cfg.models, e: cfg.engine, o: cfg.openaiModel, t: cfg.targetLang, d: cfg.debug });
        if (now === saved) {
          clearInterval(timer);
          hideReload();
          if (targetOrigin !== location.origin) location.replace(targetOrigin + "/");
          else location.reload();
          return;
        }
        showReload("已保存，服务已恢复，正在确认新配置…（" + attempts + "）");
      } catch {
        showReload("已保存，magpie 正在重载插件宿主…（" + attempts + "）");
      }
      if (attempts > 40) {
        clearInterval(timer);
        hideReload();
        showReload("重载时间较长。若页面未自动恢复，请稍后手动刷新" + (portChanged ? "，或打开 " + targetOrigin + "/" : "") + "。");
      }
    }, 1500);
  }

  // ---------- pop 触发与全局关闭 ----------

  [
    [el.langBtn, "langPop"],
    [el.modelBtn, "modelPop"],
    [el.historyBtn, "historyPop"],
    [el.pickModels, "modelsPop"],
    [el.openaiBtn, "openaiPop"],
    [el.setLangBtn, "setLangPop"],
    [el.setPageBtn, "setPagePop"],
    [el.setToolBtn, "setToolPop"],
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
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text,
          imageDataUrl,
          targetLang: state.lang || "zh-CN",
          model: state.pageModel || "",
        }),
        signal: state.controller.signal,
      });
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
      cfg = await fetch("/api/config").then((r) => r.json());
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
      const r = await fetch("/api/models").then((r) => r.json());
      state.models = Array.isArray(r.models) ? r.models : [];
      if (r.error) setStatus(false, "网关异常");
      if (state.pageModel) {
        el.modelLabel.textContent = modelName(state.pageModel);
        applyLogo(el.modelLogo, state.pageModel);
      } else {
        el.modelLabel.textContent = "（自动选择）";
        el.modelLogo.hidden = true;
      }
    } catch {
      el.modelLabel.textContent = "（自动选择）";
      el.modelLogo.hidden = true;
      setStatus(false, "网关异常");
    }
  }

  init();
})();
