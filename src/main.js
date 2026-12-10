import { createApp } from 'vue';
import App from './App.vue';
import router from './router';
import { bindRouter, PAGE_TITLES } from './services/wx';
import { checkUserLoginState, startStatusWatch } from './store';
import { setupLazyImages } from './utils/lazyImage';
import './styles/global.css';

// 图片懒加载：首屏外图片不阻塞首屏渲染（首屏实测 13 张图请求，多数在折叠区外）
setupLazyImages();

// Tab 页 chunk 预取：必须等首屏真正空闲后再做。
// 用 load + 2s 延迟（而不是一上来 requestIdleCallback），否则预取会和首屏
// 的 API / 图片抢带宽，实测把首屏 JS 加载从 30ms 拖到 235ms。
window.addEventListener('load', () => {
  setTimeout(() => {
    const prefetch = () => {
      for (const p of ['Sell', 'Request', 'Cart', 'Profile']) {
        import(`./pages/${p}.vue`).catch(() => {});
      }
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(prefetch, { timeout: 3000 });
    else prefetch();
  }, 2000);
}, { once: true });

bindRouter(router);

// 等价 app.js onLaunch：恢复登录态 / 静默登录
checkUserLoginState();
// 启动审核结果监听：管理员通过/拒绝后，用户端即时收到通知
startStatusWatch();

router.afterEach(to => {
  document.title = PAGE_TITLES[to.path] || '华农书循环';
  window.scrollTo(0, 0);
});

createApp(App).use(router).mount('#app');
