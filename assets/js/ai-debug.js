/* ============================================================
   ai-debug.js — 本地 AI 网页调试面板（纯原生实现，无依赖）
   ------------------------------------------------------------
   能力：
     1. 一键截取当前网页画面（浏览器原生 Screen Capture API）
     2. 把截图 + 页面结构上下文发给本地 Ollama 多模态模型（llava 等）
     3. 让 AI 指出 CSS / 布局 / 动画问题，并给出可复制的修复代码
     4. 支持的 ```css 代码块可「注入试跑」，一键还原
     5. 实时对话调试，支持 Ctrl + ` 快捷开关

   安全说明：
     - 所有请求只发往你本机的 Ollama（默认 http://localhost:11434）
     - 不经过任何第三方服务器，不上传代码
   ============================================================ */
(function () {
  "use strict";

  // 已注入则跳过（避免重复渲染）
  if (document.getElementById("neoAiPanel")) return;

  /* ============================================================
     零、访客态开关：默认完全不渲染面板
     ------------------------------------------------------------
     开启：地址后加 ?debug=1（会记住，之后自动生效）
     关闭：地址后加 ?debug=0，或点面板右上角「退出」
     快捷键：Ctrl + ` 随时找回面板入口
     ============================================================ */
  const DEBUG_KEY = "neo.debug.enabled";

  function readDebugFlag() {
    try {
      const q = new URLSearchParams(location.search);
      const qd = q.get("debug");
      if (qd === "1") {
        localStorage.setItem(DEBUG_KEY, "1");
        return true;
      }
      if (qd === "0") {
        localStorage.setItem(DEBUG_KEY, "0");
        return false;
      }
      return localStorage.getItem(DEBUG_KEY) === "1";
    } catch (e) {
      return false;
    }
  }

  if (!readDebugFlag()) {
    // 访客态：不建 DOM、不挂样式、不发任何请求
    window.addEventListener("keydown", (e) => {
      if (e.ctrlKey && (e.key === "`" || e.key === "~")) {
        try {
          localStorage.setItem(DEBUG_KEY, "1");
        } catch (err) {}
        location.reload();
      }
    });
    return;
  }

  /* ============================================================
     一、配置与状态
     ============================================================ */
  const LS_KEY = "neo.ai.settings.v1";
  const DEFAULTS = {
    baseUrl: "http://localhost:11434",
    model: "llava",
    temperature: 0.35,
    withContext: true
  };

  /* ---------- 可选后端配置 ----------
     优先级：window.__API_BASE__ > assets/js/config.js > 同源（空字符串）
     访客态下不读取、不请求；只有打开调试面板后才发起网络调用。 */
  function resolveApiBase() {
    const cfg = window.__PORTFOLIO_CONFIG__ || {};
    if (cfg.backend === false) return null;
    let raw = "";
    if (typeof window.__API_BASE__ === "string") raw = window.__API_BASE__;
    else if (typeof cfg.apiBase === "string") raw = cfg.apiBase;
    return String(raw || "").replace(/\/+$/, "");
  }

  function backendAllowed() {
    const base = resolveApiBase();
    if (base === null) return false;
    if (base !== "") return true;
    return location.protocol === "http:" || location.protocol === "https:";
  }

  function backendDebugUrl() {
    return (resolveApiBase() || "") + "/api/ai/debug";
  }

  function makeLocalRequestId() {
    return "local_" + Math.random().toString(16).slice(2, 10);
  }

  function makeError(name, message, extra) {
    const err = new Error(message);
    err.name = name;
    if (extra) Object.assign(err, extra);
    return err;
  }

  const SYSTEM_PROMPT = [
    "你是资深前端调试工程师，正在帮一名软件工程学生调试他的个人作品集网站。",
    "页面技术栈：原生 HTML + CSS + 原生 JavaScript，暖调胶片风（米白纸底 #FAF6ED、浅暖黄 #E3B27A、淡青 #9DBDB5、低饱和天空蓝 #A7BFD2），标题用手写感衬线字体。",
    "",
    "工作方式：",
    "1. 如果收到截图，先客观描述你实际看到的问题（对齐、间距、溢出、对比度、层级错乱等），不要编造截图里没有的东西。",
    "2. 用「问题 → 原因 → 修复」的结构回答，每条问题控制在 3 行内。",
    "3. 修复方案必须给出最小改动代码，放在 ```css 或 ```html 代码块里，并注明改哪个选择器。",
    "4. 优先解决影响可读性和布局的问题，再谈视觉优化。",
    "5. 如果页面看起来没问题，直接说「暂未发现明显问题」，并给出 1-2 条可选优化建议。",
    "6. 用中文回答，语气直接，不要客套话。"
  ].join("\n");

  let settings = loadSettings();
  let history = [];        // [{role, content, images?}]
  let busy = false;
  let models = [];
  let runnerEl = null;     // 注入试跑用的 <style>

  function loadSettings() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      return raw ? Object.assign({}, DEFAULTS, JSON.parse(raw)) : Object.assign({}, DEFAULTS);
    } catch (e) {
      return Object.assign({}, DEFAULTS);
    }
  }
  function saveSettings() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(settings));
    } catch (e) {
      /* 隐私模式下忽略 */
    }
  }

  /* ============================================================
     二、构建面板 DOM
     ============================================================ */
  const ICON_CAM = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M3 8.5A2.5 2.5 0 0 1 5.5 6h1.7l1.1-1.7h7.4L16.8 6h1.7A2.5 2.5 0 0 1 21 8.5v9A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5v-9Z"/><circle cx="12" cy="13" r="3.2"/></svg>';
  const ICON_SEND = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 12h14M13 6l6 6-6 6"/></svg>';

  const html = `
    <button class="ai-fab" id="neoAiFab" type="button" title="打开 AI 调试面板 (Ctrl + \`)">
      <i class="pulse"></i><span class="ai-fab-label">AI 调试</span>
    </button>

    <section class="ai-panel" id="neoAiPanel" aria-label="AI 网页调试面板">
      <header class="ai-head">
        <div class="ttl"><i id="aiDot"></i> 本地 AI 调试 <span id="aiMode" style="margin-left:5px; font-family:var(--sans); font-size:9.5px; letter-spacing:0.12em; color:var(--muted-2);">检测中</span></div>
        <div class="sp"></div>
        <button class="icon-btn" id="aiExit" type="button" title="退出调试（访客将看不到面板）">×</button>
        <button class="icon-btn" id="aiMin" type="button" title="收起">—</button>
      </header>

      <div class="ai-tabs">
        <button type="button" class="is-on" data-tab="debug">DEBUG / 调试</button>
        <button type="button" data-tab="set">SETTINGS / 设置</button>
      </div>

      <div class="ai-body">
        <!-- 调试 -->
        <div class="ai-pane is-on" data-pane="debug">
          <div class="ai-log" id="aiLog"></div>
        </div>

        <!-- 设置 -->
        <div class="ai-pane" data-pane="set">
          <div class="set-row">
            <label for="aiBase">Ollama 地址</label>
            <input id="aiBase" type="text" spellcheck="false" placeholder="http://localhost:11434" />
            <div class="set-help">
              启动后端（<code>npm start</code>）时，面板优先调用同源 <code>/api/ai/debug</code>，由后端在 5 秒内超时降级并返回请求 ID。<br />
              纯静态或后端不可用时，自动回退到下方 Ollama 地址直连；直连需允许跨域：<br />
              <code>OLLAMA_ORIGINS=* ollama serve</code>
            </div>
          </div>

          <div class="set-row">
            <label for="aiModel">视觉模型</label>
            <select id="aiModel"></select>
            <div class="set-help">
              需要多模态模型，如 <code>llava</code>、<code>qwen2.5vl</code>、<code>moondream</code>。
              先用 <code>ollama pull llava</code> 拉取。
            </div>
          </div>

          <div class="set-row">
            <label for="aiTemp">温度 <span id="aiTempVal" style="color:var(--green)">0.35</span></label>
            <input id="aiTemp" type="range" min="0" max="1" step="0.05" />
            <div class="set-help">越低越稳定，调 bug 建议 0.2 – 0.5。</div>
          </div>

          <div class="set-row" style="display:flex; align-items:center; gap:9px;">
            <input id="aiCtx" type="checkbox" style="width:auto;" />
            <label for="aiCtx" style="margin:0; letter-spacing:0.04em;">提问时附带页面结构（推荐）</label>
          </div>

          <div class="shot-actions" style="margin-top:16px;">
            <button class="btn" id="aiCheck" type="button">检测连接</button>
            <button class="btn is-quiet" id="aiClear" type="button">清空会话</button>
          </div>
          <div class="set-help" id="aiDiag" style="margin-top:12px;"></div>
        </div>
      </div>

      <div class="ai-input-wrap">
        <div class="ai-input-row">
          <button class="icon-btn" id="aiShot" type="button" title="截取当前页面" style="width:40px;height:40px;border:1px solid rgba(255,255,255,.09);border-radius:9px;">
            ${ICON_CAM}
          </button>
          <textarea class="ai-input" id="aiText" rows="1" placeholder="描述问题，或先点左侧截图让 AI 看图…"></textarea>
          <button class="ai-send" id="aiSend" type="button" title="发送">${ICON_SEND}</button>
        </div>
        <div class="ai-hint">
          <span id="aiState">Enter 发送 · Shift+Enter 换行</span>
          <span id="aiReset" style="cursor:pointer; color:var(--green-dim); display:none;">还原试跑样式</span>
        </div>
      </div>
    </section>
  `;

  const box = document.createElement("div");
  box.innerHTML = html;
  while (box.firstElementChild) document.body.appendChild(box.firstElementChild);

  /* ---------- DOM 引用 ---------- */
  const el = {
    fab: document.getElementById("neoAiFab"),
    panel: document.getElementById("neoAiPanel"),
    dot: document.getElementById("aiDot"),
    mode: document.getElementById("aiMode"),
    min: document.getElementById("aiMin"),
    log: document.getElementById("aiLog"),
    text: document.getElementById("aiText"),
    send: document.getElementById("aiSend"),
    shot: document.getElementById("aiShot"),
    state: document.getElementById("aiState"),
    reset: document.getElementById("aiReset"),
    base: document.getElementById("aiBase"),
    model: document.getElementById("aiModel"),
    temp: document.getElementById("aiTemp"),
    tempVal: document.getElementById("aiTempVal"),
    ctx: document.getElementById("aiCtx"),
    check: document.getElementById("aiCheck"),
    clear: document.getElementById("aiClear"),
    diag: document.getElementById("aiDiag")
  };

  /* ============================================================
     三、工具函数
     ============================================================ */
  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  /** 轻量 Markdown → HTML（只处理代码块、行内代码、加粗、标题、列表） */
  function splitMarkdown(raw) {
    const chunks = [];
    const fence = /```([\w+-]*)\n?([\s\S]*?)```/g;
    let last = 0;
    let m;
    while ((m = fence.exec(raw))) {
      if (m.index > last) chunks.push({ type: "text", v: raw.slice(last, m.index) });
      chunks.push({ type: "code", lang: (m[1] || "").toLowerCase(), v: m[2].replace(/\n$/, "") });
      last = fence.lastIndex;
    }
    if (last < raw.length) chunks.push({ type: "text", v: raw.slice(last) });
    return chunks;
  }

  function textToHtml(t) {
    let s = esc(t);
    s = s.replace(/`([^`\n]+)`/g, "<code>$1</code>");
    s = s.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
    s = s.replace(/^#{1,6}\s*(.+)$/gm, "<b>$1</b>");
    s = s.replace(/^\s*[-*]\s+(.+)$/gm, "· $1");
    s = s.replace(/^\s*(\d+)\.\s+(.+)$/gm, "$1. $2");
    return s;
  }

  function scrollLog() {
    el.log.parentElement.scrollTop = el.log.parentElement.scrollHeight;
  }

  /** 左下角轻提示 */
  function toast(msg) {
    let t = document.getElementById("neoAiToast");
    if (!t) {
      t = document.createElement("div");
      t.id = "neoAiToast";
      t.style.cssText =
        "position:fixed;left:50%;bottom:96px;transform:translateX(-50%);z-index:200;" +
        "padding:10px 16px;border-radius:8px;background:rgba(6,14,11,.95);color:#00ff9d;" +
        "border:1px solid rgba(0,255,157,.3);font:11.5px/1.5 var(--mono);letter-spacing:.06em;" +
        "box-shadow:0 12px 30px -12px rgba(0,255,157,.6);transition:opacity .3s, transform .3s;" +
        "font-family:'JetBrains Mono',Consolas,monospace;";
      document.body.appendChild(t);
    }
    t.textContent = msg;
    t.style.opacity = "1";
    clearTimeout(t._timer);
    t._timer = setTimeout(() => {
      t.style.opacity = "0";
    }, 2200);
  }

  /* ============================================================
     四、面板开关与 Tab
     ============================================================ */
  function openPanel() {
    document.body.classList.add("ai-open");
    document.body.classList.remove("nav-open");
    setTimeout(() => el.text.focus(), 260);
    checkConnection(true);
  }
  function closePanel() {
    document.body.classList.remove("ai-open");
  }
  function togglePanel() {
    document.body.classList.contains("ai-open") ? closePanel() : openPanel();
  }

  el.fab.addEventListener("click", openPanel);
  el.min.addEventListener("click", closePanel);

  document.querySelectorAll(".ai-tabs button").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".ai-tabs button").forEach((b) => b.classList.toggle("is-on", b === btn));
      document.querySelectorAll(".ai-pane").forEach((p) => {
        p.classList.toggle("is-on", p.dataset.pane === btn.dataset.tab);
      });
    });
  });

  // 快捷键：Ctrl + ` 开关，Esc 关闭
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey && (e.key === "`" || e.key === "~")) {
      e.preventDefault();
      togglePanel();
    } else if (e.key === "Escape" && document.body.classList.contains("ai-open")) {
      closePanel();
    }
  });

  // 作品页上的「试试 AI 面板」入口
  const entry = document.getElementById("openAiFromWorks");
  if (entry) {
    entry.addEventListener("click", (e) => {
      e.preventDefault();
      openPanel();
    });
  }

  /* ============================================================
     五、消息渲染
     ============================================================ */
  function addBubble(role, content, imageData, meta) {
    const div = document.createElement("div");
    div.className = "bubble " + (role === "user" ? "is-user" : role === "sys" ? "is-sys" : "is-ai");

    // 抬头标签
    if (role === "user" || role === "ai") {
      const who = document.createElement("span");
      who.className = "who";
      if (role === "user") {
        who.textContent = "YOU";
      } else if (meta && meta.via === "backend") {
        who.textContent =
          "API PROXY / " + ((meta && meta.model) || settings.model || "llava") +
          (meta && meta.requestId ? " · REQ " + meta.requestId : "");
      } else if (meta && meta.via === "direct") {
        who.textContent = "LOCAL DIRECT / " + ((meta && meta.model) || settings.model || "llava");
      } else {
        who.textContent = "LOCAL MODEL / " + (settings.model || "llava");
      }
      if (meta && meta.requestId) div.dataset.requestId = meta.requestId;
      div.appendChild(who);
    }

    // 截图（放在文字之前）
    if (imageData) {
      const img = document.createElement("img");
      img.src = imageData;
      img.alt = "页面截图";
      img.style.cssText = "border-radius:8px; margin-bottom:8px; border:1px solid rgba(0,255,157,.2);";
      div.appendChild(img);
    }

    if (role === "ai") {
      splitMarkdown(content || "").forEach((c) => {
        if (c.type === "text") {
          const span = document.createElement("span");
          span.innerHTML = textToHtml(c.v);
          div.appendChild(span);
          return;
        }
        const pre = document.createElement("pre");
        const code = document.createElement("code");
        code.textContent = c.v;
        pre.appendChild(code);
        div.appendChild(pre);

        const bar = document.createElement("div");
        bar.className = "bubble-actions";

        const copy = document.createElement("button");
        copy.className = "mini-btn";
        copy.type = "button";
        copy.textContent = "复制代码";
        copy.addEventListener("click", () => copyText(c.v));
        bar.appendChild(copy);

        if (c.lang === "css") {
          const run = document.createElement("button");
          run.className = "mini-btn";
          run.type = "button";
          run.textContent = "注入试跑";
          run.addEventListener("click", () => applyCss(c.v));
          bar.appendChild(run);
        }
        div.appendChild(bar);
      });
    } else {
      const span = document.createElement("span");
      span.textContent = content || "";
      div.appendChild(span);
    }

    el.log.appendChild(div);
    scrollLog();
    return div;
  }

  function addTyping(label) {
    const div = document.createElement("div");
    div.className = "bubble is-ai";
    div.innerHTML = '<span class="who">' + esc(label || "LOCAL MODEL / " + (settings.model || "llava") + " · 请求中…") + '</span><span class="typing"><i></i><i></i><i></i></span>';
    el.log.appendChild(div);
    scrollLog();
    return div;
  }

  function copyText(t) {
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(t).then(
        () => toast("代码已复制"),
        () => fallbackCopy(t)
      );
    } else {
      fallbackCopy(t);
    }
  }
  function fallbackCopy(t) {
    const ta = document.createElement("textarea");
    ta.value = t;
    ta.style.cssText = "position:fixed;opacity:0;";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      toast("代码已复制");
    } catch (e) {
      toast("复制失败，请手动选择");
    }
    ta.remove();
  }

  /* ============================================================
     六、CSS 注入试跑
     ============================================================ */
  function applyCss(css) {
    if (!runnerEl) {
      runnerEl = document.createElement("style");
      runnerEl.id = "neo-ai-runner";
      document.head.appendChild(runnerEl);
    }
    runnerEl.textContent = css;
    el.reset.style.display = "inline";
    toast("样式已注入，可点右下角「还原」");
  }

  function resetCss() {
    if (runnerEl) runnerEl.textContent = "";
    el.reset.style.display = "none";
    toast("已还原到原始样式");
  }
  el.reset.addEventListener("click", resetCss);

  /* ============================================================
     七、截图（浏览器原生 Screen Capture）
     ============================================================ */
  let lastShot = null; // 最近一次截图（base64 dataURL），发送后清空

  async function captureScreen() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      throw new Error(
        "当前浏览器不支持屏幕捕获。请用 Chrome / Edge 打开，并通过 http:// 或 https:// 访问本页（本地可运行 python -m http.server）。"
      );
    }

    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false
    });

    try {
      // 等选择器弹窗消失，避免截到系统 UI
      await new Promise((r) => setTimeout(r, 350));

      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      await video.play();

      // 等首帧就绪（最多等 1.2s，避免个别浏览器不触发事件时卡死）
      if (!video.videoWidth) {
        await Promise.race([
          new Promise((r) => (video.onloadedmetadata = r)),
          new Promise((r) => setTimeout(r, 1200))
        ]);
      }
      await new Promise((r) => requestAnimationFrame(r));

      const vw = video.videoWidth || 1280;
      const vh = video.videoHeight || 800;

      // 限宽 1280，控制发送体积
      const scale = Math.min(1, 1280 / vw);
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(vw * scale);
      canvas.height = Math.round(vh * scale);

      const ctx = canvas.getContext("2d");
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      return canvas.toDataURL("image/jpeg", 0.82);
    } finally {
      stream.getTracks().forEach((t) => t.stop());
    }
  }

  el.shot.addEventListener("click", async () => {
    if (busy) return;
    el.shot.disabled = true;
    el.state.textContent = "等待选择共享窗口…";
    try {
      const dataUrl = await captureScreen();
      lastShot = dataUrl;
      el.state.textContent = "已截图 · 输入问题或直接发送分析";
      addBubble("sys", "已截取当前画面。直接发送，AI 会看图诊断布局与样式问题。", dataUrl);
      // 截图后自动切到调试页并聚焦输入框
      document.querySelector('.ai-tabs button[data-tab="debug"]').click();
      el.text.focus();
    } catch (err) {
      const msg = err && err.name === "NotAllowedError" ? "已取消截图。" : (err.message || String(err));
      addBubble("sys", "截图失败：" + msg);
    } finally {
      el.shot.disabled = false;
      el.state.textContent = "Enter 发送 · Shift+Enter 换行";
    }
  });

  /* ============================================================
     八、页面上下文（让 AI 知道页面结构）
     ============================================================ */
  function buildContext() {
    if (!settings.withContext) return "";

    const headings = Array.from(document.querySelectorAll("h1,h2,h3"))
      .slice(0, 12)
      .map((h) => h.tagName.toLowerCase() + " · " + h.textContent.trim().slice(0, 40))
      .join("\n");

    const sections = Array.from(document.querySelectorAll("main > section, section"))
      .slice(0, 10)
      .map((s) => (s.className || "(no-class)").split(" ").filter(Boolean).join("."))
      .join(" | ");

    return [
      "",
      "--- 页面上下文 ---",
      "页面: " + document.title,
      "路径: " + location.pathname,
      "视口: " + window.innerWidth + " x " + window.innerHeight + " (dpr " + (window.devicePixelRatio || 1) + ")",
      "样式表: assets/css/style.css（暖调胶片风，米白纸底 #FAF6ED / 浅暖黄 #E3B27A / 淡青 #9DBDB5）",
      "标题结构:\n" + headings,
      "区块类名: " + sections,
      "--- 上下文结束 ---"
    ].join("\n");
  }

  /* ============================================================
     九、与 Ollama 通信
     ============================================================ */
  function baseUrl() {
    return (settings.baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, "");
  }

  function setMode(text) {
    if (el.mode) el.mode.textContent = text;
  }

  async function checkBackendHealth() {
    const base = resolveApiBase() || "";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    try {
      const res = await fetch(base + "/api/health", {
        headers: { Accept: "application/json" },
        signal: ctrl.signal
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (!data || data.service !== "zhiyuan-portfolio-api" || !data.db) return null;
      return data;
    } catch (err) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function checkConnection(silent) {
    el.dot.className = "";

    // 1) 优先探测可选后端：后端可用时，Ollama 状态由 /api/health 统一给出
    if (backendAllowed()) {
      const health = await checkBackendHealth();
      if (health) {
        setMode("API 代理");
        const ollama = health.ollama || {};
        const reachable = !!ollama.reachable;
        if (reachable && Array.isArray(ollama.models) && ollama.models.length) {
          models = ollama.models.slice();
          renderModels();
        }
        el.dot.className = reachable ? "is-on" : "is-off";
        const healthColor = reachable ? "var(--green)" : "var(--sun-deep)";
        el.diag.innerHTML =
          "后端代理已连接 <b style='color:var(--green)'>" + esc(resolveApiBase() || location.origin) + "</b>" +
          " · 数据库 <b>" + esc(health.db.status || "unknown") + "</b>" +
          " · Ollama <b style='color:" + healthColor + "'>" + esc(ollama.status || "unknown") + "</b>" +
          (reachable
            ? "（" + (ollama.models_count || models.length || 0) + " 个模型）"
            : "（" + esc(ollama.error_code || "不可达") + "）") +
          (reachable
            ? ""
            : "<br />后端会在 <b>5 秒</b>内超时降级并返回请求 ID；启动 <code>ollama serve</code> 后可恢复真实模型调用。");
        if (!silent) toast(reachable ? "后端与 Ollama 连接正常" : "后端可用，Ollama 未连接");
        return reachable;
      }
    }

    // 2) 后端不可用：回退到原本的本地 Ollama 直连检测
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      const res = await fetch(baseUrl() + "/api/tags", { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error("HTTP " + res.status);

      const data = await res.json();
      models = (data.models || []).map((m) => m.name);
      renderModels();

      setMode(resolveApiBase() === null ? "静态直连" : "本地直连");
      el.dot.className = "is-on";
      const backendHint = backendAllowed()
        ? "后端代理未启动（本地运行 <code>npm start</code> 可启用 /api/ai/debug）；当前直连 "
        : "已直连 ";
      el.diag.innerHTML = backendHint + "<b style='color:var(--green)'>" + esc(baseUrl()) + "</b> · 发现 " + models.length + " 个模型";
      if (!silent) toast("Ollama 直连正常");
      return true;
    } catch (err) {
      el.dot.className = "is-off";
      setMode(resolveApiBase() === null ? "静态直连" : "本地直连");
      const backendHint = backendAllowed()
        ? "后端代理不可用（本地运行时在项目目录执行 <code>npm start</code> 可启用 /api/ai/debug）；<br />"
        : "";
      el.diag.innerHTML =
        backendHint +
        "本地 Ollama 直连失败：<b style='color:var(--sun-deep)'>" + esc(err.message) + "</b><br />" +
        "请确认：① <code>ollama serve</code> 已启动；② 已设置 <code>OLLAMA_ORIGINS=*</code>；③ 地址与端口正确（默认 11434）。<br />" +
        "这只是 AI 调试不可用，静态页面仍可正常浏览。";
      if (!silent) toast("Ollama 未连接，静态页面不受影响");
      return false;
    }
  }

  function renderModels() {
    const list = models.length ? models : [settings.model];
    el.model.innerHTML = list
      .map((m) => `<option value="${esc(m)}"${m === settings.model ? " selected" : ""}>${esc(m)}</option>`)
      .join("");
    if (!list.includes(settings.model)) {
      settings.model = list[0];
      saveSettings();
    }
  }

  async function askDirect(text, imageData) {
    const userMsg = { role: "user", content: text + buildContext() };
    if (imageData) userMsg.images = [imageData.split(",")[1]]; // Ollama 只接受纯 base64，不带 dataURL 前缀

    // 裁掉最早的消息，且保证第一条是 user（部分模型对首条角色敏感）
    let recent = history.slice(-8);
    while (recent.length && recent[0].role !== "user") recent = recent.slice(1);

    const messages = [{ role: "system", content: SYSTEM_PROMPT }, ...recent, userMsg];
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 90000);

    try {
      const res = await fetch(baseUrl() + "/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: settings.model,
          stream: false,
          messages,
          options: { temperature: Number(settings.temperature) }
        }),
        signal: ctrl.signal
      });

      if (!res.ok) {
        const t = await res.text().catch(() => "");
        throw new Error("HTTP " + res.status + " " + t.slice(0, 160));
      }

      const data = await res.json();
      const reply = (data.message && data.message.content) || "";

      // 只保留文本进历史，避免历史里堆积 base64 图片
      history.push({ role: "user", content: text });
      history.push({ role: "assistant", content: reply });

      return reply || "（模型没有返回内容）";
    } catch (err) {
      if (ctrl.signal.aborted || (err && err.name === "AbortError")) {
        throw new Error("直连 Ollama 超过 90 秒未响应");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 后端代理调用：POST {apiBase}/api/ai/debug
   *  区分两类失败：
   *  - BackendStructuredError：后端返回了 JSON error（如 OLLAMA_TIMEOUT / OLLAMA_UNAVAILABLE），展示后不重试
   *  - BackendUnavailableError：后端本身不可达/不是本项目 API（例如纯静态托管），回退本地 Ollama 直连
   */
  async function askViaBackend(text, imageData) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8500);
    let res = null;
    let raw = "";

    try {
      res = await fetch(backendDebugUrl(), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          prompt: text + buildContext(),
          model: settings.model,
          temperature: Number(settings.temperature),
          images: imageData ? [imageData] : []
        }),
        signal: ctrl.signal
      });
      raw = await res.text();
    } catch (err) {
      const isAbort = ctrl.signal.aborted || (err && err.name === "AbortError");
      throw makeError(
        "BackendUnavailableError",
        isAbort ? "后端代理请求超过 8.5 秒未返回" : "无法连接后端代理（" + ((err && err.message) || "网络错误") + "）",
        { requestId: null }
      );
    } finally {
      clearTimeout(timer);
    }

    const headerRequestId = res.headers.get("X-Request-Id");
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      data = null;
    }

    if (!data || typeof data !== "object" || (data.ok !== true && !data.error)) {
      throw makeError("BackendUnavailableError", "后端代理未返回可识别的 JSON（HTTP " + res.status + "）", {
        requestId: headerRequestId
      });
    }

    const requestId = data.request_id || headerRequestId || null;

    if (!res.ok || data.ok !== true) {
      if (data.error && data.error.code) {
        throw makeError("BackendStructuredError", data.error.message || "后端返回了结构化错误", {
          requestId,
          code: data.error.code,
          status: res.status,
          retryable: !!data.error.retryable
        });
      }
      throw makeError("BackendUnavailableError", "后端代理返回 HTTP " + res.status, { requestId });
    }

    const reply = data.data && typeof data.data.reply === "string" ? data.data.reply : "";
    if (!reply) {
      throw makeError("BackendUnavailableError", "后端返回成功但 reply 为空", { requestId });
    }

    history.push({ role: "user", content: text });
    history.push({ role: "assistant", content: reply });
    return { reply, requestId, model: (data.data && data.data.model) || settings.model };
  }

  /* ============================================================
     十、发送流程
     ============================================================ */
  async function send() {
    if (busy) return;

    const text = el.text.value.trim();
    if (!text && !lastShot) {
      toast("先说点什么，或者点左侧截图");
      return;
    }
    if (!text && lastShot) {
      el.text.value = "请检查这个页面的布局、间距与对比度问题，给出具体修复代码。";
    }

    const content = el.text.value.trim();
    const shot = lastShot;

    el.text.value = "";
    autoGrow();
    busy = true;
    el.send.disabled = true;

    addBubble("user", content, shot || null);
    const canBackend = backendAllowed();
    const typing = addTyping(
      (canBackend ? "API PROXY / " : "LOCAL DIRECT / ") + (settings.model || "llava") + " · 请求中…"
    );

    try {
      if (canBackend) {
        el.state.textContent = "请求中：POST " + backendDebugUrl() + " …";
        setMode("API 代理");

        try {
          const result = await askViaBackend(content, shot);
          typing.remove();
          addBubble("ai", result.reply, null, {
            via: "backend",
            requestId: result.requestId,
            model: result.model
          });
          el.dot.className = "is-on";
          setMode("API 代理");
          el.state.textContent = "已完成" + (result.requestId ? " · 请求 ID " + result.requestId : "");
          return;
        } catch (err) {
          if (err && err.name === "BackendStructuredError") {
            typing.remove();
            const reqLine = err.requestId ? "\n请求 ID：" + err.requestId : "";
            addBubble(
              "sys",
              "AI 后端已降级（" + (err.code || "ERROR") + "）：" + err.message + reqLine +
                "\n静态页面与作品/文章接口不受影响；启动本机 Ollama 后可重试。"
            );
            el.dot.className = "is-off";
            setMode("API 代理");
            el.state.textContent = "已降级" + (err.requestId ? " · 请求 ID " + err.requestId : "");
            return;
          }
          if (!err || err.name !== "BackendUnavailableError") throw err;

          // 后端整体不可达（例如纯静态托管、npm start 未运行）：回退到原本的本地 Ollama 直连
          addBubble(
            "sys",
            "后端代理不可用" + (err.requestId ? "（请求 ID：" + err.requestId + "）" : "") + "：" + err.message +
              "。\n已回退到本地 Ollama 直连；纯静态页面仍可正常浏览。"
          );
          const who = typing.querySelector(".who");
          if (who) who.textContent = "LOCAL DIRECT / " + (settings.model || "llava") + " · 回退请求中…";
          el.state.textContent = "后端不可用，正在尝试本地 Ollama 直连…";
          setMode("本地直连");

          try {
            const directReply = await askDirect(content, shot);
            typing.remove();
            addBubble("ai", directReply, null, { via: "direct", model: settings.model });
            el.dot.className = "is-on";
            return;
          } catch (directErr) {
            typing.remove();
            const hint =
              directErr && directErr.message && directErr.message.indexOf("404") === 0
                ? "模型 " + settings.model + " 可能未下载，执行 ollama pull " + settings.model + "。"
                : (directErr && directErr.message) || String(directErr);
            addBubble(
              "sys",
              "本地 Ollama 直连也失败：" + hint +
                "\n如果只是静态部署，可忽略此提示；本地要启用 AI 调试后端，请在项目目录执行 npm start；" +
                "直连需 OLLAMA_ORIGINS=* ollama serve。"
            );
            el.dot.className = "is-off";
            return;
          }
        }
      }

      // 纯静态 / 显式关闭后端：沿用原本地 Ollama 直连
      el.state.textContent = "纯静态模式：直连本地 Ollama…";
      setMode("静态直连");
      try {
        const directReply = await askDirect(content, shot);
        typing.remove();
        addBubble("ai", directReply, null, { via: "direct", model: settings.model });
        el.dot.className = "is-on";
      } catch (err) {
        typing.remove();
        const hint =
          err && err.message && err.message.indexOf("404") === 0
            ? "模型 " + settings.model + " 可能未下载，执行 ollama pull " + settings.model + "。"
            : (err && err.message) || String(err);
        addBubble(
          "sys",
          "本地 Ollama 直连失败：" + hint +
            "\n如果是跨域问题，请用 OLLAMA_ORIGINS=* ollama serve 重启；后端增强需通过 npm start 启动。"
        );
        el.dot.className = "is-off";
      }
    } catch (err) {
      typing.remove();
      addBubble("sys", "请求失败：" + ((err && err.message) || String(err)));
      el.dot.className = "is-off";
    } finally {
      busy = false;
      el.send.disabled = false;
      lastShot = null;
      scrollLog();
      setTimeout(() => {
        if (!busy) el.state.textContent = "Enter 发送 · Shift+Enter 换行";
      }, 3500);
    }
  }

  el.send.addEventListener("click", send);

  el.text.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });

  function autoGrow() {
    el.text.style.height = "auto";
    el.text.style.height = Math.min(el.text.scrollHeight, 120) + "px";
  }
  el.text.addEventListener("input", autoGrow);

  /* ============================================================
     十一、设置面板绑定
     ============================================================ */
  el.base.value = settings.baseUrl;
  el.model.innerHTML = `<option value="${esc(settings.model)}">${esc(settings.model)}</option>`;
  el.temp.value = settings.temperature;
  el.tempVal.textContent = Number(settings.temperature).toFixed(2);
  el.ctx.checked = !!settings.withContext;

  el.base.addEventListener("change", () => {
    settings.baseUrl = el.base.value.trim() || DEFAULTS.baseUrl;
    saveSettings();
    checkConnection(false);
  });

  el.model.addEventListener("change", () => {
    settings.model = el.model.value;
    saveSettings();
  });

  el.temp.addEventListener("input", () => {
    settings.temperature = Number(el.temp.value);
    el.tempVal.textContent = settings.temperature.toFixed(2);
    saveSettings();
  });

  el.ctx.addEventListener("change", () => {
    settings.withContext = el.ctx.checked;
    saveSettings();
  });

  el.check.addEventListener("click", () => checkConnection(false));

  el.clear.addEventListener("click", () => {
    history = [];
    el.log.innerHTML = "";
    lastShot = null;
    greet();
    toast("会话已清空");
  });

  /* ============================================================
     十二、初始欢迎语
     ============================================================ */
  function greet() {
    addBubble(
      "sys",
      "AI 调试已就绪。\n" +
        "1) 点左下相机 → 截取当前网页\n" +
        "2) 直接发送 → 后端在线时走 /api/ai/debug（5 秒超时自动降级）；纯静态时直连本机 Ollama\n" +
        "3) 回复里的 ```css 代码可「注入试跑」，一键还原\n" +
        "请求只发往本机 Ollama 或 assets/js/config.js 中配置的后端，不经过第三方服务器。"
    );
  }
  greet();

  /* 首屏不做主动连接检测（避免控制台噪音），打开面板时再检测 */
  el.dot.className = "";
  setMode(backendAllowed() ? "API 优先" : "静态直连");

  /* 退出调试：记住开关为关闭，刷新后回到访客态 */
  const exitBtn = document.getElementById("aiExit");
  if (exitBtn) {
    exitBtn.addEventListener("click", () => {
      try {
        localStorage.setItem(DEBUG_KEY, "0");
      } catch (e) {}
      location.reload();
    });
  }
})();
