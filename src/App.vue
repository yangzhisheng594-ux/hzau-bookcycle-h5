<template>
  <router-view v-slot="{ Component }">
    <transition name="page-fade">
      <keep-alive :include="TAB_PAGES">
        <component :is="Component" :key="$route.fullPath" />
      </keep-alive>
    </transition>
  </router-view>
  <TabBar v-if="$route.meta.tab" />
</template>

<script setup>
import { onMounted, onUnmounted } from 'vue';
import TabBar from './components/TabBar.vue';
import serverService, { getToken } from './services/server';

// 5 个 tab 页保持常驻（等价小程序 tab 页面不销毁，onShow 时走刷新逻辑）
const TAB_PAGES = ['IndexPage', 'SellPage', 'RequestPage', 'CartPage', 'ProfilePage'];

/* 交易通知轮询：站内信写库是主通道，浏览器弹窗只在页面开着时锦上添花。
 * 不依赖邮箱、不消耗任何第三方额度；关掉页面就收不到，所以文案里要说清。 */
let pollTimer = null;
let seenKey = '';

async function pollNotifications() {
  if (!getToken()) return; // 游客不轮询
  try {
    const res = await serverService.callFunction({ name: 'getNotifications' });
    const list = (res && res.data) || [];
    const unread = list.filter(n => !n.read);
    if (!unread.length) return;
    const key = unread.map(n => n.id).join(',');
    if (key === seenKey) return;
    const firstSeen = !seenKey;
    seenKey = key;
    if (firstSeen) return; // 首次加载不弹，只记住基线

    const latest = unread[unread.length - 1];
    if ('Notification' in window && Notification.permission === 'granted') {
      const n = new Notification(latest.title || '华农书循环', {
        body: latest.content || '你有一条新消息',
        tag: 'hzau-bookcycle-' + latest.id,
      });
      n.onclick = () => { window.focus(); n.close(); };
    }
  } catch (e) { /* 轮询失败静默，下一轮重试 */ }
}

onMounted(() => {
  if ('Notification' in window && Notification.permission === 'default') {
    // 不主动弹授权框（浏览器会拦），由用户在「我的」里点开启
  }
  pollTimer = setInterval(pollNotifications, 15000);
});
onUnmounted(() => { if (pollTimer) clearInterval(pollTimer); });
</script>
