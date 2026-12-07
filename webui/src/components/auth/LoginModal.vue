<script setup>
import { ref, watch } from 'vue';
import { useSettingsStore } from '@/stores/settings';
import { message } from 'ant-design-vue';
import { LockOutlined } from '@ant-design/icons-vue';
import { adminErrorMessage } from '@/lib/admin';
import brandURL from '@/assets/brand.png';

const props = defineProps({
    visible: {
        type: Boolean,
        required: true
    }
});

const emit = defineEmits(['update:visible', 'success']);

const settingsStore = useSettingsStore();
const token = ref('');
const loading = ref(false);
watch(() => props.visible, (visible) => { if (visible) token.value = ''; });

const handleLogin = async () => {
    if (loading.value) return;
    if (!token.value.trim()) {
        message.warning('请输入 Token');
        return;
    }

    loading.value = true;
    try {
        const success = await settingsStore.checkAuth(token.value.trim());
        if (success) {
            settingsStore.setToken(token.value.trim());
            token.value = '';
            message.success('验证成功');
            emit('success');
            emit('update:visible', false);
        } else {
            message.error('Token 验证失败，请检查是否正确');
        }
    } catch (e) {
        message.error(adminErrorMessage(e));
    } finally {
        loading.value = false;
    }
};
</script>

<template>
    <a-modal :open="visible" :closable="false" :maskClosable="false" :footer="null" width="400px" class="login-panel"
        centered>
        <div style="padding: 20px 0;">
            <div class="login-brand">
                <img :src="brandURL" width="42" height="42" alt="">
                <div><h2>星光 AI 服务</h2><span>管理员身份验证</span></div>
            </div>

            <a-form layout="vertical">
                <a-form-item label="API Token">
                    <a-input-password v-model:value="token" placeholder="访问令牌" size="large" autocomplete="off"
                        @pressEnter="handleLogin">
                        <template #prefix>
                            <LockOutlined style="color: rgba(0,0,0,.25)" />
                        </template>
                    </a-input-password>
                </a-form-item>

                <a-button type="primary" block size="large" :loading="loading" @click="handleLogin">
                    验证并登录
                </a-button>
            </a-form>
        </div>
    </a-modal>
</template>
