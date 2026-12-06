(() => {
  const utilsFn = {
    throttle: (func, wait, { leading = true, trailing = true } = {}) => {
      let timeout,
        previous = 0;
      const later = (context, args) => {
        timeout = previous = leading === false ? 0 : Date.now();
        func.apply(context, args);
      };
      return function () {
        const now = Date.now();
        if (!previous && leading === false) previous = now;
        const remaining = wait - (now - previous);
        if (remaining <= 0 || remaining > wait) {
          if (timeout) clearTimeout(timeout);
          later(this, arguments);
        } else if (!timeout && trailing !== false) {
          timeout = setTimeout(() => later(this, arguments), remaining);
        }
      };
    },
    fadeIn: (ele, time) => {
      ele.style.display = "block";
      ele.style.animation = `to_show ${time}s`;
    },
    fadeOut: (ele, time) => {
      const resetStyles = () => {
        ele.style.display = "none";
        ele.style.animation = "";
        ele.removeEventListener("animationend", resetStyles);
      };
      ele.addEventListener("animationend", resetStyles);
      ele.style.animation = `to_hide ${time}s`;
    },
    snackbarShow: (text, showAction = false, duration = 5000) => {
      Snackbar.show({ text, showAction, duration, pos: "top-center" });
      // 配合 liquid-glass snackbar 胶囊入场动画：库只设置 opacity 1，
      // 下一帧把 transform 复位到 translateY(0)，配合 CSS 回弹曲线。
      // 注意：连续触发时旧 snackbar 仍在 DOM 中，要用 Snackbar.current 指向新实例，
      // 避免 querySelector 误选到旧元素导致新胶囊没有入场动画。
      requestAnimationFrame(() => {
        const el = Snackbar.current;
        if (el) {
          // 加 .snackbar-in 触发入场复位（translateY(0)），用 class 而非内联
          // !important，否则内联样式会压制 :hover 放大效果
          el.classList.add("snackbar-in");
          // 点击弹窗本身可提前消失；避免重复绑定
          if (!el.dataset.snackbarDismissBound) {
            el.dataset.snackbarDismissBound = "true";
            el.addEventListener("click", () => {
              if (el.dataset.snackbarDismissed) return;
              el.dataset.snackbarDismissed = "true";
              // 尝试关闭库内部定时器；不同版本实现不同，兜底手动淡出
              if (typeof Snackbar.close === "function") {
                try { Snackbar.close(); } catch (_) {}
              }
              el.style.transition = "opacity .2s ease, transform .2s ease";
              el.style.opacity = "0";
              el.style.setProperty("transform", "translateX(-50%) translateY(-16px) scale(0.95)", "important");
              setTimeout(() => {
                if (el.parentNode) el.parentNode.removeChild(el);
              }, 220);
            });
          }
        }
      });
    },
    copy: async (text) => {
      const message = await navigator.clipboard
        .writeText(text)
        .then(() => Solitude.config.lang.copy.success)
        .catch(() => Solitude.config.lang.copy.error);
      Solitude.snackbarShow(message, false, 2000);
    },
    getEleTop: (ele) => {
      let actualTop = ele.offsetTop;
      while (ele.offsetParent) {
        ele = ele.offsetParent;
        actualTop += ele.offsetTop;
      }
      return actualTop;
    },
    siblings: (ele, selector) => {
      return [...ele.parentNode.children].filter(
        (child) => child !== ele && (!selector || child.matches(selector))
      );
    },
    randomNum: (length) => Math.floor(Math.random() * length),
    timeDiff: (timeObj, today) =>
      Math.floor((today.getTime() - timeObj.getTime()) / (1000 * 3600 * 24)),
    scrollToDest: (pos, time = 500) => {
      const currentPos = window.pageYOffset;
      const isNavFixed = document
        .getElementById("page-header")
        .classList.contains("nav-fixed");
      pos = currentPos > pos || isNavFixed ? pos - 70 : pos;

      if ("scrollBehavior" in document.documentElement.style) {
        window.scrollTo({ top: pos, behavior: "smooth" });
        return;
      }

      const distance = pos - currentPos;
      const step = (currentTime) => {
        const progress = currentTime - (start || currentTime);
        if (progress < time) {
          window.scrollTo(0, currentPos + (distance * progress) / time);
          window.requestAnimationFrame(step);
        } else {
          window.scrollTo(0, pos);
        }
      };

      window.requestAnimationFrame(step);
    },
    isMobile: () =>
      /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(
        navigator.userAgent
      ),
    isHidden: (e) => e.offsetHeight === 0 && e.offsetWidth === 0,
    animateIn: (ele, text) => {
      Object.assign(ele.style, { display: "block", animation: text });
    },
    animateOut: (ele, text) => {
      const resetAnimation = () => {
        ele.style.display = "";
        ele.style.animation = "";
        ele.removeEventListener("animationend", resetAnimation);
      };
      ele.addEventListener("animationend", resetAnimation);
      ele.style.animation = text;
    },
    wrap: (selector, eleType, options) => {
      const createEle = document.createElement(eleType);
      Object.entries(options).forEach(([key, value]) =>
        createEle.setAttribute(key, value)
      );
      selector.parentNode.insertBefore(createEle, selector);
      createEle.appendChild(selector);
    },
    lazyloadImg: () => {
      window.lazyLoadInstance = new LazyLoad({
        elements_selector: "img",
        // 用户诉求：「加载时直接把当前页面所有东西加载出来」，不要滚动到一半才补图。
        // threshold 语义 = 视口外还要提前多少像素开始加载。
        //   0    → 必须进入视口才下载（滚动快就一路占位图）
        //   900  → 提前 900px（约 1 屏），仍会在长列表里追不上手速
        //   3000 → 提前约 3 屏，长页面滚动到任何位置图片都已就绪
        // 代价仅是多下载几张图，而本站图片已全部转为 webp，可接受。
        //
        // ★★ 生效范围（2026-10-01 实测查明，别再踩）：
        //   本实例的 threshold **只对带 `data-lazy-src` 的图片生效**。
        //   该属性由 hexo filter（scripts/filter/lazyload.js）按 `lazyload.field` 注入，
        //   而 `_config.Aether.yml` 里写的是 `field: post` ⇒ 只有**文章正文**的图带它。
        //   其余图片（首页 / 归档页的列表封面）虽然被 elements_selector 选中，
        //   却因缺少 data-lazy-src 被 vanilla-lazyload 判定为「已加载」直接跳过，
        //   实际落回浏览器原生 `loading="lazy"`——距离由浏览器决定（桌面约 1250px、
        //   移动端慢网可低至 300px），**在这里调 threshold 对它们毫无作用**。
        //   ⇒ 那批列表封面已改为 `loading="eager"` 立即加载，见
        //     layout/includes/mixins/common.pug 的 postCover mixin
        //     与 source/js/archive-page.js 的 createPostItem。
        //     本 threshold 继续服务于文章正文里的长图。
        threshold: 3000,
        // 用 data_src="lazy-src" 之外，同时把原生 loading 属性交给 LazyLoad 接管，
        // 避免浏览器原生 lazy 与 LazyLoad 双重调度导致「先到视口再等一次下载」。
        use_native: false,
        data_src: "lazy-src",
        callback_error: (img) => (img.src = Solitude.config.lazyload.error),
      });
      // 初始就绪后立刻扫一遍：把已在 3 屏内的图片一次性排队下载，
      // 而不是等用户第一次滚动才触发首个观察回调。
      window.addEventListener(
        "load",
        () => window.lazyLoadInstance?.update(),
        { once: true }
      );
    },
    lightbox: function (selector) {
      const lightboxType = Solitude.config.lightbox;
      const options = {
        class: "fancybox",
        "data-fancybox": "gallery",
      };

      if (lightboxType === "mediumZoom") {
        mediumZoom &&
          mediumZoom(selector, { background: "var(--efu-card-bg)" });
      } else if (lightboxType === "fancybox") {
        selector.forEach((i) => {
          if (i.parentNode.tagName !== "A") {
            options.href = options["data-thumb"] = i.dataset.lazySrc || i.src;
            options["data-caption"] = i.title || i.alt || "";
            Solitude.wrap(i, "a", options);
          }
        });

        if (!window.fancyboxRun) {
          Fancybox.bind("[data-fancybox]", {
            Hash: false,
            Carousel: {
              transition: "slide",
              Thumbs: { showOnStart: false },
              Zoomable: { Panzoom: { maxScale: 4 } },
              Toolbar: {
                display: {
                  left: ["counter"],
                  middle: [],
                  right: ["thumbs", "close"],
                },
              },
              breakpoints: {
                "(min-width: 768px)": {
                  Toolbar: {
                    display: {
                      left: ["counter"],
                      middle: [
                        "zoomIn",
                        "zoomOut",
                        "toggle1to1",
                        "rotateCCW",
                        "rotateCW",
                        "flipX",
                        "flipY",
                      ],
                      right: ["autoplay", "thumbs", "close"],
                    },
                  },
                },
              },
            },
          });
          window.fancyboxRun = true;
        }
      }
    },
    diffDate: (d, more = false) => {
      const dateNow = new Date();
      const datePost = new Date(d);
      const dateDiff = dateNow - datePost;
      const minute = 60000;
      const hour = 3600000;
      const day = 86400000;
      const month = 2592000000;
      const { time } = Solitude.config.lang;

      const dayCount = Math.floor(dateDiff / day);
      if (!more) return dayCount;

      const minuteCount = Math.floor(dateDiff / minute);
      const hourCount = Math.floor(dateDiff / hour);
      const monthCount = Math.floor(dateDiff / month);

      if (monthCount > 12) return datePost.toISOString().slice(0, 10);
      if (monthCount >= 1) return `${monthCount} ${time.month}`;
      if (dayCount >= 1) return `${dayCount} ${time.day}`;
      if (hourCount >= 1) return `${hourCount} ${time.hour}`;
      if (minuteCount >= 1) return `${minuteCount} ${time.min}`;
      return time.just;
    },
    loadComment: (dom, callback) => {
      const observerItem =
        "IntersectionObserver" in window
          ? new IntersectionObserver(
              (entries) => {
                if (entries[0].isIntersecting) {
                  callback();
                  observerItem.disconnect();
                }
              },
              { threshold: [0] }
            )
          : null;

      observerItem ? observerItem.observe(dom) : callback();
    },
    escapeHtml: (unsafe) =>
      unsafe.replace(
        /[&<"']/g,
        (m) =>
          ({
            "&": "&amp;",
            "<": "&lt;",
            '"': "&quot;",
            "'": "&#039;",
          }[m])
      ),
  };
  Object.assign(window.Solitude, utilsFn);
})();
