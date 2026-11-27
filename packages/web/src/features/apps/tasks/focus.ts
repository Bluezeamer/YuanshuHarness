// 从别处（应用详情的「任务」页签）跳到定时任务页时，先选中哪个任务：任务页挂载时取走一次。
let wanted: string | null = null;

export const focusTask = (id: string): void => {
  wanted = id;
};

export const takeFocusedTask = (): string | null => {
  const id = wanted;
  wanted = null;
  return id;
};
