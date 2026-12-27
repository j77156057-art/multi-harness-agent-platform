// Tiny pure helpers shared by the shell (main.js) and the lazy opening wizard.
// Keeping these out of opening-host.js lets the first screen use them without
// downloading the opening wizard + phone component on startup.
export const OPENING_GOAL_MAX = 120;

// 向导里显示的项目名只取项目本名；平台项目号单独放在边界说明里。
// 以前把「（平台项目 N）」拼进项目名，派单标题会变成
// 「重开-112（平台项目 112） · 修开工链路…」，读起来像另一个项目。
export function openingProjectName(name) {
  const value = String(name ?? '').trim();
  return value || '未命名项目';
}
