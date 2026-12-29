import { createInstance } from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from '../i18n/locales/en/mobile.json';
import zh from '../i18n/locales/zh-CN/mobile.json';

// Use the main client's language preference without importing every workspace namespace.
let preference: string | null = null;
try { preference = localStorage.getItem('dovun.language'); } catch { /* browser language still works */ }
const lng = (preference || navigator.language).toLowerCase().startsWith('en') ? 'en' : 'zh-CN';
document.documentElement.lang = lng;
const i18n = createInstance();
void i18n.use(initReactI18next).init({
  lng, initAsync: false, defaultNS: 'mobile', fallbackLng: 'zh-CN',
  resources: { en: { mobile: en }, 'zh-CN': { mobile: zh } },
  interpolation: { escapeValue: false }, react: { useSuspense: false },
});
document.title = i18n.t('title');
