<script setup>
import { ref, onMounted, onUnmounted } from 'vue';
import { useSettingsStore } from '@/stores/settings';
import { readAdminJSON, adminErrorMessage } from '@/lib/admin';
import {
  DesktopOutlined, DisconnectOutlined, ExpandOutlined, CompressOutlined, ReloadOutlined,
} from '@ant-design/icons-vue';

const settingsStore = useSettingsStore();
const loading = ref(true);
const statusLoading = ref(false);
const vncStatus = ref(null);
const statusError = ref('');
const connectionState = ref('disconnected');
const errorMessage = ref('');
const isFullscreen = ref(false);
const viewport = ref(null);
const vncContainer = ref(null);
let rfb = null;
let RFB = null;
let disposed = false;
let connectionGeneration = 0;

async function fetchVncStatus() {
  if (statusLoading.value) return;
  statusLoading.value = true;
  try {
    const data = await readAdminJSON('/admin/vnc/status', { headers: settingsStore.getHeaders() });
    if (typeof data.enabled !== 'boolean' || typeof data.xvfbMode !== 'boolean') {
      throw new Error('Invalid display status');
    }
    if (disposed) return;
    vncStatus.value = data;
    statusError.value = '';
    if (!data.enabled) disconnectVnc();
  } catch (error) {
    if (!disposed) statusError.value = adminErrorMessage(error);
  } finally {
    loading.value = false;
    statusLoading.value = false;
  }
}

async function connectVnc() {
  if (!vncStatus.value?.enabled || ['connecting', 'connected'].includes(connectionState.value)) return;
  disconnectVnc();
  const generation = ++connectionGeneration;
  connectionState.value = 'connecting';
  errorMessage.value = '';
  try {
    if (!RFB) RFB = (await import('@novnc/novnc/core/rfb.js')).default;
    if (disposed || generation !== connectionGeneration) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/admin/vnc?token=${encodeURIComponent(settingsStore.token)}`;
    const session = new RFB(vncContainer.value, wsUrl, { wsProtocols: ['binary'] });
    rfb = session;
    session.scaleViewport = true;
    session.clipViewport = false;
    session.resizeSession = false;
    session.addEventListener('connect', () => {
      if (rfb === session) connectionState.value = 'connected';
    });
    session.addEventListener('disconnect', (event) => {
      if (rfb !== session) return;
      rfb = null;
      connectionState.value = 'disconnected';
      if (!event.detail.clean) errorMessage.value = '远程显示连接中断';
    });
    session.addEventListener('securityfailure', () => {
      if (rfb === session) errorMessage.value = '远程显示认证失败';
    });
    session.addEventListener('credentialsrequired', () => session.sendCredentials({ password: '' }));
  } catch {
    if (disposed || generation !== connectionGeneration) return;
    connectionState.value = 'error';
    errorMessage.value = '无法连接远程显示服务';
  }
}

function disconnectVnc() {
  connectionGeneration += 1;
  const session = rfb;
  rfb = null;
  session?.disconnect();
  connectionState.value = 'disconnected';
}

async function toggleFullscreen() {
  if (!viewport.value) return;
  try {
    if (!document.fullscreenElement) await viewport.value.requestFullscreen();
    else await document.exitFullscreen();
  } catch {
    errorMessage.value = '当前浏览器无法进入全屏';
  }
}
function handleFullscreenChange() {
  isFullscreen.value = !!document.fullscreenElement;
}
onMounted(() => {
  void fetchVncStatus();
  document.addEventListener('fullscreenchange', handleFullscreenChange);
});
onUnmounted(() => {
  disposed = true;
  disconnectVnc();
  document.removeEventListener('fullscreenchange', handleFullscreenChange);
});
</script>

<template>
  <section class="surface-section">
    <div class="section-heading"><h2><DesktopOutlined />虚拟显示器</h2><a-tooltip title="刷新显示服务状态"><a-button type="text" aria-label="刷新显示服务状态" :loading="statusLoading" @click="fetchVncStatus"><template #icon><ReloadOutlined /></template></a-button></a-tooltip></div>
    <div v-if="loading" class="display-state"><a-spin /><h2>正在读取显示服务</h2></div>
    <template v-else>
      <a-alert v-if="statusError" type="warning" show-icon :message="statusError" class="display-error" />
      <div v-if="!vncStatus" class="display-state"><DisconnectOutlined /><h2>尚未取得显示服务状态</h2><a-button @click="fetchVncStatus">重新读取</a-button></div>
      <div v-else-if="!vncStatus.xvfbMode" class="display-state"><DesktopOutlined /><h2>当前服务未启用虚拟显示器</h2></div>
      <div v-else-if="!vncStatus.enabled" class="display-state"><DisconnectOutlined /><h2>远程显示服务未启动</h2></div>
      <template v-else>
        <div class="display-toolbar">
          <div><a-tag :color="connectionState === 'connected' ? 'success' : connectionState === 'connecting' ? 'processing' : 'default'">{{ { connected: '已连接', connecting: '连接中', disconnected: '未连接', error: '连接失败' }[connectionState] }}</a-tag></div>
          <a-space>
            <a-button v-if="connectionState !== 'connected'" type="primary" :loading="connectionState === 'connecting'" @click="connectVnc"><template #icon><DesktopOutlined /></template>连接</a-button>
            <a-button v-else @click="disconnectVnc"><template #icon><DisconnectOutlined /></template>断开</a-button>
            <a-tooltip :title="isFullscreen ? '退出全屏' : '全屏'"><a-button :aria-label="isFullscreen ? '退出全屏' : '全屏'" :disabled="connectionState !== 'connected'" @click="toggleFullscreen"><template #icon><CompressOutlined v-if="isFullscreen" /><ExpandOutlined v-else /></template></a-button></a-tooltip>
          </a-space>
        </div>
        <a-alert v-if="errorMessage" :message="errorMessage" type="error" show-icon class="display-error" />
        <div ref="viewport" class="display-viewport">
          <div ref="vncContainer" style="width: 100%; height: 100%"></div>
          <div v-if="connectionState !== 'connected'" class="display-placeholder"><DesktopOutlined /><span>{{ connectionState === 'connecting' ? '正在连接远程桌面' : '远程桌面未连接' }}</span></div>
        </div>
        <div class="display-meta"><span>显示器 {{ vncStatus.display }}</span><span>私有管理通道</span></div>
      </template>
    </template>
  </section>
</template>
