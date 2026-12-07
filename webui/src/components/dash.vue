<script setup>
import { computed, ref, onMounted, onUnmounted } from 'vue';
import { useSystemStore } from '@/stores/system';
import { useSettingsStore } from '@/stores/settings';
import { readAdminJSON, adminErrorMessage } from '@/lib/admin';
import {
  DesktopOutlined, DatabaseOutlined, CheckCircleOutlined, CloseCircleOutlined,
  SyncOutlined, ClockCircleOutlined, InboxOutlined, ClusterOutlined,
} from '@ant-design/icons-vue';

const systemStore = useSystemStore();
const settingsStore = useSettingsStore();
const queueData = ref([]);
const queueStats = ref({ processing: 0, waiting: 0, total: 0 });
const queueError = ref('');
const refreshing = ref(false);
const lastRefresh = ref(null);
let timer;
let disposed = false;
let telemetryUpdatedAt = 0;

const successRate = computed(() => {
  const total = (systemStore.stats.success || 0) + (systemStore.stats.failed || 0);
  return total ? `${Math.round((systemStore.stats.success || 0) / total * 100)}%` : '--';
});
const memoryPercent = computed(() => Math.min(100, Math.round(
  (systemStore.memoryUsage.used || 0) / (systemStore.memoryUsage.total || 1) * 100)));
const storage = computed(() => systemStore.storage || {});
const modeName = computed(() => ({ normal: '标准', headless: '无头', xvfb: '虚拟显示' }[systemStore.status] || '未运行'));
const formatMemory = (mb = 0) => mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb < 1 ? mb.toFixed(2) : Math.round(mb)} MB`;
const formatUptime = (seconds = 0) => {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor(seconds % 86400 / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  return `${days ? `${days} 天 ` : ''}${hours} 时 ${minutes} 分`;
};
const resourceColor = (value) => value < 70 ? '#4aa57d' : value < 90 ? '#bc963b' : '#bd3445';

async function refreshData() {
  if (refreshing.value || disposed) return;
  clearTimeout(timer);
  refreshing.value = true;
  try {
    const operations = [];
    if (Date.now() - telemetryUpdatedAt >= 5000) {
      operations.push(systemStore.fetchStatus(), systemStore.fetchStats());
      telemetryUpdatedAt = Date.now();
    }
    operations.push((async () => {
      const data = await readAdminJSON('/admin/queue', { headers: settingsStore.getHeaders() });
      if (disposed) return;
      queueStats.value = { processing: data.processing || 0, waiting: data.waiting || 0, total: data.total || 0 };
      queueData.value = [
        ...(data.processingTasks || []).map((item) => ({ ...item, status: 'processing' })),
        ...(data.waitingTasks || []).map((item) => ({ ...item, status: 'waiting' })),
      ];
    })());
    await Promise.all(operations);
    queueError.value = '';
    lastRefresh.value = Date.now();
  } catch (error) {
    queueError.value = adminErrorMessage(error);
  } finally {
    refreshing.value = false;
    if (!disposed) timer = setTimeout(refreshData, document.hidden ? 20000
      : queueStats.value.processing + queueStats.value.waiting > 0 ? 1000 : 5000);
  }
}

function onVisibilityChange() {
  if (!document.hidden) void refreshData();
}
onMounted(() => {
  void refreshData();
  document.addEventListener('visibilitychange', onVisibilityChange);
});
onUnmounted(() => {
  disposed = true;
  clearTimeout(timer);
  document.removeEventListener('visibilitychange', onVisibilityChange);
});
</script>

<template>
  <div>
    <a-alert v-if="systemStore.safeMode?.enabled" type="error" show-icon
      message="服务处于安全模式，AI 接口不可用" :description="systemStore.safeMode.reason" style="margin-bottom: 20px" />
    <section class="metric-band" aria-label="请求概览">
      <div class="metric-cell"><span class="metric-label"><SyncOutlined />正在处理</span><strong class="metric-value">{{ queueStats.processing }}</strong><span class="metric-caption">{{ systemStore.stats.workers || 0 }} 个工作窗口</span></div>
      <div class="metric-cell"><span class="metric-label"><ClockCircleOutlined />等待排队</span><strong class="metric-value">{{ queueStats.waiting }}</strong><span class="metric-caption">当前请求队列</span></div>
      <div class="metric-cell"><span class="metric-label"><CheckCircleOutlined />今日成功</span><strong class="metric-value">{{ systemStore.stats.success || 0 }}</strong><span class="metric-caption">成功率 {{ successRate }}</span></div>
      <div class="metric-cell"><span class="metric-label"><CloseCircleOutlined />今日失败</span><strong class="metric-value">{{ systemStore.stats.failed || 0 }}</strong><span class="metric-caption">按服务所在时区统计</span></div>
    </section>
    <div class="telemetry-grid">
      <section class="telemetry-section surface-section">
        <div class="section-heading"><h2><DesktopOutlined />运行环境</h2><a-tag :color="systemStore.connected ? 'success' : 'default'">{{ modeName }}</a-tag></div>
        <dl class="property-list">
          <div><dt>系统版本</dt><dd>{{ systemStore.systemVersion || '--' }}</dd></div>
          <div><dt>服务运行时间</dt><dd>{{ formatUptime(systemStore.uptime) }}</dd></div>
          <div><dt>浏览器实例</dt><dd>{{ systemStore.stats.instances || 0 }} 个</dd></div>
        </dl>
        <div class="resource-row"><div><span>CPU 使用率</span><span>{{ systemStore.cpuUsage || 0 }}%</span></div><a-progress :percent="Number(systemStore.cpuUsage) || 0" :stroke-color="resourceColor(systemStore.cpuUsage)" :show-info="false" :stroke-width="5" /></div>
        <div class="resource-row"><div><span>内存</span><span>{{ formatMemory(systemStore.memoryUsage.used) }} / {{ formatMemory(systemStore.memoryUsage.total) }}</span></div><a-progress :percent="memoryPercent" :stroke-color="resourceColor(memoryPercent)" :show-info="false" :stroke-width="5" /></div>
      </section>
      <section class="telemetry-section surface-section">
        <div class="section-heading"><h2><DatabaseOutlined />数据存储</h2><a-tag :color="storage.engine === 'sqlite' ? 'success' : 'default'">{{ storage.engine === 'sqlite' ? '数据库' : '兼容模式' }}</a-tag></div>
        <dl class="property-list">
          <div><dt>配置与统计</dt><dd>{{ storage.engine === 'sqlite' ? 'SQLite' : 'YAML / JSON' }}</dd></div>
          <div><dt>请求历史</dt><dd>SQLite</dd></div>
          <div><dt>日志模式</dt><dd>{{ storage.journal_mode?.toUpperCase() || '--' }}</dd></div>
          <div><dt>状态库大小</dt><dd>{{ storage.database_bytes == null ? '--' : formatMemory(storage.database_bytes / 1048576) }}</dd></div>
          <div><dt>配置版本 / 结构版本</dt><dd>{{ storage.config_revision || '--' }} / {{ storage.schema_version || '--' }}</dd></div>
          <div><dt>统计天数</dt><dd>{{ storage.stats_days ?? '--' }}</dd></div>
        </dl>
      </section>
    </div>
    <section class="queue-section surface-section">
      <div class="section-heading"><h2><ClusterOutlined />请求队列</h2><a-tooltip title="刷新队列"><a-button type="text" aria-label="刷新队列" :loading="refreshing" @click="refreshData"><template #icon><SyncOutlined /></template></a-button></a-tooltip></div>
      <a-alert v-if="queueError" type="warning" show-icon :message="queueError" style="margin-bottom: 14px" />
      <a-list v-if="queueData.length" :data-source="queueData" :locale="{ emptyText: '暂无请求' }">
        <template #renderItem="{ item }">
          <a-list-item :key="item.id">
            <a-list-item-meta :title="item.model" :description="item.id" />
            <a-space wrap><a-tag v-if="item.worker" color="blue">{{ item.worker }}</a-tag><a-tag :color="item.status === 'processing' ? 'processing' : 'warning'">{{ item.status === 'processing' ? '处理中' : '排队中' }}</a-tag></a-space>
          </a-list-item>
        </template>
      </a-list>
      <div v-else class="queue-empty"><InboxOutlined />{{ lastRefresh ? '当前没有排队的请求' : '正在读取队列' }}</div>
    </section>
  </div>
</template>
