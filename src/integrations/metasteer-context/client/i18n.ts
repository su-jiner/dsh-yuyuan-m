// 文案翻译入口，按 key 从中文/英文词典取值并替换占位符。

export type Translate = (key: string, params?: Record<string, string | number>) => string

export { DICT_ZH, type DictKey } from './i18nZh'
export { DICT_EN } from './i18nEn'
