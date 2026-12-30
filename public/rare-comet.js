// The «Редкий гость» comet and tag (ADR 0322), one definition each: build.mjs appends this file to the served app.js and notifications.js.
// The /films and Person cards call `rareTag` when they are painted, after app.js has run.
function rareCometSVG(size=14,width=1.8){return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" aria-hidden="true" focusable="false"><circle cx="16" cy="8" r="4"/><path d="M12 9 4 20M11 6 5 10M17 12l-4 8"/></svg>`;}
function rareTag(){return `<span class="rare-badge" role="img" aria-label="Редкий гость" title="Редкий гость">${rareCometSVG()}Редкий гость</span>`;}
