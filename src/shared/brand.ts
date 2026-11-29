/**
 * 产品名称（界面显示用）：只有一个名字 Capydown（Capybara 卡皮巴拉 + Markdown；原名 LazyBox / Slothdown）。
 * 中文语境需要说明时用 APP_DESCRIPTOR_ZH；「文字落下，时光便有了回声。」只作标语（APP_SLOGAN_ZH），不作产品名。
 * 安装包 / Bundle 名是 electron-builder 的 productName「Capydown」；appId 仍是 com.lazybox.app（见 CLAUDE.md）。
 */
export const APP_NAME = 'Capydown'
/** 窗口标题、关于面板、菜单共用 */
export const APP_DISPLAY_NAME = APP_NAME
/** 中文描述语：需要解释产品是什么时跟在名字后面 */
export const APP_DESCRIPTOR_ZH = '给公众号作者的 Markdown 编辑器'
/** 中文标语用于启动画面、欢迎页、关于面板和项目介绍。 */
export const APP_SLOGAN_ZH = '文字落下，时光便有了回声。'
/** 英文标语（英文 README / 官网） */
export const APP_SLOGAN_EN = 'Words find an echo in time.'
