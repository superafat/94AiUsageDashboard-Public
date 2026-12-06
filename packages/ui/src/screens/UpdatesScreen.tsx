import type { AppLocation } from '@94ai/client';
import { RELEASE_NOTES, type ReleaseNoteEntry } from '@94ai/core';
import type { PublicLocale } from './WelcomeScreen';

export interface UpdatesScreenProps {
  onNavigate: (location: AppLocation) => void;
  entries?: readonly ReleaseNoteEntry[];
  locale?: PublicLocale;
  signedOut?: boolean;
}

export function UpdatesScreen({ onNavigate, entries = RELEASE_NOTES, locale = 'zh-TW', signedOut = false }: UpdatesScreenProps) {
  const english = locale === 'en';
  const title = english ? 'Release updates' : '更新與公告';
  const back = signedOut ? (english ? 'Back to home' : '返回首頁') : '返回設定';

  return (
    <section className="product-screen updates-screen" lang={locale}>
      <button className="back-button" type="button" onClick={() => onNavigate({ route: signedOut ? 'dashboard' : 'settings' })}>
        {back}
      </button>
      <header className="screen-heading"><h1>{title}</h1></header>
      <div className="updates-list" aria-label={title}>
        {entries.map((entry) => {
          const copy = english ? entry.english : entry;
          return (
            <article key={entry.version} className="update-card" aria-labelledby={`update-title-${entry.version}`}>
              <div className="update-card__header">
                <strong className="update-card__version">v{entry.version}</strong>
                <time className="update-card__date" dateTime={entry.date}>{entry.date}</time>
              </div>
              <h2 id={`update-title-${entry.version}`} className="update-card__title">{copy.title}</h2>
              <ul className="update-card__highlights">{copy.highlights.map((item) => <li key={item}>{item}</li>)}</ul>
              {copy.details?.length ? <ul className="update-card__details">{copy.details.map((item) => <li key={item}>{item}</li>)}</ul> : null}
            </article>
          );
        })}
      </div>
    </section>
  );
}
