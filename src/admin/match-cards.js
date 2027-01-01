// The match cards of «Лимб» (ADR 0306), shared with the match of a waiting import item on «Списки» (AIR-1264). Pure markup: classes .wz-* and .gd-poster of public/admin.css.
const wzEscape = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
const wzPoster = film => film.poster ? `<img class="gd-poster" src="${wzEscape(film.poster)}" alt="" width="185" height="278">` : `<span class="gd-poster" aria-hidden="true">${wzEscape(film.title)}</span>`;
const wzCountry = code => { try { return new Intl.DisplayNames(['ru'], {type: 'region'}).of(code) || code; } catch { return code; } };
// `numbers` and `side` are ready markup: what is compared, and what can be done with the film.
const wzFilmHtml = (film, numbers, side) => {
  const directors = (film.directors || []).join(', '), cast = (film.cast || []).join(', ');
  return `<article class="wz-film">${wzPoster(film)}<div class="wz-info"><h3>${wzEscape(film.title)}${film.original && film.original !== film.title ? `<small>${wzEscape(film.original)}</small>` : ''}</h3><p class="wz-num">${numbers}</p>${directors ? `<p class="wz-who">реж. ${wzEscape(directors)}</p>` : ''}${cast ? `<p class="wz-who wz-cast">${wzEscape(cast)}</p>` : ''}</div>${side}${film.overview ? `<p class="wz-ov">${wzEscape(film.overview)}</p>` : ''}</article>`;
};
