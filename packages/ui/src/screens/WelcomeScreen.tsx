import { useState } from 'react';
import type { AppLocation } from '@94ai/client';
import { RELEASE_NOTES } from '@94ai/core';
import { BeeMascot } from '../components/BeeMascot';

export type PublicLocale = 'zh-TW' | 'en';

const labels = {
  'zh-TW': {
    headline: '手機查看 AI 額度',
    intro: '在手機或電腦查看 Codex、Antigravity 和 Claude Code 的額度、重置時間與使用趨勢。',
    values: ['免費開源', '自行部署', '資料由你掌管'],
    demo: '試用展示',
    install: '用 AI 協助安裝',
    setup: '開始設定',
    privacy: '先看隱私說明',
    requirements: '安裝需要 macOS 15+、Node.js 22、官方 OpenUsage 和你自己的 Firebase 專案。',
    preview: '額度儀表板展示',
    sample: '展示使用合成資料，與你的帳號無關。',
    windows: ['5 小時額度', '每週額度', '無資料'],
    unknown: '來源暫無資料',
    features: [
      ['從 Mac 讀取', 'Mac Companion 從支援的來源取得額度和本機使用統計。'],
      ['僅同步必要資料', '你的 Firebase 只接收額度和每日彙總。對話、程式碼及 AI 工具憑證留在 Mac。'],
      ['在瀏覽器查看', '使用 Web 版或加入手機主畫面，隨時查看最近同步的額度。'],
    ],
    latest: '最新公開版',
    updates: '查看全部更新',
  },
  en: {
    headline: 'See your AI quota at a glance',
    intro: 'Track quota, reset times and usage trends for Codex, Antigravity and Claude Code on your phone or computer.',
    values: ['Free & open source', 'Self-hosted', 'Your data stays yours'],
    demo: 'Try demo',
    install: 'Install with AI',
    setup: 'Start setup',
    privacy: 'Privacy guide',
    requirements: 'Installation requires macOS 15+, Node.js 22, official OpenUsage and your own Firebase project.',
    preview: 'Quota dashboard demo',
    sample: 'This demo uses synthetic data and does not access your accounts.',
    windows: ['5-hour quota', 'Weekly quota', 'Unavailable'],
    unknown: 'No data from this source',
    features: [
      ['Read on your Mac', 'Mac Companion collects quota and local usage statistics from supported sources.'],
      ['Sync only what you need', 'Your Firebase receives quota and daily totals. Chats, code and AI tool credentials stay on your Mac.'],
      ['Check from any browser', 'Use the web app or add it to your home screen to see your last synced quota.'],
    ],
    latest: 'Latest public release',
    updates: 'See all updates',
  },
} as const;

const demoRemaining = [51, 72, null] as const;
const publicInstallGuide = 'https://github.com/superafat/94AiUsageDashboard-Public/blob/v0.1.5/AI_INSTALL.md';

export function WelcomeScreen({ onNavigate, locale = 'zh-TW', onLocaleChange }: {
  onNavigate: (location: AppLocation) => void;
  locale?: PublicLocale;
  onLocaleChange?: (locale: PublicLocale) => void;
}) {
  const copy = labels[locale];
  const [demoOpen, setDemoOpen] = useState(false);
  const [windowIndex, setWindowIndex] = useState(0);
  const remaining = demoRemaining[windowIndex];
  const latest = RELEASE_NOTES[0];
  const release = locale === 'en' ? latest?.english : latest;

  return <main className="welcome-screen" lang={locale}>
    <header className="welcome-top">
      <div className="welcome-identity"><span className="welcome-brand"><BeeMascot size={26} /></span><strong>94AiUsageDashboard</strong></div>
      <div className="welcome-languages" role="group" aria-label={locale === 'en' ? 'Language' : '語言'}>
        <button type="button" lang="zh-TW" aria-pressed={locale === 'zh-TW'} onClick={() => onLocaleChange?.('zh-TW')}>繁中</button>
        <button type="button" lang="en" aria-pressed={locale === 'en'} onClick={() => onLocaleChange?.('en')}>English</button>
      </div>
    </header>

    <div className="welcome-intro">
      <section className="welcome-hero">
        <ul className="welcome-values">{copy.values.map((value) => <li key={value}>{value}</li>)}</ul>
        <h1>{copy.headline}</h1>
        <p>{copy.intro}</p>
        <div className="welcome-actions">
          <button className="primary-button" type="button" aria-expanded={demoOpen} aria-controls="welcome-demo-controls" onClick={() => setDemoOpen(!demoOpen)}>{copy.demo}</button>
          <a className="secondary-button" href={publicInstallGuide}>{copy.install}</a>
        </div>
        <p className="welcome-requirements">{copy.requirements}</p>
        <button className="welcome-text-button" type="button" onClick={() => onNavigate({ route: 'getting-started' })}>{copy.setup}</button>
        <button className="welcome-text-button welcome-privacy-link" type="button" onClick={() => onNavigate({ route: 'help' })}>{copy.privacy}</button>
      </section>

      <section className="welcome-preview" aria-label={copy.preview}>
        <h2>{copy.preview}</h2>
        <p className="welcome-demo-label">{copy.sample}</p>
        <div className="welcome-preview__header" aria-live="polite">
          <span>{copy.windows[windowIndex]}</span>
          {remaining === null ? <strong>{copy.unknown}</strong> : <b>{remaining}%</b>}
        </div>
        {remaining !== null && <meter min={0} max={100} value={remaining} aria-label={copy.windows[windowIndex]} />}
        <div id="welcome-demo-controls" className="welcome-demo-controls" hidden={!demoOpen}>
          {copy.windows.map((label, index) => <button key={label} type="button" aria-pressed={windowIndex === index}
            onClick={() => setWindowIndex(index)}>{label}</button>)}
        </div>
      </section>
    </div>

    <section className="welcome-features">{copy.features.map(([title, description]) => <article key={title}>
      <h2>{title}</h2><p>{description}</p>
    </article>)}</section>

    {latest && release && <section className="welcome-release">
      <h2>{copy.latest}</h2>
      <p><strong>v{latest.version}</strong> · <time dateTime={latest.date}>{latest.date}</time></p>
      <h3>{release.title}</h3>
      <ul>{release.highlights.map((highlight) => <li key={highlight}>{highlight}</li>)}</ul>
      {RELEASE_NOTES.slice(1, 3).map((entry) => <p key={entry.version}>
        <strong>v{entry.version}</strong> · {locale === 'en' ? entry.english.title : entry.title}
      </p>)}
      <button className="welcome-text-button" type="button" onClick={() => onNavigate({ route: 'updates' })}>{copy.updates}</button>
    </section>}
  </main>;
}
