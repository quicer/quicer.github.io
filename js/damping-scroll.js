/**
 * 滑动阻尼（Smooth / Damped Scroll）
 * ---------------------------------------------------------------------------
 * 参考：https://vercel.meuicat.com/blog/87/index.html （爱吃肉的猫 · 滑动阻尼效果）
 *
 * 【原理】
 *   原生滚动是「滚动位置 = 手势位置」，手指/滚轮停手，页面立刻停，观感偏硬。
 *   阻尼滚动的做法是给滚动位置加一层缓动：
 *
 *       current += (target - current) * ease        ← 每帧朝目标靠近一点
 *       wrapper.style.transform = translate3d(0, -current, 0)
 *
 *   于是「停止输入后页面还会继续滑一小段再停下」，形成顺滑的减速手感。
 *   参考实现用的是 CSS `transition: .3s ease-out` + scroll 事件直接写 transform，
 *   这在长页面/快速滚动时会有「追不上」的滞后感，本实现改用 rAF + 指数插值，
 *   手感更跟手，且帧率无关（用 dt 做时间归一）。
 *
 * 【与参考实现的差异（为什么不能照抄）】
 *   参考页可以「固定 body、整页塞进 fixed 容器」是因为它只有几个全屏色块。
 *   本博客不能被这样包裹，原因：
 *     ① `#page-header`（nav / 波浪 / 阅读进度）与 `#rightside` 等是
 *        `position: fixed`，还会用 `transform` 做入场动画。它们一旦落入被
 *        transform 的祖先，`fixed` 会退化成相对该祖先定位 → nav 跟着页面上下飘。
 *     ② 站内所有毛玻璃（`backdrop-filter`，文章卡片 / 侧边栏 / nav 下拉）需要
 *        「背后真的有页面内容」才出效果。整页 transform 会把 backdrop 内容
 *        变成静止层，玻璃直接失效。
 *     ③ PJAX 切页会替换 `#body-wrap` 内部内容，高度是动态变化的。
 *
 *   因此本实现采用更稳的「双容器位移」方案：
 *     · 保持原生滚动条与原生 body 滚动完全不变（`window.scrollY` 仍是真值，
 *       `Solitude` 的 percent/进度条、锚点、`scrollIntoView`、浏览器后退恢复
 *       滚动位置等全部照旧可用）；
 *     · 把 `#body-wrap`（真正的页面内容）与 `#global_bg`（背景图，本来就是
 *       `position: fixed` 的全视口元素）放进一个只做 `translate3d` 的容器里；
 *     · 视觉滚动量用插值后的 current，原生滚动量用真实 scrollY 做差值补偿——
 *       即 `视觉位移 = -(current) + 原生已经滚动的部分 = scrollY - current`。
 *       因为位移只作用于 `#body-wrap`（它是 `position: relative`），
 *       nav / 中控台 / 侧边栏工具 / 弹窗等 fixed 元素**不受影响**。
 *
 * 【降级】
 *   · 窄屏（<= 768px）、`prefers-reduced-motion: reduce`、
 *     `theme.display_mode.universe`（#universe 是 body 级 fixed canvas 背景，
 *     位移时无法覆盖全屏，故一并降级）→ 完全不接管，退回原生滚动。
 *   · 未开始时 scrollY 恒为 0（页面不滚），看起来与原生一致。
 */
(() => {
  'use strict';

  const ROOT_CLASS = 'damping-scroll';
  const WRAP_CLASS = 'damping-viewport';

  /** 桌面端最小宽度（<= 该值走原生滚动，避免与移动端原生惯性滚动打架） */
  const MIN_WIDTH = 769;
  /** 缓动强度：每帧（按 16.67ms 归一）朝目标靠近的比例。越小越"飘" */
  const EASE = 0.1;
  /** 收敛阈值：差值小于 0.15px 直接吸附，避免无限微抖 */
  const EPSILON = 0.15;

  // ---------------------------------------------------------------------------
  // 状态
  // ---------------------------------------------------------------------------
  let viewport = null; // 位移容器（position: fixed，只装 #body-wrap + #global_bg）
  let wrapper = null; // #body-wrap（or 兜底容器）
  let bg = null; // #global_bg（可选，跟随位移）
  let started = false;
  let rafId = null;
  let current = 0;
  let lastTime = 0;
  let cachedHeight = 0;
  let resizeTimer = null;

  // ---------------------------------------------------------------------------
  // 工具
  // ---------------------------------------------------------------------------
  const supports = () => {
    // 原生平滑滚动/滚动驱动动画支持度差的老浏览器直接不启用
    if (typeof requestAnimationFrame !== 'function') return false;
    if (typeof window.getComputedStyle !== 'function') return false;
    const probe = document.createElement('div');
    const style = probe.style;
    return 'transform' in style || 'webkitTransform' in style;
  };

  const prefersReducedMotion = () =>
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /** 当前环境下是否应该启用阻尼滚动 */
  const shouldEnable = () => {
    if (!supports()) return false;
    if (window.innerWidth < MIN_WIDTH) return false;
    if (prefersReducedMotion()) return false;
    // #universe 是 body 级 fixed 全屏背景 canvas（display_mode.universe=true 时渲染），
    // 它不属于 #body-wrap，位移 #body-wrap 时它会原地不动 → 露底。故直接降级。
    if (document.getElementById('universe')) return false;
    // 已有其它滚动接管实现（历史遗留）→ 不重复接管
    if (window.Solitude && window.Solitude.dampingScroll) return false;
    return true;
  };

  const getTarget = () => {
    // iOS/桌面上 body 与 documentElement 谁承载滚动条不固定，两个都取最大值
    const doc = document.documentElement;
    const scrollTop = window.pageYOffset || doc.scrollTop || document.body.scrollTop || 0;
    const max = Math.max(
      0,
      (doc.scrollHeight || 0) - window.innerHeight,
      (document.body.scrollHeight || 0) - window.innerHeight
    );
    return Math.max(0, Math.min(scrollTop, max));
  };

  const measure = () => {
    cachedHeight = Math.max(
      wrapper ? wrapper.offsetHeight : 0,
      document.documentElement.scrollHeight || 0
    );
  };

  // ---------------------------------------------------------------------------
  // 位移应用
  // ---------------------------------------------------------------------------
  /**
   * 视觉位移 = 真实已滚动量 - 插值滚动量。
   * transform 只能由该函数写，避免和其它模块互相覆盖。
   */
  const applyTransform = () => {
    if (!wrapper) return;
    const shift = (window.pageYOffset || 0) - current;
    const value = Math.abs(shift) < 0.01 ? 'translate3d(0,0,0)' : `translate3d(0,${shift.toFixed(3)}px,0)`;
    wrapper.style.transform = value;
    if (bg) bg.style.transform = value;
  };

  // ---------------------------------------------------------------------------
  // rAF 循环
  // ---------------------------------------------------------------------------
  const stopLoop = () => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    lastTime = 0;
  };

  const loop = (time) => {
    if (!started) {
      rafId = null;
      return;
    }
    // dt 归一：慢帧不"追得快"，快帧不"追得慢"，手感与刷新率解耦
    const dt = lastTime ? Math.min(64, time - lastTime) : 16.67;
    lastTime = time;

    const target = getTarget();
    const delta = target - current;

    if (Math.abs(delta) <= EPSILON) {
      current = target;
      applyTransform();
      rafId = null; // 已收敛 → 停掉循环，空闲期零 CPU 开销
      return;
    }

    // 指数衰减：k 为「经过 dt 毫秒后真正靠近的比例」
    const k = 1 - Math.pow(1 - EASE, dt / 16.67);
    current += delta * k;
    applyTransform();
    rafId = requestAnimationFrame(loop);
  };

  const wake = () => {
    if (rafId === null) rafId = requestAnimationFrame(loop);
  };

  const onScroll = () => {
    if (!started) return;
    // 刷新后浏览器会恢复滚动位置但不发 scroll 事件 → 首次 scroll 时对齐一次
    if (Math.abs(getTarget() - current) > window.innerHeight * 2) current = getTarget();
    wake();
  };

  // ---------------------------------------------------------------------------
  // 初始化 / 销毁
  // ---------------------------------------------------------------------------
  const wrapContent = () => {
    wrapper = document.getElementById('body-wrap');
    if (!wrapper || wrapper.closest(`.${WRAP_CLASS}`)) return false;

    viewport = document.createElement('div');
    viewport.className = WRAP_CLASS;
    viewport.setAttribute('aria-hidden', 'false');

    // 把 #body-wrap 与 #global_bg 一起搬进位移容器（保持 DOM 顺序）
    const parent = wrapper.parentNode;
    const anchor = wrapper.nextSibling;
    parent.insertBefore(viewport, anchor);
    viewport.appendChild(wrapper);

    bg = document.getElementById('global_bg');
    if (bg) viewport.appendChild(bg);

    return true;
  };

  const start = () => {
    if (started) return;
    if (!wrapContent()) return;
    started = true;
    document.documentElement.classList.add(ROOT_CLASS);
    wrapper.classList.add(`${WRAP_CLASS}-content`);
    measure();
    current = getTarget();
    applyTransform();
  };

  const stop = () => {
    if (!started) return;
    started = false;
    stopLoop();
    document.documentElement.classList.remove(ROOT_CLASS);
    if (wrapper) {
      wrapper.style.transform = '';
      wrapper.classList.remove(`${WRAP_CLASS}-content`);
    }
    if (bg) bg.style.transform = '';
    if (viewport && viewport.parentNode) {
      // 还原 DOM：viewport 的 children 按原顺序塞回 viewport 原来的位置
      const parent = viewport.parentNode;
      while (viewport.firstChild) parent.insertBefore(viewport.firstChild, viewport);
      parent.removeChild(viewport);
    }
    viewport = null;
    bg = null;
  };

  /** 环境变化（窗口尺寸/主题开关）后重新判定启用状态 */
  const sync = () => {
    if (shouldEnable()) {
      start();
    } else {
      stop();
    }
    if (started) measure();
  };

  const onResize = () => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(sync, 160);
  };

  // ---------------------------------------------------------------------------
  // 与 PJAX / Solitude 生命周期对接
  // ---------------------------------------------------------------------------
  const bind = () => {
    if (window.__DAMPING_SCROLL_BOUND__) return;
    window.__DAMPING_SCROLL_BOUND__ = true;

    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);

    // PJAX 切页：不影响容器结构（容器只在首次 wrap 时建立），只需重测高度
    document.addEventListener('pjax:complete', () => {
      if (started) {
        measure();
        current = getTarget();
        applyTransform();
      } else {
        sync();
      }
    });

    // 首屏之后再启用：避免抢占 LCP 的关键渲染路径
    if (document.readyState === 'complete') {
      sync();
    } else {
      window.addEventListener('load', sync, { once: true });
    }

    // 兼容 history 前进后退（PJAX 会自己派发 pjax:complete，这里兜底）
    window.addEventListener('pageshow', () => {
      if (started) {
        current = getTarget();
        applyTransform();
      }
    });
  };

  bind();

  // 暴露给调试 / 其它模块（Solitude 命名空间挂载在 utils.js，此处自带兜底）
  const api = { start, stop, sync, isActive: () => started };
  if (window.Solitude) window.Solitude.dampingScroll = api;
  window.DampingScroll = api;
})();
