import { defineStore } from 'pinia';
import { message } from 'ant-design-vue';
import { useSettingsStore } from './settings';
import { readAdminJSON, adminErrorMessage } from '@/lib/admin';

export const useSystemStore = defineStore('system', {
    state: () => ({
        // 系统状态
        status: '',
        version: '1.0.0',
        systemVersion: '',
        uptime: 0,
        cpuUsage: 0,
        memoryUsage: {
            total: 0,
            used: 0,
            free: 0
        },
        storage: {},
        connected: false,
        lastUpdated: null,
        connectionError: '',

        // 安全模式状态
        safeMode: {
            enabled: false,
            reason: null
        },

        // 仪表盘统计信息
        stats: {
            totalRequests: 0,
            successRate: 0,
            activeWorkers: 0,
            totalWorkers: 0,
            avgResponseTime: 0,
            success: 0,
            failed: 0
        }
    }),

    actions: {
        // 获取系统状态
        async fetchStatus() {
            const settingsStore = useSettingsStore();
            try {
                const data = await readAdminJSON('/admin/status', {
                    headers: settingsStore.getHeaders()
                });
                this.$patch({ ...data, connected: true, connectionError: '', lastUpdated: Date.now() });
                return true;
            } catch (error) {
                this.connected = false;
                this.connectionError = adminErrorMessage(error);
                throw error;
            }
        },

        // 获取仪表盘统计信息
        async fetchStats() {
            const settingsStore = useSettingsStore();
            try {
                this.stats = await readAdminJSON('/admin/stats', {
                    headers: settingsStore.getHeaders()
                });
                return true;
            } catch (error) {
                this.connectionError = adminErrorMessage(error);
                return false;
            }
        },

        // 重启服务
        async restartService(options = {}) {
            const settingsStore = useSettingsStore();
            const { loginMode, workerName } = options;
            try {
                const response = await fetch('/admin/restart', {
                    method: 'POST',
                    headers: {
                        ...settingsStore.getHeaders(),
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({ loginMode, workerName })
                });
                const data = await response.json();
                if (data.success) {
                    message.success(data.message || '服务重启中...');
                    return true;
                } else {
                    message.error('重启失败');
                    return false;
                }
            } catch (error) {
                message.error('重启请求失败');
                return false;
            }
        },

        // 停止服务
        async stopService() {
            const settingsStore = useSettingsStore();
            try {
                const response = await fetch('/admin/stop', {
                    method: 'POST',
                    headers: settingsStore.getHeaders()
                });
                const data = await response.json();
                if (data.success) {
                    message.success(data.message || '服务停止中...');
                    return true;
                } else {
                    message.error('停止失败');
                    return false;
                }
            } catch (error) {
                message.error('停止请求失败');
                return false;
            }
        }
    }
});
