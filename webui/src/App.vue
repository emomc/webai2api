<script setup>
import { computed, ref, onMounted, onUnmounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { message } from 'ant-design-vue';
import {
  DashboardOutlined,
  DatabaseOutlined,
  CloudServerOutlined,
  ClusterOutlined,
  ChromeOutlined,
  AppstoreOutlined,
  DesktopOutlined,
  FileTextOutlined,
  PoweroffOutlined,
  GithubOutlined,
  ApiOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  LoadingOutlined,
  InboxOutlined,
  PictureOutlined,
  RocketOutlined,
  MenuOutlined
} from '@ant-design/icons-vue';
import { useSettingsStore } from '@/stores/settings';
import LoginModal from '@/components/auth/LoginModal.vue';
import { useSystemStore } from '@/stores/system';
import { navigation, sectionForPath, titleForPath } from '@/lib/navigation';
import { adminErrorMessage } from '@/lib/admin';
import brandURL from '@/assets/brand.png';

const router = useRouter();
const route = useRoute();
const settingsStore = useSettingsStore();
const systemStore = useSystemStore();

const currentSection = computed(() => sectionForPath(route.path));
const pageTitle = computed(() => titleForPath(route.path));
const menuIcons = {
  dashboard: DashboardOutlined, requests: RocketOutlined, server: CloudServerOutlined,
  workers: ClusterOutlined, browser: ChromeOutlined, adapters: AppstoreOutlined,
  display: DesktopOutlined, logs: FileTextOutlined, storage: DatabaseOutlined,
};
const collapsed = ref(true);
const isMobile = ref(false);
const loginVisible = ref(false);
const authenticated = ref(false);
const enterIconLoading = () => {
  settingsStore.setToken('');
  authenticated.value = false;
  loginVisible.value = true;
};
const theme = {
  token: {
    colorPrimary: '#087f5b', colorInfo: '#366bcc', colorSuccess: '#15966b',
    colorWarning: '#b58926', colorError: '#bd3445', colorText: '#24342b',
    colorTextSecondary: '#7b897f', colorBorder: '#dce5df',
    borderRadius: 6, fontSize: 13, controlHeight: 36,
    fontFamily: '"Inter", "Segoe UI", "Microsoft YaHei", "Noto Sans SC", sans-serif',
  },
};

// 接口测试抽屉
const apiTestDrawer = ref(false);
const apiTestResults = ref({
  models: { status: 'pending', data: null, error: null },
  cookies: { status: 'pending', data: null, error: null },
  chat: { status: 'pending', data: null, error: null }
});
const chatTestPrompt = ref('Say hello in one word');
const chatTestModel = ref('');
const chatModelList = ref([]);
const chatImageList = ref([]);
const chatStreamMode = ref(false);
const chatStreamContent = ref('');

// 获取模型列表
const fetchModelList = async () => {
  try {
    const res = await fetch('/v1/models', { headers: settingsStore.getHeaders() });
    if (res.ok) {
      const data = await res.json();
      chatModelList.value = data.data || [];
      if (chatModelList.value.length > 0 && !chatTestModel.value) {
        chatTestModel.value = chatModelList.value[0].id;
      }
    }
  } catch (e) {
    console.error('获取模型列表失败', e);
  }
};

// 图片转 base64
const fileToBase64 = (file) => {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
  });
};

// 图片上传前检查
const beforeUpload = (file) => {
  const allowedTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  if (!allowedTypes.includes(file.type)) {
    message.error('仅支持 PNG, JPEG, GIF, WebP 格式');
    return false;
  }
  if (chatImageList.value.length >= 10) {
    message.error('最多上传 10 张图片');
    return false;
  }
  return false; // 阻止自动上传，手动处理
};

// 处理图片选择
const handleImageChange = async (info) => {
  const file = info.file;
  if (file.status === 'removed') {
    chatImageList.value = chatImageList.value.filter(f => f.uid !== file.uid);
    return;
  }
  try {
    const base64 = await fileToBase64(file.originFileObj || file);
    chatImageList.value.push({
      uid: file.uid,
      name: file.name,
      base64
    });
  } catch (e) {
    message.error('图片读取失败');
  }
};

// 将 base64 转换为 blob URL
const base64ToBlob = (dataUri) => {
  const arr = dataUri.split(',');
  const mime = arr[0].match(/:(.*?);/)[1];
  const bstr = atob(arr[1]);
  let n = bstr.length;
  const u8arr = new Uint8Array(n);
  while (n--) {
    u8arr[n] = bstr.charCodeAt(n);
  }
  return URL.createObjectURL(new Blob([u8arr], { type: mime }));
};

// 解析内容中的 Markdown 图片和直接的视频 data URI
const parseMarkdownImages = (content) => {
  if (!content) return { text: '', images: [], videos: [] };

  // 检测是否是直接的 data:video/ 内容（非 markdown 格式）
  if (content.trim().startsWith('data:video/')) {
    try {
      const blobUrl = base64ToBlob(content.trim());
      return {
        text: '',
        images: [],
        videos: [{ src: blobUrl, type: 'video/mp4' }]
      };
    } catch (e) {
      console.error('视频转换失败', e);
      return { text: content, images: [], videos: [] };
    }
  }

  const imageRegex = /!\[([^\]]*)\]\(([^)]+)\)/g;
  const images = [];
  let match;
  let lastIndex = 0;
  let textParts = [];

  while ((match = imageRegex.exec(content)) !== null) {
    // 添加图片之前的文本
    if (match.index > lastIndex) {
      textParts.push(content.substring(lastIndex, match.index));
    }

    // 添加图片
    images.push({
      alt: match[1] || '图片',
      src: match[2],
      type: 'image'
    });

    lastIndex = imageRegex.lastIndex;
  }

  // 添加剩余文本
  if (lastIndex < content.length) {
    textParts.push(content.substring(lastIndex));
  }

  return {
    text: textParts.join('').trim(),
    images,
    videos: []
  };
};

const testApi = async (type) => {
  apiTestResults.value[type].status = 'loading';
  apiTestResults.value[type].error = null;
  apiTestResults.value[type].data = null;
  chatStreamContent.value = '';

  try {
    let url, options;
    if (type === 'models') {
      url = '/v1/models';
      options = { headers: settingsStore.getHeaders() };
    } else if (type === 'cookies') {
      url = '/v1/cookies';
      options = { headers: settingsStore.getHeaders() };
    } else if (type === 'chat') {
      url = '/v1/chat/completions';

      // 构建消息内容
      let content;
      if (chatImageList.value.length > 0) {
        // 多模态请求
        content = [
          { type: 'text', text: chatTestPrompt.value }
        ];
        for (const img of chatImageList.value) {
          content.push({
            type: 'image_url',
            image_url: { url: img.base64 }
          });
        }
      } else {
        content = chatTestPrompt.value;
      }

      options = {
        method: 'POST',
        headers: { ...settingsStore.getHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: chatTestModel.value,
          messages: [{ role: 'user', content }],
          stream: chatStreamMode.value
        })
      };

      // 流式请求处理
      if (chatStreamMode.value) {
        const res = await fetch(url, options);
        if (!res.ok) {
          const errData = await res.json();
          throw new Error(errData.error?.message || `HTTP ${res.status}`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            if (line.startsWith('data: ')) {
              const data = line.slice(6).trim();
              if (data === '[DONE]') continue;
              try {
                const json = JSON.parse(data);
                const delta = json.choices?.[0]?.delta?.content || '';
                chatStreamContent.value += delta;
              } catch { /* 忽略解析错误 */ }
            }
          }
        }

        apiTestResults.value[type].status = 'success';
        apiTestResults.value[type].data = { content: chatStreamContent.value };
        return;
      }
    }

    const res = await fetch(url, options);
    const data = await res.json();

    if (res.ok) {
      apiTestResults.value[type].status = 'success';
      // Chat 接口：提取 content
      if (type === 'chat' && data.choices?.[0]?.message?.content) {
        apiTestResults.value[type].data = { content: data.choices[0].message.content };
      } else {
        apiTestResults.value[type].data = data;
      }
    } else {
      apiTestResults.value[type].status = 'error';
      apiTestResults.value[type].error = data.error?.message || `HTTP ${res.status}`;
    }
  } catch (e) {
    apiTestResults.value[type].status = 'error';
    apiTestResults.value[type].error = e.message;
  }
};

const openApiTestDrawer = () => {
  apiTestDrawer.value = true;
  // 重置状态
  Object.keys(apiTestResults.value).forEach(key => {
    apiTestResults.value[key] = { status: 'pending', data: null, error: null };
  });
  chatImageList.value = [];
  // 获取模型列表
  fetchModelList();
};

const handleMenuClick = ({ key }) => {
  router.push(key);
  if (isMobile.value) collapsed.value = true;
};

const isInitializing = ref(true);
let connectionCheckInterval = null;
let connectionChecking = false;
let disposed = false;

async function checkConnection() {
  if (!settingsStore.token || connectionChecking) return;
  connectionChecking = true;
  const token = settingsStore.token;
  try {
    await systemStore.fetchStatus();
    if (disposed || settingsStore.token !== token) return;
    authenticated.value = true;
    loginVisible.value = false;
  } catch (e) {
    if (disposed || settingsStore.token !== token) return;
    if (e.status === 401 || e.status === 403) {
      authenticated.value = false;
      settingsStore.setToken('');
      loginVisible.value = true;
    } else {
      systemStore.connectionError = adminErrorMessage(e);
    }
  } finally {
    connectionChecking = false;
  }
}

function checkScreenSize() {
  isMobile.value = window.innerWidth <= 768;
  if (!isMobile.value) collapsed.value = false;
}

function onKeydown(event) {
  if (event.key === 'Escape' && isMobile.value) collapsed.value = true;
}

async function pollConnection() {
  await checkConnection();
  if (!disposed) connectionCheckInterval = setTimeout(pollConnection, document.hidden ? 20000 : 5000);
}

async function onLoginSuccess() {
  authenticated.value = true;
  await checkConnection();
}

onMounted(async () => {
  checkScreenSize();
  window.addEventListener('resize', checkScreenSize);
  window.addEventListener('keydown', onKeydown);
  try {
    if (!settingsStore.token) {
      loginVisible.value = true;
    } else {
      await checkConnection();
    }
  } finally {
    isInitializing.value = false;
  }
  if (!disposed) connectionCheckInterval = setTimeout(pollConnection, 5000);
});

onUnmounted(() => {
  disposed = true;
  window.removeEventListener('resize', checkScreenSize);
  window.removeEventListener('keydown', onKeydown);
  clearTimeout(connectionCheckInterval);
});
</script>

<template>
  <a-config-provider :theme="theme">
  <a-spin :spinning="isInitializing" tip="正在验证身份..." size="large"
    style="height: 100vh; display: flex; align-items: center; justify-content: center;" v-if="isInitializing" />
  <div v-else>
    <LoginModal v-model:visible="loginVisible" @success="onLoginSuccess" />
    <div class="ai-shell">
      <header class="app-topbar">
        <a-button v-if="isMobile" type="text" class="mobile-menu" aria-label="切换侧边栏" :aria-expanded="!collapsed" aria-controls="app-sidebar" @click="collapsed = !collapsed"><template #icon><MenuOutlined /></template></a-button>
        <router-link class="app-brand" to="/"><img :src="brandURL" width="30" height="30" alt=""><span>星光<span class="brand-divider">/</span><small>AI 服务</small></span></router-link>
        <nav class="global-nav" aria-label="主导航">
          <router-link v-for="section in navigation" :key="section.key" :to="section.path"
            :class="{ active: currentSection.key === section.key }" :aria-current="currentSection.key === section.key ? 'true' : undefined">{{ section.label }}</router-link>
        </nav>
        <div class="topbar-actions">
          <span class="connection-indicator" :class="{ online: authenticated && systemStore.connected }"><span></span>{{ authenticated && systemStore.connected ? '服务在线' : '等待连接' }}</span>
          <a-tooltip title="接口测试"><a-button type="text" aria-label="接口测试" :disabled="!authenticated" @click="openApiTestDrawer"><template #icon><ApiOutlined /></template></a-button></a-tooltip>
          <a-tooltip :title="authenticated ? '退出登录' : '登录'"><a-button type="text" :aria-label="authenticated ? '退出登录' : '登录'" @click="enterIconLoading"><template #icon><PoweroffOutlined /></template></a-button></a-tooltip>
        </div>
      </header>
      <div v-if="isMobile && !collapsed" class="sider-mask" @click="collapsed = true"></div>
      <aside id="app-sidebar" class="app-sidebar" :class="{ 'mobile-open': !collapsed }" :inert="isMobile && collapsed">
        <div class="sidebar-service"><span>当前服务</span><strong>网页 AI 桥接</strong><small>WebAI2API</small></div>
        <p class="sidebar-category">{{ currentSection.label }}</p>
        <a-menu :selectedKeys="[route.path]" mode="inline" @click="handleMenuClick">
          <a-menu-item v-for="item in currentSection.items" :key="item.path">
            <template #icon><component :is="menuIcons[item.icon]" /></template>{{ item.label }}
          </a-menu-item>
        </a-menu>
        <div class="sidebar-storage"><DatabaseOutlined /><span>{{ systemStore.storage.engine === 'sqlite' ? 'SQLite · WAL' : authenticated ? '文件 / SQLite' : '身份未验证' }}</span></div>
      </aside>
      <main class="app-main">
        <div class="route-heading"><div><p class="breadcrumb">AI 服务 <span>/</span> {{ currentSection.label }}</p><h1>{{ pageTitle }}</h1></div><span class="last-updated" v-if="systemStore.lastUpdated">同步于 {{ new Date(systemStore.lastUpdated).toLocaleTimeString() }}</span></div>
        <a-alert v-if="systemStore.connectionError && !loginVisible" type="warning" show-icon :message="systemStore.connectionError" class="connection-alert">
          <template #action><a-button size="small" type="text" @click="checkConnection">重试</a-button></template>
        </a-alert>
        <div class="app-content" v-if="authenticated && !loginVisible"><router-view /></div>
        <div class="auth-placeholder" v-else><DatabaseOutlined /><h2>{{ settingsStore.token ? '等待服务连接' : '管理会话未连接' }}</h2><a-button @click="settingsStore.token ? checkConnection() : loginVisible = true">{{ settingsStore.token ? '重试连接' : '登录' }}</a-button></div>
        <footer class="app-footer"><span>星光 · AI 服务工作空间</span><a href="https://github.com/foxhui/WebAI2API" target="_blank" rel="noreferrer" aria-label="WebAI2API 源码" title="WebAI2API 源码"><GithubOutlined /></a></footer>
      </main>
    </div>

    <!-- 接口测试抽屉 -->
    <a-drawer v-model:open="apiTestDrawer" title="接口测试" placement="right" :width="isMobile ? '100%' : 500">
      <a-space direction="vertical" style="width: 100%" size="large">
        <!-- Models 接口 -->
        <a-card title="GET /v1/models" size="small">
          <template #extra>
            <a-button size="small" type="primary" @click="testApi('models')"
              :loading="apiTestResults.models.status === 'loading'">
              测试
            </a-button>
          </template>
          <div v-if="apiTestResults.models.status === 'success'">
            <a-tag color="success">
              <CheckCircleOutlined /> 成功
            </a-tag>
            <div style="margin-top: 8px; font-size: 12px; color: #8c8c8c;">
              返回 {{ apiTestResults.models.data?.data?.length || 0 }} 个模型
            </div>
          </div>
          <div v-else-if="apiTestResults.models.status === 'error'">
            <a-tag color="error">
              <CloseCircleOutlined /> 失败
            </a-tag>
            <div style="margin-top: 8px; font-size: 12px; color: #ff4d4f;">
              {{ apiTestResults.models.error }}
            </div>
          </div>
          <div v-else style="color: #8c8c8c; font-size: 12px;">点击测试按钮开始</div>
        </a-card>

        <!-- Cookies 接口 -->
        <a-card title="GET /v1/cookies" size="small">
          <template #extra>
            <a-button size="small" type="primary" @click="testApi('cookies')"
              :loading="apiTestResults.cookies.status === 'loading'">
              测试
            </a-button>
          </template>
          <div v-if="apiTestResults.cookies.status === 'success'">
            <a-tag color="success">
              <CheckCircleOutlined /> 成功
            </a-tag>
            <div style="margin-top: 8px; font-size: 12px; color: #8c8c8c;">
              返回 {{ apiTestResults.cookies.data?.cookies?.length || 0 }} 个 Cookie
            </div>
          </div>
          <div v-else-if="apiTestResults.cookies.status === 'error'">
            <a-tag color="error">
              <CloseCircleOutlined /> 失败
            </a-tag>
            <div style="margin-top: 8px; font-size: 12px; color: #ff4d4f;">
              {{ apiTestResults.cookies.error }}
            </div>
          </div>
          <div v-else style="color: #8c8c8c; font-size: 12px;">点击测试按钮开始</div>
        </a-card>

        <!-- Chat 接口 -->
        <a-card title="POST /v1/chat/completions" size="small">
          <template #extra>
            <a-button size="small" type="primary" @click="testApi('chat')"
              :loading="apiTestResults.chat.status === 'loading'" :disabled="!chatTestModel">
              测试
            </a-button>
          </template>

          <!-- 模型选择 -->
          <div style="margin-bottom: 12px;">
            <div style="font-size: 12px; color: #8c8c8c; margin-bottom: 4px;">模型</div>
            <a-select v-model:value="chatTestModel" style="width: 100%" size="small" placeholder="选择模型" show-search>
              <a-select-option v-for="model in chatModelList" :key="model.id" :value="model.id">
                {{ model.id }}
              </a-select-option>
            </a-select>
          </div>

          <!-- 提示词 -->
          <div style="margin-bottom: 12px;">
            <div style="font-size: 12px; color: #8c8c8c; margin-bottom: 4px;">提示词</div>
            <a-textarea v-model:value="chatTestPrompt" placeholder="输入提示词" :rows="2" size="small" />
          </div>

          <!-- 图片上传 -->
          <div style="margin-bottom: 12px;">
            <div style="font-size: 12px; color: #8c8c8c; margin-bottom: 4px;">
              附加图片 ({{ chatImageList.length }}/10)
            </div>
            <a-upload-dragger :file-list="[]" :multiple="true" :before-upload="beforeUpload" @change="handleImageChange"
              accept=".png,.jpg,.jpeg,.gif,.webp" :show-upload-list="false" style="padding: 8px;">
              <p style="margin: 0;">
                <InboxOutlined style="font-size: 24px; color: #1890ff;" />
              </p>
              <p style="font-size: 12px; margin: 4px 0 0 0; color: #8c8c8c;">
                点击或拖拽上传图片 (PNG/JPEG/GIF/WebP)
              </p>
            </a-upload-dragger>
            <div v-if="chatImageList.length > 0" style="margin-top: 8px; display: flex; flex-wrap: wrap; gap: 4px;">
              <a-tag v-for="img in chatImageList" :key="img.uid" closable
                @close="chatImageList = chatImageList.filter(i => i.uid !== img.uid)">
                <PictureOutlined /> {{ img.name.slice(0, 15) }}{{ img.name.length > 15 ? '...' : '' }}
              </a-tag>
            </div>
          </div>

          <!-- 流式选项 -->
          <div style="margin-bottom: 12px;">
            <a-checkbox v-model:checked="chatStreamMode">流式响应</a-checkbox>
          </div>

          <!-- 测试结果 -->
          <!-- 加载中或成功：统一显示内容 -->
          <div v-if="apiTestResults.chat.status === 'loading' || apiTestResults.chat.status === 'success'">
            <!-- 状态标签 -->
            <div style="margin-bottom: 8px;">
              <a-tag v-if="apiTestResults.chat.status === 'loading'" color="processing">
                <LoadingOutlined /> {{ chatStreamMode ? '正在接收流式响应...' : '请求中，可能需要较长时间...' }}
              </a-tag>
              <a-tag v-else color="success">
                <CheckCircleOutlined /> 成功
              </a-tag>
            </div>

            <!-- 内容显示容器（流式用 chatStreamContent，成功后用 data.content） -->
            <div v-if="chatStreamMode ? chatStreamContent : apiTestResults.chat.data?.content"
              style="font-size: 12px; max-height: 400px; overflow-y: auto; background: #fafafa; padding: 8px; border-radius: 4px;">
              <!-- 文本内容 -->
              <pre
                v-if="parseMarkdownImages(chatStreamMode ? chatStreamContent : apiTestResults.chat.data?.content).text"
                style="white-space: pre-wrap; word-break: break-all; margin: 0 0 8px 0;">{{
                  parseMarkdownImages(chatStreamMode ? chatStreamContent : apiTestResults.chat.data?.content).text }}</pre>

              <!-- 图片展示 -->
              <div
                v-if="parseMarkdownImages(chatStreamMode ? chatStreamContent : apiTestResults.chat.data?.content).images.length > 0"
                style="display: flex; flex-direction: column; gap: 8px;">
                <div
                  v-for="(img, index) in parseMarkdownImages(chatStreamMode ? chatStreamContent : apiTestResults.chat.data?.content).images"
                  :key="index" style="border: 1px solid #d9d9d9; border-radius: 4px; padding: 4px; background: white;">
                  <div style="font-size: 11px; color: #8c8c8c; margin-bottom: 4px;">{{ img.alt }}</div>
                  <img :src="img.src" :alt="img.alt"
                    style="max-width: 100%; height: auto; display: block; border-radius: 2px;" />
                </div>
              </div>

              <!-- 视频展示 -->
              <div
                v-if="parseMarkdownImages(chatStreamMode ? chatStreamContent : apiTestResults.chat.data?.content).videos.length > 0"
                style="display: flex; flex-direction: column; gap: 8px;">
                <div
                  v-for="(video, index) in parseMarkdownImages(chatStreamMode ? chatStreamContent : apiTestResults.chat.data?.content).videos"
                  :key="'video-' + index"
                  style="border: 1px solid #d9d9d9; border-radius: 4px; padding: 4px; background: white;">
                  <div style="font-size: 11px; color: #8c8c8c; margin-bottom: 4px;">生成的视频</div>
                  <video :src="video.src" controls
                    style="max-width: 100%; height: auto; display: block; border-radius: 2px;">
                    您的浏览器不支持视频播放。
                  </video>
                </div>
              </div>
            </div>
          </div>

          <!-- 错误状态 -->
          <div v-else-if="apiTestResults.chat.status === 'error'">
            <a-tag color="error">
              <CloseCircleOutlined /> 失败
            </a-tag>
            <div style="margin-top: 8px; font-size: 12px; color: #ff4d4f;">
              {{ apiTestResults.chat.error }}
            </div>
          </div>
        </a-card>
      </a-space>
    </a-drawer>
  </div>
  </a-config-provider>
</template>
