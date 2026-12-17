// 移动端浮层/导航的三语固定文案。这里不并入主词典，是因为布局脚本在注入早期就会用到。

export type MobileLayoutLanguage = 'it' | 'en' | 'zh'

export const MOBILE_LAYOUT_MESSAGES = Object.freeze({
  it: Object.freeze({ closePanels: 'Chiudi pannelli', workspaceNavigation: 'Navigazione area di lavoro e sessioni', backToConversation: 'Torna alla conversazione' }),
  en: Object.freeze({ closePanels: 'Close panels', workspaceNavigation: 'Workspace and session navigation', backToConversation: 'Back to conversation' }),
  zh: Object.freeze({ closePanels: '关闭浮层', workspaceNavigation: '工作区与会话导航', backToConversation: '返回会话' }),
})
