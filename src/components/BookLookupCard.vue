<template>
  <view class="lookup-card" v-if="state !== 'idle'">

    <!-- 加载骨架 -->
    <template v-if="state === 'loading'">
      <view class="sk-cover"></view>
      <view class="sk-body">
        <view class="sk-line w70"></view>
        <view class="sk-line w45"></view>
        <view class="sk-line w55"></view>
      </view>
    </template>

    <!-- 命中 -->
    <template v-else-if="state === 'success'">
      <img v-if="book && book.coverUrl" class="cover" :src="book.coverUrl" alt="封面" loading="lazy" />
      <view v-else class="cover placeholder">无封面</view>
      <view class="body">
        <view class="title">{{ book.title || '未知书名' }}</view>
        <view class="meta">{{ book.author || '作者未知' }} · {{ book.publisher || '出版社未知' }}</view>
        <view class="meta">{{ book.edition || '版次未知' }}<text v-if="book.price"> · 定价 ¥{{ book.price }}</text></view>
        <view class="selling" v-if="book.sellingCount > 0">已有 {{ book.sellingCount }} 本在售</view>
        <view class="source">来源：{{ sourceText }}</view>
      </view>
      <view class="actions">
        <button v-if="showApply" type="button" class="btn primary" @click="$emit('apply')">填入</button>
        <button v-if="book.sellingCount > 0" type="button" class="btn ghost" @click="$emit('look')">看看</button>
      </view>
    </template>

    <!-- 未收录 / 失败 -->
    <template v-else>
      <view class="state-icon">{{ state === 'empty' ? '·' : '!' }}</view>
      <view class="body">
        <view class="state-text">{{ message || (state === 'empty' ? '未收录这本书，可直接手填' : '查询失败，请重试') }}</view>
      </view>
      <view class="actions">
        <button v-if="state === 'error'" type="button" class="btn ghost" @click="$emit('retry')">重试</button>
      </view>
    </template>

  </view>
</template>

<script setup>
import { computed } from 'vue';

const props = defineProps({
  state: { type: String, default: 'idle' },
  book: { type: Object, default: null },
  message: { type: String, default: '' },
  showApply: { type: Boolean, default: true }
});

defineEmits(['apply', 'retry', 'look']);

const sourceText = computed(() => {
  if (!props.book) return '';
  const map = {
    local: '本校教材库',
    'local+showapi': '本校教材库 + 网络书目',
    showapi: '网络书目'
  };
  return map[props.book.source] || '图书库';
});
</script>

<style scoped>
.lookup-card {
  display: flex;
  align-items: flex-start;
  margin-top: calc(16 * var(--rpx));
  padding: calc(20 * var(--rpx));
  border: calc(1 * var(--rpx)) solid #e3ece6;
  border-radius: calc(16 * var(--rpx));
  background: #f7fbf8;
}

.cover {
  flex: none;
  width: calc(96 * var(--rpx));
  height: calc(132 * var(--rpx));
  margin-right: calc(18 * var(--rpx));
  border-radius: calc(8 * var(--rpx));
  background: #e8efe9;
  object-fit: cover;
}
.cover.placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  color: #a9b8ad;
  font-size: calc(18 * var(--rpx));
}

.body { flex: 1; min-width: 0; }
.title {
  display: -webkit-box;
  overflow: hidden;
  color: #1f3b2e;
  font-size: calc(27 * var(--rpx));
  font-weight: 700;
  line-height: 1.4;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.meta {
  margin-top: calc(8 * var(--rpx));
  overflow: hidden;
  color: #6f8579;
  font-size: calc(21 * var(--rpx));
  line-height: 1.4;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.selling {
  display: inline-block;
  margin-top: calc(10 * var(--rpx));
  padding: calc(4 * var(--rpx)) calc(12 * var(--rpx));
  border-radius: 999px;
  background: #fdf1e8;
  color: #c96a34;
  font-size: calc(19 * var(--rpx));
}
.source {
  margin-top: calc(8 * var(--rpx));
  color: #a3b0a7;
  font-size: calc(18 * var(--rpx));
}

.actions {
  flex: none;
  display: flex;
  flex-direction: column;
  margin-left: calc(14 * var(--rpx));
}
.btn {
  padding: calc(10 * var(--rpx)) calc(20 * var(--rpx));
  border: 0;
  border-radius: 999px;
  font-size: calc(21 * var(--rpx));
  line-height: 1.2;
  text-align: center;
  cursor: pointer;
}
.btn + .btn { margin-top: calc(10 * var(--rpx)); }
.btn.primary { background: #166a3f; color: #fff; font-weight: 600; }
.btn.ghost { border: calc(1 * var(--rpx)) solid #cfdcd3; background: #fff; color: #3f6b58; }

.state-icon {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: calc(44 * var(--rpx));
  height: calc(44 * var(--rpx));
  margin-right: calc(14 * var(--rpx));
  border-radius: 50%;
  background: #eef3ef;
  color: #8fa397;
  font-size: calc(26 * var(--rpx));
  font-weight: 700;
}
.state-text {
  color: #6f8579;
  font-size: calc(22 * var(--rpx));
  line-height: 1.5;
}

.sk-cover {
  flex: none;
  width: calc(96 * var(--rpx));
  height: calc(132 * var(--rpx));
  margin-right: calc(18 * var(--rpx));
  border-radius: calc(8 * var(--rpx));
  background: #e9efea;
}
.sk-body { flex: 1; padding-top: calc(6 * var(--rpx)); }
.sk-line {
  height: calc(20 * var(--rpx));
  margin-bottom: calc(14 * var(--rpx));
  border-radius: calc(6 * var(--rpx));
  background: #e9efea;
}
.sk-line.w70 { width: 70%; }
.sk-line.w45 { width: 45%; }
.sk-line.w55 { width: 55%; }

@media (min-width: 900px) {
  .lookup-card { padding: calc(22 * var(--rpx)); }
}
</style>
