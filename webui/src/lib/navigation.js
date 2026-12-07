export const navigation = [
    {
        key: 'workspace', label: '工作台', path: '/',
        items: [
            { path: '/', label: '服务概览', icon: 'dashboard' },
            { path: '/tools/request', label: '请求与记录', icon: 'requests' },
        ],
    },
    {
        key: 'settings', label: '配置中心', path: '/settings/server',
        items: [
            { path: '/settings/server', label: '服务与队列', icon: 'server' },
            { path: '/settings/workers', label: '实例与工作池', icon: 'workers' },
            { path: '/settings/browser', label: '浏览器', icon: 'browser' },
            { path: '/settings/adapters', label: '模型适配器', icon: 'adapters' },
        ],
    },
    {
        key: 'tools', label: '系统管理', path: '/tools/display',
        items: [
            { path: '/tools/display', label: '远程显示', icon: 'display' },
            { path: '/tools/logs', label: '日志与统计', icon: 'logs' },
            { path: '/tools/cache', label: '数据与维护', icon: 'storage' },
        ],
    },
];

export function sectionForPath(path) {
    return navigation.find((section) => section.items.some((item) => item.path === path)) ?? navigation[0];
}

export function titleForPath(path) {
    return sectionForPath(path).items.find((item) => item.path === path)?.label ?? '服务概览';
}
