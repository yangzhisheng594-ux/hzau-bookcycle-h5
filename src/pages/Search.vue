<template>
  <view class="page-wrap">
    <view class="page-nav"><view class="nav-back" @click="goBack">‹</view><text class="nav-title">{{ pageTitle }}</text></view>
    <view class="search-bar">
      <input v-model="keyword" placeholder="书名、作者、课程编号或 ISBN" @input="onKeywordInput" @keyup.enter="search" />
      <view class="search-action" @click="search">搜索</view>
    </view>

    <BookLookupCard
      v-if="lookupState !== 'idle'"
      :state="lookupState"
      :book="lookupBook"
      :message="lookupMessage"
      :show-apply="false"
      @retry="retryIsbnLookup"
    />
    <view class="section-hint" v-if="lookupState === 'success'">同款在售</view>

    <view class="search-guide" v-if="showGuide">
      <view class="guide-title">按书名、作者、课程编号或 ISBN 搜索</view>
      <view class="guide-sub">教材封底有条形码，输入 13 位 ISBN 能直接定位到具体版本</view>
      <view class="guide-tags">
        <view class="guide-tag" v-for="t in hotKeywords" :key="t" @click="useHot(t)">{{ t }}</view>
      </view>
    </view>

    <view class="result-count" v-if="hasSearched && !isLoading">为你找到 {{ total }} 本相关书籍</view>
    <view class="book-list" v-if="books.length">
      <view class="book-card" v-for="item in books" :key="item.id" @click="openDetail(item.id)">
        <img class="cover" v-if="item.coverUrl" :src="item.coverUrl" loading="lazy" />
        <view class="cover placeholder" v-else>暂无封面</view>
        <view class="book-info"><view class="title">{{ item.title }}</view><view class="meta" v-if="item.author">{{ item.author }}</view><view class="course" v-if="item.courseCode">{{ item.courseCode }}</view><view class="price">¥{{ item.price }}</view></view>
      </view>
    </view>
    <view class="status" v-if="isLoading">正在寻找好书…</view>
    <view class="status" v-else-if="hasSearched && books.length === 0">没有找到相关书籍</view>
    <view class="status retry" v-if="loadFailed" @click="search">加载失败，点击重试</view>
    <view class="footer" v-if="hasMore && !isLoading" @click="loadMore">加载更多</view>
  </view>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { useRoute } from 'vue-router';
import * as wx from '../services/wx';
import BookLookupCard from '../components/BookLookupCard.vue';

const route = useRoute();

function useHot(word) {
  keyword.value = word;
  search();
}
const keyword = ref('');
const books = ref([]);
const page = ref(1);
const pageSize = 12;
const total = ref(0);
const hotKeywords = ['微生物学', '动物遗传学', '分析化学', '有机化学', '9787040184617'];
const showGuide = computed(() => !hasSearched.value && !isLoading.value && !books.value.length && lookupState.value === 'idle');
const hasMore = ref(false);
const hasSearched = ref(false);
const isLoading = ref(false);
const loadFailed = ref(false);
const collection = ref('');
const pageTitle = ref('搜索书籍');

// ISBN 直查
const isbn = ref('');
const lookupState = ref('idle'); // idle | loading | success | empty | error
const lookupBook = ref(null);
const lookupMessage = ref('');

const ISBN_RE = /^\d{9}[\dX]$|^97[89]\d{10}$/i;

onMounted(() => {
  const kw = String(route.query.keyword || '').trim();
  const isbnParam = String(route.query.isbn || '').replace(/[^0-9Xx]/g, '');
  const col = ['hot', 'recent'].includes(route.query.collection) ? route.query.collection : '';
  keyword.value = isbnParam || kw;
  collection.value = isbnParam ? '' : col;
  pageTitle.value = isbnParam ? 'ISBN 查询' : col === 'hot' ? '热门教材' : col === 'recent' ? '新书上架' : '搜索书籍';
  if (isbnParam) {
    isbn.value = isbnParam;
    lookupIsbn(isbnParam);
    loadBooks(true);
  } else if (kw || col) {
    loadBooks(true);
  }
  window.addEventListener('scroll', onReachBottom, { passive: true });
});

onUnmounted(() => window.removeEventListener('scroll', onReachBottom));

function onKeywordInput() {
  // 改动关键词即退出 ISBN 模式
  isbn.value = '';
  lookupState.value = 'idle';
  lookupBook.value = null;
}

function search() {
  const kw = keyword.value.trim();
  if (!kw && !collection.value) {
    wx.showToast({ title: '请输入搜索关键词', icon: 'none' });
    return;
  }
  if (ISBN_RE.test(kw)) {
    isbn.value = kw;
    collection.value = '';
    pageTitle.value = 'ISBN 查询';
    lookupIsbn(kw);
    loadBooks(true);
    return;
  }
  isbn.value = '';
  lookupState.value = 'idle';
  lookupBook.value = null;
  if (kw) { collection.value = ''; pageTitle.value = '搜索书籍'; }
  loadBooks(true);
}

async function lookupIsbn(code) {
  lookupState.value = 'loading';
  lookupBook.value = null;
  lookupMessage.value = '';
  try {
    const res = await wx.cloud.callFunction({ name: 'lookupBookByIsbn', data: { isbn: code } });
    const payload = (res && res.result) || {};
    if (payload.success && payload.data) {
      lookupBook.value = payload.data;
      lookupState.value = 'success';
    } else {
      lookupState.value = 'empty';
      lookupMessage.value = payload.message || '未收录这本书';
    }
  } catch (e) {
    console.error('[SearchPage] ISBN lookup failed:', e);
    lookupState.value = 'error';
    lookupMessage.value = '查询失败，请检查网络后重试';
  }
}

function retryIsbnLookup() {
  if (isbn.value) lookupIsbn(isbn.value);
}

async function loadBooks(reset = false) {
  if (isLoading.value || (!reset && !hasMore.value)) return;
  const pageToLoad = reset ? 1 : page.value + 1;
  isLoading.value = true;
  loadFailed.value = false;
  try {
    const kw = keyword.value.trim();
    const code = isbn.value;
    const type = code || kw ? 'search' : collection.value === 'hot' ? 'bestseller' : 'recent';
    // ISBN 模式按 isbn 字段精确筛同款在售
    const data = code
      ? { type, isbn: code, page: pageToLoad, pageSize }
      : { type, searchKeyword: kw, page: pageToLoad, pageSize };
    const res = await wx.cloud.callFunction({ name: 'getBooks', data });
    if (!res.result || !res.result.success) throw new Error((res.result && res.result.message) || '搜索失败');
    const result = res.result;
    books.value = reset ? result.data : books.value.concat(result.data || []);
    page.value = pageToLoad;
    total.value = result.pagination.totalItems || 0;
    hasMore.value = Boolean(result.pagination.hasMore);
    hasSearched.value = true;
  } catch (error) {
    console.error('[SearchPage] loadBooks failed:', error);
    hasSearched.value = true;
    loadFailed.value = true;
    wx.showToast({ title: (error && error.message) || '搜索失败，请重试', icon: 'none' });
  } finally {
    isLoading.value = false;
  }
}

function loadMore() { loadBooks(false); }
function onReachBottom() {
  const nearBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 80;
  if (nearBottom) loadBooks(false);
}
function goBack() { wx.navigateBack(); }
function openDetail(id) { wx.navigateTo({ url: `/pages/bookDetail/bookDetail?id=${id}` }); }
</script>

<style scoped>
.page-wrap { padding: 0 calc(24 * var(--rpx)) calc(32 * var(--rpx)); }
.page-nav { position: relative; display: flex; align-items: center; justify-content: center; height: calc(calc(104 * var(--rpx)) + env(safe-area-inset-top)); padding-top: env(safe-area-inset-top); box-sizing: border-box; }
.nav-title { color: #166a3f; font-size: calc(31 * var(--rpx)); font-weight: 750; }
.nav-back { position: absolute; left: 0; top: calc(calc(26 * var(--rpx)) + env(safe-area-inset-top)); display: flex; align-items: center; justify-content: center; width: calc(52 * var(--rpx)); height: calc(52 * var(--rpx)); border: calc(1 * var(--rpx)) solid #dfe9e1; border-radius: calc(14 * var(--rpx)); background: #fff; color: #2c463b; font-size: calc(48 * var(--rpx)); font-weight: 300; line-height: calc(46 * var(--rpx)); box-sizing: border-box; cursor: pointer; }
.search-bar { display: flex; align-items: center; height: calc(82 * var(--rpx)); padding-left: calc(20 * var(--rpx)); border: calc(1 * var(--rpx)) solid #e7e4de; border-radius: calc(17 * var(--rpx)); background: #fff; box-shadow: 0 calc(6 * var(--rpx)) calc(15 * var(--rpx)) rgba(22, 106, 63,.035); }
.search-bar input { flex: 1; min-height: calc(82 * var(--rpx)); color: #2c463b; font-size: calc(26 * var(--rpx)); min-width: 0; }
.search-action { display: flex; align-items: center; justify-content: center; width: calc(92 * var(--rpx)); height: calc(60 * var(--rpx)); margin-right: calc(10 * var(--rpx)); border-radius: calc(12 * var(--rpx)); background: #166a3f; color: #fff; font-size: calc(24 * var(--rpx)); font-weight: 650; cursor: pointer; flex: none; }
.result-count { padding: calc(22 * var(--rpx)) calc(4 * var(--rpx)) calc(12 * var(--rpx)); color: #7f9186; font-size: calc(23 * var(--rpx)); }
.section-hint { padding: calc(22 * var(--rpx)) calc(4 * var(--rpx)) calc(12 * var(--rpx)); color: #166a3f; font-size: calc(24 * var(--rpx)); font-weight: 650; }
.book-list { padding: 0 calc(20 * var(--rpx)); border: calc(1 * var(--rpx)) solid #ebe8e2; border-radius: calc(22 * var(--rpx)); background: #fff; box-shadow: 0 calc(8 * var(--rpx)) calc(20 * var(--rpx)) rgba(22, 106, 63,.03); }
.book-card { display: flex; padding: calc(20 * var(--rpx)) 0; border-bottom: calc(1 * var(--rpx)) solid #f0eeea; cursor: pointer; }
.book-card:last-child { border-bottom: 0; }
.cover { width: calc(124 * var(--rpx)); height: calc(164 * var(--rpx)); border-radius: calc(11 * var(--rpx)); background: #eff3ef; flex: none; object-fit: cover; }
.placeholder { display: flex; align-items: center; justify-content: center; color: #94a3b8; font-size: calc(21 * var(--rpx)); }
.book-info { display: flex; flex: 1; flex-direction: column; min-width: 0; padding: calc(3 * var(--rpx)) 0 calc(2 * var(--rpx)) calc(18 * var(--rpx)); }
.title { display: -webkit-box; overflow: hidden; color: #294438; font-size: calc(28 * var(--rpx)); font-weight: 650; line-height: 1.42; text-overflow: ellipsis; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
.meta { margin-top: calc(9 * var(--rpx)); color: #7a8e82; font-size: calc(22 * var(--rpx)); }
.course { align-self: flex-start; margin-top: calc(9 * var(--rpx)); padding: calc(4 * var(--rpx)) calc(9 * var(--rpx)); border-radius: calc(6 * var(--rpx)); background: #f3f5f1; color: #8f9f94; font-size: calc(20 * var(--rpx)); }
.price { margin-top: auto; color: #c98f1b; font-size: calc(30 * var(--rpx)); font-weight: 750; }
.status, .footer { padding: calc(72 * var(--rpx)) 0; color: #9daaa1; font-size: calc(26 * var(--rpx)); text-align: center; }
.retry, .footer { color: #b07f16; cursor: pointer; }
.footer { padding: calc(26 * var(--rpx)) 0; }

/* 初始引导 */
.search-guide { margin: calc(28 * var(--rpx)) calc(24 * var(--rpx)) 0; padding: calc(28 * var(--rpx)) calc(24 * var(--rpx)); border: calc(1 * var(--rpx)) solid #e6ece7; border-radius: calc(18 * var(--rpx)); background: #fff; }
.guide-title { color: #1f3b2e; font-size: calc(26 * var(--rpx)); font-weight: 700; }
.guide-sub { margin-top: calc(10 * var(--rpx)); color: #7d8f83; font-size: calc(22 * var(--rpx)); line-height: 1.6; }
.guide-tags { display: flex; flex-wrap: wrap; margin-top: calc(20 * var(--rpx)); }
.guide-tag { margin: 0 calc(12 * var(--rpx)) calc(12 * var(--rpx)) 0; padding: calc(10 * var(--rpx)) calc(22 * var(--rpx)); border: calc(1 * var(--rpx)) solid #e2ebe5; border-radius: calc(999 * var(--rpx)); background: #f7faf7; color: #4a6355; font-size: calc(22 * var(--rpx)); }
</style>
