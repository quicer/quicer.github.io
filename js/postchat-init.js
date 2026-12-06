/* ============================================================================
 * 洪墨AI（PostChat）配置
 * ----------------------------------------------------------------------------
 * 由 inject/body.pug 的 theme.extends.body 注入，**必须排在官方脚本之前**，
 * 且不能用 defer / type="module" —— 脚本靠读取这些全局变量来初始化。
 *
 * 官方脚本：https://ai.zhheo.com/static/public/postChatUser_summary.min.js
 * （`_summary` 后缀这个才是「摘要 + 对话 + 搜索」的完整版；
 *   另一个 postChatUser.min.js 只有对话，不含摘要参数）
 * 官方样式：https://ai.zhheo.com/static/public/postChatUser_summary.min.css（在 extends.head 引入）
 * 文档：https://ai.zhheo.com/docs/postChat.html
 *
 * ★ 用 var 而不是 let：变量必须同时能通过「裸标识符」和 `window.tianliGPT_*`
 *   两种方式读到（脚本里两种写法都有）；let 不会挂到 window 上。
 * ★ 改完本文件记得把 _config.Aether.yml 里引用的 ?v= 手动 +1。
 * ========================================================================== */

/* ---------------- 账户 ---------------- */
var tianliGPT_key = 'P-83APOLZ93MQVNKB4';

/* ---------------- 摘要抓取范围 ---------------- */
// 正文容器。本站只有 post.pug 生成 .post-content（= article.post-content.article-container），
// 摘要会注入到它的**开头**，也就是文章正文的最前面。
var tianliGPT_postSelector = '.post-content';

// 只在文章页执行。用正则（首尾都是 / ⇒ 脚本按正则处理），比通配符精确。
// ★★★ 两条实测得来的硬约束，改这里之前先看清：
//   ① 拿来做 test() 的是**浏览器里真实的 window.location.href**，而 Cloudflare Pages
//      会把 /posts/xxx.html **308 重定向**成 /posts/xxx ⇒ 线上 href 天生不带 .html。
//      （曾经写成 [.]html 结尾，导致摘要一次都没生成过，控制台只会淡淡打一行
//       「当前 URL '…' 不符合规则 '…'，所以我决定不执行摘要功能。」）
//      ⇒ 后缀必须写成可选：([.]html)?$
//   ② 位数别写死 8 位！abbrlink = crc32 去前导 0 的十六进制，本站实际存在 7 位的
//      （如 b8439c6）⇒ 用 {4,10} 兜住。
//   ③ 不能用 $ 收尾 —— href 里可能挂 #hash（评论锚点、目录跳转都会），
//      用 (?=[?#]|$) 代替：既拦住 /posts/2026/09/（"2026" 本身是 4 个 hex，
//      没有这个前瞻就会被误判成文章页），又不误伤带锚点的文章页。
// 也不能用 '*/posts/*' —— 那样 /posts/、/posts/page/2/ 这些归档页同样会命中。
var tianliGPT_postURL = '/^https?:\/\/[^/]+\/posts\/[0-9a-f]{4,10}([.]html)?(?=[?#]|$)/';

// 摘要标题（跟随主题原有文案，zh-CN.yml 的 post.ai.title）
var tianliGPT_Title = '文章摘要';

// 提交给 AI 的正文字数上限，默认 1000，上限 5000。
// ⚠️ 上线后再改这个值 = 提交内容变了，已消耗过的额度会重新计费一次，想清楚再动。
var tianliGPT_wordLimit = 1000;

/* ---------------- 对话悬浮球 ---------------- */
var postChatConfig = {
  userMode: 'magic',            // magic = 内置面板；iframe = 独立页面

  // 位置：本站左下角已有两颗胶囊（#nav-music: bottom 20px / #nav-weather: bottom 76px，
  // 都是 46px 高、left 20px），所以悬浮球排在它们上方，避免互相遮挡。
  // ★ 2026-10-02：bottom 从 140px 改成 132px，让三颗胶囊**等距**。
  //   算法：音乐顶边距视口底 = 20+46 = 66px，天气底边距底 = 76px ⇒ 间隙 10px；
  //         天气顶边距底 = 76+46 = 122px ⇒ 洪墨AI 的 bottom = 122+10 = 132px。
  //   ⚠️ 这里的值只决定官方脚本写进 <button> 的内联样式；
  //      最终以 themes/Aether/source/css/_components/capsule.styl 里的
  //      `bottom: 132px !important` 为准（两处请保持一致）。
  left: '20px',
  bottom: '132px',

  // 配色：跟站点的亮色主题色一致（_config.Aether.yml 的 theme_color.light）
  backgroundColor: '#8906FF',
  fill: '#FFFFFF',

  addButton: true,              // 显示悬浮球
  defaultInput: true,           // 输入框默认带预设问题
  upLoadWeb: true,              // 允许上传本站内容做知识库
  userTitle: '洪墨AI',
  userDesc: '关于本站文章有疑问？直接问我就好～',
  defaultChatQuestions: ['你好', '这个网站是做什么的'],
  defaultSearchQuestions: ['博客怎么搭建的', '有哪些实用教程'],
};
