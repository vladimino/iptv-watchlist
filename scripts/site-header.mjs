// The one site header (brand and main navigation) of every page, public and admin. A page holds a marker; the build puts the markup of
// src/site-header.html in its place, so the served document carries the header without any script. The Notification Center entry is added
// to `.masthead` by public/notifications.js. `<!--site-header:connection-->` adds the programme freshness badge of the programme page.
import fs from 'node:fs';

const EXTRA = '<!--site-header-extra-->';
const MARKER = /^[ \t]*<!--site-header(:connection)?-->\n/m;
// The compact «События» block under the sidebar filters of the pages that do not load app.js (public/events-feed.js fills it): one markup,
// src/activity-feed.html, put where the page holds `<!--activity-feed-->`.
const ACTIVITY = /^[ \t]*<!--activity-feed-->\n/m;
const CONNECTION = '<span class="demo-badge" id="connection-badge" title="Свежесть сохранённой программы">Загрузка программы</span>';

export function withSiteHeader(html) {
  const header = fs.readFileSync('src/site-header.html', 'utf8');
  if (!MARKER.test(html)) throw new Error('page without the site header marker');
  return html.replace(MARKER, (_, connection) => header.replace(EXTRA, () => connection ? CONNECTION : ''))
    .replace(ACTIVITY, () => fs.readFileSync('src/activity-feed.html', 'utf8'));
}

export const readPage = file => withSiteHeader(fs.readFileSync(file, 'utf8'));
