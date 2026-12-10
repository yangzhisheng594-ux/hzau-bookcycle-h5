/* 轻量全局图片懒加载：不依赖任何第三方库。
 * 用 MutationObserver 监听新增 <img>，把 src 挪到 data-src，进入视口前 200px 再回填。
 * 首屏内的图片立即加载；折叠区外的推迟到滚动时，减少首屏请求数与解码开销。
 */
const PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

let observer = null;
let mutationObserver = null;

function load(img) {
  const real = img.getAttribute('data-src');
  if (!real) return;
  img.removeAttribute('data-src');
  img.src = real;
  if (observer) observer.unobserve(img);
}

function watch(img) {
  if (!img || img.dataset.lazyBound) return;
  const src = img.getAttribute('src') || '';
  // data URI / 空 src 跳过；首屏之外的才懒加载
  if (!src || src.startsWith('data:')) return;
  // 已经进入视口的直接加载，避免首屏图片被推迟造成空白
  const rect = img.getBoundingClientRect();
  if (rect.top < window.innerHeight + 200) return;
  img.dataset.lazyBound = '1';
  img.setAttribute('data-src', src);
  img.src = PLACEHOLDER;
  if (observer) observer.observe(img);
}

export function setupLazyImages() {
  if (typeof IntersectionObserver === 'undefined' || typeof MutationObserver === 'undefined') return;
  observer = new IntersectionObserver(entries => {
    for (const e of entries) if (e.isIntersecting) load(e.target);
  }, { rootMargin: '200px 0px' });

  mutationObserver = new MutationObserver(mutations => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.tagName === 'IMG') watch(node);
        node.querySelectorAll?.('img').forEach(watch);
      }
    }
  });
  mutationObserver.observe(document.documentElement, { childList: true, subtree: true });
}
