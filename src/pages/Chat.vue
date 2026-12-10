<template>
  <view class="page-container">
    <view class="page-nav">
      <view class="nav-back" @click="goBack">‹</view>
      <text class="nav-title">订单沟通</text>
    </view>

    <!-- 无权访问 / 订单不存在：明确错误态，不再显示可输入但发不出去的空聊天 -->
    <view class="chat-error" v-if="loadError">
      <text class="chat-error-title">无法打开这个会话</text>
      <text class="chat-error-desc">订单不存在，或你不是这笔交易的买卖双方。</text>
      <button class="chat-error-btn" @click="goBack">返回</button>
    </view>

    <template v-else>
    <view class="tip-bar">建议确认交易后通过<text class="hl">企业微信</text>联系与转账，可留痕、可拉黑。请勿在站内留手机号。</view>

    <view class="contact-card" v-if="contact.visible">
      <view class="contact-title">{{ contactModeLabel }}</view>
      <view class="contact-line" v-if="contact.wecomName">
        <text class="contact-value">{{ contact.wecomName }}</text>
        <button class="mini-btn" @click="copy(contact.wecomName)">复制</button>
      </view>
      <view class="contact-line" v-if="contact.major || contact.grade">
        <text class="contact-sub">{{ [contact.major, contact.grade].filter(Boolean).join(' · ') }}</text>
      </view>
      <view class="contact-line" v-if="contact.wecomId">
        <text class="contact-sub">企业微信号：{{ contact.wecomId }}</text>
        <button class="mini-btn" @click="copy(contact.wecomId)">复制</button>
      </view>
      <view class="contact-line" v-if="contact.phone">
        <text class="contact-sub">手机号：{{ contact.phone }}</text>
      </view>
      <view class="contact-empty" v-if="!contact.wecomName && !contact.wecomId && !contact.phone">对方未留联系方式</view>
    </view>
    <view class="contact-card waiting" v-else>
      <view class="contact-title">联系方式暂未开放</view>
      <view class="contact-desc">{{ contact.reason || '卖家确认出售后将开放' }}</view>
    </view>

    <view class="seller-action" v-if="chat.isSeller && chat.status === 'locked'">
      <view class="seller-hint">确认有货后点「确认出售」，系统才会把联系方式开放给双方</view>
      <button class="primary-btn" @click="confirmSale">确认出售</button>
    </view>

    <view class="msg-list">
      <view class="msg-empty" v-if="!chat.messages || !chat.messages.length">还没有消息，先打个招呼吧</view>
      <view class="msg-row" v-for="m in chat.messages || []" :key="m.id" :class="{ mine: m.senderId === myId }">
        <view class="msg-bubble">{{ m.content }}</view>
        <view class="msg-time">{{ shortTime(m.createdAt) }}</view>
      </view>
    </view>

    <view class="composer">
      <input class="composer-input" v-model="draft" placeholder="输入消息（请勿留手机号）" @keyup.enter="send" />
      <button class="send-btn" @click="send">发送</button>
    </view>
    </template>
  </view>
</template>

<script setup>
import { ref, onMounted, onUnmounted } from 'vue';
import { useRoute } from 'vue-router';
import * as wx from '../services/wx';

const route = useRoute();
const orderId = route.query.orderId || '';
const chat = ref({ messages: [], status: '', isSeller: false });
const contact = ref({ visible: false, reason: '', mode: '' });
const draft = ref('');
const loadError = ref(false);
const myId = ref(null);
const bookId = ref('');
let timer = null;

onMounted(async () => {
  await load();
  // 无权/不存在时不再轮询，避免一直打 404 也避免用户对着空聊天框发消息
  if (loadError.value) return;
  timer = setInterval(load, 5000); // 轻量轮询，5 秒一次
});
onUnmounted(() => { if (timer) clearInterval(timer); });

const contactModeLabel = () => ({
  wecom: '企业微信（推荐）', wecom_name: '企业微信搜索名', phone: '手机号（兜底）', none: '仅站内沟通'
}[contact.value.mode] || '联系方式');

function shortTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

async function load() {
  try {
    const me = await wx.cloud.callFunction({ name: 'getUserProfile' });
    if (me && me.result && me.result.data) myId.value = me.result.data.user_id || me.result.data.userId || me.result.data.user_id;
  } catch (e) { /* 拿不到就按对方消息显示 */ }
  try {
    const res = await wx.cloud.callFunction({ name: 'getChat', data: { orderId } });
    const r = res && res.result;
    if (!r || !r.success) {
      // 404/403 = 订单不存在或无权查看，展示错误态并停止后续轮询
      loadError.value = true;
      if (timer) { clearInterval(timer); timer = null; }
      return;
    }
    chat.value = r.data || { messages: [] };
    bookId.value = r.data.bookId;
    await loadContact();
  } catch (e) { /* 网络抖动静默，下一轮重试；只有明确失败才置错误态 */ }
}

async function loadContact() {
  if (!bookId.value) return;
  const res = await wx.cloud.callFunction({ name: 'getBookDetail', data: { bookId: bookId.value } });
  const r = res && res.result;
  contact.value = (r && r.success && r.data && r.data.sellerContact) || { visible: false };
}

async function send() {
  const text = String(draft.value || '').trim();
  if (!text) return;
  const res = await wx.cloud.callFunction({
    name: 'sendChatMessage', data: { orderId, type: 'text', content: text },
  });
  const r = res && res.result;
  if (!r || !r.success) {
    wx.showToast({ title: (r && r.message) || '发送失败', icon: 'none' });
    return;
  }
  draft.value = '';
  load();
}

async function confirmSale() {
  const okModal = await wx.showModal({
    title: '确认出售',
    content: '确认这本书还在、可以线下交付吗？确认后双方才会看到彼此的联系方式。',
    confirmText: '确认出售',
  });
  if (!okModal.confirm) return;
  const res = await wx.cloud.callFunction({ name: 'orderTrading', data: { orderId } });
  const r = res && res.result;
  wx.showToast({ title: (r && r.message) || (r && r.success ? '已确认' : '操作失败'), icon: 'none' });
  load();
}

function copy(text) {
  wx.setClipboardData({ data: text });
  wx.showToast({ title: '已复制，去企业微信搜索', icon: 'none' });
}

function goBack() { wx.navigateBack(); }
</script>

<style scoped>
.page-container { min-height: 100vh; padding: 0 calc(24 * var(--rpx)) calc(160 * var(--rpx)); box-sizing: border-box; background: #f7f7f8; }
.page-nav { display: flex; align-items: center; height: calc(96 * var(--rpx)); }
.nav-back { width: calc(48 * var(--rpx)); font-size: calc(46 * var(--rpx)); color: #1f3b2e; }
.nav-title { font-size: calc(30 * var(--rpx)); font-weight: 700; color: #1f3b2e; }
.tip-bar { padding: calc(18 * var(--rpx)) calc(20 * var(--rpx)); border: calc(1 * var(--rpx)) solid #e4ece6; border-radius: calc(14 * var(--rpx)); background: #f4f8f4; color: #5f7a6b; font-size: calc(21 * var(--rpx)); line-height: 1.6; }
.hl { color: #166a3f; font-weight: 700; }
.contact-card { margin-top: calc(20 * var(--rpx)); padding: calc(24 * var(--rpx)); border: calc(1 * var(--rpx)) solid #e6ece7; border-radius: calc(16 * var(--rpx)); background: #fff; }
.contact-card.waiting { background: #fafafa; }
.contact-title { color: #1f3b2e; font-size: calc(26 * var(--rpx)); font-weight: 700; }
.contact-desc { margin-top: calc(10 * var(--rpx)); color: #8d98a8; font-size: calc(22 * var(--rpx)); }
.contact-line { display: flex; align-items: center; margin-top: calc(16 * var(--rpx)); }
.contact-value { flex: 1; color: #166a3f; font-size: calc(26 * var(--rpx)); font-weight: 650; }
.contact-sub { flex: 1; color: #6b7075; font-size: calc(23 * var(--rpx)); }
.contact-empty { margin-top: calc(12 * var(--rpx)); color: #9aa0a6; font-size: calc(22 * var(--rpx)); }
.mini-btn { margin-left: calc(16 * var(--rpx)); padding: calc(8 * var(--rpx)) calc(22 * var(--rpx)); border: calc(1 * var(--rpx)) solid #166a3f; border-radius: calc(20 * var(--rpx)); background: #fff; color: #166a3f; font-size: calc(21 * var(--rpx)); }
.seller-action { margin-top: calc(20 * var(--rpx)); padding: calc(22 * var(--rpx)); border: calc(1 * var(--rpx)) solid #e6ece7; border-radius: calc(16 * var(--rpx)); background: #fff; }
.seller-hint { color: #6b7075; font-size: calc(21 * var(--rpx)); line-height: 1.6; }
.primary-btn { width: 100%; height: calc(76 * var(--rpx)); margin-top: calc(18 * var(--rpx)); border: 0; border-radius: calc(38 * var(--rpx)); background: #166a3f; color: #fff; font-size: calc(26 * var(--rpx)); }
.msg-list { padding: calc(24 * var(--rpx)) 0; }
.msg-empty { color: #9aa0a6; font-size: calc(22 * var(--rpx)); text-align: center; padding: calc(60 * var(--rpx)) 0; }
.msg-row { margin-bottom: calc(20 * var(--rpx)); display: flex; flex-direction: column; align-items: flex-start; }
.msg-row.mine { align-items: flex-end; }
.msg-bubble { max-width: 78%; padding: calc(18 * var(--rpx)) calc(24 * var(--rpx)); border-radius: calc(18 * var(--rpx)); background: #fff; border: calc(1 * var(--rpx)) solid #edeef0; color: #1f3b2e; font-size: calc(24 * var(--rpx)); line-height: 1.6; }
.msg-row.mine .msg-bubble { background: #eaf3ec; border-color: #dce9df; }
.msg-time { margin-top: calc(6 * var(--rpx)); color: #b0b6b2; font-size: calc(18 * var(--rpx)); }
.composer { position: fixed; bottom: 0; left: 0; right: 0; max-width: var(--app-max-width); margin: 0 auto; display: flex; gap: calc(16 * var(--rpx)); padding: calc(16 * var(--rpx)) calc(24 * var(--rpx)); border-top: calc(1 * var(--rpx)) solid #edeef0; background: #fff; }
.composer-input { flex: 1; height: calc(72 * var(--rpx)); padding: 0 calc(20 * var(--rpx)); border: calc(1 * var(--rpx)) solid #e5e8e6; border-radius: calc(36 * var(--rpx)); background: #fafafa; font-size: calc(24 * var(--rpx)); }
.send-btn { width: calc(130 * var(--rpx)); height: calc(72 * var(--rpx)); border: 0; border-radius: calc(36 * var(--rpx)); background: #166a3f; color: #fff; font-size: calc(24 * var(--rpx)); }
.chat-error { display: flex; flex-direction: column; align-items: center; padding: calc(180 * var(--rpx)) calc(40 * var(--rpx)) 0; gap: calc(16 * var(--rpx)); }
.chat-error-title { font-size: calc(32 * var(--rpx)); font-weight: 650; color: #111315; }
.chat-error-desc { font-size: calc(24 * var(--rpx)); color: #6b7075; text-align: center; line-height: 1.6; }
.chat-error-btn { margin-top: calc(20 * var(--rpx)); padding: calc(14 * var(--rpx)) calc(60 * var(--rpx)); border: calc(1 * var(--rpx)) solid #d8dce0; border-radius: calc(36 * var(--rpx)); background: #fff; color: #111315; font-size: calc(24 * var(--rpx)); }
</style>
