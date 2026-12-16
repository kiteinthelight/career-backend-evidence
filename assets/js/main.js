/* ============================================================
   main.js — 站点通用交互（原生 JS，无依赖）
   1. 导航吸顶 / 移动端菜单
   2. 滚动进场动画
   3. 首屏打字机
   4. 数字滚动
   5. 卡片鼠标光斑
   6. 技能条动画
   7. 作品分类筛选
   8. 年份自动更新
   ============================================================ */
(function () {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ---------- 1. 导航 ---------- */
  function initNav() {
    const head = $(".site-head");
    const toggle = $(".nav-toggle");

    if (head) {
      const onScroll = () => head.classList.toggle("is-stuck", window.scrollY > 12);
      onScroll();
      window.addEventListener("scroll", onScroll, { passive: true });
    }

    if (toggle) {
      toggle.addEventListener("click", () => {
        document.body.classList.toggle("nav-open");
        toggle.setAttribute(
          "aria-expanded",
          document.body.classList.contains("nav-open") ? "true" : "false"
        );
      });
    }

    // 移动端点击链接后自动收起菜单
    $$(".nav-links a").forEach((a) =>
      a.addEventListener("click", () => document.body.classList.remove("nav-open"))
    );

    // 高亮当前页（依据 body[data-page]）
    const page = document.body.dataset.page;
    if (page) {
      const cur = $(`.nav-links a[data-nav="${page}"]`);
      if (cur) cur.classList.add("is-active");
    }
  }

  /* ---------- 2. 滚动进场 ---------- */
  function initReveal() {
    const items = $$(".reveal");
    if (!items.length) return;

    if (reduceMotion || !("IntersectionObserver" in window)) {
      items.forEach((el) => el.classList.add("is-in"));
      return;
    }

    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const delay = Number(entry.target.dataset.delay || 0);
          setTimeout(() => entry.target.classList.add("is-in"), delay);
          io.unobserve(entry.target);
        });
      },
      { threshold: 0.12, rootMargin: "0px 0px -40px 0px" }
    );

    items.forEach((el) => io.observe(el));

    // 兜底：若观察器没有回调（后台标签页等），2 秒后把已在视口内的直接显示
    setTimeout(() => {
      items.forEach((el) => {
        if (el.classList.contains("is-in")) return;
        const r = el.getBoundingClientRect();
        if (r.top < window.innerHeight && r.bottom > 0) el.classList.add("is-in");
      });
    }, 2000);
  }

  /* ---------- 3. 首屏一句介绍的柔和轮换 ----------
     不用打字机：打字机的光标跳变在暖调里太"数码"，
     这里改成每 4.2 秒淡出 → 换句 → 淡入，像呼吸一样慢。 */
  function initRotator() {
    const el = $("[data-lines]");
    if (!el) return;

    let lines = [];
    try {
      lines = JSON.parse(el.dataset.lines);
    } catch (e) {
      lines = [el.dataset.lines];
    }
    if (!lines.length) return;

    const span = document.createElement("span");
    span.className = "rot";
    span.textContent = lines[0];
    el.textContent = "";
    el.appendChild(span);

    if (reduceMotion || lines.length < 2) return;

    let i = 0;
    setInterval(() => {
      span.classList.add("is-out");
      setTimeout(() => {
        i = (i + 1) % lines.length;
        span.textContent = lines[i];
        span.classList.remove("is-out");
      }, 900); // 与 CSS 的 0.9s 过渡对齐
    }, 4200);
  }

  /* ---------- 4. 数字滚动 ---------- */
  function initCounters() {
    const nums = $$("[data-count]");
    if (!nums.length) return;

    const run = (el) => {
      const target = Number(el.dataset.count);
      const suffix = el.dataset.suffix || "";
      if (reduceMotion) {
        el.textContent = target + suffix;
        return;
      }
      const dur = 1200;
      const t0 = performance.now();
      const step = (now) => {
        const p = Math.min((now - t0) / dur, 1);
        const eased = 1 - Math.pow(1 - p, 3);
        el.textContent = Math.round(target * eased) + suffix;
        if (p < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    };

    if (!("IntersectionObserver" in window)) {
      nums.forEach(run);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (!e.isIntersecting) return;
          run(e.target);
          io.unobserve(e.target);
        });
      },
      { threshold: 0.5 }
    );
    nums.forEach((n) => io.observe(n));
  }

  /* ---------- 5. 卡片光斑（鼠标跟随） ---------- */
  function initSpotlight() {
    if (reduceMotion) return;
    $$(".card, .work-card").forEach((card) => {
      card.addEventListener("pointermove", (e) => {
        const r = card.getBoundingClientRect();
        card.style.setProperty("--mx", ((e.clientX - r.left) / r.width) * 100 + "%");
        card.style.setProperty("--my", ((e.clientY - r.top) / r.height) * 100 + "%");
      });
    });
  }

  /* ---------- 6. 技能条 ----------
     宽度直接写在 HTML 的 style 里，CSS 动画只负责"从 0 展开"的效果，
     不依赖 JS 也能正常显示，这里无需额外逻辑。 */

  /* ---------- 7. 作品筛选 ---------- */
  function initFilter() {
    const bar = $(".filter-bar");
    const cards = $$(".work-card");
    if (!bar || !cards.length) return;

    bar.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-filter]");
      if (!btn) return;

      $$("button", bar).forEach((b) => b.classList.toggle("is-on", b === btn));
      const key = btn.dataset.filter;

      cards.forEach((card) => {
        const cats = (card.dataset.cat || "").split(/\s+/);
        const show = key === "all" || cats.includes(key);
        card.classList.toggle("is-hidden", !show);
        if (show) {
          card.classList.remove("is-in");
          // 强制重排以便重播进场动画
          void card.offsetWidth;
          card.classList.add("is-in");
        }
      });
    });
  }

  /* ---------- 8. 其他 ---------- */
  function initMisc() {
    // 年份
    $$("[data-year]").forEach((el) => {
      el.textContent = new Date().getFullYear();
    });

    // 鼠标光斑（首页大背景跟随）＋ 风筝随风偏摆
    const glow = $(".cursor-glow");
    const kites = $$(".sky-kite, .kite-far, .kite-cross");
    if (!reduceMotion && (glow || kites.length)) {
      let raf = null;
      let px = 0;
      let py = 0;
      window.addEventListener(
        "pointermove",
        (e) => {
          px = e.clientX;
          py = e.clientY;
          if (raf) return;
          raf = requestAnimationFrame(() => {
            if (glow) {
              glow.style.transform = `translate3d(${px}px, ${py}px, 0) translate(-50%, -50%)`;
            }
            if (kites.length) {
              // -1 ~ 1，交给 CSS 各自乘系数，远处那只挪得少一点
              const kx = (px / window.innerWidth - 0.5) * 2;
              const ky = (py / window.innerHeight - 0.5) * 2;
              document.documentElement.style.setProperty("--kx", kx.toFixed(3));
              document.documentElement.style.setProperty("--ky", ky.toFixed(3));
            }
            raf = null;
          });
        },
        { passive: true }
      );
    }
  }

  /* ---------- 8.5 页脚草地：滚到才长出来 ----------
     初始态由 CSS 负责（沉在页面下沿外），这里只在草地进入视野时加类，
     三层由 CSS 的 transition-delay 依次长出。带兜底：观察器不回调时也一定长出。 */
  function initGrass() {
    const fields = $$(".grass-field");
    if (!fields.length) return;

    const grow = (el) => el.classList.add("is-grown");

    if (reduceMotion || !("IntersectionObserver" in window)) {
      fields.forEach(grow);
      return;
    }

    const io = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          grow(entry.target);
          io.unobserve(entry.target);
        });
      },
      { threshold: 0.06, rootMargin: "0px 0px -8% 0px" }
    );
    fields.forEach((el) => io.observe(el));

    // 兜底：后台标签页里 rAF / 观察器可能不触发，2 秒后按几何位置补一次
    setTimeout(() => {
      fields.forEach((el) => {
        if (el.classList.contains("is-grown")) return;
        const r = el.getBoundingClientRect();
        if (r.top < window.innerHeight) grow(el);
      });
    }, 2000);
  }

  /* ---------- 9. 标题里的风：按字拆分，缓慢起伏 ----------
     只动 transform，不改变行宽，不会引起重排；
     标题保留 aria-label，读屏软件仍按整句朗读。 */
  function initWindText() {
    if (reduceMotion) return;

    const targets = $$(".hero-title, .sec-title");
    targets.forEach((root) => {
      if (root.dataset.windDone === "1") return;

      const label = root.textContent.replace(/\s+/g, " ").trim();
      if (!label) return;
      root.setAttribute("aria-label", label);

      let i = 0;
      const split = (node) => {
        Array.from(node.childNodes).forEach((child) => {
          if (child.nodeType === 3) {
            const frag = document.createDocumentFragment();
            Array.from(child.textContent).forEach((ch) => {
              if (!ch.trim()) {
                frag.appendChild(document.createTextNode(ch));
                return;
              }
              const s = document.createElement("span");
              s.className = "wind-char";
              s.setAttribute("aria-hidden", "true");
              s.style.setProperty("--i", String(i++));
              s.textContent = ch;
              frag.appendChild(s);
            });
            child.replaceWith(frag);
          } else if (child.nodeType === 1) {
            // 英文小注与 / Paper Kite 这类附属文字不参与飘动
            if (child.classList.contains("grad") || child.classList.contains("sub-en")) return;
            split(child);
          }
        });
      };
      split(root);
      root.dataset.windDone = "1";
    });
  }

  /* ---------- 9. 占位链接提示 ----------
     站里有些链接指向的是"还没填的东西"（邮箱、GitHub 仓库、微信号、
     没写完的文章）。直接点会跳页首或打开一个空白页，看着像坏了。
     这里统一拦下来，用一句人话说清楚缺什么，而不是让链接装死。 */
  function initPlaceholders() {
    const links = $$("a[data-placeholder]");
    if (!links.length) return;

    let toast = null;
    let timer = null;

    const show = (msg) => {
      if (!toast) {
        toast = document.createElement("div");
        toast.className = "link-toast";
        toast.setAttribute("role", "status");
        document.body.appendChild(toast);
      }
      toast.textContent = msg;
      void toast.offsetWidth; // 连续点击也能重播过渡
      toast.classList.add("is-on");
      clearTimeout(timer);
      timer = setTimeout(() => toast.classList.remove("is-on"), 2800);
    };

    document.addEventListener("click", (e) => {
      const link = e.target.closest("a[data-placeholder]");
      if (!link) return;
      e.preventDefault();
      show(link.getAttribute("data-placeholder"));
    });
  }

  /* ---------- 启动 ---------- */
  function boot() {
    initNav();
    initReveal();
    initWindText();
    initRotator();
    initCounters();
    initSpotlight();
    initFilter();
    initGrass();
    initMisc();
    initPlaceholders();

    // 首屏标题入场：加类触发过渡（终态可见，不依赖动画是否跑完）
    // 双 rAF 负责"先渲染初始态再过渡"；setTimeout 兜底，
    // 保证标签页在后台、或 rAF 被节流时标题也一定显示出来。
    let revealed = false;
    const revealHero = () => {
      if (revealed) return;
      revealed = true;
      document.body.classList.add("is-loaded");
    };
    requestAnimationFrame(() => requestAnimationFrame(revealHero));
    setTimeout(revealHero, 700);

    // 风筝入场的兜底：5.6 秒后不管动画有没有真的跑起来，都切到可见终态。
    // 最后一只（主风筝左前方那只）落定在 4.25 秒，所以正常情况下这个类不产生任何视觉变化。
    setTimeout(() => {
      document.documentElement.dataset.kiteSettled = "1";
    }, 5600);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
