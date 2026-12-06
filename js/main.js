import { Solitude } from "./core/api.js";
import { initActionDelegation } from "./core/actions.js";
import { lifecycle } from "./core/lifecycle.js";
import { initPreloader } from "./core/preloader.js";

let ai = null;
let coverColor = () => {};
let initializeMusicPlayer = () => {};
let initWeather = () => {};
let weatherClickHandler = () => {};
let hideWeatherModalHandler = () => {};

const loadFeatureModules = async () => {
  const features = Solitude.config.feature_modules || {};
  const requests = [];

  // ★★ 动态 import 的路径必须带 `?v=<主题版本>` 缓存戳。
  //   原因：main.js 自己在 body.pug 里是 `main.js?v=2.2.0.x`，但下面这些
  //   `import("./search/local.js")` 是**裸路径**——swpp 的 matchCacheRule 对
  //   站内 `.js` 一律缓存 2 天（且 cacheKey 会剥掉 ?query），于是「只改局部模块」
  //   的更新会被 SW 持续喂旧文件，强刷也可能命中。拼上版本号即可让 URL 变化而破缓存。
  const assetVer = Solitude.config?.assetVer || '';
  const v = assetVer ? `?v=${encodeURIComponent(assetVer)}` : '';

  if (features.search === "local") requests.push(import(`./search/local.js${v}`));
  if (features.search === "algolia") requests.push(import(`./search/algolia.js${v}`));
  if (features.friend_links) requests.push(import(`./friend_links.js${v}`));
  if (features.right_menu) requests.push(import(`./right_menu.js${v}`));
  if (features.translate) requests.push(import(`./tw_cn.js${v}`));
  if (features.post_ai && Solitude.page.is_post) {
    requests.push(import(`./post_ai.js${v}`).then((module) => { ai = module.default; }));
  }
  if (features.music) {
    requests.push(import(`./music.js${v}`).then((module) => {
      initializeMusicPlayer = module.initializeMusicPlayer;
    }));
  }
  if (features.weather) {
    // 原来这里写死 `?v=6`（与其它模块不同源的孤立计数），改为统一走主题版本，
    // 避免「改了 weather.js 忘记 bump 这个字面量」导致的缓存残留。
    requests.push(import(`./weather.js?v=${encodeURIComponent(assetVer || '6')}`).then((module) => {
      initWeather = module.initWeather;
      weatherClickHandler = module.handleWeatherClick;
      hideWeatherModalHandler = module.hideWeatherModalAction;
    }));
  }
  if (features.covercolor) {
    requests.push(import(`./covercolor/${features.covercolor}.js${v}`).then((module) => {
      coverColor = module.coverColor;
      Solitude.coverColor = coverColor;
    }));
  }

  await Promise.all(requests);
};

const sidebarFn = () => {
  const $toggleMenu = document.getElementById("toggle-menu");
  const $mobileSidebarMenus = document.getElementById("sidebar-menus");
  const $menuMask = document.getElementById("menu-mask");
  const $body = document.body;

  const toggleMobileSidebar = (isOpen) => {
    $body.style.overflow = isOpen ? "hidden" : "";
    Solitude[isOpen ? "fadeIn" : "fadeOut"]($menuMask, 0.5);
    $mobileSidebarMenus.classList.toggle("open", isOpen);
  };

  const closeMobileSidebar = () => {
    if ($mobileSidebarMenus.classList.contains("open")) {
      toggleMobileSidebar(false);
    }
  };

  if (!$toggleMenu || !$mobileSidebarMenus || !$menuMask) return;

  lifecycle.listen($toggleMenu, "click", () => toggleMobileSidebar(true));
  lifecycle.listen($menuMask, "click", closeMobileSidebar);

  // 点击抽屉菜单里的站内链接切换页面时，自动关闭菜单栏（否则切页后菜单仍挡在页面上）
  lifecycle.listen($mobileSidebarMenus, "click", (event) => {
    const link = event.target.closest("a[href]");
    if (!link) return;
    const href = link.getAttribute("href") || "";
    if (!href || href === "#" || href.indexOf("javascript:") === 0) return;
    closeMobileSidebar();
  });

  let resizeFrame;
  lifecycle.listen(window, "resize", () => {
    if (resizeFrame) return;
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = null;
      if (
        Solitude.isHidden($toggleMenu) &&
        $mobileSidebarMenus.classList.contains("open")
      ) {
        closeMobileSidebar();
      }
    });
  });
  lifecycle.add(() => cancelAnimationFrame(resizeFrame));
};

const scrollFn = () => {
  const $rightside = document.getElementById("rightside");
  const $header = document.getElementById("page-header");
  let initTop = window.scrollY || document.documentElement.scrollTop;

  const updateHeaderAndRightside = (isDown, currentTop) => {
    const isAtTop = currentTop <= 0;
    $header.classList.toggle("nav-at-top", isAtTop);

    if (!isAtTop) {
      $header.classList.toggle("nav-visible", !isDown);
      $header.classList.add("nav-fixed");
      if ($rightside) {
        $rightside.style.opacity = "1";
        $rightside.style.transform = "translateX(-58px)";
      }
    } else {
      $header.classList.remove("nav-fixed", "nav-visible");
      if ($rightside) {
        $rightside.style.opacity = "";
        $rightside.style.transform = "";
      }
    }
  };

  const handleScroll = () => {
    initThemeColor();
    const currentTop = window.scrollY || document.documentElement.scrollTop;
    const isDown = currentTop > initTop;
    initTop = currentTop;
    updateHeaderAndRightside(isDown, currentTop);
  };

  let ticking = false;
  const onScroll = () => {
    const currentTop = window.scrollY || document.documentElement.scrollTop;
    if (currentTop <= 0) {
      initTop = 0;
      updateHeaderAndRightside(false, 0);
      return;
    }
    if (!ticking) {
      window.requestAnimationFrame(() => {
        handleScroll();
        ticking = false;
      });
      ticking = true;
    }
  };

  lifecycle.listen(window, "scroll", onScroll, { passive: true });
  updateHeaderAndRightside(false, initTop);
};

// 阅读进度 / 回顶按钮 / needEndHide。
// 性能要点：原实现直接 `window.onscroll = percent`，每个滚动事件都会
//   ① 读 6 个布局属性（scrollHeight / offsetHeight / clientHeight）→ 强制同步布局
//   ② 做 4 次 querySelector + 1 次 getElementById + 1 次 offsetTop 读
//   ③ querySelectorAll(".needEndHide") 并逐个写 class
// 在长页面上等于每滚一像素就抖动一次布局，是"滚动割裂感"的主因之一。
// 改后：滚动事件只负责标脏，真正的计算每帧最多一次；DOM 引用与总高度全部缓存。
const percentCache = {
  navToTop: null,
  rsToTop: null,
  percentDisplay: null,
  endTarget: null,
  endHide: [],
  total: 0,
  lastPercent: -1,
  lastNearEnd: null,
  raf: 0,
  inited: false,
};

const invalidatePercentCache = () => {
  percentCache.navToTop = document.querySelector("#nav-totop");
  percentCache.rsToTop = document.querySelector(".rs_show .top i");
  percentCache.percentDisplay = document.querySelector("#percent");
  percentCache.endTarget =
    document.getElementById("post-comment") || document.getElementById("footer");
  percentCache.endHide = document.querySelectorAll(".needEndHide");
  percentCache.total = 0;
  percentCache.lastPercent = -1;
  percentCache.lastNearEnd = null;
};

// 页面级初始化（首次加载 + 每次 PJAX 切页后都要重取引用）
const initPercentCache = () => {
  percentCache.inited = true;
  invalidatePercentCache();
};

const percentCompute = () => {
  percentCache.raf = 0;
  if (!percentCache.inited) initPercentCache();

  const docEl = document.documentElement;
  const scrollPos = window.pageYOffset || docEl.scrollTop;

  // 总高度只在缓存失效、或已滚到底（内容可能因图片/评论变高）时重算，
  // 避免每个滚动事件都触发一次强制布局。
  if (
    !percentCache.total ||
    scrollPos + docEl.clientHeight >= percentCache.total - 2
  ) {
    const body = document.body;
    percentCache.total =
      Math.max(
        body.scrollHeight,
        docEl.scrollHeight,
        body.offsetHeight,
        docEl.offsetHeight,
        body.clientHeight,
        docEl.clientHeight
      ) - docEl.clientHeight;
  }

  const totalScrollableHeight = percentCache.total;
  const scrolledPercent =
    totalScrollableHeight > 0
      ? Math.round((scrollPos / totalScrollableHeight) * 100)
      : 0;

  const endTarget = percentCache.endTarget;
  const isNearEnd = endTarget
    ? window.scrollY + docEl.clientHeight >= endTarget.offsetTop
    : false;
  const nearEnd = isNearEnd || scrolledPercent > 90;

  // 只在结果变化时写 DOM，避免每帧无谓的样式失效
  if (nearEnd !== percentCache.lastNearEnd) {
    percentCache.navToTop?.classList.toggle("long", nearEnd);
    percentCache.rsToTop?.classList.toggle("show", nearEnd);
    percentCache.lastNearEnd = nearEnd;
  }
  if (
    percentCache.percentDisplay &&
    scrolledPercent !== percentCache.lastPercent
  ) {
    percentCache.percentDisplay.textContent = nearEnd
      ? percentCache.navToTop
        ? Solitude.config.lang.backtop
        : ""
      : scrolledPercent;
    percentCache.lastPercent = scrolledPercent;
  }

  const endHide = percentCache.endHide;
  const hide = totalScrollableHeight - scrollPos < 100;
  for (let i = 0; i < endHide.length; i++) {
    endHide[i].classList.toggle("hide", hide);
  }
  // 洪墨AI 悬浮球（#postChat_button）由官方脚本动态注入，没有 .needEndHide 类、
  // 也不在上面的收集列表里，这里显式补一次，让它在滚到底时与音乐/天气胶囊一起隐藏。
  const pcBtn = document.getElementById("postChat_button");
  if (pcBtn) pcBtn.classList.toggle("hide", hide);
};

// 滚动事件入口：只标脏，真正的计算交给 rAF（每帧最多一次）
const percent = () => {
  if (percentCache.raf) return;
  percentCache.raf = window.requestAnimationFrame(percentCompute);
};

const showTodayCard = () => {
  const el = document.getElementById("todayCard");
  const topGroup = document.querySelector(".topGroup");
  // 第 76 轮：杂志编辑版首页不再渲染轮播区 ⇒ 必须守卫，避免 lifecycle.listen(null)
  if (!el || !topGroup) return;
  lifecycle.listen(topGroup, "mouseleave", () => el.classList.remove("hide"));
};

const initHomeCenter = () => {
  const container = document.getElementById("home_center");
  if (!container || container.dataset.initialized === "true") return;
  container.dataset.initialized = "true";

  const banners = [...container.querySelectorAll(".home-center-banner-item")];
  const items = [...container.querySelectorAll(".home-center-item")];
  const indicators = [
    ...container.querySelectorAll(".home-center-indicator"),
  ];
  const banner = container.querySelector(".home-center-banner");
  const categoryBar = document.getElementById("category-bar");
  let activeIndex = 0;
  let scrollFrame;
  let autoPlayTimer = null;
  let isHovering = false;
  let isVisible = !document.hidden;
  const AUTO_PLAY_DELAY = 5000;

  const getCachedColor = (src) => {
    try {
      const cache = JSON.parse(localStorage.getItem("Solitude")) || {};
      const item = cache.postcolor?.[src];
      if (item && (!item.expiration || item.expiration > Date.now())) {
        return item.value;
      }
    } catch (error) {
      return null;
    }
    return null;
  };

  const cacheColor = (src, color) => {
    try {
      const cache = JSON.parse(localStorage.getItem("Solitude")) || {};
      cache.postcolor = cache.postcolor || {};
      cache.postcolor[src] = {
        value: color,
        expiration: Date.now() + 43200000,
      };
      localStorage.setItem("Solitude", JSON.stringify(cache));
    } catch (error) {
      // Color caching is optional; rendering must continue without storage.
    }
  };

  const rgbToThemeHex = ([r, g, b]) =>
    `#${[r, g, b]
      .map((value) =>
        Math.floor(value * 0.8)
          .toString(16)
          .padStart(2, "0")
      )
      .join("")}`;

  const getAverageColor = (image) => {
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 32;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const color = [0, 0, 0];
    let count = 0;
    for (let index = 0; index < pixels.length; index += 4) {
      if (pixels[index + 3] < 128) continue;
      color[0] += pixels[index];
      color[1] += pixels[index + 1];
      color[2] += pixels[index + 2];
      count++;
    }
    return count ? color.map((value) => Math.round(value / count)) : null;
  };

  const normalizeHomeCenterColor = (value) => {
    const match = value?.match(/^#([0-9a-f]{6})$/i);
    if (!match) return value;
    const number = parseInt(match[1], 16);
    const rgb = [number >> 16, (number >> 8) & 0xff, number & 0xff];
    const brightness = Math.round(
      (rgb[0] * 299 + rgb[1] * 587 + rgb[2] * 114) / 1000
    );
    if (brightness >= 125) return value;
    return `#${rgb
      .map((channel) => Math.min(channel + 50, 255).toString(16).padStart(2, "0"))
      .join("")}`;
  };

  const applyItemColor = (index, color) => {
    if (!color || !banners[index]) return;
    const colorOp = `color-mix(in srgb, ${color} 14%, transparent)`;
    const colorDeep = `color-mix(in srgb, ${color} 87%, transparent)`;
    banners[index].style.setProperty("--home-center-theme", color);
    banners[index].style.setProperty("--home-center-theme-op", colorOp);
    banners[index].style.setProperty("--home-center-theme-op-deep", colorDeep);
    items[index]?.style.setProperty("--item-theme", color);
    items[index]?.style.setProperty("--item-theme-op", colorOp);
    items[index]?.style.setProperty("--item-theme-op-deep", colorDeep);
    if (activeIndex === index) select(index);
  };

  const extractItemColor = (index, sourceImage) => {
    if (banners[index].dataset.color) return;
    const src = sourceImage.currentSrc || sourceImage.src;
    if (!src) return;
    const cachedColor = getCachedColor(src);
    if (cachedColor) {
      applyItemColor(index, normalizeHomeCenterColor(cachedColor));
      return;
    }

    const image = new Image();
    image.crossOrigin = "Anonymous";
    image.onload = () => {
      if (!container.isConnected) return;
      try {
        const dominantColor = window.ColorThief?.getColorSync(image);
        const rgb = dominantColor ? dominantColor.array() : getAverageColor(image);
        if (!rgb) return;
        const color = rgbToThemeHex(rgb);
        cacheColor(src, color);
        applyItemColor(index, normalizeHomeCenterColor(color));
      } catch (error) {
        // Canvas access can fail for image hosts without CORS support.
      }
    };
    image.onerror = () => {};
    image.src = src;
  };

  // ★ 轮播图「点击不跳转」的根因（2026-09-25）：
  //   首页轮播项来源有三类 —— hometop.recommendList 里配的**外站项目**（如
  //   werewolf.quicer.top / gomoku.quicer.top）、站内文章、以及兜底封面。
  //   旧实现不看域名，一律走 `Solitude.pjax.loadUrl(link)`；而 pjax@0.2.8 只能接管
  //   **同源** URL，跨域 URL 交给它 → 请求失败/被丢弃，表现就是「点了没反应」。
  //   这里先判定是否同源：同源走 PJAX（保留无缝切页），**跨域则新标签页打开**
  //   （用户 2026-09-25 明确要求，原先是本页跳走）。
  const isSameOrigin = (link) => {
    try {
      return new URL(link, window.location.href).origin === window.location.origin;
    } catch (error) {
      return false;
    }
  };

  const navigate = (link, event) => {
    if (!link) return;
    const openInNewTab = event?.metaKey || event?.ctrlKey;
    const sameOrigin = isSameOrigin(link);

    if (openInNewTab) {
      window.open(link, "_blank", "noopener");
      return;
    }
    // 跨域（或非法 URL）：不交给 PJAX。用户要求（2026-09-25）——跳外站时
    // **在新标签页打开**，避免把访客从博客带走（同源站内文章仍走 PJAX 无缝切页）。
    if (!sameOrigin) {
      window.open(link, "_blank", "noopener,noreferrer");
      return;
    }
    if (Solitude.pjax?.loadUrl) {
      Solitude.navigate(link);
    } else {
      window.location.href = link;
    }
  };

  const select = (index) => {
    if (!banners[index]) return;
    activeIndex = index;
    resetAutoPlay();
    banners.forEach((banner, bannerIndex) => {
      const isActive = bannerIndex === index;
      // 滑动方向感：待场帧若在激活帧左侧则停左边，否则停右边，切换时图像+文字一起横向滑动
      banner.classList.toggle("active", isActive);
      banner.classList.toggle("pos-left", !isActive && bannerIndex < index);
      banner.setAttribute("aria-hidden", String(!isActive));
      banner.tabIndex = isActive ? 0 : -1;
    });
    items.forEach((item, itemIndex) => {
      const isActive = itemIndex === index;
      item.classList.toggle("active", isActive);
      item.setAttribute("aria-current", String(isActive));
    });
    indicators.forEach((indicator, indicatorIndex) =>
      indicator.classList.toggle("active", indicatorIndex === index)
    );
    const selected = banners[index];
    const selectedStyle = getComputedStyle(selected);
    const color = selectedStyle.getPropertyValue("--home-center-theme").trim();
    const colorOp = selectedStyle
      .getPropertyValue("--home-center-theme-op")
      .trim();
    const colorDeep = selectedStyle
      .getPropertyValue("--home-center-theme-op-deep")
      .trim();
    // 标题/标签已随 banner-item 静态渲染（.home-center-caption），跟随图片一起滑动，
    // 不再由 JS 改写 textContent —— 旧的独立文字面板动画已移除。
    container.style.setProperty("--current-theme", color);
    container.style.setProperty("--current-theme-op", colorOp);
    container.style.setProperty("--current-theme-op-deep", colorDeep);
    categoryBar?.style.setProperty("--current-banner-theme", color);
  };

  const startAutoPlay = () => {
    if (autoPlayTimer) return;
    autoPlayTimer = setInterval(() => {
      if (!isVisible || isHovering) return;
      const nextIndex = (activeIndex + 1) % banners.length;
      select(nextIndex);
      if (window.innerWidth <= 768 && banner.clientWidth) {
        banner.scrollTo({
          left: banner.clientWidth * nextIndex,
          behavior: "smooth",
        });
      }
    }, AUTO_PLAY_DELAY);
  };

  const stopAutoPlay = () => {
    if (autoPlayTimer) {
      clearInterval(autoPlayTimer);
      autoPlayTimer = null;
    }
  };

  const resetAutoPlay = () => {
    stopAutoPlay();
    startAutoPlay();
  };

  // ---------- 窄屏轮播「跳动/抽搐」修复 ----------
  // 窄屏下 .home-center-banner 是原生横向滚动容器（scroll-snap-type: x mandatory）。
  // 旧的箭头/指示器/自动轮播实现里，既调用 select(index) 又调用
  // banner.scrollTo({ behavior: "smooth" })，于是出现两个问题：
  //   1) scroll-snap 的「吸」与 smooth 滚动互相拉扯 → 图片抽搐一下；
  //   2) 平滑滚动过程中 scroll 事件连续触发，scrollLeft 取整后仍是旧索引 →
  //      scroll 处理函数反复用旧索引调用 select()，class / CSS 变量来回翻转。
  // 解决：程序化滚动期间临时关掉 snap 并置标志位，滚动结束（scrollend 或兜底超时）
  // 再恢复，同时让 scroll 处理函数在程序化滚动期间直接跳过。
  let programmaticScroll = false;
  let scrollEndTimer = null;

  const endProgrammaticScroll = () => {
    programmaticScroll = false;
    banner.style.scrollSnapType = "";
    if (scrollEndTimer) {
      clearTimeout(scrollEndTimer);
      scrollEndTimer = null;
    }
  };

  const scrollToIndex = (index, smooth = true) => {
    if (window.innerWidth > 768 || !banner.clientWidth) return;
    programmaticScroll = true;
    banner.style.scrollSnapType = "none";
    banner.scrollTo({
      left: banner.clientWidth * index,
      behavior: smooth ? "smooth" : "auto",
    });
    if (scrollEndTimer) clearTimeout(scrollEndTimer);
    // Safari 旧版本没有 scrollend：用兜底定时器恢复
    scrollEndTimer = setTimeout(endProgrammaticScroll, 640);
    banner.addEventListener("scrollend", endProgrammaticScroll, { once: true });
  };

  items.forEach((item, index) => {
    item.addEventListener("mouseenter", () => select(index));
    item.addEventListener("focusin", () => select(index));
  });
  banners.forEach((item, index) => {
    // 记录本次交互的指针类型：触摸屏上「第一下只切换、第二下才跳转」，
    // 鼠标/触控笔则直接跳转。（pointerdown 用捕获阶段，确保早于 click 拿到类型）
    let pointerType = "";
    item.addEventListener(
      "pointerdown",
      (event) => (pointerType = event.pointerType),
      true
    );
    item.addEventListener("click", (event) => {
      const link = item.dataset.link;
      if (!link) return;
      // 点击落在左右箭头/指示器上时不处理（它们有各自的 handler）
      if (event.target.closest(".home-center-arrow, .home-center-indicator")) return;

      const isTouch = pointerType === "touch";
      pointerType = "";
      if (isTouch && window.innerWidth <= 768) {
        if (activeIndex === index) {
          navigate(link, event);
        } else {
          event.preventDefault();
          select(index);
          scrollToIndex(index);
        }
      } else {
        navigate(link, event);
      }
    });
    item.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        navigate(item.dataset.link, event);
      }
    });
  });
  indicators.forEach((indicator, index) => {
    indicator.addEventListener("click", (event) => {
      event.preventDefault();
      select(index);
      scrollToIndex(index);
    });
  });
  // 左右箭头：循环切换（select() 内部会 resetAutoPlay 重置自动轮播计时）
  [
    [container.querySelector(".home-center-arrow-prev"), -1],
    [container.querySelector(".home-center-arrow-next"), 1],
  ].forEach(([btn, step]) => {
    if (!btn || banners.length < 2) return;
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const nextIndex = (activeIndex + step + banners.length) % banners.length;
      select(nextIndex);
      scrollToIndex(nextIndex);
    });
  });
  banner.addEventListener(
    "scroll",
    () => {
      // 程序化滚动期间不响应：避免 scrollLeft 取整得到旧索引后反复 select() 造成抖动
      if (programmaticScroll) return;
      cancelAnimationFrame(scrollFrame);
      scrollFrame = requestAnimationFrame(() => {
        if (window.innerWidth > 768 || !banner.clientWidth) return;
        select(Math.round(banner.scrollLeft / banner.clientWidth));
      });
    },
    { passive: true }
  );
  container.addEventListener("mouseenter", () => {
    isHovering = true;
    stopAutoPlay();
  });
  container.addEventListener("mouseleave", () => {
    isHovering = false;
    resetAutoPlay();
  });
  document.addEventListener("visibilitychange", () => {
    isVisible = !document.hidden;
    if (isVisible) {
      resetAutoPlay();
    } else {
      stopAutoPlay();
    }
  });
  select(0);
  startAutoPlay();
  banners.forEach((item, index) => {
    if (item.dataset.color) return;
    const image = item.querySelector(".home-center-cover-img");
    if (!image) return;
    if (image.complete && image.naturalWidth) {
      extractItemColor(index, image);
    } else {
      image.addEventListener("load", () => extractItemColor(index, image), {
        once: true,
      });
    }
  });

  // 跨越 768px 断点时保持轮播图状态同步，避免图片和文字不一致
  let lastWidthOver768 = window.innerWidth > 768;
  window.addEventListener("resize", () => {
    const nowOver768 = window.innerWidth > 768;
    if (nowOver768 === lastWidthOver768) return;
    lastWidthOver768 = nowOver768;
    if (!nowOver768 && banner.clientWidth) {
      banner.scrollTo({ left: banner.clientWidth * activeIndex, behavior: "instant" });
    } else if (nowOver768) {
      select(activeIndex);
    }
  });
};

const initTooltip = () => {
  const tooltip =
    document.querySelector(".custom-tooltip") ||
    document.body.appendChild(
      Object.assign(document.createElement("div"), {
        className: "custom-tooltip",
      })
    );

  tooltip.style.opacity = "0";
  tooltip.style.backdropFilter = "none";
  if (!window.matchMedia("(hover: hover)").matches) return;

  const rootFontSize = parseFloat(
    getComputedStyle(document.documentElement).fontSize
  );

  document.querySelectorAll("[heotip]").forEach((element) => {
    if (element.dataset.tooltipInitialized === "true") return;
    element.dataset.tooltipInitialized = "true";

    element.addEventListener("mouseenter", () => {
      if (window.innerWidth <= 768 && element.closest("#sidebar-menus")) return;
      tooltip.textContent = element.getAttribute("heotip");
      tooltip.style.left = "0";
      tooltip.style.top = "0";
      tooltip.style.backdropFilter = "blur(10px)";
      tooltip.style.opacity = "1";

      const targetRect = element.getBoundingClientRect();
      const tooltipRect = tooltip.getBoundingClientRect();
      const gap = 10;
      const maxLeft = window.innerWidth - tooltipRect.width - rootFontSize;
      const centeredLeft =
        targetRect.left + (targetRect.width - tooltipRect.width) / 2;
      const left = Math.max(rootFontSize, Math.min(centeredLeft, maxLeft));
      const preferredTop =
        targetRect.top >= tooltipRect.height + gap
          ? targetRect.top - tooltipRect.height - gap
          : targetRect.bottom + gap;
      const maxTop = window.innerHeight - tooltipRect.height - rootFontSize;
      const top = Math.max(rootFontSize, Math.min(preferredTop, maxTop));

      tooltip.style.left = `${left}px`;
      tooltip.style.top = `${top}px`;
    });

    element.addEventListener("mouseleave", () => {
      tooltip.style.backdropFilter = "none";
      tooltip.style.opacity = "0";
    });
  });
};

const initObserver = () => {
  const commentElement = document.getElementById("post-comment");
  const paginationElement = document.getElementById("pagination");
  const commentBarrageElement = document.querySelector(".comment-barrage");
  const nextPostFloatElement = document.getElementById("next-post-float");

  if (commentElement) {
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        // 控制旧的 pagination 显示/隐藏（如果存在）
        if (paginationElement) {
          paginationElement.classList.toggle("show-window", entry.isIntersecting);
        }
        // 控制浮动下一篇按钮的显示/隐藏
        if (nextPostFloatElement) {
          nextPostFloatElement.classList.toggle("show", entry.isIntersecting);
        }
        if (Solitude.config.comment?.commentBarrage && commentBarrageElement) {
          commentBarrageElement.style.bottom = entry.isIntersecting
            ? "-200px"
            : "0px";
        }
      });
    });
    observer.observe(commentElement);
    lifecycle.add(() => observer.disconnect());
  }
};

const addCopyright = () => {
  if (!Solitude.config.copyright) return;
  const { limit, author, link, source, info } = Solitude.config.copyright;

  document.body.addEventListener("copy", (e) => {
    e.preventDefault();
    const copyText = window.getSelection().toString();
    const text =
      copyText.length > limit
        ? `${copyText}\n\n${author}\n${link}${window.location.href}\n${source}\n${info}`
        : copyText;
    e.clipboardData.setData("text", text);
  });
};

const asideStatus = () => {
  const status = Solitude.saveToLocal.get("aside-status");
  document.documentElement.classList.toggle("hide-aside", status === "hide");
};

// 浏览器地址栏 / PWA 状态栏配色随「是否在页面顶部」切换。
// 性能要点：原实现被 handleScroll 在【每个 rAF 帧】调用，内部执行
//   getComputedStyle(document.documentElement).getPropertyValue(...)
// 读取根元素的自定义属性会强制全站样式重算（style recalc），
// 与滚动叠加时会让主线程彻底饱和 —— 这正是"滚动割裂 + 下方内容延迟绘制"的元凶。
// 改后：用状态位记忆「顶部 / 已滚动」，只有跨过边界那次才读一次计算样式。
let themeColorState = null;
let themeColorMetas = null;

function getThemeColorMetas() {
  if (!themeColorMetas || !themeColorMetas.themeColor?.isConnected) {
    themeColorMetas = {
      themeColor: document.querySelector('meta[name="theme-color"]'),
      apple: document.querySelector(
        'meta[name="apple-mobile-web-app-status-bar-style"]'
      ),
    };
  }
  return themeColorMetas;
}

// 深色/浅色切换、PJAX 切页后调用，使下一次滚动重新应用正确颜色
function resetThemeColorState() {
  themeColorState = null;
  themeColorMetas = null;
}

function initThemeColor() {
  const currentTop = window.scrollY || document.documentElement.scrollTop;
  const state = currentTop > 0 ? "scrolled" : "top";
  if (state === themeColorState) return;
  themeColorState = state;
  const themeColor =
    state === "scrolled"
      ? "--efu-card-bg"
      : Solitude.page.is_post
      ? "--efu-cover-main"
      : "--efu-background";
  applyThemeColor(
    getComputedStyle(document.documentElement).getPropertyValue(themeColor)
  );
}

Solitude.initThemeColor = initThemeColor;

function applyThemeColor(color) {
  const metas = getThemeColorMetas();
  metas.themeColor?.setAttribute("content", color);
  metas.apple?.setAttribute("content", color);
  if (window.matchMedia("(display-mode: standalone)").matches) {
    document.body.style.backgroundColor = color;
  }
}

const handleThemeChange = (mode) => {
  // 主题变量已变化，重置状态位并立刻按当前位置重新应用一次
  resetThemeColorState();
  initThemeColor();
  const themeChange = window.globalFn?.themeChange || {};
  Object.values(themeChange).forEach((fn) => fn(mode));
  lifecycle.emit("themeChange", { mode });
};

const actions = {
  lastWittyWord: "",
  wasPageHidden: false,
  musicPlaying: false,
  randomPost() {
    const posts = Solitude.config.random_posts || [];
    if (!posts.length) return;
    Solitude.navigate(`${Solitude.config.root}${posts[Solitude.randomNum(posts.length)]}`);
  },
  noop() {},
  navigateTo(url) {
    Solitude.navigate(url);
  },
  openExternal(url) {
    if (url) window.open(url, "_blank", "noopener");
  },
  toggleTargetClass(target, event, element) {
    const selector = target || element?.dataset.solitudeTarget;
    const className = element?.dataset.solitudeClass || "show";
    document.querySelector(selector)?.classList.toggle(className);
  },
  setTargetClass(target, event, element) {
    const selector = target || element?.dataset.solitudeTarget;
    const className = element?.dataset.solitudeClass || "show";
    const enabled = element?.dataset.solitudeEnabled !== "false";
    document
      .querySelectorAll(selector)
      .forEach((item) => item.classList.toggle(className, enabled));
  },
  showReward() {
    document
      .querySelectorAll(".reward-main")
      .forEach((item) => { item.style.display = "flex"; });
    const quitBox = document.getElementById("quit-box");
    if (quitBox) quitBox.style.display = "flex";
  },
  hideReward() {
    document
      .querySelectorAll(".reward-main")
      .forEach((item) => { item.style.display = "none"; });
    const quitBox = document.getElementById("quit-box");
    if (quitBox) quitBox.style.display = "none";
  },
  runConfiguredAction(command) {
    const source = String(command || "").trim().replace(/;$/, "");
    const call = source.match(/^(?:Solitude\.)?([A-Za-z_$][\w$]*)\(\)$/);
    if (call && typeof Solitude[call[1]] === "function") {
      Solitude[call[1]]();
    } else {
      const navigation = source.match(/^(?:pjax\.loadUrl|Solitude\.navigate)\((['"])(.*?)\1\)$/);
      if (navigation) Solitude.navigate(navigation[2]);
    }
    Solitude.hideRightMenu?.();
  },
  scrollTo(elementId) {
    const targetElement = document.getElementById(elementId);
    if (targetElement) {
      const targetPosition =
        targetElement.getBoundingClientRect().top + window.pageYOffset - 80;
      window.scroll({ top: targetPosition, behavior: "smooth" });
    }
  },
  syncMusicState(isPlaying) {
    const $music = document.getElementById("nav-music");
    const $console = document.getElementById("consoleMusic");
    this.musicPlaying = Boolean(isPlaying);

    $music?.classList.toggle("playing", this.musicPlaying);
    $music?.classList.toggle("stretch", this.musicPlaying);
    $console?.classList.toggle("on", this.musicPlaying);

    if (Solitude.rightMenu?.menuItems?.music?.[0]) {
      const $rmText = document.querySelector("#menu-music-toggle span");
      const $rmIcon = document.querySelector("#menu-music-toggle i");
      if ($rmText) {
        const label = this.musicPlaying
          ? Solitude.config.right_menu.music.stop
          : Solitude.config.right_menu.music.start;
        Solitude.rightMenu.setLabel($rmText, label);
      }
      if ($rmIcon) {
        $rmIcon.className = `solitude fas ${this.musicPlaying ? "fa-pause" : "fa-play"}`;
      }
    }
  },
  musicBind() {
    const $meting = document.querySelector("#nav-music meting-js");
    const aplayer = $meting?.aplayer;
    if (!aplayer) {
      this.isMusicBind = false;
      return null;
    }

    this.isMusicBind = true;
    if (!aplayer.solitudeCapsuleBound) {
      aplayer.on("play", () => this.syncMusicState(true));
      aplayer.on("pause", () => this.syncMusicState(false));
      aplayer.on("ended", () => this.syncMusicState(false));
      aplayer.on("loadeddata", () => {
        applyMusicCoverColor();
        this.syncMusicState(Boolean(aplayer.audio && !aplayer.audio.paused));
      });
      // 换歌：APlayer 会异步替换 .aplayer-pic 的背景图，稍等一拍再重新取色
      aplayer.on("listswitch", () => {
        setTimeout(applyMusicCoverColor, 120);
      });
      aplayer.solitudeCapsuleBound = true;
    }

    this.syncMusicState(Boolean(aplayer.audio && !aplayer.audio.paused));
    return aplayer;
  },
  handleMusicClick(event) {
    if (event.target?.closest?.(".music-control-btn")) return;
    if (!this.musicPlaying) this.musicToggle();
  },
  musicToggle(isMeting = true) {
    const aplayer = this.musicBind();
    if (!aplayer) return;

    const shouldPlay = Boolean(aplayer.audio?.paused);
    if (!isMeting) {
      this.syncMusicState(shouldPlay);
      return;
    }

    shouldPlay ? aplayer.play() : aplayer.pause();
  },
  musicSkipBack() {
    document.querySelector("#nav-music meting-js")?.aplayer?.skipBack();
  },
  musicSkipForward() {
    document.querySelector("#nav-music meting-js")?.aplayer?.skipForward();
  },
  switchCommentBarrage() {
    const commentBarrageElement = document.querySelector(".comment-barrage");
    const consoleCommentBarrage = document.querySelector(
      "#consoleCommentBarrage"
    );
    if (!commentBarrageElement) return;

    const isDisplayed =
      window.getComputedStyle(commentBarrageElement).display === "flex";
    commentBarrageElement.style.display = isDisplayed ? "none" : "flex";
    consoleCommentBarrage?.classList.toggle("on", !isDisplayed);
    Solitude.saveToLocal.set("commentBarrageSwitch", !isDisplayed, 0.2);
    if (Solitude.rightMenu?.menuItems.barrage) {
      Solitude.rightMenu.barrage(isDisplayed);
    }
  },
  switchHideAside() {
    const htmlClassList = document.documentElement.classList;
    const consoleHideAside = document.querySelector("#consoleHideAside");
    const isHideAside = htmlClassList.contains("hide-aside");
    Solitude.saveToLocal.set("aside-status", isHideAside ? "show" : "hide", 1);
    htmlClassList.toggle("hide-aside");
    consoleHideAside.classList.toggle("on", !isHideAside);
  },
  switchKeyboard() {
    this.sco_keyboards = !this.sco_keyboards;
    const consoleKeyboard = document.querySelector("#consoleKeyboard");
    const keyboardFunction = this.sco_keyboards ? openKeyboard : closeKeyboard;
    consoleKeyboard?.classList.toggle("on", this.sco_keyboards);
    keyboardFunction();
    localStorage.setItem("keyboard", this.sco_keyboards);
    document.getElementById("keyboard-tips")?.classList.remove("show");
  },
  initConsoleState() {
    const consoleEl = document.getElementById("console");
    if (!consoleEl) return;

    const isDark = document.documentElement.getAttribute("data-theme") === "dark";
    consoleEl
      .querySelector(".console-btn-item .darkmode_switchbutton")
      ?.closest(".console-btn-item")
      ?.classList.toggle("on", isDark);

    const consoleHideAside = document.querySelector("#consoleHideAside");
    if (consoleHideAside) {
      consoleHideAside.classList.toggle(
        "on",
        document.documentElement.classList.contains("hide-aside")
      );
    }

    const consoleKeyboard = document.querySelector("#consoleKeyboard");
    if (consoleKeyboard) {
      const keyboardOn = localStorage.getItem("keyboard") === "true";
      this.sco_keyboards = keyboardOn;
      consoleKeyboard.classList.toggle("on", keyboardOn);
    }

    const consoleMusic = document.querySelector("#consoleMusic");
    if (consoleMusic) {
      const $meting = document.querySelector("#nav-music meting-js");
      const aplayer = $meting?.aplayer;
      const musicOn = aplayer ? Boolean(aplayer.audio && !aplayer.audio.paused) : false;
      this.musicPlaying = musicOn;
      consoleMusic.classList.toggle("on", musicOn);
    }

    const consoleCommentBarrage = document.querySelector("#consoleCommentBarrage");
    if (consoleCommentBarrage) {
      const barrageEl = document.querySelector(".comment-barrage");
      const barrageOn = barrageEl
        ? window.getComputedStyle(barrageEl).display !== "none"
        : Solitude.saveToLocal.get("commentBarrageSwitch") !== false;
      consoleCommentBarrage.classList.toggle("on", barrageOn);
    }

    if (!consoleEl.dataset.solitudeLinkCloseBound) {
      consoleEl.dataset.solitudeLinkCloseBound = "true";
      consoleEl.addEventListener("click", (event) => {
        if (!consoleEl.classList.contains("show")) return;

        const link = event.target.closest("a[href]");
        if (link) {
          const href = (link.getAttribute("href") || "").trim();
          if (
            href &&
            !href.startsWith("#") &&
            !href.startsWith("javascript:") &&
            !href.startsWith("mailto:") &&
            !href.startsWith("tel:") &&
            !href.startsWith("sms:")
          ) {
            Solitude.hideConsole();
            return;
          }
        }

        const navEl = event.target.closest("[data-solitude-url]");
        if (navEl) {
          Solitude.hideConsole();
        }
      });
    }
  },
  changeWittyWord() {
    const greetings = Solitude.config.aside.witty_words || [];
    if (greetings.length === 0) {
      document.getElementById("sayhi").textContent = "Solitude";
      this.lastWittyWord = null;
      return;
    }
    const greetingElement = document.getElementById("sayhi");
    let randomGreeting;
    if (greetings.length === 1) {
      randomGreeting = greetings[0];
    } else {
      do {
        randomGreeting = greetings[Math.floor(Math.random() * greetings.length)];
      } while (randomGreeting === this.lastWittyWord);
    }
    greetingElement.textContent = randomGreeting;
    this.lastWittyWord = randomGreeting;
  },
  switchDarkMode() {
    const isDarkMode =
      document.documentElement.getAttribute("data-theme") === "dark";
    const newMode = isDarkMode ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", newMode);
    Solitude.saveToLocal.set("theme", newMode, 0.02);
    Solitude.snackbarShow(Solitude.config.lang.theme[newMode], false, 2000);
    if (Solitude.rightMenu) {
      Solitude.rightMenu.mode(!isDarkMode);
      Solitude.rightMenu.hideRightMenu();
    }
    handleThemeChange(newMode);
    document
      .querySelector("#console .console-btn-item .darkmode_switchbutton")
      ?.closest(".console-btn-item")
      ?.classList.toggle("on", newMode === "dark");
  },
  hideTodayCard: () =>
    document.getElementById("todayCard").classList.add("hide"),
  toTop: () => Solitude.scrollToDest(0),
  showConsole() {
    const consoleElement = document.getElementById("console");
    if (!consoleElement || consoleElement.classList.contains("show")) return;

    const header = document.getElementById("page-header");
    if (header) {
      // 清理可能残留的关闭过渡类（快速连续开关时 hideConsole 的 700ms 定时器还没跑完）
      header.classList.remove("console-settling");
      // 强制进入「下滑后 nav 显示」状态，让三颗胶囊都使用已有的玻璃样式
      header.classList.add("nav-fixed", "nav-visible", "console-open");
    }

    consoleElement.classList.add("show");
    document
      .querySelector("#nav-console .console_switchbutton")
      ?.classList.add("console-open");
  },
  hideConsole() {
    const consoleElement = document.getElementById("console");
    if (!consoleElement?.classList.contains("show")) return;
    // 防止动画过程中重复触发
    if (consoleElement.classList.contains("closing")) return;

    // 保留 .show 与 header.console-open，叠加 .closing 触发「关闭动画」。
    // 关键：console-open 必须在动画期间保留——它让 #nav 的 z-index 高于中控台
    // 浮层，否则 nav 会掉到浮层之下，关闭过程中胶囊被浮层遮住、关闭后才突然显示。
    // 动画结束后再移除显示态并恢复页面顶部的判定。
    consoleElement.classList.add("closing");
    document
      .querySelector("#nav-console .console_switchbutton")
      ?.classList.remove("console-open");

    // 第 74 轮：让 nav 的「视觉归位」与浮层淡出**同时开始、同时结束**。
    // 旧实现把 console-open 一直留到 700ms 后一次性摘除：那时浮层早已散尽，
    // nav 才突然从「页面标题胶囊」弹回「中间菜单胶囊」，观感就是背景/导航猛地一跳。
    // 现在把 console-open 的两个职责拆开：
    //   · console-open   —— 决定 #page-name / .menus_items 显隐，立刻释放，
    //                       header.styl 已有的 .3s 过渡随即启动；
    //   · console-settling —— 只接管 #nav 的 z-index，保证关闭动画期间
    //                       nav 仍浮在浮层之上（否则胶囊会被浮层盖住）。
    const header = document.getElementById("page-header");
    if (header) {
      header.classList.add("console-settling");
      header.classList.remove("console-open");
    }

    window.setTimeout(() => {
      consoleElement.classList.remove("show", "closing");
      document.getElementById("page-header")?.classList.remove("console-settling");
      // 关闭后根据当前滚动位置重新判定顶部/下滑状态，恢复 nav 胶囊的正确显隐
      window.dispatchEvent(new Event("scroll"));
    }, 700);
  },
  toggleConsole() {
    const consoleElement = document.getElementById("console");
    if (consoleElement?.classList.contains("show")) {
      this.hideConsole();
    } else {
      this.showConsole();
    }
  },
  onConsoleCardGroupClick(event) {
    if (event.target.closest?.(".console-card")) return;
    this.hideConsole();
  },
  onNavBlankClickCloseConsole(event) {
    if (!document.getElementById("console")?.classList.contains("show")) return;
    // 控制台切换按钮本身只负责开关，不在这里关闭
    if (event.target.closest?.("#nav-console, .console_switchbutton")) return;
    // 点击 nav 内的任意交互元素（链接、按钮、菜单、分组、右侧图标等）都关闭中控台
    if (
      event.target.closest?.(
        "a, button, .back-home-button, .menus_item, #page-name, #toggle-menu, .nav-button"
      )
    ) {
      this.hideConsole();
      return;
    }
    // 点击 nav 空白处也关闭
    this.hideConsole();
  },
  refreshWaterFall() {
    const allElements = [...document.querySelectorAll(".waterfall")];
    const elements = allElements.filter(
      (element) => element.dataset.solitudeWaterfall !== "true"
    );
    if (!elements.length) return;
    elements.forEach((element) => {
      element.dataset.solitudeWaterfall = "true";
    });

    const timers = new Set();
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          observer.unobserve(entry.target);
          const timer = setTimeout(() => {
            timers.delete(timer);
            if (!entry.target.isConnected) return;
            waterfall(entry.target).then(() => {
              if (entry.target.isConnected) entry.target.classList.add("show");
            });
          }, 300);
          timers.add(timer);
        }
      });
    });
    elements.forEach((element) => observer.observe(element));
    lifecycle.add(() => {
      observer.disconnect();
      timers.forEach(clearTimeout);
    });
  },
  addRuntime() {
    // ★ 建站天数容器的根因（2026-09-25）：
    //   .webinfo 这份 DOM 在页面上存在**两份** —— ① 窄屏抽屉菜单 #sidebar-menus 内、
    //   ② 桌面端侧边栏 #aside-content 内（asideAllInfo → asideWebInfo）。两份的 id 都是
    //   #runtimeshow，而 getElementById 只返回**文档里第一个**匹配项，也就是抽屉菜单那份。
    //   抽屉菜单在桌面端是 display:none 的 → 看起来就是「建站天数永远是空的」。
    //   这里和 site-stats.js 一样改用 querySelectorAll('[id="..."]')，两份一起填。
    const nodes = document.querySelectorAll('[id="runtimeshow"]');
    if (!nodes.length || !Solitude.config.runtime) return;
    const days =
      Solitude.timeDiff(new Date(Solitude.config.runtime), new Date()) +
      Solitude.config.lang.day;
    nodes.forEach((el) => { el.innerText = days; });
  },
  toTalk(txt, event, element) {
    // ★★★ 选择器顺序即优先级。
    //   `#cs-editor` 必须排第一：本站评论区已由自建系统（CF Worker + D1）接管，
    //   Waline / Valine / Artalk 的编辑器**在页面上根本不存在**。
    //   旧列表里没有它 ⇒ 循环一个都没命中 ⇒ 直接走 `if (!filledEl)` 分支，
    //   只弹一句「请先输入内容」的提示，编辑器**永远填不进去**。
    //   这就是「essay 页点短文右下角的评论按钮无法引用」「右键『引用到评论』无效」
    //   两条反馈的**同一个根因**。
    const inputs = [
      "#cs-editor",
      ".wl-editor",
      "#wl-edit",
      ".el-textarea__inner",
      "#veditor",
      ".atk-textarea",
    ];
    let filledEl = null;
    const quote = "> " + String(txt == null ? "" : txt).replace(/\n/g, "\n> ") + "\n";
    for (const selector of inputs) {
      const el = document.querySelector(selector);
      if (!el) continue;
      // ★ 已有内容时**追加**引用，而不是覆盖 ——
      //   用户可能先写了两句再回头引用一段短文/一张图，覆盖会静默毁掉他的输入。
      //   空框时结果与原来的「直接赋值」完全一致。
      const existing = typeof el.value === "string" ? el.value : "";
      el.value = existing
        ? existing.replace(/\s*$/, "") + "\n\n" + quote
        : quote;
      el.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
      filledEl = el;
      break;
    }
    if (!filledEl) {
      Solitude.snackbarShow(Solitude.config.lang.totalk, false, 2000);
      return;
    }

    // 滚动目标：Waline 是 #post-comment；自建评论系统是 #comment-system
    // （旧代码只认前者 ⇒ 自建评论下即使填进去了也不会滚到输入框，用户以为没生效）。
    const scrollAnchor =
      document.getElementById("post-comment") ||
      document.getElementById("comment-system") ||
      (filledEl.closest && filledEl.closest("#comment-system, .cs-form, form"));
    if (scrollAnchor) {
      Solitude.scrollToDest(Solitude.getEleTop(scrollAnchor), 300);
    }
    filledEl.focus();
    const len = filledEl.value.length;
    if (typeof filledEl.setSelectionRange === "function") {
      filledEl.setSelectionRange(len, len);
    }

    const isFromBber = element && element.closest && element.closest(".bber-reply");
    if (isFromBber) {
      this.showQuoteToast(filledEl, Solitude.config.lang.totalk_bber || "已引用短文内容");
    } else {
      Solitude.snackbarShow(Solitude.config.lang.totalk, false, 2000);
    }
  },
  showQuoteToast(targetEl, text) {
    let toast = document.querySelector(".bber-quote-toast");
    if (toast) toast.remove();

    toast = document.createElement("div");
    toast.className = "bber-quote-toast";
    toast.textContent = text;
    document.body.appendChild(toast);

    const rect = targetEl.getBoundingClientRect();
    const toastRect = toast.getBoundingClientRect();
    const gap = 12;
    let left = rect.left + (rect.width - toastRect.width) / 2 + window.scrollX;
    let top = rect.top + window.scrollY - toastRect.height - gap;

    const minLeft = 12;
    const maxLeft = document.documentElement.clientWidth - toastRect.width - 12;
    left = Math.max(minLeft, Math.min(left, maxLeft));
    if (top < window.scrollY + 12) {
      top = rect.bottom + window.scrollY + gap;
    }

    toast.style.left = `${left}px`;
    toast.style.top = `${top}px`;
    toast.classList.add("show");

    setTimeout(() => {
      toast.classList.remove("show");
      setTimeout(() => toast.remove(), 300);
    }, 2000);
  },

  initbbtalk() {
    const bberTalkElement = document.querySelector("#bber-talk");
    const container = document.querySelector("#bbtalk");
    if (!bberTalkElement || !container || container.swiper) return;
    if (typeof Swiper === "undefined") {
      setTimeout(() => Solitude.initbbtalk(), 120);
      return;
    }
    new Swiper(container, {
      direction: "vertical",
      loop: true,
      speed: 650,
      autoplay: {
        delay: 3000,
        disableOnInteraction: false,
      },
    });
  },
  addPhotoFigcaption() {
    document
      .querySelectorAll(".article-container img:not(.gallery-item img)")
      .forEach((image) => {
        const captionText = image.getAttribute("alt");
        if (captionText) {
          image.insertAdjacentHTML(
            "afterend",
            `<div class="img-alt is-center">${Solitude.escapeHtml(
              captionText
            )}</div>`
          );
        }
      });
  },
  scrollToComment: () =>
    Solitude.scrollToDest(
      Solitude.getEleTop(document.getElementById("post-comment")),
      300
    ),
  setTimeState() {
    const el = document.getElementById("sayhi");
    if (el) {
      const hours = new Date().getHours();
      const lang = Solitude.config.aside.state;

      const localData = getLocalData([
        "twikoo",
        "WALINE_USER_META",
        "WALINE_USER",
        "_v_Cache_Meta",
        "ArtalkUser",
      ]);

      function getLocalData(keys) {
        for (let key of keys) {
          const data = localStorage.getItem(key);
          if (data) {
            try {
              return JSON.parse(data);
            } catch (error) {
              localStorage.removeItem(key);
            }
          }
        }
        return null;
      }
      const nick = localData ? localData.nick || localData.display_name : null;

      const prefix = this.wasPageHidden
        ? Solitude.config.aside.witty_comment.back + nick
        : Solitude.config.aside.witty_comment.prefix + nick;

      const greetings = [
        { start: 0, end: 5, text: nick ? prefix : lang.goodnight },
        { start: 6, end: 10, text: nick ? prefix : lang.morning },
        { start: 11, end: 14, text: nick ? prefix : lang.noon },
        { start: 15, end: 18, text: nick ? prefix : lang.afternoon },
        { start: 19, end: 24, text: nick ? prefix : lang.night },
      ];
      const greeting = greetings.find(
        (g) => hours >= g.start && hours <= g.end
      );
      el.innerText = greeting.text;
    }
  },
  tagPageActive() {
    const decodedPath = decodeURIComponent(window.location.pathname);
    const isTagPage = /\/tags\/.*?\//.test(decodedPath);
    if (isTagPage) {
      const tag = decodedPath.split("/").slice(-2, -1)[0];
      const tagElement = document.getElementById(tag);
      if (tagElement) {
        document.querySelectorAll("a.select").forEach((link) => {
          link.classList.remove("select");
        });
        tagElement.classList.add("select");
      }
    }
  },
  categoriesBarActive() {
    const categoryBar = document.querySelector("#category-bar");
    const currentPath = decodeURIComponent(window.location.pathname);
    // 「推荐」按钮：主页第一页 + 分页（/page/2/、/page/3/…）都算主页，保持高亮
    const isHomePage =
      currentPath === Solitude.config.root ||
      /\/page\/\d+\/?$/.test(currentPath);
    if (categoryBar) {
      // ★ 2026-09-25 修：「全部文章」/「归档」高亮时不进 Pjax 循环
      //   根因：模板里的 `#archives` 项是按 is_archive() 渲染 select 的，而
      //   「全部文章」菜单指向 /posts/（= theme.page.archives:0 的归档页副本）。
      //   这里原先用 `currentPath.split("/").slice(-2,-1)[0]` 当 id 去 getElementById，
      //   /posts/ 得到 "posts" —— 页面上根本没有 id="posts"，于是：
      //     ① forEach 先把模板渲染出来的 select 全删掉；
      //     ② activeItem 为 null → 不补回来 → 「全部文章」的高亮消失。
      //   这就是「有的时候（渲染瞬间有、JS 跑完就没了）没有高亮」的原因。
      //   改为：按「已知的活动项候选项」逐个试，命中即选中，比硬编码 path→id 稳。
      const resolveActiveItemId = () => {
        if (isHomePage) return "category-bar-home";
        // 归档类页面（/archives/、/posts/、/page/N/ 等）统一高亮「全部文章」项
        const isArchiveLike =
          /\/archives\/?$/.test(currentPath) ||
          /\/posts\/?$/.test(currentPath) ||
          /^\/archives\//.test(currentPath) ||
          /^\/posts\//.test(currentPath);
        if (isArchiveLike) return "archives";
        // /hot/ 页
        if (/\/hot\/?$/.test(currentPath)) return "category-bar-hot";
        // 其余（分类页 /categories/xxx/、标签页等）按倒数第二段取分类名
        return currentPath.split("/").slice(-2, -1)[0];
      };

      const categoryItems = categoryBar.querySelectorAll(".category-bar-item");
      const activeItemId = resolveActiveItemId();
      let activeItem = document.getElementById(activeItemId);
      // 兜底：id 取不到时，尝试用「链接 href 与当前路径同源同路径」的项来定位
      if (!activeItem) {
        const normalized = currentPath.replace(/\/+$/, "") || "/";
        activeItem = [...categoryItems].find((item) => {
          const link = item.querySelector("a");
          if (!link) return false;
          try {
            const url = new URL(link.getAttribute("href"), window.location.href);
            return url.pathname.replace(/\/+$/, "") === normalized ||
                   url.pathname.replace(/\/+$/, "") === "/archives" && normalized === "/posts";
          } catch (error) {
            return false;
          }
        }) || null;
      }

      categoryItems.forEach((item) => item.classList.toggle("select", item === activeItem));
    }
  },
  scrollCategoryBarToRight() {
    const scrollBar = document.getElementById("category-bar-items");
    const nextElement = document.getElementById("category-bar-next");
    if (scrollBar) {
      const isScrollBarAtEnd = () =>
        scrollBar.scrollLeft + scrollBar.clientWidth >=
        scrollBar.scrollWidth - 8;
      const scroll = () => {
        scrollBar.scroll({
          left: isScrollBarAtEnd() ? 0 : scrollBar.clientWidth,
          behavior: "smooth",
        });
      };
      if (scrollBar.dataset.solitudeScrollBound !== "true") {
        scrollBar.dataset.solitudeScrollBound = "true";
        lifecycle.listen(scrollBar, "scroll", () => {
          clearTimeout(this.timeoutId);
          this.timeoutId = setTimeout(() => {
            if (nextElement) {
              nextElement.style.transform = isScrollBarAtEnd()
                ? "rotate(180deg)"
                : "";
            }
          }, 150);
        }, { passive: true });
      }
      scroll();
    }
  },
  openAllTags() {
    document
      .querySelectorAll(".card-allinfo .card-tag-cloud")
      .forEach((tagCloudElement) => tagCloudElement.classList.add("all-tags"));
    document.getElementById("more-tags-btn")?.remove();
  },
  listenToPageInputPress() {
    const toGroup = document.querySelector(".toPageGroup");
    const pageText = document.getElementById("toPageText");
    if (!pageText) return;
    const pageButton = document.getElementById("toPageButton");
    const pageNumbers = document.querySelectorAll(".page-number");
    const lastPageNumber = +(pageNumbers[pageNumbers.length - 1]?.textContent || 1);
    if (lastPageNumber === 1) {
      if (toGroup) toGroup.style.display = "none";
      return;
    }
    lifecycle.listen(pageText, "keydown", (event) => {
      if (event.key === "Enter") {
        Solitude.toPage();
        Solitude.navigate(pageButton.href);
      }
    });
    lifecycle.listen(pageText, "input", () => {
      pageText.value = pageText.value.replace(/[^0-9]/g, "");
      if (pageText.value === "0") pageText.value = "";
      pageButton.classList.toggle(
        "haveValue",
        pageText.value !== "" && pageText.value !== "0"
      );
      if (+pageText.value > lastPageNumber) {
        pageText.value = lastPageNumber;
      }
    });
  },
  addNavBackgroundInit() {
    const scrollTop = document.documentElement.scrollTop;
    if (scrollTop !== 0) {
      document
        .getElementById("page-header")
        .classList.add("nav-fixed", "nav-visible");
    }
  },
  toPage() {
    const pageNumbers = document.querySelectorAll(".page-number");
    const maxPageNumber = parseInt(
      pageNumbers[pageNumbers.length - 1].innerHTML
    );
    const inputElement = document.getElementById("toPageText");
    const inputPageNumber = parseInt(inputElement.value);
    document.getElementById("toPageButton").href =
      !isNaN(inputPageNumber) &&
      inputPageNumber <= maxPageNumber &&
      inputPageNumber > 1
        ? window.location.href.replace(/\/page\/\d+\/$/, "/") +
          "page/" +
          inputPageNumber +
          "/"
        : "/";
  },
  owoBig(owoSelector) {
    let owoBig = document.getElementById("owo-big");
    if (!owoBig) {
      owoBig = document.createElement("div");
      owoBig.id = "owo-big";
      document.body.appendChild(owoBig);
    }
    const showOwoBig = (event) => {
      const target = event.target;
      const owoItem = target.closest(owoSelector.item);
      if (owoItem && target.closest(owoSelector.body)) {
        const imgSrc = owoItem.querySelector("img")?.src;
        if (imgSrc) {
          owoBig.innerHTML = `<img src="${imgSrc}" style="max-width: 100%; height: auto;">`;
          owoBig.style.display = "block";
          positionOwoBig(owoItem);
        }
      }
    };
    const hideOwoBig = (event) => {
      if (
        event.target.closest(owoSelector.item) &&
        event.target.closest(owoSelector.body)
      ) {
        owoBig.style.display = "none";
      }
    };
    const positionOwoBig = (owoItem) => {
      const itemRect = owoItem.getBoundingClientRect();
      owoBig.style.left = `${itemRect.left - owoBig.offsetWidth / 4}px`;
      owoBig.style.top = `${itemRect.top}px`;
    };
    lifecycle.listen(document, "mouseover", showOwoBig);
    lifecycle.listen(document, "mouseout", hideOwoBig);
  },
  changeTimeFormat(selector) {
    selector.forEach((item) => {
      const timeVal = item.getAttribute("datetime");
      item.textContent = Solitude.diffDate(timeVal, true);
      item.style.display = "inline";
    });
  },
  switchComments() {
    const switchBtn = document.getElementById("switch-btn");
    if (!switchBtn) return;
    let switchDone = false;
    const commentContainer = document.getElementById("post-comment");
    const handleSwitchBtn = () => {
      commentContainer.classList.toggle("move");
      if (!switchDone && typeof loadTwoComment === "function") {
        switchDone = true;
        loadTwoComment();
      }
    };
    Solitude.addEventListenerPjax(switchBtn, "click", handleSwitchBtn);
  },
  homeTypeit() {
    if (typeof home_subtitle === "undefined") return;
    // 第 76 轮：杂志编辑版去掉轮播，打字机目标 .banners-title-small 已不存在
    if (!document.querySelector(".banners-title-small")) return;
    const ty = new TypeIt(".banners-title-small", {
      speed: 200,
      waitUntilVisible: true,
      loop: true,
      lifeLike: true,
    });
    home_subtitle.forEach((item) => {
      ty.type(item).pause(500).delete(item);
    });
    ty.go();
    lifecycle.add(() => ty.destroy?.());
  },
  handleWeatherClick(event) {
    if (event?.target?.closest?.(".weather-modal-close, .weather-modal-mask")) return;
    weatherClickHandler(event);
  },
  hideWeatherModal() {
    hideWeatherModalHandler();
  },
};

Object.assign(Solitude, actions);
Solitude.toggleTheme = () => Solitude.switchDarkMode();

const addHighlight = () => {
  const highlight = Solitude.config.highlight;
  if (!highlight) return;
  const { copy, expand, limit, syntax } = highlight;
  const $isPrismjs = syntax === "prismjs";
  const $isShowTool = highlight.enable || copy || expand || limit;
  const expandClass = expand ? "" : "closed";
  const $syntaxHighlight =
    syntax === "highlight.js"
      ? document.querySelectorAll("figure.highlight")
      : document.querySelectorAll('pre[class*="language-"]');

  if (!(($isShowTool || limit) && $syntaxHighlight.length)) return;

  const copyEle = copy
    ? `<i class="solitude fas fa-copy copy-button"></i>`
    : "<i></i>";
  const expandEle = `<i class="solitude fas fa-angle-down expand"></i>`;
  const limitEle = limit
    ? `<i class="solitude fas fa-angles-down"></i>`
    : "<i></i>";

  const alertInfo = (ele, text) => Solitude.snackbarShow(text, false, 2000);

  const copyFn = (e) => {
    const $buttonParent = e.parentNode;
    $buttonParent.classList.add("copy-true");
    const selection = window.getSelection();
    const range = document.createRange();
    const preCodeSelector = $isPrismjs ? "pre code" : "table .code pre";
    range.selectNodeContents(
      $buttonParent.querySelectorAll(`${preCodeSelector}`)[0]
    );
    selection.removeAllRanges();
    selection.addRange(range);
    document.execCommand("copy");
    alertInfo(e.lastChild, Solitude.config.lang.copy.success);
    selection.removeAllRanges();
    $buttonParent.classList.remove("copy-true");
  };

  const expandClose = (e) => e.classList.toggle("closed");
  const shrinkEle = function () {
    this.classList.toggle("expand-done");
  };

  const ToolsFn = function (e) {
    const $target = e.target.classList;
    if ($target.contains("expand")) expandClose(this);
    else if ($target.contains("copy-button")) copyFn(this);
  };

  const createEle = (lang, item, service) => {
    const fragment = document.createDocumentFragment();
    if ($isShowTool) {
      const captionItem = item.querySelector("figcaption");
      let caption = "";
      if (captionItem) {
        caption = `<div class="caption">${captionItem.innerHTML}</div>`;
        item.removeChild(captionItem);
      }
      const hlTools = document.createElement("div");
      hlTools.className = `highlight-tools ${expandClass}`;
      hlTools.innerHTML = expandEle + lang + caption + copyEle;
      Solitude.addEventListenerPjax(hlTools, "click", ToolsFn);
      fragment.appendChild(hlTools);
    }
    if (limit && item.offsetHeight > limit + 30) {
      const ele = document.createElement("div");
      ele.className = "code-expand-btn";
      ele.innerHTML = limitEle;
      Solitude.addEventListenerPjax(ele, "click", shrinkEle);
      fragment.appendChild(ele);
    }
    if (service === "hl") {
      item.insertBefore(fragment, item.firstChild);
    } else {
      item.parentNode.insertBefore(fragment, item);
    }
  };

  if ($isPrismjs) {
    $syntaxHighlight.forEach((item) => {
      const langName = item.getAttribute("data-language") || "Code";
      const highlightLangEle = `<div class="code-lang">${Solitude.escapeHtml(
        langName
      )}</div>`;
      Solitude.wrap(item, "figure", { class: "highlight" });
      createEle(highlightLangEle, item);
    });
  } else {
    $syntaxHighlight.forEach((item) => {
      let langName = item.getAttribute("class").split(" ")[1];
      if (langName === "plain" || langName === undefined) langName = "Code";
      const highlightLangEle = `<div class="code-lang">${Solitude.escapeHtml(
        langName
      )}</div>`;
      createEle(highlightLangEle, item, "hl");
    });
  }
};

class toc {
  static init() {
    const tocContainer = document.getElementById("card-toc");
    // 第 76 轮：杂志编辑风撤掉了 #aside-content 侧栏，目录改由
    // layout/post.pug 的 .ed-toc 承载；短文 / page.toc=false 时该节点不存在。
    // 不能把 !tocContainer 与「无目录项」合并，否则会对 null 取 style 而中断
    // initializeApp 的整个异步初始化链（后续 forPostFn / 各类 glow 全都不跑）。
    if (!tocContainer) return;
    if (!tocContainer.querySelector(".toc a")) {
      tocContainer.style.display = "none";
      return;
    }
    const el = document.querySelectorAll(".toc a");
    el.forEach((e) => {
      e.addEventListener("click", (event) => {
        event.preventDefault();
        Solitude.scrollToDest(
          Solitude.getEleTop(
            document.getElementById(
              decodeURI(
                (event.target.className === "toc-text"
                  ? event.target.parentNode.hash
                  : event.target.hash
                ).replace("#", "")
              )
            )
          ),
          300
        );
      });
    });
    this.active(el);
  }

  static active(toc) {
    const $article = document.querySelector(".article-container");
    const $tocContent = document.getElementById("toc-content");
    // 第 76 轮：autoScroll() 会直接读 $tocContent.scrollTop，缺节点必须早退
    if (!$article || !$tocContent) return;
    const list = $article.querySelectorAll("h1,h2,h3,h4,h5,h6");
    let detectItem = "";

    const autoScroll = (el) => {
      const activePosition = el.getBoundingClientRect().top;
      const sidebarScrollTop = $tocContent.scrollTop;
      if (activePosition > document.documentElement.clientHeight - 100) {
        $tocContent.scrollTop = sidebarScrollTop + 150;
      }
      if (activePosition < 100) {
        $tocContent.scrollTop = sidebarScrollTop - 150;
      }
    };

    const moveIndicator = (activeEl) => {
      if (!activeEl || !$tocContent) return;
      let indicator = $tocContent.querySelector(".toc-indicator");
      if (!indicator) {
        indicator = document.createElement("div");
        indicator.className = "toc-indicator";
        $tocContent.appendChild(indicator);
      }

      const textSpan = activeEl.querySelector(".toc-text");
      const target = textSpan || activeEl;
      const contentRect = $tocContent.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const paddingX = 12;
      const paddingY = 4;

      indicator.style.width = `${targetRect.width + paddingX * 2}px`;
      indicator.style.height = `${targetRect.height + paddingY * 2}px`;
      indicator.style.left = `${targetRect.left - contentRect.left + $tocContent.scrollLeft - paddingX}px`;
      indicator.style.top = `${targetRect.top - contentRect.top + $tocContent.scrollTop - paddingY}px`;
      indicator.classList.add("visible");
    };

    const findHeadPosition = (top) => {
      if (top === 0) return false;
      let currentIndex = "";
      list.forEach((ele, index) => {
        if (top > Solitude.getEleTop(ele) - 80) {
          currentIndex = index;
        }
      });
      if (detectItem === currentIndex) return;
      detectItem = currentIndex;
      document.querySelectorAll(".toc .active").forEach((i) => {
        i.classList.remove("active");
      });
      const activeitem = toc[detectItem];
      if (activeitem) {
        let parent = toc[detectItem].parentNode;
        activeitem.classList.add("active");
        for (; !parent.matches(".toc"); parent = parent.parentNode) {
          if (parent.matches("li")) parent.classList.add("active");
        }
        autoScroll(activeitem);
        moveIndicator(activeitem);
      }
    };

    const tocScrollFn = Solitude.throttle(() => {
      const currentTop = window.scrollY || document.documentElement.scrollTop;
      findHeadPosition(currentTop);
    }, 100);
    lifecycle.listen(window, "scroll", tocScrollFn, { passive: true });

    // 初始化指示器位置
    const currentTop = window.scrollY || document.documentElement.scrollTop;
    findHeadPosition(currentTop);
  }
}

class tabs {
  static init() {
    this.clickFnOfTabs();
  }

  static clickFnOfTabs() {
    document
      .querySelectorAll(".article-container .tab > button")
      .forEach((item) => {
        item.addEventListener("click", function () {
          const $tabItem = this.parentNode;
          if (!$tabItem.classList.contains("active")) {
            const $tabContent = $tabItem.parentNode.nextElementSibling;
            const $siblings = Solitude.siblings($tabItem, ".active")[0];
            $siblings && $siblings.classList.remove("active");
            $tabItem.classList.add("active");
            const tabId = this.getAttribute("data-href").replace("#", "");
            [...$tabContent.children].forEach((item) => {
              item.classList.toggle("active", item.id === tabId);
            });
          }
        });
      });
  }

  static lureAddListener() {
    if (!Solitude.config.lure) return;
    const title = document.title;
    let restoreTimer;
    lifecycle.listen(document, "visibilitychange", () => {
      const { lure } = Solitude.config;
      document.title =
        document.visibilityState === "hidden" ? lure.jump : lure.back;
      if (document.visibilityState === "visible") {
        clearTimeout(restoreTimer);
        restoreTimer = setTimeout(() => {
          document.title = title;
        }, 2000);
      }
    });
    lifecycle.add(() => clearTimeout(restoreTimer));
  }

  static expireAddListener() {
    const { expire } = Solitude.config;
    if (!expire) return;
    const list = document.querySelectorAll(".post-meta-date time");
    const post_date = list.length
      ? list[list.length - 1]
      : document.querySelector(".datetime");
    if (!post_date) return;
    const ex = Math.ceil(
      (new Date().getTime() -
        new Date(post_date.getAttribute("datetime")).getTime()) /
        1000 /
        60 /
        60 /
        24
    );
    if (expire.time > ex) return;
    const ele = document.createElement("div");
    ele.className = "expire";
    ele.innerHTML = `<i class="solitude fas fa-circle-exclamation"></i>${
      expire.text_prev
    }${-(expire.time - ex)}${expire.text_next}`;
    const articleContainer = document.querySelector(".article-container");
    articleContainer.insertAdjacentElement(
      expire.position === "top" ? "afterbegin" : "beforeend",
      ele
    );
  }
}

const scrollFnToDo = () => {
  const { toc } = Solitude.page;

  if (toc) {
    const $cardTocLayout = document.getElementById("card-toc");
    // 第 76 轮：侧栏目录已退出 DOM，节点缺失时直接跳过，避免 null.querySelector
    const $cardToc = $cardTocLayout?.querySelector(".toc-content");
    if (!$cardTocLayout || !$cardToc) return;
    const tocItemClickFn = (e) => {
      const target = e.target.closest(".toc-link");
      if (!target) return;

      e.preventDefault();
      Solitude.scrollToDest(
        Solitude.getEleTop(
          document.getElementById(
            decodeURI(target.getAttribute("href")).replace("#", "")
          )
        ),
        300
      );
      if (window.innerWidth < 900) {
        $cardTocLayout.classList.remove("open");
      }
    };
    Solitude.addEventListenerPjax($cardToc, "click", tocItemClickFn);
  }
};

const forPostFn = () => {
  scrollFnToDo();
};

const initPostCoverTilt = () => {
  const cover = document.querySelector(".post-cover-aside");
  const canTilt = window.matchMedia(
    "(hover: hover) and (pointer: fine)"
  ).matches;
  const reduceMotion = window.matchMedia(
    "(prefers-reduced-motion: reduce)"
  ).matches;
  if (!cover || !canTilt || reduceMotion) return;

  const updateTilt = (event) => {
    const rect = cover.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    const rotateX = (0.5 - y) * 10;
    const rotateY = (x - 0.5) * 10;

    cover.style.setProperty("--post-cover-glow-x", `${(x * 100).toFixed(2)}%`);
    cover.style.setProperty("--post-cover-glow-y", `${(y * 100).toFixed(2)}%`);
    cover.style.setProperty("--post-cover-rotate-x", `${rotateX.toFixed(2)}deg`);
    cover.style.setProperty("--post-cover-rotate-y", `${rotateY.toFixed(2)}deg`);
    cover.style.setProperty("--post-cover-img-x", `${(-rotateY).toFixed(2)}px`);
    cover.style.setProperty("--post-cover-img-y", `${rotateX.toFixed(2)}px`);
  };

  const resetTilt = () => {
    cover.style.setProperty("--post-cover-rotate-x", "0deg");
    cover.style.setProperty("--post-cover-rotate-y", "0deg");
    cover.style.setProperty("--post-cover-img-x", "0px");
    cover.style.setProperty("--post-cover-img-y", "0px");
  };

  lifecycle.listen(cover, "pointerenter", updateTilt);
  lifecycle.listen(cover, "pointermove", updateTilt);
  lifecycle.listen(cover, "pointerleave", resetTilt);
  lifecycle.listen(cover, "pointercancel", resetTilt);
};

const bindGlowCard = (selector, root = document) => {
  const canHover = window.matchMedia(
    "(hover: hover) and (pointer: fine)"
  ).matches;
  if (!canHover) return;

  const bindCard = (card) => {
    if (card.dataset.aboutGlowBound === "true") return;

    const glow = document.createElement("div");
    glow.className = "about-pointer-glow";
    glow.setAttribute("aria-hidden", "true");
    card.prepend(glow);
    card.classList.add("about-glow-host");
    card.dataset.aboutGlowBound = "true";

    const updateGlowPosition = (event) => {
      const rect = card.getBoundingClientRect();
      const x = ((event.clientX - rect.left) / rect.width) * 100;
      const y = ((event.clientY - rect.top) / rect.height) * 100;
      card.style.setProperty("--about-glow-x", `${x}%`);
      card.style.setProperty("--about-glow-y", `${y}%`);
    };

    card.addEventListener("pointerenter", (event) => {
      updateGlowPosition(event);
      card.classList.add("is-about-glow-active");
    });
    card.addEventListener("pointermove", updateGlowPosition);
    card.addEventListener("pointerleave", () => {
      card.classList.remove("is-about-glow-active");
    });
    card.addEventListener("pointercancel", () => {
      card.classList.remove("is-about-glow-active");
    });
  };

  root.querySelectorAll(selector).forEach(bindCard);
};

const initAboutCardGlow = () => {
  if (!document.getElementById("about-page")) return;
  bindGlowCard("#about-page .author-content-item");
};

const initEssayCardGlow = () => {
  if (!document.getElementById("bber")) return;
  bindGlowCard("#bber .timeline ul li.item");
};

const initRecentCommentCardGlow = () => {
  const container = document.querySelector("#page .console_recentcomments");
  if (!container) return;

  bindGlowCard(".comment-card", container);

  const observer = new MutationObserver(() => {
    bindGlowCard(".comment-card", container);
  });
  observer.observe(container, { childList: true, subtree: true });
};

const initMusicCapsuleGlow = () => {
  bindGlowCard("#nav-music");
};

// ---------- 音乐胶囊主题色：封面取色 ----------
// 胶囊的主题色（hover / 播放态背景、进度条高光）由 CSS 变量 --efu-music 驱动。
// 封面（#nav-music .aplayer-pic 的 background-image）要等 Meting 拉到歌单后才写入，
// 而胶囊是 preload="none" —— 不点播放就不会触发 loadeddata。旧逻辑只在
// aplayer.on("loadeddata") 里取色，于是「没播过歌之前 hover 音乐胶囊」看到的
// 一直是默认主题色，而不是封面取色。
// 现在：aplayer 结构一就绪就开始取色，并用 MutationObserver 兜住封面晚到的情况；
// 换歌时再由 listswitch 重新取色。
let musicCoverObserver = null;
let musicCoverRetryTimer = null;

const applyMusicCoverColor = () => {
  const pic = document.querySelector("#nav-music .aplayer-pic");
  if (!pic || !pic.style.backgroundImage) return false;
  if (typeof coverColor === "function") coverColor(true);
  return true;
};

const watchMusicCoverColor = () => {
  if (applyMusicCoverColor()) return;

  musicCoverObserver?.disconnect();
  musicCoverObserver = null;
  clearInterval(musicCoverRetryTimer);
  musicCoverRetryTimer = null;

  const pic = document.querySelector("#nav-music .aplayer-pic");
  if (pic) {
    musicCoverObserver = new MutationObserver(() => {
      if (applyMusicCoverColor()) {
        musicCoverObserver?.disconnect();
        musicCoverObserver = null;
      }
    });
    musicCoverObserver.observe(pic, { attributes: true, attributeFilter: ["style"] });
    return;
  }

  // .aplayer 结构尚未生成：短轮询等待（最多约 12s），出现后即取色
  let tries = 0;
  musicCoverRetryTimer = setInterval(() => {
    tries += 1;
    if (applyMusicCoverColor() || tries > 40) {
      clearInterval(musicCoverRetryTimer);
      musicCoverRetryTimer = null;
    }
  }, 300);
};

const disposeMusicCoverWatch = () => {
  musicCoverObserver?.disconnect();
  musicCoverObserver = null;
  clearInterval(musicCoverRetryTimer);
  musicCoverRetryTimer = null;
};

const initWeatherCapsuleGlow = () => {
  bindGlowCard("#nav-weather");
};

// 轮播图鼠标跟随高光（与音乐胶囊/about 同款；区别于「擦亮扫光」）
// ⚠️ 宿主用 .home-center-content（整块卡片）而**不是** .home-center-right：
//    用户要求左侧「技能图标云」也要有鼠标高光，两侧挂同一个宿主才能一次性覆盖，
//    也避免两块各自注入 .about-pointer-glow 变成两条互相打架的描边。
const initHomeCenterGlow = () => {
  bindGlowCard(".home-center-content");
};

// 文章「赞赏作者」/「订阅」按钮：鼠标跟随高光（移除原有的擦亮扫光）
const initRewardGlow = () => {
  bindGlowCard(".post-reward .reward-button, .post-reward .reward-link.mode");
};

const initAsideCardGlow = () => {
  bindGlowCard("#aside-content .card-widget");
};

// ---------- 洪墨AI 对话面板：鼠标跟随高光 ----------
// ⚠️ 面板是**点击悬浮球时由官方脚本动态创建**的 —— 页面加载完成时
//    `document.getElementById("postChatMagic")` 还是 null，所以不能像上面那几个
//    init*Glow 一样只跑一次 bindGlowCard。三层兜底：
//      ① 立即试一次（PJAX 切页回来 / 面板已存在时直接生效）；
//      ② MutationObserver 盯 document.body 子树 —— 面板整体插入时触发；
//      ③ 捕获阶段监听 #postChat_button 点击，之后补两次 ——
//         官方是把面板的多个子元素**分批**插进 #postChatMagic 的，observer 首次回调时
//         .default-question-btn 可能还没到位（`.heo_show` 也是之后才加的类）。
//    bindGlowCard 内部用 dataset.aboutGlowBound 去重 ⇒ 重复调用安全。
// ⚠️ 宿主必须自身是「非 static 定位」（.about-pointer-glow 是 absolute，按宿主 rect 定位）。
//    官方 .postChatMagic-Info / .postChatMagic-container 是 absolute ✓；
//    .default-question-btn 官方是 static ✗ ⇒ 已在 capsule.styl 里补 position:relative。
let postChatGlowObserver = null;
let postChatGlowTimer = null;
let postChatGlowClickHandler = null;

const initPostChatGlow = () => {
  const HOSTS =
    ".postChatMagic-Info, .postChatMagic-container, .default-question-btn";

  const rebind = () => {
    const panel = document.getElementById("postChatMagic");
    if (!panel) return;
    bindGlowCard(HOSTS, panel);
  };

  rebind();

  // 节流 200ms：AI 打字时消息区 DOM 每帧都在变，subtree 观察会疯狂回调
  const schedule = () => {
    if (postChatGlowTimer) return;
    postChatGlowTimer = setTimeout(() => {
      postChatGlowTimer = null;
      rebind();
    }, 200);
  };

  postChatGlowObserver?.disconnect();
  postChatGlowObserver = new MutationObserver(schedule);
  postChatGlowObserver.observe(document.body, {
    childList: true,
    subtree: true,
  });

  if (postChatGlowClickHandler) {
    document.removeEventListener("click", postChatGlowClickHandler, true);
  }
  postChatGlowClickHandler = (event) => {
    if (!event.target?.closest?.("#postChat_button")) return;
    setTimeout(rebind, 80);
    setTimeout(rebind, 400);
  };
  document.addEventListener("click", postChatGlowClickHandler, true);
};

const disposePostChatGlow = () => {
  postChatGlowObserver?.disconnect();
  postChatGlowObserver = null;
  clearTimeout(postChatGlowTimer);
  postChatGlowTimer = null;
  if (postChatGlowClickHandler) {
    document.removeEventListener("click", postChatGlowClickHandler, true);
    postChatGlowClickHandler = null;
  }
};

const initPostTagsScroll = () => {
  if (!Solitude.page.is_home) return;

  const rows = document.querySelectorAll("[data-tags-scroll]");
  if (!rows.length) return;

  rows.forEach((row) => {
    const tags = row.querySelector(".article-meta.tags");
    const btnLeft = row.querySelector(".tags-scroll-left");
    const btnRight = row.querySelector(".tags-scroll-right");
    if (!tags) return;

    const checkOverflow = () => {
      const overflow = tags.scrollWidth > tags.clientWidth + 1;
      row.classList.toggle("is-overflow", overflow);
      const sl = Math.round(tags.scrollLeft);
      const atStart = sl <= 1;
      const atEnd = sl + tags.clientWidth >= tags.scrollWidth - 1;
      row.classList.toggle("is-at-start", atStart);
      row.classList.toggle("is-at-end", atEnd);
    };

    const onScroll = () => checkOverflow();
    const onResize = () => requestAnimationFrame(checkOverflow);

    tags.addEventListener("scroll", onScroll, { passive: true });
    tags.addEventListener("scrollend", onScroll);
    window.addEventListener("resize", onResize);
    lifecycle.add(() => {
      tags.removeEventListener("scroll", onScroll);
      tags.removeEventListener("scrollend", onScroll);
      window.removeEventListener("resize", onResize);
    });

    const SCROLL_STEP = 80;
    if (btnLeft) {
      const onLeft = (event) => {
        event.preventDefault();
        event.stopPropagation();
        tags.scrollBy({ left: -SCROLL_STEP, behavior: "smooth" });
      };
      btnLeft.addEventListener("click", onLeft);
      lifecycle.add(() => btnLeft.removeEventListener("click", onLeft));
    }

    if (btnRight) {
      const onRight = (event) => {
        event.preventDefault();
        event.stopPropagation();
        tags.scrollBy({ left: SCROLL_STEP, behavior: "smooth" });
      };
      btnRight.addEventListener("click", onRight);
      lifecycle.add(() => btnRight.removeEventListener("click", onRight));
    }

    checkOverflow();
  });
};

Solitude.refresh = async () => {
  // 防御：任何方式切换页面后，中控台浮层都不应残留。
  // PJAX 只替换内容区，而 #console 挂在 body 上不受影响 —— 若打开着中控台去点
  // 某个跳转（评论卡片、搜索评论结果等），旧页面会带着浮层一起「过继」到新页面。
  // 这里做一次无动画强制关闭，兜住所有没显式 hideConsole 的跳转入口。
  const staleConsole = document.getElementById("console");
  if (staleConsole?.classList.contains("show")) {
    staleConsole.classList.remove("show", "closing");
    document.getElementById("page-header")?.classList.remove("console-open", "console-settling");
    document
      .querySelector("#nav-console .console_switchbutton")
      ?.classList.remove("console-open");
  }

  lifecycle.disposePage();
  await loadFeatureModules();
  const { is_home, is_page, page, is_post, ai_text } = Solitude.page;
  const { runtime, lazyload, lightbox, randomlink, covercolor, lure, expire } =
    Solitude.config;
  const timeSelector = ".datetime, .webinfo-item time, .post-meta-date time";
  document.body.setAttribute("data-type", page);
  Solitude.changeTimeFormat(document.querySelectorAll(timeSelector));
  runtime && Solitude.addRuntime();
  [
    scrollFn,
    initPercentCache,
    () => {
      resetThemeColorState();
      initThemeColor();
    },
    sidebarFn,
    initTooltip,
    () => Solitude.addPhotoFigcaption(),
    () => Solitude.setTimeState(),
    () => Solitude.tagPageActive(),
    () => Solitude.categoriesBarActive(),
    () => Solitude.listenToPageInputPress(),
    () => Solitude.musicBind(),
    () => Solitude.addNavBackgroundInit(),
    () => Solitude.refreshWaterFall(),
  ].forEach((fn) => fn());
  lazyload.enable && Solitude.lazyloadImg();
  lightbox &&
    Solitude.lightbox(
      document.querySelectorAll(
        ".article-container img:not(.flink-avatar,.gallery-group img, .no-lightbox)"
      )
    );
  randomlink && Solitude.randomLinksList?.();
  Solitude.config.friend_links.async && Solitude.friendLinks?.init();
  if (is_post) {
    initPostCoverTilt();
    if (ai_text && ai) {
      ai.init();
      lifecycle.add(() => ai.cancel());
    }
  }
  Solitude.switchComments();
  initObserver();
  if (is_home) {
    showTodayCard();
    Solitude.homeTypeit();
  }
  // 动态条（essay mini，即 #bbTimeList/#bbtalk）现在也和轮播图一起跨页复用
  // （homeTopBlock.pug），所以初始化条件从 is_home 改为「页面上存在 #bbtalk」。
  if (document.getElementById("bbtalk")) {
    Solitude.initbbtalk();
  }
  // 顶部轮播区现在也出现在归档 / 分类 / 热门 / 动态页
  // （layout/includes/widgets/home/homeTopBlock.pug），
  // 所以初始化条件从 is_home 改为「页面上存在 #home_center」。
  if (document.getElementById("home_center")) {
    initHomeCenter();
  }
  typeof updatePostsBasedOnComments === "function" &&
    updatePostsBasedOnComments();
  if (is_post || is_page) {
    addHighlight();
    tabs.init();
  }
  if (is_post && expire) {
    tabs.expireAddListener();
  }
  if (covercolor.enable) coverColor();
  if (Solitude.page.toc) toc.init();
  if (lure) tabs.lureAddListener();
  if (page === "music") {
    initializeMusicPlayer();
    lifecycle.add(() => Solitude.musicPlayer?.destroy?.());
  }
  if (page === "archive") {
    const { archivePageController, initArchivePage } = await import(
      `./archive-page.js?v=${encodeURIComponent(Solitude.config?.assetVer || "")}`
    );
    initArchivePage();
    lifecycle.add(() => archivePageController.destroy());
  }
  initAboutCardGlow();
  initEssayCardGlow();
  initRecentCommentCardGlow();
  initMusicCapsuleGlow();
  initWeatherCapsuleGlow();
  watchMusicCoverColor();
  lifecycle.add(disposeMusicCoverWatch);
  initHomeCenterGlow();
  initRewardGlow();
  initAsideCardGlow();
  initPostChatGlow();
  lifecycle.add(disposePostChatGlow);
  initPostTagsScroll();
  forPostFn();
  if (Solitude.config.feature_modules?.weather) {
    initWeather();
  }
};

// 博客更新后自动清理访客本地缓存，并在加载完成后弹出提示
//
// 注意：清理时必须**跳过期评论系统的登录凭证**。
// 历史问题：这里原先把除 build-version 之外的所有 localStorage key 全部删除，
// 而 Waline 3.x 正是把登录 token 存在 localStorage 的 WALINE_USER 里 ——
// 于是每次部署（构建版本号变化）后，访客首次进入虽然拿到了最新内容，
// 但评论区的登录态被一起清掉，表现为「登录后刷新/重进就自动注销」。
// ★★ 必须把 QuiID 登录态也纳入保留名单（localStorage 键 `quiid_session`）。
//   否则每次博客重新构建（buildVersion 变化）都会连同访客的 QuiID 登录态一起清掉，
//   表现为「博客更新后重进 / 刷新就自动退出 QuiID 登录」。
// ★★★ 2026-10-01 加入 `liquid-glass`：修「关掉液态玻璃后切页／刷新，玻璃又自己回来了」。
//   根因链（已逐行核对）：
//     ① `liquid-glass.js` / `glass-control.pug` **都不做 PJAX 重执行**，状态完全靠
//        localStorage['liquid-glass'] 存活；
//     ② 本文件的 `checkCacheUpdate()` 在每次「博客重新构建（buildVersion 变化）」后
//        会**清空 localStorage 里所有不匹配本正则的键**；
//     ③ `liquid-glass` 不在名单里 → 被清掉 → `isOn()` 读不到 'off' → 回落到「默认开」
//        ⇒ 玻璃"莫名其妙又开了"。
//   「有的时候有问题，有的时候没有」正是因为只在**部署过之后**才会发生一次。
//   账号 / 评论登录态早就用同一个名单保护，开关偏好同理。
const CACHE_PRESERVE_PATTERN = /(waline|twikoo|artalk|valine|comment_system|quiid|liquid-glass)/i;
const checkCacheUpdate = () => {
  const cfg = Solitude.config || {};
  if (!cfg.cacheClean || !cfg.cacheClean.enable) return false;
  const buildVersion = cfg.buildVersion;
  if (!buildVersion) return false;
  const KEY = "solitude-build-version";
  let needPopup = false;
  try {
    const last = localStorage.getItem(KEY);
    if (last && last !== String(buildVersion)) {
      // 博客已更新：需要清空本地缓存，确保访客拿到最新内容
      needPopup = true;
      // 把清理操作放到微任务里，避免阻塞首屏/页面初始化
      const keysToRemove = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || k === KEY) continue;
        // 保留评论系统登录凭证（WALINE_USER / WALINE_USER_META / twikoo / ArtalkUser 等）
        if (CACHE_PRESERVE_PATTERN.test(k)) continue;
        keysToRemove.push(k);
      }
      queueMicrotask(() => {
        try {
          keysToRemove.forEach((k) => localStorage.removeItem(k));
        } catch (e) {
          /* ignore */
        }
      });
    }
    localStorage.setItem(KEY, String(buildVersion));
  } catch (e) {
    /* localStorage 不可用时静默跳过 */
  }
  return needPopup;
};

const initializeApp = async () => {
  initActionDelegation(Solitude);
  initPreloader(Solitude);
  addCopyright();

  // 在页面初始化前检测博客版本并清理缓存
  const needCachePopup = checkCacheUpdate();

  await Solitude.refresh();
  asideStatus();
  window.onscroll = percent;
  Solitude.initConsoleState();
  lifecycle.emit("ready", { config: Solitude.config, page: Solitude.page });

  // “缓存清理完成”提示：在全屏加载动画结束时立即弹出（与“复制成功”同款 snackbar）。
  // 不再等待 window.load —— 图片多的页面 window.load 会滞后数秒，造成“清理慢”的错觉。
  if (needCachePopup) {
    // 文案：优先使用「缓存清理完成，博客已更新至 xxx 版本」（xxx = 主题版本号，
    // 读取 head 里的 <meta name="theme-version">，来源为 themes/Aether/package.json）
    const themeVersion =
      document.querySelector('meta[name="theme-version"]')?.content || "";
    const text = themeVersion
      ? `缓存清理完成，博客已更新至 ${themeVersion} 版本`
      : (Solitude.config.cacheClean && Solitude.config.cacheClean.text) ||
        Solitude.config.lang.cache_clean_done ||
        "缓存清理完成，已更新到最新版本！";
    let shown = false;
    const showCachePopup = () => {
      if (shown) return;
      shown = true;
      Solitude.snackbarShow(text, false, 3000);
    };
    // 主要触发：预加载器结束（点击提前关闭 / 5s 兜底 / 加载完成任一），确保弹窗可见且不延迟
    document.addEventListener("solitude:preloader-end", showCachePopup, { once: true });
    if (document.readyState === "complete") {
      requestAnimationFrame(showCachePopup); // 页面已就绪，预加载器早已结束
    } else {
      window.addEventListener("load", showCachePopup, { once: true }); // 双保险
      setTimeout(showCachePopup, 5500); // 终极兜底：任何异常下也会弹出
    }
  }
};

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initializeApp, { once: true });
} else {
  initializeApp();
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    Solitude.wasPageHidden = true;
  }
});

window.onkeydown = (e) => {
  const { code, ctrlKey, shiftKey } = e;
  if (
    code === "F12" ||
    (ctrlKey && shiftKey && (code === "KeyI" || code === "KeyC"))
  ) {
    Solitude.snackbarShow(Solitude.config.lang.f12, false, 3000);
  }
  if (code === "Escape") {
    Solitude.hideConsole();
  }
};

document.addEventListener("copy", () => {
  Solitude.snackbarShow(Solitude.config.lang.copy.success, false, 3000);
});
