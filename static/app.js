import { db } from './db.js';
import { startSync, syncSoon, onSync, syncStatus } from './sync.js';

// Placeholders so a very first launch with the Mac unreachable still renders
// something. The first sync replaces these with the real household from the
// server's seed.json, so in practice they are never seen.
const SEED_PEOPLE = [
  { id: 'person-1', name: 'Person One', initials: 'P1', color: 'blue', sort_order: 0, updated_at: 0 },
  { id: 'person-2', name: 'Person Two', initials: 'P2', color: 'amber', sort_order: 1, updated_at: 0 },
];
const SEED_CATEGORIES = [
  { id: 'cooking', name: 'Cooking', icon: '\u{1F373}', sort_order: 0, active: 1, updated_at: 0 },
  { id: 'dishes', name: 'Dishes', icon: '\u{1F37D}', sort_order: 1, active: 1, updated_at: 0 },
  { id: 'bathroom', name: 'Bathroom', icon: '\u{1F6BF}', sort_order: 2, active: 1, updated_at: 0 },
];

// Colour tokens must match the `color` column the server seeds, or every
// lookup misses and both series silently render in the fallback accent.
const SERIES_VAR = { blue: 'var(--series-blue)', amber: 'var(--series-amber)' };
const seriesColor = (person) => SERIES_VAR[person.color] || 'var(--accent)';

// --- dates -----------------------------------------------------------------
// All keys are local calendar dates. toISOString() is UTC and would roll the
// day over for anyone logging a chore late at night, so it's avoided here.

const pad = (n) => String(n).padStart(2, '0');
const key = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseKey = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (d, n) => { const c = new Date(d); c.setDate(c.getDate() + n); return c; };
const addMonths = (d, n) => { const c = new Date(d); c.setDate(1); c.setMonth(c.getMonth() + n); return c; };

function startOfWeek(d) {                    // weeks run Monday -> Sunday
  const c = new Date(d);
  c.setDate(c.getDate() - ((c.getDay() + 6) % 7));
  c.setHours(0, 0, 0, 0);
  return c;
}
const startOfMonth = (d) => new Date(d.getFullYear(), d.getMonth(), 1);
const endOfMonth = (d) => new Date(d.getFullYear(), d.getMonth() + 1, 0);

const DAY_FMT = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const RANGE_FMT = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
const MONTH_FMT = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });
const WEEKDAY_FMT = new Intl.DateTimeFormat(undefined, { weekday: 'narrow' });

function dayLabel(dayKey) {
  const today = key(new Date());
  if (dayKey === today) return 'Today';
  if (dayKey === key(addDays(new Date(), -1))) return 'Yesterday';
  if (dayKey === key(addDays(new Date(), 1))) return 'Tomorrow';
  return DAY_FMT.format(parseKey(dayKey));
}

// --- state -----------------------------------------------------------------

const state = {
  view: 'today',
  day: key(new Date()),
  range: 'week',
  anchor: new Date(),      // any date inside the trends period being viewed
  personFilter: null,      // person id -> trends show only their chores
  openNote: null,          // category id whose note is expanded on Today
  openChore: null,         // category id drilled into on Trends
  people: [],
  categories: [],
};

const $ = (sel) => document.querySelector(sel);
let noteTimer = null;

// --- boot ------------------------------------------------------------------

async function boot() {
  await db.open();

  // Seed locally if this device has never synced, so the first launch isn't blank.
  if ((await db.people()).length === 0) {
    await db.applyRemote({ people: SEED_PEOPLE, categories: SEED_CATEGORIES });
  }
  state.people = await db.people();
  state.categories = await db.categories();

  wireChrome();
  await renderToday();

  onSync((event) => {
    if (event.type === 'status') {
      $('#sync-dot').dataset.status = event.status;
    } else if (event.type === 'changed') {
      refreshFromRemote();
    }
  });
  $('#sync-dot').dataset.status = syncStatus();
  startSync();
}

async function refreshFromRemote() {
  state.people = await db.people();
  state.categories = await db.categories();
  if (state.view === 'today') await renderToday();
  else await renderTrends();
}

function wireChrome() {
  document.querySelectorAll('.segmented:not(.sub) .seg').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });
  document.querySelectorAll('.segmented.sub .seg').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.segmented.sub .seg').forEach((b) => {
        b.classList.toggle('active', b === btn);
        b.setAttribute('aria-selected', String(b === btn));
      });
      state.range = btn.dataset.range;
      state.anchor = new Date();
      renderTrends();
    });
  });

  $('#day-prev').addEventListener('click', () => shiftDay(-1));
  $('#day-next').addEventListener('click', () => shiftDay(1));
  $('#day-label').addEventListener('click', () => { state.day = key(new Date()); renderToday(); });

  $('#period-prev').addEventListener('click', () => shiftPeriod(-1));
  $('#period-next').addEventListener('click', () => shiftPeriod(1));
  $('#period-label').addEventListener('click', () => { state.anchor = new Date(); renderTrends(); });

}

function switchView(view) {
  state.view = view;
  document.querySelectorAll('.segmented:not(.sub) .seg').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === view);
    b.setAttribute('aria-selected', String(b.dataset.view === view));
  });
  $('#view-today').classList.toggle('active', view === 'today');
  $('#view-trends').classList.toggle('active', view === 'trends');
  if (view === 'today') renderToday(); else renderTrends();
}

function shiftDay(n) {
  state.day = key(addDays(parseKey(state.day), n));
  renderToday();
}

function shiftPeriod(n) {
  state.anchor = state.range === 'week' ? addDays(state.anchor, 7 * n) : addMonths(state.anchor, n);
  renderTrends();
}

// --- today -----------------------------------------------------------------

async function renderToday() {
  const day = state.day;
  $('#day-label').textContent = dayLabel(day);
  // Logging the future is almost always a mis-tap, so cap forward navigation.
  $('#day-next').disabled = day >= key(new Date());

  const checked = await db.claimsForDay(day);
  const list = $('#chores');
  list.textContent = '';

  for (const cat of state.categories) {
    const li = document.createElement('li');
    li.className = 'chore';

    const row = document.createElement('div');
    row.className = 'chore-row';

    const icon = document.createElement('span');
    icon.className = 'chore-icon';
    icon.textContent = cat.icon;
    icon.setAttribute('aria-hidden', 'true');

    const name = document.createElement('span');
    name.className = 'chore-name';
    name.textContent = cat.name;

    const taps = document.createElement('div');
    taps.className = 'chore-taps';

    const notes = await db.notesForDayCategory(day, cat.id);
    const anyNote = Object.values(notes).some((b) => (b || '').trim());

    const noteBtn = document.createElement('button');
    noteBtn.className = 'note-toggle';
    noteBtn.type = 'button';
    noteBtn.textContent = anyNote ? '\u{1F5D2}' : '\u{271A}';
    noteBtn.classList.toggle('has-note', anyNote);
    noteBtn.setAttribute('aria-label', `Notes for ${cat.name}`);
    noteBtn.setAttribute('aria-expanded', String(state.openNote === cat.id));

    for (const person of state.people) {
      const btn = document.createElement('button');
      btn.className = 'tap';
      btn.dataset.person = person.id;
      btn.dataset.color = person.color;
      btn.textContent = person.initials;
      const on = checked.has(`${cat.id}|${person.id}`);
      btn.setAttribute('aria-pressed', String(on));
      btn.setAttribute('aria-label', `${person.name} did ${cat.name}`);
      btn.addEventListener('click', () => toggle(btn, day, cat.id, person.id));
      taps.append(btn);
    }

    row.append(icon, name, noteBtn, taps);
    li.append(row);

    // One note per person, both always visible: you see what she wrote the
    // moment you open the chore, and each of you only ever writes your own row,
    // so two people editing at once can never overwrite each other.
    const wrap = document.createElement('div');
    wrap.className = 'note-wrap';
    wrap.hidden = state.openNote !== cat.id;

    let firstField = null;
    for (const person of state.people) {
      const field = document.createElement('div');
      field.className = 'note-field';

      const label = document.createElement('span');
      label.className = 'note-owner';
      label.dataset.color = person.color;
      label.textContent = person.initials;

      const ta = document.createElement('textarea');
      ta.rows = 2;
      ta.value = notes[person.id] || '';
      ta.placeholder = `${person.name}'s note…`;
      ta.setAttribute('aria-label', `${person.name}'s note about ${cat.name}`);
      ta.addEventListener('input', () => queueNote(day, cat.id, person.id, ta));
      ta.addEventListener('blur', () => flushNote(day, cat.id, person.id, ta));

      field.append(label, ta);
      wrap.append(field);
      if (!firstField) firstField = ta;
    }
    li.append(wrap);

    noteBtn.addEventListener('click', () => {
      state.openNote = state.openNote === cat.id ? null : cat.id;
      wrap.hidden = state.openNote !== cat.id;
      noteBtn.setAttribute('aria-expanded', String(!wrap.hidden));
      if (!wrap.hidden && firstField) firstField.focus();
    });

    list.append(li);
  }
}

function queueNote(day, categoryId, personId, ta) {
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => flushNote(day, categoryId, personId, ta), 600);
}

async function flushNote(day, categoryId, personId, ta) {
  clearTimeout(noteTimer);
  await db.setNote(day, categoryId, personId, ta.value);
  syncSoon();
}

async function toggle(btn, day, categoryId, personId) {
  const next = btn.getAttribute('aria-pressed') !== 'true';
  btn.setAttribute('aria-pressed', String(next));   // optimistic; never awaits the network
  await db.setClaim(day, categoryId, personId, next);
  syncSoon();
}

// --- trends ----------------------------------------------------------------

async function renderTrends() {
  const { from, to, buckets, label, atLatest } = periodShape();
  $('#period-label').textContent = label;
  $('#period-next').disabled = atLatest;

  const claims = await db.claimsBetween(from, to);
  const filter = state.personFilter;

  // Totals always cover everyone -- they double as the filter control, so they
  // have to keep showing the number you'd get by switching to the other person.
  const totals = new Map(state.people.map((p) => [p.id, 0]));
  const perChore = new Map(state.categories.map((c) => [c.id, 0]));
  for (const b of buckets) b.counts = new Map(state.people.map((p) => [p.id, 0]));

  for (const c of claims) {
    if (totals.has(c.person_id)) totals.set(c.person_id, totals.get(c.person_id) + 1);
    const bucket = buckets.find((b) => c.day >= b.from && c.day <= b.to);
    if (bucket && bucket.counts.has(c.person_id)) {
      bucket.counts.set(c.person_id, bucket.counts.get(c.person_id) + 1);
    }
    if (!filter || c.person_id === filter) {
      if (perChore.has(c.category_id)) perChore.set(c.category_id, perChore.get(c.category_id) + 1);
    }
  }

  const visible = filter ? state.people.filter((p) => p.id === filter) : state.people;
  const who = filter ? (state.people.find((p) => p.id === filter) || {}).name : null;
  $('#heading-history').textContent = who ? `${who} over time` : 'Over time';
  $('#heading-chore').textContent = who ? `${who} by chore` : 'By chore';

  renderTotals(totals);
  renderHistory(buckets, visible);
  renderByChore(perChore);
  await renderChoreDetail(from, to);
}

function periodShape() {
  const buckets = [];
  if (state.range === 'week') {
    const start = startOfWeek(state.anchor);
    const end = addDays(start, 6);
    for (let i = 0; i < 7; i++) {
      const d = addDays(start, i);
      buckets.push({ from: key(d), to: key(d), label: WEEKDAY_FMT.format(d) });
    }
    return {
      from: key(start),
      to: key(end),
      buckets,
      label: `${RANGE_FMT.format(start)} – ${RANGE_FMT.format(end)}`,
      atLatest: key(start) >= key(startOfWeek(new Date())),
    };
  }

  const start = startOfMonth(state.anchor);
  const end = endOfMonth(state.anchor);
  let cursor = start;
  let n = 1;
  while (cursor <= end) {
    const weekEnd = addDays(startOfWeek(cursor), 6);
    const to = weekEnd > end ? end : weekEnd;
    buckets.push({ from: key(cursor), to: key(to), label: `W${n++}` });
    cursor = addDays(to, 1);
  }
  return {
    from: key(start),
    to: key(end),
    buckets,
    label: MONTH_FMT.format(start),
    atLatest: key(start) >= key(startOfMonth(new Date())),
  };
}

function renderTotals(totals) {
  const el = $('#totals');
  el.textContent = '';
  el.classList.toggle('filtered', state.personFilter !== null);

  for (const person of state.people) {
    const selected = state.personFilter === person.id;
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'total-card';
    card.classList.toggle('selected', selected);
    card.setAttribute('aria-pressed', String(selected));
    card.style.setProperty('--card-accent', seriesColor(person));
    card.addEventListener('click', () => {
      state.personFilter = selected ? null : person.id;   // tap again to clear
      renderTrends();
    });

    const name = document.createElement('div');
    name.className = 'total-name';
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = seriesColor(person);
    name.append(swatch, document.createTextNode(person.name));

    const count = document.createElement('div');
    count.className = 'total-count';
    count.textContent = totals.get(person.id) || 0;

    const unit = document.createElement('div');
    unit.className = 'total-unit';
    unit.textContent = (totals.get(person.id) === 1) ? 'chore logged' : 'chores logged';

    card.append(name, count, unit);
    el.append(card);
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs) => {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) node.setAttribute(k, v);
  return node;
};

/** Bar with a 4px rounded top, square where it meets the baseline. */
function barPath(x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h);
  return `M${x},${y + h} V${y + rr} Q${x},${y} ${x + rr},${y}`
       + ` H${x + w - rr} Q${x + w},${y} ${x + w},${y + rr} V${y + h} Z`;
}

function renderHistory(buckets, people) {
  const host = $('#history');
  host.textContent = '';

  const shown = (b) => people.map((p) => b.counts.get(p.id) || 0);
  const max = Math.max(1, ...buckets.flatMap(shown));
  if (buckets.every((b) => shown(b).every((v) => v === 0))) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'Nothing logged in this period yet.';
    host.append(empty);
    return;
  }

  const W = 340, H = 160, padL = 22, padR = 6, padT = 10, padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const yMax = niceMax(max);

  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img' });
  const chartTitle = svgEl('title', {});
  chartTitle.textContent = 'Chores logged per person over the selected period';
  svg.append(chartTitle);

  // Recessive gridlines, drawn under the marks.
  const ticks = yMax <= 3 ? yMax : 3;
  for (let i = 0; i <= ticks; i++) {
    const v = Math.round((yMax / ticks) * i);
    const y = padT + plotH - (v / yMax) * plotH;
    svg.append(svgEl('line', { class: 'grid-line', x1: padL, y1: y, x2: W - padR, y2: y }));
    const label = svgEl('text', { class: 'axis-label', x: padL - 6, y: y + 3, 'text-anchor': 'end' });
    label.textContent = v;
    svg.append(label);
  }

  const slot = plotW / buckets.length;
  const barW = Math.min(13, (slot - 8) / people.length - 2);   // 2px surface gap in the pair

  buckets.forEach((bucket, i) => {
    const groupW = barW * people.length + 2 * (people.length - 1);
    const x0 = padL + slot * i + (slot - groupW) / 2;

    people.forEach((person, j) => {
      const value = bucket.counts.get(person.id) || 0;
      const x = x0 + j * (barW + 2);
      if (value > 0) {
        const h = (value / yMax) * plotH;
        const bar = svgEl('path', {
          d: barPath(x, padT + plotH - h, barW, h, 4),
          fill: seriesColor(person),
        });
        const tip = svgEl('title', {});
        tip.textContent = `${person.name}: ${value}`;
        bar.append(tip);
        svg.append(bar);
      }
    });

    const label = svgEl('text', {
      class: 'axis-label', x: padL + slot * i + slot / 2, y: H - 6, 'text-anchor': 'middle',
    });
    label.textContent = bucket.label;
    svg.append(label);
  });

  svg.append(svgEl('line', { class: 'grid-line', x1: padL, y1: padT + plotH, x2: W - padR, y2: padT + plotH }));
  host.append(svg);

  // A legend earns its place only with two or more series; filtered to one
  // person, the heading above the chart already names them.
  if (people.length < 2) return;
  const legend = document.createElement('div');
  legend.className = 'legend';
  for (const person of people) {
    const item = document.createElement('span');
    item.className = 'legend-item';
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = seriesColor(person);
    item.append(swatch, document.createTextNode(person.name));
    legend.append(item);
  }
  host.append(legend);
}

function niceMax(max) {
  if (max <= 3) return max;
  return Math.ceil(max / 3) * 3;   // keeps the three gridlines on whole numbers
}

function renderByChore(perChore) {
  const el = $('#by-chore');
  el.textContent = '';
  for (const cat of state.categories) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chore-link';
    btn.setAttribute('aria-expanded', String(state.openChore === cat.id));
    btn.classList.toggle('open', state.openChore === cat.id);

    const icon = document.createElement('span');
    icon.className = 'chore-icon';
    icon.textContent = cat.icon;
    icon.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.className = 'chore-name';
    name.style.flex = '1';
    name.textContent = cat.name;
    const count = document.createElement('span');
    count.className = 'count';
    count.textContent = perChore.get(cat.id) || 0;
    const chev = document.createElement('span');
    chev.className = 'chev';
    chev.textContent = '›';
    chev.setAttribute('aria-hidden', 'true');

    btn.append(icon, name, count, chev);
    btn.addEventListener('click', () => {
      state.openChore = state.openChore === cat.id ? null : cat.id;
      renderTrends();
    });
    li.append(btn);
    el.append(li);
  }
}

/** Day-by-day history for one chore: who did it, and the note left that day. */
async function renderChoreDetail(from, to) {
  const host = $('#chore-detail');
  const cat = state.categories.find((c) => c.id === state.openChore);
  if (!cat) { host.hidden = true; host.textContent = ''; return; }

  host.hidden = false;
  host.textContent = '';

  const filter = state.personFilter;
  const claims = (await db.claimsBetween(from, to))
    .filter((c) => c.category_id === cat.id && (!filter || c.person_id === filter));
  const notes = await db.notesForCategory(cat.id, from, to);

  const blank = (day) => ({ day, who: [], notes: [] });
  const byDay = new Map();
  for (const c of claims) {
    if (!byDay.has(c.day)) byDay.set(c.day, blank(c.day));
    const person = state.people.find((p) => p.id === c.person_id);
    if (person) byDay.get(c.day).who.push(person);
  }
  // A note can exist on a day nobody ticked the chore -- still worth showing.
  for (const n of notes) {
    if (filter && n.person_id !== filter) continue;
    if (!byDay.has(n.day)) byDay.set(n.day, blank(n.day));
    byDay.get(n.day).notes.push(n);
  }

  const days = [...byDay.values()].sort((a, b) => b.day.localeCompare(a.day));

  const head = document.createElement('div');
  head.className = 'detail-head';
  head.textContent = `${cat.icon} ${cat.name} · ${days.length} ${days.length === 1 ? 'day' : 'days'}`;
  host.append(head);

  if (!days.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'Nothing logged for this chore in this period.';
    host.append(empty);
    return;
  }

  const ul = document.createElement('ul');
  ul.className = 'detail-list';
  for (const entry of days) {
    const li = document.createElement('li');

    const top = document.createElement('div');
    top.className = 'detail-row';
    const date = document.createElement('span');
    date.className = 'detail-date';
    date.textContent = DAY_FMT.format(parseKey(entry.day));

    const who = document.createElement('span');
    who.className = 'detail-who';
    for (const person of entry.who) {
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.dataset.color = person.color;
      chip.textContent = person.initials;
      who.append(chip);
    }
    top.append(date, who);
    li.append(top);

    for (const n of entry.notes) {
      const person = state.people.find((p) => p.id === n.person_id);
      const note = document.createElement('p');
      note.className = 'detail-note';
      const who = document.createElement('span');
      who.className = 'note-owner';
      who.dataset.color = person ? person.color : '';
      who.textContent = person ? person.initials : '?';
      note.append(who, document.createTextNode(n.body));
      li.append(note);
    }
    ul.append(li);
  }
  host.append(ul);
}

// --- go --------------------------------------------------------------------

boot().catch((err) => {
  console.error('[homework] failed to start', err);
  document.body.insertAdjacentHTML('afterbegin',
    `<p style="padding:20px;color:#e34948">Couldn't start: ${err.message}</p>`);
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((err) => {
      // Plain HTTP has no secure context, so this is expected until Tailscale
      // HTTPS is in front of the app. Everything else still works.
      console.debug('[homework] service worker unavailable:', err.message);
    });
  });
}
