/* מגדלי הצלה בישראל — אפליקציית ניווט ושיתוף לכוננים */
(function () {
  'use strict';

  var DATA_URL = 'data/stations.json';
  var PREFS_KEY = 'lifeguard.prefs.v1';
  var PAGE_SIZE = 40;

  var DISTRICTS = [
    { key: 'north', label: 'צפון' },
    { key: 'haifa', label: 'חיפה' },
    { key: 'center', label: 'מרכז' },
    { key: 'telaviv', label: 'תל אביב' },
    { key: 'south', label: 'דרום' }
  ];

  var SEA_LABELS = {
    med: 'ים תיכון',
    kinneret: 'כינרת',
    deadsea: 'ים המלח',
    redsea: 'ים סוף',
    jordan: 'נהר הירדן',
    other: 'אחר'
  };

  var STATUS_LABELS = {
    declared: 'חוף מוכרז — עמדת הצלה מאוישת בעונה',
    forbidden: 'אסור לרחצה — ללא שירותי הצלה',
    unregulated: 'חוף נטול מעמד — ללא שירותי הצלה'
  };

  var STATUS_SHORT = {
    declared: 'מוכרז לרחצה',
    forbidden: 'אסור לרחצה',
    unregulated: 'נטול מעמד'
  };

  /* קיצורים נפוצים שכוננים מקלידים. הביטוי \b של JS לא עובד על עברית,
     ולכן ההחלפה נעשית על מחרוזת מרופדת ברווחים במקום ב-regex. */
  var PHRASE_ALIASES = [
    ['ת א', 'תל אביב'],
    ['ראשל צ', 'ראשון לציון'],
    ['ראשלצ', 'ראשון לציון'],
    ['תא', 'תל אביב'],
    ['קריית', 'קרית'],
    ['ים המלח', 'מלח'],
    ['ים סוף', 'סוף'],
    ['הים התיכון', 'תיכון'],
    ['ים תיכון', 'תיכון'],
    ['כנרת', 'כינרת']
  ];

  var state = {
    stations: [],
    meta: null,
    filtered: [],
    shown: 0,
    hiddenByDeclared: 0,
    origin: null,
    geoOn: false,
    /* ברירת מחדל: רק חופים מוכרזים — אלה החופים שבהם באמת יש מגדל ומציל.
       שאר הרשומות במאגר הן קטעי חוף ללא הצלה, וניתן להציג אותן בלחיצה על הצ'יפ. */
    prefs: { district: 'all', muni: 'all', sea: 'all', declaredOnly: true }
  };

  var el = {};

  /* ---------- עזרים ---------- */

  function $(id) { return document.getElementById(id); }

  var NIQQUD = /[֑-ׇ]/g;
  var PUNCT = /["'׳״`\-–—־.,()\[\]\/\\]+/g;

  function normalize(text) {
    var s = String(text || '').replace(NIQQUD, '').replace(PUNCT, ' ');
    return s.replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function expandAliases(text) {
    var s = ' ' + text + ' ';
    for (var i = 0; i < PHRASE_ALIASES.length; i++) {
      s = s.split(' ' + PHRASE_ALIASES[i][0] + ' ').join(' ' + PHRASE_ALIASES[i][1] + ' ');
    }
    return s.trim();
  }

  function loadPrefs() {
    try {
      var raw = localStorage.getItem(PREFS_KEY);
      if (raw) {
        var saved = JSON.parse(raw);
        for (var k in state.prefs) {
          if (Object.prototype.hasOwnProperty.call(saved, k)) state.prefs[k] = saved[k];
        }
      }
    } catch (e) { /* אחסון חסום — ממשיכים עם ברירות מחדל */ }
  }

  function savePrefs() {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(state.prefs)); } catch (e) { /* מתעלמים */ }
  }

  function distanceMeters(lat1, lon1, lat2, lon2) {
    var R = 6371000;
    var toRad = Math.PI / 180;
    var p1 = lat1 * toRad, p2 = lat2 * toRad;
    var dp = (lat2 - lat1) * toRad, dl = (lon2 - lon1) * toRad;
    var a = Math.sin(dp / 2) * Math.sin(dp / 2) +
            Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  function formatDistance(m) {
    if (m == null) return '';
    if (m < 950) return Math.round(m / 10) * 10 + ' מ׳';
    return (m / 1000).toFixed(m < 10000 ? 1 : 0) + ' ק״מ';
  }

  function wazeUrl(s) {
    return 'https://waze.com/ul?ll=' + s.lat + '%2C' + s.lon + '&navigate=yes';
  }

  function mapsUrl(s) {
    return 'https://www.google.com/maps/search/?api=1&query=' + s.lat + '%2C' + s.lon;
  }

  function appBaseUrl() {
    return location.origin + location.pathname.replace(/index\.html$/, '');
  }

  function navLink(s) {
    return appBaseUrl() + '?nav=' + s.id;
  }

  function shareText(s) {
    var where = [s.city || s.muni, s.beach && s.beach !== s.name ? s.beach : ''].filter(Boolean).join(' · ');
    return 'מגדל/תחנת הצלה: ' + s.name +
           (where ? '\n' + where : '') +
           '\nניווט בוויז: ' + wazeUrl(s) +
           '\nפרטים: ' + navLink(s);
  }

  function toast(message) {
    el.toast.textContent = message;
    el.toast.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.toast.hidden = true; }, 2200);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); resolve(); } catch (e) { reject(e); }
      document.body.removeChild(ta);
    });
  }

  /* ---------- סינון ומיון ---------- */

  /* האם התחנה עוברת את כל הסינונים למעט סינון "מאוישות בלבד" */
  function matchesRest(s, terms, p) {
    if (p.sea !== 'all' && s.seaKey !== p.sea) return false;
    if (!terms.length) {
      if (p.district !== 'all' && s.districtKey !== p.district) return false;
      if (p.muni !== 'all' && s.muni !== p.muni) return false;
    }
    for (var i = 0; i < terms.length; i++) {
      if (s.q.indexOf(terms[i]) === -1) return false;
    }
    return true;
  }

  function applyFilters() {
    var query = expandAliases(normalize(el.q.value));
    var terms = query ? query.split(' ').filter(Boolean) : [];
    var p = state.prefs;
    var hiddenByDeclared = 0;

    state.filtered = state.stations.filter(function (s) {
      if (p.declaredOnly && s.statusKey !== 'declared') {
        /* סופרים כמה תוצאות "נחסמו" רק בגלל סינון התחנות המאוישות */
        if (matchesRest(s, terms, p)) hiddenByDeclared++;
        return false;
      }
      return matchesRest(s, terms, p);
    });

    state.hiddenByDeclared = hiddenByDeclared;

    if (state.origin) {
      state.filtered.forEach(function (s) {
        s._d = distanceMeters(state.origin.lat, state.origin.lon, s.lat, s.lon);
      });
    }

    if (state.geoOn && state.origin) {
      state.filtered.sort(function (a, b) { return a._d - b._d; });
    } else {
      /* חופים מוכרזים (עם מציל) תמיד קודמים; אחריהם לפי רלוונטיות/רשות/שם */
      state.filtered.sort(function (a, b) {
        var ad = a.statusKey === 'declared' ? 0 : 1;
        var bd = b.statusKey === 'declared' ? 0 : 1;
        if (ad !== bd) return ad - bd;
        if (terms.length) {
          var ai = a.q.indexOf(terms[0]), bi = b.q.indexOf(terms[0]);
          if (ai !== bi) return ai - bi;
        } else if (a.muni !== b.muni) {
          return a.muni.localeCompare(b.muni, 'he');
        }
        return a.name.localeCompare(b.name, 'he');
      });
    }

    state.shown = 0;
    render(true);
  }

  /* ---------- תצוגה ---------- */

  function escapeHtml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function badge(text, kind) {
    return '<span class="badge' + (kind ? ' badge--' + kind : '') + '">' + escapeHtml(text) + '</span>';
  }

  function cardHtml(s) {
    var where = [s.city, s.muni].filter(function (v, i, arr) {
      return v && arr.indexOf(v) === i;
    }).join(' · ');
    var dist = (state.origin && s._d != null) ? '<span class="card__dist">' + formatDistance(s._d) + '</span>' : '';

    return '<li class="card" data-id="' + s.id + '">' +
      '<div class="card__head">' +
        '<div>' +
          '<h2 class="card__name">' + escapeHtml(s.name) + '</h2>' +
          (where ? '<p class="card__where">' + escapeHtml(where) + '</p>' : '') +
        '</div>' + dist +
      '</div>' +
      '<div class="badges">' +
        badge(STATUS_SHORT[s.statusKey] || s.status, s.statusKey) +
        badge(SEA_LABELS[s.seaKey] || s.sea) +
      '</div>' +
      '<div class="card__actions">' +
        '<a class="btn btn--primary" href="' + wazeUrl(s) + '" target="_blank" rel="noopener" data-act="waze">ניווט בוויז</a>' +
        '<button class="btn" type="button" data-act="share">שיתוף</button>' +
        '<button class="btn btn--ghost" type="button" data-act="details">פרטים</button>' +
      '</div>' +
    '</li>';
  }

  function render(reset) {
    if (reset) el.list.innerHTML = '';

    var next = state.filtered.slice(state.shown, state.shown + PAGE_SIZE);
    if (next.length) {
      el.list.insertAdjacentHTML('beforeend', next.map(cardHtml).join(''));
      state.shown += next.length;
    }

    el.more.hidden = state.shown >= state.filtered.length;
    el.empty.hidden = state.filtered.length > 0;
    if (!state.filtered.length) {
      if (state.prefs.declaredOnly && state.hiddenByDeclared) {
        el.empty.innerHTML = 'אין תחנות הצלה מאוישות שמתאימות לחיפוש, אבל נמצאו ' +
          state.hiddenByDeclared + ' קטעי חוף ללא שירותי הצלה.' +
          '<br><button class="btn btn--ghost" type="button" id="showAll" style="margin-top:12px">הצג גם קטעי חוף ללא הצלה</button>';
      } else {
        el.empty.textContent = 'לא נמצאו תוצאות. נסו שם אחר, או הרחיבו את האזור ל"כל הארץ".';
      }
    }

    var scope = describeScope();
    el.statusLine.textContent = state.filtered.length
      ? 'מציג ' + state.shown + ' מתוך ' + state.filtered.length + ' תחנות' + (scope ? ' · ' + scope : '')
      : '';
  }

  function describeScope() {
    var parts = [];
    if (el.q.value.trim()) {
      parts.push('חיפוש חופשי בכל הארץ');
    } else {
      var d = DISTRICTS.filter(function (x) { return x.key === state.prefs.district; })[0];
      parts.push(d ? 'מחוז ' + d.label : 'כל הארץ');
      if (state.prefs.muni !== 'all') parts.push(state.prefs.muni);
    }
    if (state.prefs.declaredOnly) parts.push('מאוישות בלבד');
    if (state.geoOn && state.origin) parts.push('לפי קרבה אליי');
    return parts.join(' · ');
  }

  function fillMunis() {
    var current = state.prefs.muni;
    var pool = state.stations.filter(function (s) {
      return state.prefs.district === 'all' || s.districtKey === state.prefs.district;
    });
    var names = [];
    pool.forEach(function (s) { if (s.muni && names.indexOf(s.muni) === -1) names.push(s.muni); });
    names.sort(function (a, b) { return a.localeCompare(b, 'he'); });

    el.muni.innerHTML = '<option value="all">הכול</option>' +
      names.map(function (n) {
        return '<option value="' + escapeHtml(n) + '">' + escapeHtml(n) + '</option>';
      }).join('');

    if (names.indexOf(current) !== -1) {
      el.muni.value = current;
    } else {
      state.prefs.muni = 'all';
      el.muni.value = 'all';
    }
  }

  /* ---------- גיליון פרטים ---------- */

  function openSheet(s) {
    el.sheetTitle.textContent = s.name;
    el.sheetSub.textContent = [s.beach !== s.name ? s.beach : '', s.city, s.muni]
      .filter(function (v, i, arr) { return v && arr.indexOf(v) === i; }).join(' · ');

    el.sheetBadges.innerHTML =
      badge(STATUS_LABELS[s.statusKey] || s.status, s.statusKey) +
      badge(SEA_LABELS[s.seaKey] || s.sea) +
      (s.declaredType ? badge('חוף ' + s.declaredType) : '') +
      (s.operator ? badge('מופעל: ' + s.operator) : '');

    el.sheetWaze.href = wazeUrl(s);
    el.sheetMaps.href = mapsUrl(s);
    el.sheetWa.href = 'https://wa.me/?text=' + encodeURIComponent(shareText(s));

    /* [תווית, ערך, ניתן להעתקה, כיוון כתיבה LTR] */
    var facts = [
      ['מחוז', s.district],
      ['נ.צ (WGS84)', s.lat.toFixed(5) + ', ' + s.lon.toFixed(5), true, true],
      ['נ.צ רשת ישראל', 'מזרח ' + s.itm[0] + ' · צפון ' + s.itm[1], true]
    ];
    if (s.lengthM) facts.push(['אורך קטע החוף', s.lengthM + ' מ׳']);
    if (state.origin && s._d != null) facts.push(['מרחק ממני', formatDistance(s._d)]);

    el.sheetFacts.innerHTML = facts.map(function (f) {
      var cls = [f[3] ? 'mono' : '', f[2] ? 'fact--copy' : ''].filter(Boolean).join(' ');
      return '<dt>' + escapeHtml(f[0]) + '</dt>' +
             '<dd' + (cls ? ' class="' + cls + '"' : '') + (f[3] ? ' dir="ltr"' : '') +
             (f[2] ? ' role="button" tabindex="0" title="הקשה מעתיקה"' : '') + '>' +
             escapeHtml(f[1]) + '</dd>';
    }).join('');

    el.sheet.dataset.id = s.id;
    el.sheet.hidden = false;
    document.body.style.overflow = 'hidden';
    if (history.replaceState) history.replaceState(null, '', '#' + s.id);
  }

  function closeSheet() {
    el.sheet.hidden = true;
    document.body.style.overflow = '';
    if (history.replaceState) history.replaceState(null, '', location.pathname + location.search);
  }

  function byId(id) {
    for (var i = 0; i < state.stations.length; i++) {
      if (state.stations[i].id === id) return state.stations[i];
    }
    return null;
  }

  function shareStation(s) {
    var payload = { title: 'מגדל הצלה — ' + s.name, text: shareText(s) };
    if (navigator.share) {
      navigator.share(payload).catch(function () { /* המשתמש ביטל */ });
    } else {
      copyText(shareText(s)).then(function () {
        toast('הפרטים והקישור הועתקו');
      }).catch(function () { toast('לא ניתן להעתיק'); });
    }
  }

  /* ---------- מיקום ---------- */

  function toggleGeo() {
    if (state.geoOn) {
      state.geoOn = false;
      el.btnNear.classList.remove('is-on');
      applyFilters();
      return;
    }
    if (!navigator.geolocation) { toast('שירותי מיקום אינם זמינים'); return; }

    el.btnNear.textContent = 'מאתר…';
    navigator.geolocation.getCurrentPosition(function (pos) {
      state.origin = { lat: pos.coords.latitude, lon: pos.coords.longitude };
      state.geoOn = true;
      el.btnNear.textContent = '📍 הקרוב אליי';
      el.btnNear.classList.add('is-on');
      applyFilters();
    }, function () {
      el.btnNear.textContent = '📍 הקרוב אליי';
      toast('לא הצלחנו לאתר מיקום. בדקו הרשאות מיקום.');
    }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
  }

  /* ---------- מסך ניווט משותף (?nav=) ---------- */

  function handleNavParam(stations) {
    var params = new URLSearchParams(location.search);
    var id = params.get('nav');
    if (!id) return false;

    var s = null;
    for (var i = 0; i < stations.length; i++) if (stations[i].id === id) { s = stations[i]; break; }
    if (!s) return false;

    var gate = $('navGate');
    $('navGateTitle').textContent = s.name;
    $('navGateSub').textContent = [s.city || s.muni, STATUS_SHORT[s.statusKey]].filter(Boolean).join(' · ') +
      ' — פותח את וויז…';
    $('navGateWaze').href = wazeUrl(s);
    $('navGateMaps').href = mapsUrl(s);
    $('navGateBack').addEventListener('click', function () {
      gate.hidden = true;
      $('app').hidden = false;
      history.replaceState(null, '', appBaseUrl() + '#' + s.id);
      openSheet(s);
    });

    $('app').hidden = true;
    gate.hidden = false;

    setTimeout(function () { location.href = wazeUrl(s); }, 700);
    return true;
  }

  /* ---------- אתחול ---------- */

  function syncChips() {
    Array.prototype.forEach.call(document.querySelectorAll('.chip[data-sea]'), function (chip) {
      chip.classList.toggle('is-on', chip.dataset.sea === state.prefs.sea);
    });
    el.chipDeclared.setAttribute('aria-pressed', state.prefs.declaredOnly ? 'true' : 'false');
  }

  function bindEvents() {
    var debounce;
    el.q.addEventListener('input', function () {
      el.qClear.hidden = !el.q.value;
      clearTimeout(debounce);
      debounce = setTimeout(applyFilters, 120);
    });

    el.qClear.addEventListener('click', function () {
      el.q.value = '';
      el.qClear.hidden = true;
      el.q.focus();
      applyFilters();
    });

    el.district.addEventListener('change', function () {
      state.prefs.district = el.district.value;
      state.prefs.muni = 'all';
      savePrefs();
      fillMunis();
      applyFilters();
    });

    el.muni.addEventListener('change', function () {
      state.prefs.muni = el.muni.value;
      savePrefs();
      applyFilters();
    });

    Array.prototype.forEach.call(document.querySelectorAll('.chip[data-sea]'), function (chip) {
      chip.addEventListener('click', function () {
        state.prefs.sea = chip.dataset.sea;
        savePrefs();
        syncChips();
        applyFilters();
      });
    });

    el.chipDeclared.addEventListener('click', function () {
      state.prefs.declaredOnly = !state.prefs.declaredOnly;
      savePrefs();
      syncChips();
      applyFilters();
    });

    el.empty.addEventListener('click', function (ev) {
      if (ev.target.id !== 'showAll') return;
      state.prefs.declaredOnly = false;
      savePrefs();
      syncChips();
      applyFilters();
    });

    el.btnNear.addEventListener('click', toggleGeo);
    el.more.addEventListener('click', function () { render(false); });

    el.list.addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-act]');
      if (!btn) return;
      var card = ev.target.closest('.card');
      if (!card) return;
      var s = byId(card.dataset.id);
      if (!s) return;

      if (btn.dataset.act === 'share') { ev.preventDefault(); shareStation(s); }
      if (btn.dataset.act === 'details') { ev.preventDefault(); openSheet(s); }
    });

    el.sheet.addEventListener('click', function (ev) {
      if (ev.target.hasAttribute('data-close')) closeSheet();
    });

    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && !el.sheet.hidden) closeSheet();
    });

    $('sheetShare').addEventListener('click', function () {
      var s = byId(el.sheet.dataset.id);
      if (s) shareStation(s);
    });

    el.sheetFacts.addEventListener('click', function (ev) {
      var dd = ev.target.closest('.fact--copy');
      if (!dd) return;
      copyText(dd.textContent.replace(/[·]/g, '').replace(/\s+/g, ' ').trim())
        .then(function () { toast('הנ.צ הועתק'); })
        .catch(function () { toast('לא ניתן להעתיק'); });
    });

    $('sheetCopy').addEventListener('click', function () {
      var s = byId(el.sheet.dataset.id);
      if (!s) return;
      copyText(navLink(s)).then(function () {
        toast('קישור הניווט הועתק');
      }).catch(function () { toast('לא ניתן להעתיק'); });
    });
  }

  function init(payload) {
    state.stations = payload.stations;
    state.meta = payload;

    if (handleNavParam(state.stations)) return;

    el.district.innerHTML = '<option value="all">כל הארץ</option>' +
      DISTRICTS.map(function (d) {
        return '<option value="' + d.key + '">' + d.label + '</option>';
      }).join('');
    el.district.value = state.prefs.district;

    fillMunis();
    syncChips();
    bindEvents();
    applyFilters();

    $('dataStamp').textContent = 'הנתונים כוללים ' + payload.count + ' תחנות · עודכן ' + payload.generatedAt;

    var hash = location.hash.replace('#', '');
    if (hash) {
      var s = byId(hash);
      if (s) openSheet(s);
    }
  }

  function boot() {
    ['q', 'qClear', 'district', 'muni', 'chipDeclared', 'btnNear', 'list', 'more',
     'empty', 'statusLine', 'sheet', 'sheetTitle', 'sheetSub', 'sheetBadges',
     'sheetWaze', 'sheetMaps', 'sheetWa', 'sheetFacts', 'toast'].forEach(function (id) {
      el[id] = $(id);
    });

    loadPrefs();

    fetch(DATA_URL)
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(init)
      .catch(function () {
        $('statusLine').textContent = 'שגיאה בטעינת הנתונים. רעננו את הדף כשיש חיבור לאינטרנט.';
      });

    if ('serviceWorker' in navigator) {
      window.addEventListener('load', function () {
        navigator.serviceWorker.register('sw.js').catch(function () { /* לא קריטי */ });
      });
    }
  }

  boot();
})();
