export const defaultTraits = {
  tone: 0,
  verbosity: 0,
  formality: 0,
  humor: 0,
  dependence: 0,
  intimacy: 0,
  patience: 5,
};

export const TRAIT_LABELS: Record<keyof typeof defaultTraits, { title: string; left: string; right: string }> = {
  tone: { title: '语气', left: '温和', right: '冷静' },
  verbosity: { title: '回复详略', left: '简洁', right: '详尽' },
  formality: { title: '用语风格', left: '正式', right: '口语化' },
  humor: { title: '幽默感', left: '少开玩笑', right: '多开玩笑' },
  dependence: { title: '互动主动性', left: '以回应为主', right: '主动交流' },
  intimacy: { title: '交流熟悉度', left: '保持专业距离', right: '像朋友一样交流' },
  patience: { title: '卡点解释', left: '直答卡点', right: '分步解释' },
};
