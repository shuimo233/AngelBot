export const memoryCategoryLabels: Readonly<Record<string, string>> = {
  preference: '偏好', fact: '事实', event: '事项', knowledge: '参考资料', personality: '相处方式',
};

export const memoryCategoryLabel = (category: string) => Object.prototype.hasOwnProperty.call(memoryCategoryLabels, category)
  ? memoryCategoryLabels[category] : category || '未分类';
export const memoryScopeLabel = (scope: string) => scope === 'global' ? '所有对话' : '限定范围';

export const memoryOverviewScopeLabel = (scope: string) => scope === 'global'
  ? memoryScopeLabel(scope) : scope.trim() ? `范围未绑定 ${scope}` : '范围未记录';

const memorySources = new Map([
  ['user', '用户记录'],
  ['agent', '助手记录'],
  ['evolution_review', '助手学习建议'],
]);

export const memoryOverviewSourceLabel = (source: string) => memorySources.get(source)
  ?? (source.trim() ? `来源 ${source}` : '来源未记录');
