(function () {
  'use strict';

  /* ================================================================ resolver */

  var API_BASE = 'https://api.liftw.ws';
  var URL_RE = /https?:\/\/[^\s<>"']+/;
  var SECRET_RE = /var\s+lok\s*=\s*1\s*,\s*[A-Za-z0-9_$]+\s*=\s*"([^"]+)"/;
  var SECRET_RE_OLD = /a111fb4dc269d7\s*=\s*"([^"]+)"/;
  var TITLE_RE = /\btitle:\s*"((?:[^"\\]|\\.)*)"/;
  var DOWNLOAD_RE = /download:\s*"((?:[^"\\]|\\.)*)"/;
  var HLS_RE = /\bhls:\s*"([^"]+)"/;
  var AUDIO_NAMES_RE = /"names"\s*:\s*(\[[^\]]*\])/;
  var VIDEO_KEY_RE = /-(v\d+)\.m3u8/;
  var AUDIO_KEY_RE = /-(a\d+)\.m3u8/;
  var RESOLUTION_RE = /RESOLUTION=(\d+)x(\d+)/;
  var URI_ATTR_RE = /URI="([^"]+)"/;
  var NAME_ATTR_RE = /NAME="([^"]+)"/;
  var MAX_HTML_BYTES = 4 * 1024 * 1024;
  var MAX_API_BYTES = 2 * 1024 * 1024;

  function trimUrl(u) {
    var s = String(u);
    while (s.length && '.,;!?)]}\'"'.indexOf(s.charAt(s.length - 1)) !== -1) {
      s = s.slice(0, -1);
    }
    return s;
  }

  function decodeJs(raw) {
    if (raw == null) return '';
    return String(raw).replace(/\\u([0-9a-fA-F]{4})|\\(.)/g, function (m, hex, ch) {
      if (hex) return String.fromCharCode(parseInt(hex, 16));
      switch (ch) {
        case 'n': return '\n';
        case 'r': return '\r';
        case 't': return '\t';
        case 'b': return '\b';
        case 'f': return '\f';
        default: return ch;
      }
    });
  }

  function parseUrl(url) {
    try {
      var u = new URL(url);
      var query = {};
      u.searchParams.forEach(function (v, k) { if (!(k in query)) query[k] = v; });
      return { host: u.hostname.toLowerCase(), path: u.pathname, query: query };
    } catch (e) {
      return { host: '', path: '', query: {} };
    }
  }

  function isLiftHost(host) {
    return host === 'liftw.ws' || /\.liftw\.ws$/.test(host) ||
      host === 'lift.ws' || /\.lift\.ws$/.test(host) ||
      host === 'lift3.ws' || /\.lift3\.ws$/.test(host) ||
      host === 'liftapp.ink' || /\.liftapp\.ink$/.test(host) ||
      host === 'lift.com' || /\.lift\.com$/.test(host);
  }

  function extractId(p) {
    var m = /\/info\/(\d+)/.exec(p.path);
    if (m) return m[1];
    m = /\/embed\/(?:movie|serial|series|cartoon|anime|film|show)\/(\d+)/.exec(p.path);
    if (m) return m[1];
    if (p.query.id && /^\d{1,10}$/.test(p.query.id)) return p.query.id;
    m = /\/(?:movie|film|serial|series|cartoon|anime)\/(\d+)\/?$/.exec(p.path);
    if (m) return m[1];
    return null;
  }

  function parseNum(s, def) {
    var n = parseFloat(s);
    return isFinite(n) ? n : def;
  }

  function pad2(n) {
    var s = String(n);
    return /^\d+$/.test(s) && s.length < 2 ? '0' + s : s;
  }

  function episodeLabel(season, episode) {
    var out = '';
    if (season != null && String(season) !== '') {
      var sn = parseNum(season, -1);
      out += 'S' + (sn >= 0 && sn === Math.floor(sn) ? pad2(sn) : season);
    }
    if (episode != null && String(episode) !== '') {
      var en = parseNum(episode, -1);
      out += 'E' + (en >= 0 && en === Math.floor(en) ? pad2(en) : episode);
    }
    return out;
  }

  function appendSecret(dl, secret) {
    if (dl == null) return '';
    dl = String(dl).trim().replace(/\\u0026/g, '&');
    if (!secret) return dl;
    var q = dl.indexOf('?');
    if (q < 0) return dl;
    var base = dl.slice(0, q);
    var parts = dl.slice(q + 1).split('&');
    var found = false;
    parts = parts.map(function (part) {
      if (part.indexOf('m=') === 0) {
        found = true;
        var val;
        try { val = decodeURIComponent(part.slice(2)); } catch (e) { val = part.slice(2); }
        if (val.indexOf('&' + secret) === -1) val += '&' + secret;
        return 'm=' + encodeURIComponent(val);
      }
      return part;
    });
    return found ? base + '?' + parts.join('&') : dl;
  }

  function appendToken(url, secret) {
    if (url == null) return '';
    var u = String(url).trim().replace(/\\u0026/g, '&');
    if (!u || !secret) return u;
    return u + '&' + secret;
  }

  function parseAudioNamesFromEmbed(s) {
    try {
      var m = AUDIO_NAMES_RE.exec(s);
      if (!m) return [];
      var a = JSON.parse(m[1]);
      return Array.isArray(a) ? a.map(function (x) { return String(x == null ? '' : x); }) : [];
    } catch (e) { return []; }
  }

  function extractBalanced(s, start) {
    var open = s.charAt(start);
    var close = open === '[' ? ']' : '}';
    var depth = 0, inStr = false, esc = false;
    for (var i = start; i < s.length; i++) {
      var c = s.charAt(i);
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) return s.slice(start, i + 1);
      }
    }
    return null;
  }

  function findSeasonsArray(s) {
    var from = 0;
    while (true) {
      var idx = s.indexOf('seasons:', from);
      if (idx < 0) return null;
      from = idx + 8;
      var st = idx + 8;
      while (st < s.length && /\s/.test(s.charAt(st))) st++;
      if (s.charAt(st) !== '[') continue;
      var arr = extractBalanced(s, st);
      if (!arr) continue;
      try {
        var a = JSON.parse(arr);
        if (a.length && a[0] && a[0].episodes) return a;
      } catch (e) { /* try next */ }
    }
  }

  function parseEmbed(html) {
    try {
      var s = String(html || '').replace(/\\u0026/g, '&').replace(/\\\//g, '/');
      var blockedTrue = /\bblocked\s*:\s*true/.test(s);
      var blockedFalse = /\bblocked\s*:\s*false/.test(s);
      if (blockedTrue && !blockedFalse) {
        return { ok: false, error: 'Видео заблокировано по просьбе правообладателя' };
      }
      if (s.indexOf('makePlayer') === -1) {
        return { ok: false, error: 'Страница плеера не содержит видео' };
      }
      var secret = '';
      var sm = SECRET_RE.exec(s) || SECRET_RE_OLD.exec(s);
      if (sm) secret = decodeJs(sm[1]);
      var title = '';
      var tm = TITLE_RE.exec(s);
      if (tm) title = decodeJs(tm[1]);

      var rawSeasons = findSeasonsArray(s);
      if (rawSeasons && rawSeasons.length) {
        var seasons = [];
        rawSeasons.forEach(function (so, si) {
          if (!so) return;
          var seasonBlocked = !!so.blocked;
          var eps = Array.isArray(so.episodes) ? so.episodes : [];
          var list = [];
          eps.forEach(function (ep, j) {
            if (!ep || seasonBlocked || ep.blocked) return;
            var dl = ep.download ? String(ep.download) : '';
            if (!dl) return;
            var epNum = ep.episode != null ? String(ep.episode) : String(j + 1);
            var seasonStr = so.season != null ? String(so.season) : String(si + 1);
            list.push({
              season: seasonStr,
              episode: epNum,
              title: ep.title ? String(ep.title) : ('Серия ' + epNum),
              label: episodeLabel(seasonStr, epNum),
              duration: Number(ep.duration) || 0,
              url: appendSecret(dl, secret),
              hls: appendToken(ep.hls, secret),
              audioNames: (ep.audio && Array.isArray(ep.audio.names))
                ? ep.audio.names.map(function (x) { return String(x == null ? '' : x); })
                : [],
              _n: parseNum(epNum, j + 1)
            });
          });
          if (!list.length) return;
          list.sort(function (a, b) { return a._n - b._n; });
          list.forEach(function (e) { delete e._n; });
          var seasonStr2 = so.season != null ? String(so.season) : String(si + 1);
          seasons.push({
            season: seasonStr2,
            label: 'Сезон ' + seasonStr2,
            episodes: list,
            _n: parseNum(seasonStr2, si + 1)
          });
        });
        if (seasons.length) {
          seasons.sort(function (a, b) { return a._n - b._n; });
          seasons.forEach(function (se) { delete se._n; });
          return { ok: true, series: true, seasons: seasons, title: title };
        }
      }

      var dm = DOWNLOAD_RE.exec(s);
      if (dm) {
        var dl2 = decodeJs(dm[1]);
        if (dl2) {
          var hm2 = HLS_RE.exec(s);
          return {
            ok: true, series: false,
            downloadUrl: appendSecret(dl2, secret),
            title: title,
            hls: hm2 ? appendToken(decodeJs(hm2[1]), secret) : '',
            audioNames: parseAudioNamesFromEmbed(s)
          };
        }
      }
      return { ok: false, error: 'В плеере не найдена ссылка на скачивание видео' };
    } catch (e) {
      return { ok: false, error: 'Ошибка разбора плеера: ' + (e && e.message ? e.message : e) };
    }
  }

  async function fetchText(url, maxBytes) {
    var res;
    try {
      res = await fetch(url, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'follow'
      });
    } catch (e) {
      return { code: 0, body: '', error: 'Нет связи с сайтом Lift (запрос заблокирован браузером или сетью)' };
    }
    var body = '';
    try {
      body = await res.text();
    } catch (e) {
      return { code: res.status, body: '', error: 'Не удалось прочитать ответ сервера' };
    }
    if (body.length > maxBytes) {
      return { code: res.status, body: '', error: 'Ответ сервера слишком большой' };
    }
    return { code: res.status, body: body, error: null };
  }

  async function fetchInfo(id) {
    var h = await fetchText(API_BASE + '/info/' + encodeURIComponent(id), MAX_API_BYTES);
    if (h.code === 200 && h.body) {
      try {
        return { ok: true, info: JSON.parse(h.body) };
      } catch (e) {
        return { ok: false, error: 'Некорректный ответ API lift.ws' };
      }
    }
    if (h.code === 404) {
      return { ok: false, error: 'Фильм с ID ' + id + ' не найден на lift.ws' };
    }
    return { ok: false, error: h.error || ('API lift.ws вернул HTTP ' + h.code) };
  }

  function str(o, k) {
    if (!o) return '';
    var v = o[k];
    return v == null ? '' : String(v);
  }

  function baseFromInfo(info, id) {
    var out = {
      title: '',
      originalTitle: '',
      year: '',
      quality: '',
      poster: '',
      description: '',
      pageUrl: id ? ('https://liftw.ws/details.html?id=' + id) : '',
      seasons: [],
      downloadUrl: '',
      hls: '',
      audioNames: []
    };
    if (info) {
      out.title = str(info, 'name');
      out.originalTitle = str(info, 'origin_name');
      out.year = str(info, 'year');
      out.quality = str(info, 'quality');
      out.poster = str(info, 'poster');
      var inf = info.info && typeof info.info === 'object' ? info.info : null;
      out.description = inf ? str(inf, 'description') : '';
      if (!out.description) out.description = str(info, 'description');
    }
    return out;
  }

  function directResult(url, title) {
    var t = (title || '').trim() || 'Видео';
    return {
      ok: true, type: 'direct', id: '', title: t,
      originalTitle: '', year: '', quality: '', poster: '',
      description: '', pageUrl: '', seasons: [], downloadUrl: url, hls: '', audioNames: []
    };
  }

  function errorObj(message) {
    return { ok: false, error: message || 'Ошибка' };
  }

  function withSeasonEpisode(embedUrl, season, episode) {
    try {
      var u = new URL(embedUrl);
      u.searchParams.set('season', season);
      u.searchParams.set('episode', episode);
      return u.href;
    } catch (e) {
      return embedUrl;
    }
  }

  async function fetchOptions(hlsUrl, audioNames) {
    try {
      if (!hlsUrl || !/^https:\/\//i.test(hlsUrl)) {
        return { ok: false, qualities: [], audios: [] };
      }
      var host = new URL(hlsUrl).hostname.toLowerCase();
      if (!(host === 'interkh.com' || /\.interkh\.com$/.test(host))) {
        return { ok: false, qualities: [], audios: [] };
      }
      var h = await fetchText(hlsUrl, 1024 * 1024);
      if (h.code !== 200 || !h.body) {
        return { ok: false, qualities: [], audios: [], error: h.error || ('HTTP ' + h.code) };
      }
      var names = Array.isArray(audioNames) ? audioNames.map(function (x) { return String(x == null ? '' : x); }) : [];
      var lines = h.body.split(/\r?\n/);
      var videos = {};
      var videoKeys = [];
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (line.indexOf('#EXT-X-STREAM-INF:') !== 0) continue;
        var rm = RESOLUTION_RE.exec(line);
        var j = i + 1;
        while (j < lines.length && (lines[j].trim() === '' || lines[j].charAt(0) === '#')) j++;
        if (j >= lines.length || !rm) { i = j; continue; }
        var km = VIDEO_KEY_RE.exec(lines[j]);
        if (km && !videos[km[1]]) {
          videos[km[1]] = {
            key: km[1], width: Number(rm[1]), height: Number(rm[2]), label: Number(rm[2]) + 'p'
          };
          videoKeys.push(km[1]);
        }
        i = j;
      }
      var audioKeys = [];
      var mediaNames = {};
      for (var k = 0; k < lines.length; k++) {
        var ml = lines[k];
        if (ml.indexOf('#EXT-X-MEDIA:') !== 0 || ml.indexOf('TYPE=AUDIO') === -1) continue;
        var um = URI_ATTR_RE.exec(ml);
        if (!um) continue;
        var akm = AUDIO_KEY_RE.exec(um[1]);
        if (!akm) continue;
        var key = akm[1];
        if (audioKeys.indexOf(key) === -1) audioKeys.push(key);
        var nm = NAME_ATTR_RE.exec(ml);
        if (nm && !mediaNames[key]) mediaNames[key] = nm[1];
      }
      var qualities = videoKeys.map(function (key) { return videos[key]; });
      qualities.sort(function (a, b) {
        if (b.height !== a.height) return b.height - a.height;
        return b.width - a.width;
      });
      var audios = [];
      audioKeys.forEach(function (key, idx) {
        var label = names[idx] || mediaNames[key] || ('Озвучка ' + (idx + 1));
        if (String(label).toLowerCase() === 'delete') return;
        audios.push({ key: key, label: label });
      });
      return { ok: true, qualities: qualities, audios: audios };
    } catch (e) {
      return { ok: false, qualities: [], audios: [] };
    }
  }

  async function resolveFromEmbed(id, embedUrl, season, episode, info, allowRefresh) {
    var embed = await fetchText(embedUrl, MAX_HTML_BYTES);
    var parsed = null;
    var failReason = null;
    if (embed.code === 200 && embed.body) {
      parsed = parseEmbed(embed.body);
      if (!parsed.ok) failReason = parsed.error;
    } else {
      failReason = embed.error || ('HTTP ' + embed.code);
    }

    if ((!parsed || !parsed.ok) && allowRefresh && id) {
      var fi = await fetchInfo(id);
      if (fi.ok && fi.info) {
        var fresh = fi.info;
        var freshIframe = str(fresh, 'iframe_uri');
        if (freshIframe) {
          if (season && episode) freshIframe = withSeasonEpisode(freshIframe, season, episode);
          var e2 = await fetchText(freshIframe, MAX_HTML_BYTES);
          if (e2.code === 200 && e2.body) {
            var p2 = parseEmbed(e2.body);
            if (p2.ok) {
              parsed = p2;
              info = fresh;
            } else {
              failReason = p2.error;
            }
          } else if (!failReason) {
            failReason = e2.error || ('HTTP ' + e2.code);
          }
        }
      }
    }

    if (!parsed || !parsed.ok) {
      return errorObj(failReason || 'Не удалось открыть плеер');
    }

    // A copied embed link carries no metadata: enrich it from the API.
    if (!info && id) {
      try {
        var md = await fetchInfo(id);
        if (md.ok) info = md.info;
      } catch (e) { /* metadata is optional */ }
    }

    var out = baseFromInfo(info, id);
    out.ok = true;
    out.id = id || '';
    if (!out.title && parsed.title) out.title = parsed.title;
    if (!out.title) out.title = 'Без названия';
    if (parsed.series && parsed.seasons && parsed.seasons.length) {
      out.type = 'series';
      out.seasons = parsed.seasons;
      out.downloadUrl = '';
      out.hls = '';
      out.audioNames = [];
    } else {
      out.type = 'movie';
      out.downloadUrl = parsed.downloadUrl;
      out.hls = parsed.hls || '';
      out.audioNames = parsed.audioNames || [];
    }
    return out;
  }

  async function resolveById(id, season, episode, knownInfo) {
    var info = knownInfo || null;
    if (!info) {
      var fi = await fetchInfo(id);
      if (!fi.ok) return errorObj(fi.error);
      info = fi.info;
    }
    var iframe = str(info, 'iframe_uri');
    if (!iframe) return errorObj('Сайт не отдал ссылку на плеер для этого фильма');
    if (season && episode) iframe = withSeasonEpisode(iframe, season, episode);
    var result = await resolveFromEmbed(id, iframe, season, episode, info, false);
    if (!result.ok) {
      // The API token might be stale: retry once with a fresh iframe.
      var again = await fetchInfo(id);
      if (again.ok && again.info) {
        var iframe2 = str(again.info, 'iframe_uri');
        if (iframe2) {
          if (season && episode) iframe2 = withSeasonEpisode(iframe2, season, episode);
          result = await resolveFromEmbed(id, iframe2, season, episode, again.info, false);
        }
      }
    }
    return result;
  }

  async function resolve(rawInput) {
    try {
      var input = rawInput == null ? '' : String(rawInput).trim();
      if (!input) return errorObj('Вставьте ссылку на фильм или плеер Lift');

      var um = URL_RE.exec(input);
      var url = um ? trimUrl(um[0]) : null;
      if (!url) {
        if (/^\d{1,10}$/.test(input)) return resolveById(input, null, null, null);
        var semi = /(?:details\.html\?[^\s]*?\bid=|embed\/(?:movie|serial|series|cartoon|anime|film|show)\/|\/info\/)(\d{1,10})/.exec(input);
        if (semi) return resolveById(semi[1], null, null, null);
        return errorObj('Не удалось найти ссылку. Вставьте ссылку с сайта lift.ws или числовой ID фильма');
      }

      var p = parseUrl(url);
      var host = p.host;
      if (host === 'dl.showvid.ws' || /\.showvid\.ws$/.test(host)) {
        return directResult(url, p.query.title);
      }
      var pathLower = p.path.toLowerCase();
      if (/\.mp4$/.test(pathLower)) return directResult(url, null);
      if (/\.m3u8$/.test(pathLower)) {
        return errorObj('Это HLS-плейлист, а не файл. Вставьте ссылку на страницу фильма или embed-плеер — приложение само найдёт MP4');
      }
      if (!isLiftHost(host)) {
        return errorObj('Это не ссылка lift.ws. Нужна ссылка на страницу фильма, embed-плеер, ссылка dl.showvid.ws или прямой MP4');
      }

      var id = extractId(p);
      var season = p.query.season || null;
      var episode = p.query.episode || null;
      if (host.indexOf('embed.') === 0) {
        if (!id) return errorObj('В embed-ссылке не найден ID фильма');
        return resolveFromEmbed(id, url, season, episode, null, true);
      }
      if (!id) {
        return errorObj('В ссылке не найден ID фильма. Откройте страницу фильма на lift.ws и скопируйте ссылку из адресной строки');
      }
      return resolveById(id, season, episode, null);
    } catch (e) {
      return errorObj('Не удалось разобрать ссылку: ' + (e && e.message ? e.message : e));
    }
  }

  window.LiftResolver = {
    resolve: resolve,
    fetchOptions: fetchOptions,
    parseEmbed: parseEmbed,
    appendSecret: appendSecret
  };

  /* ================================================================ UI */

  var isDemo = /[?&]demo=1/.test(location.search);
  var demoState = (location.search.match(/[?&]state=([a-z]+)/) || [])[1] || 'movie';
  var HISTORY_KEY = 'liftdl_web_history_v1';

  var state = {
    resolving: false,
    result: null,
    selectedSeasonIdx: 0,
    selectedEpIdx: 0,
    seasonChoice: {},
    history: [],
    descExpanded: false,
    toastTimer: null,
    optionsCache: {},
    optionsReqSeq: 0,
    currentOptions: { qualities: [], audios: [] },
    selQuality: '',
    selAudio: ''
  };
  var resolveSeq = 0;
  var deferredPrompt = null;

  function $(id) { return document.getElementById(id); }

  function plural(n, forms) {
    var a = Math.abs(n) % 100, b = a % 10;
    if (a > 10 && a < 20) return forms[2];
    if (b > 1 && b < 5) return forms[1];
    if (b === 1) return forms[0];
    return forms[2];
  }

  function fmtBytes(b) {
    b = Number(b);
    if (!isFinite(b) || b < 0) return '—';
    if (b < 1024) return b + ' Б';
    var kb = b / 1024;
    if (kb < 1024) return Math.round(kb) + ' КБ';
    var mb = kb / 1024;
    if (mb < 1024) return mb.toFixed(1).replace('.', ',') + ' МБ';
    return (mb / 1024).toFixed(2).replace('.', ',') + ' ГБ';
  }

  function fmtDuration(sec) {
    sec = Math.round(Number(sec) || 0);
    if (sec <= 0) return '';
    if (sec < 60) return sec + ' сек';
    var min = Math.floor(sec / 60);
    if (min < 60) return min + ' мин';
    var h = Math.floor(min / 60);
    var m = min % 60;
    return h + ' ч' + (m ? ' ' + m + ' мин' : '');
  }

  function fmtWhen(ts) {
    var d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    var now = new Date();
    var months = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
    var hh = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    if (d.toDateString() === now.toDateString()) return 'сегодня, ' + hh;
    return d.getDate() + ' ' + months[d.getMonth()] + ', ' + hh;
  }

  function sanitizeFilename(name) {
    var s = String(name == null ? '' : name)
      .replace(/[\\/:*?"<>|]/g, ' ')
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    while (s.charAt(0) === '.') s = s.slice(1);
    if (s.length > 115) s = s.slice(0, 115).trim();
    if (!s) s = 'video';
    return s;
  }

  function showToast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2600);
  }

  function showError(msg) {
    $('errorText').textContent = msg;
    $('errorBox').hidden = false;
  }
  function hideError() { $('errorBox').hidden = true; }

  /* ---------- resolving ---------- */

  function setResolving(on) {
    state.resolving = on;
    $('resolveBtn').disabled = on;
    $('resolveSpinner').hidden = !on;
    $('resolveIcon').hidden = on;
    $('resolveLabel').textContent = on ? 'Ищем видео…' : 'Получить видео';
  }

  function doResolve() {
    var text = $('linkInput').value.trim();
    if (!text) {
      showError('Вставьте ссылку на фильм или плеер Lift');
      return;
    }
    hideError();
    if (isDemo) {
      setResolving(true);
      setTimeout(function () {
        setResolving(false);
        showResult(demoState === 'series' ? buildDemoSeries() : buildDemoMovie());
      }, 350);
      return;
    }
    if (state.resolving) return;
    var seq = ++resolveSeq;
    state.result = null;
    $('resultCard').hidden = true;
    setResolving(true);
    LiftResolver.resolve(text).then(function (data) {
      if (seq !== resolveSeq) return;
      setResolving(false);
      if (!data || !data.ok) {
        showError((data && data.error) || 'Не удалось получить видео по этой ссылке');
        return;
      }
      hideError();
      showResult(data);
    }).catch(function (e) {
      if (seq !== resolveSeq) return;
      setResolving(false);
      showError('Не удалось разобрать ссылку: ' + (e && e.message ? e.message : e));
    });
  }

  /* ---------- quality / audio options ---------- */

  function normalizeNames(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.map(function (x) { return String(x == null ? '' : x); });
  }

  function demoOptions() {
    if (demoState === 'series') {
      return {
        ok: true,
        qualities: [
          { key: 'v1', label: '720p', width: 1280, height: 720 },
          { key: 'v2', label: '360p', width: 640, height: 360 }
        ],
        audios: [{ key: 'a1', label: 'Рус. Оригинальный' }]
      };
    }
    return {
      ok: true,
      qualities: [
        { key: 'v1', label: '720p', width: 1280, height: 720 },
        { key: 'v2', label: '360p', width: 640, height: 360 }
      ],
      audios: [
        { key: 'a1', label: 'Рус. Дублированный' },
        { key: 'a2', label: 'Укр. Дубльований' },
        { key: 'a3', label: 'Spanish Original' }
      ]
    };
  }

  function requestOptions(hlsUrl, audioNames) {
    if (isDemo) return Promise.resolve(demoOptions());
    return LiftResolver.fetchOptions(hlsUrl, audioNames).catch(function () {
      return { ok: false, qualities: [], audios: [] };
    });
  }

  function currentSource() {
    var res = state.result;
    if (!res) return null;
    if (res.type === 'series') {
      var ep = currentEpisode();
      if (!ep) return null;
      return { hls: ep.hls || '', audioNames: normalizeNames(ep.audioNames) };
    }
    if (res.type === 'movie') {
      return { hls: res.hls || '', audioNames: normalizeNames(res.audioNames) };
    }
    return null;
  }

  function applyOptions(opts) {
    var qualities = (opts && Array.isArray(opts.qualities)) ? opts.qualities.filter(function (q) { return q && q.key; }) : [];
    var audios = (opts && Array.isArray(opts.audios)) ? opts.audios.filter(function (a) { return a && a.key; }) : [];
    state.currentOptions = { qualities: qualities, audios: audios };
    var box = $('optionsBox');
    if (!qualities.length && !audios.length) {
      box.hidden = true;
      state.selQuality = '';
      state.selAudio = '';
      return;
    }
    box.hidden = false;
    $('optLoading').hidden = true;
    var qRow = $('qualityRow');
    var aRow = $('audioRow');
    if (qualities.length) {
      qRow.hidden = false;
      var qs = $('qualitySelect');
      qs.innerHTML = '';
      qualities.forEach(function (q) {
        var o = document.createElement('option');
        o.value = q.key;
        o.textContent = q.label + (q.width && q.height ? ' · ' + q.width + '×' + q.height : '');
        qs.appendChild(o);
      });
      state.selQuality = qualities[0].key;
      qs.value = state.selQuality;
    } else {
      qRow.hidden = true;
      state.selQuality = '';
    }
    if (audios.length) {
      aRow.hidden = false;
      var as = $('audioSelect');
      as.innerHTML = '';
      audios.forEach(function (a) {
        var o = document.createElement('option');
        o.value = a.key;
        o.textContent = a.label || a.key;
        as.appendChild(o);
      });
      state.selAudio = audios[0].key;
      as.value = state.selAudio;
    } else {
      aRow.hidden = true;
      state.selAudio = '';
    }
  }

  function refreshOptions() {
    var seq = ++state.optionsReqSeq;
    state.selQuality = '';
    state.selAudio = '';
    state.currentOptions = { qualities: [], audios: [] };
    var src = currentSource();
    var box = $('optionsBox');
    if (!src || !src.hls) {
      box.hidden = true;
      return;
    }
    var cached = state.optionsCache[src.hls];
    if (cached) {
      applyOptions(cached);
      return;
    }
    box.hidden = false;
    $('optLoading').hidden = false;
    $('qualityRow').hidden = true;
    $('audioRow').hidden = true;
    requestOptions(src.hls, src.audioNames).then(function (opts) {
      if (seq !== state.optionsReqSeq) return;
      if (!opts || !opts.ok) {
        box.hidden = true;
        return;
      }
      state.optionsCache[src.hls] = opts;
      applyOptions(opts);
    });
  }

  function optionLabel(list, key) {
    if (!key || !Array.isArray(list)) return '';
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].key === key) return list[i].label || '';
    }
    return '';
  }

  function applyDownloadOptions(url, videoKey, audioKey) {
    if (!videoKey && !audioKey) return url;
    try {
      var u = new URL(url);
      if (videoKey) u.searchParams.set('video', videoKey); else u.searchParams.delete('video');
      if (audioKey) u.searchParams.set('audio', audioKey); else u.searchParams.delete('audio');
      return u.href;
    } catch (e) {
      return url;
    }
  }

  /* ---------- result rendering ---------- */

  function setChip(el, text) {
    if (text) { el.textContent = text; el.hidden = false; }
    else { el.hidden = true; }
  }

  function showResult(data) {
    state.result = data;
    state.descExpanded = false;
    state.selectedSeasonIdx = 0;
    state.selectedEpIdx = 0;
    state.seasonChoice = {};
    state.selQuality = '';
    state.selAudio = '';
    state.optionsReqSeq++;

    var typeLabel = data.type === 'series' ? 'Сериал' : (data.type === 'direct' ? 'Видео' : 'Фильм');
    setChip($('resType'), typeLabel);
    setChip($('resQuality'), data.quality || (data.type === 'direct' ? 'MP4' : ''));
    setChip($('resYear'), data.year || '');

    $('resTitle').textContent = data.title || 'Без названия';
    if (data.originalTitle) {
      $('resOriginal').textContent = data.originalTitle;
      $('resOriginal').hidden = false;
    } else {
      $('resOriginal').hidden = true;
    }

    var img = $('resPoster');
    var fallback = $('resPosterFallback');
    img.hidden = true;
    img.removeAttribute('src');
    fallback.hidden = false;
    if (data.poster && /^https?:\/\//i.test(data.poster)) {
      img.onload = function () { img.hidden = false; fallback.hidden = true; };
      img.onerror = function () { img.hidden = true; fallback.hidden = false; };
      img.src = data.poster;
    }

    var desc = $('resDesc');
    var more = $('descMore');
    if (data.description && data.description.trim()) {
      desc.textContent = data.description.trim();
      desc.hidden = false;
      desc.classList.add('clamped');
      more.hidden = true;
      more.textContent = 'Читать далее';
      setTimeout(checkDescOverflow, 30);
    } else {
      desc.hidden = true;
      desc.textContent = '';
      more.hidden = true;
    }

    var seriesBox = $('seriesBox');
    if (data.type === 'series' && data.seasons && data.seasons.length) {
      seriesBox.hidden = false;
      var sel = $('seasonSelect');
      sel.innerHTML = '';
      data.seasons.forEach(function (season, i) {
        var opt = document.createElement('option');
        opt.value = String(i);
        var count = (season.episodes || []).length;
        opt.textContent = (season.label || ('Сезон ' + season.season)) + ' · ' + count + ' ' + plural(count, ['серия', 'серии', 'серий']);
        sel.appendChild(opt);
      });
      sel.value = '0';
      renderEpisodes();
    } else {
      seriesBox.hidden = true;
    }

    refreshOptions();

    $('resOpenSite').hidden = !data.pageUrl;
    updateDownloadLabel();

    var card = $('resultCard');
    card.hidden = false;
    card.style.animation = 'none';
    void card.offsetHeight;
    card.style.animation = '';
    setTimeout(function () {
      try { card.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) {}
    }, 80);
  }

  function checkDescOverflow() {
    var desc = $('resDesc');
    var more = $('descMore');
    if (desc.hidden) { more.hidden = true; return; }
    if (!state.descExpanded && desc.scrollHeight > desc.clientHeight + 6) more.hidden = false;
    else if (!state.descExpanded) more.hidden = true;
  }

  function toggleDesc() {
    var desc = $('resDesc');
    state.descExpanded = !state.descExpanded;
    desc.classList.toggle('clamped', !state.descExpanded);
    $('descMore').textContent = state.descExpanded ? 'Свернуть' : 'Читать далее';
    $('descMore').hidden = false;
  }

  function currentEpisode() {
    var res = state.result;
    if (!res || res.type !== 'series') return null;
    var season = res.seasons && res.seasons[state.selectedSeasonIdx];
    if (!season) return null;
    return (season.episodes || [])[state.selectedEpIdx] || null;
  }

  function renderEpisodes() {
    var res = state.result;
    if (!res || res.type !== 'series') return;
    var season = res.seasons[state.selectedSeasonIdx];
    if (!season) return;
    var eps = season.episodes || [];
    if (state.selectedEpIdx >= eps.length) state.selectedEpIdx = 0;

    var grid = $('episodesGrid');
    grid.innerHTML = '';
    eps.forEach(function (ep, idx) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'ep-chip' + (idx === state.selectedEpIdx ? ' active' : '');
      var num = ep.episode != null && String(ep.episode) !== '' ? String(ep.episode) : String(idx + 1);
      b.textContent = num;
      var tip = ep.title || ('Серия ' + num);
      if (ep.duration) tip += ' · ' + fmtDuration(ep.duration);
      b.title = tip;
      b.setAttribute('aria-label', tip);
      b.addEventListener('click', function () {
        state.selectedEpIdx = idx;
        state.seasonChoice[state.selectedSeasonIdx] = idx;
        renderEpisodes();
        refreshOptions();
      });
      grid.appendChild(b);
    });
    $('epsMeta').textContent = eps.length + ' ' + plural(eps.length, ['серия', 'серии', 'серий']);
    var active = grid.querySelector('.ep-chip.active');
    if (active && active.scrollIntoView) {
      try { active.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) {}
    }
    updateDownloadLabel();
  }

  function updateDownloadLabel() {
    var res = state.result;
    if (!res) return;
    var label = 'Скачать · MP4';
    var duration = '';
    if (res.type === 'series') {
      var season = res.seasons && res.seasons[state.selectedSeasonIdx];
      var ep = currentEpisode();
      var s = season ? season.season : '';
      var code = ep ? (ep.label || ('S' + pad2(s) + 'E' + pad2(ep.episode))) : '';
      label = code ? ('Скачать · ' + code) : 'Скачать серию · MP4';
      if (ep && ep.duration) duration = fmtDuration(ep.duration);
    } else if (res.type === 'direct') {
      label = 'Скачать видео · MP4';
    } else {
      label = 'Скачать фильм · MP4';
    }
    $('downloadBtnLabel').textContent = label;
    $('resDuration').textContent = duration;
  }

  function onSeasonChange() {
    var idx = Number($('seasonSelect').value) || 0;
    state.selectedSeasonIdx = idx;
    state.selectedEpIdx = state.seasonChoice[idx] != null ? state.seasonChoice[idx] : 0;
    renderEpisodes();
    refreshOptions();
  }

  /* ---------- browser download + history ---------- */

  function triggerBrowserDownload(url) {
    var a = document.createElement('a');
    a.href = url;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      if (a.parentNode) a.parentNode.removeChild(a);
    }, 1500);
  }

  function loadHistory() {
    try {
      var raw = localStorage.getItem(HISTORY_KEY);
      var arr = raw ? JSON.parse(raw) : [];
      if (Array.isArray(arr)) {
        state.history = arr.filter(function (x) { return x && x.url && x.title; }).slice(0, 60);
      }
    } catch (e) { state.history = []; }
  }

  function saveHistory() {
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history.slice(0, 60))); } catch (e) {}
  }

  function addHistory(item) {
    state.history = state.history.filter(function (x) { return x.url !== item.url; });
    state.history.unshift(item);
    if (state.history.length > 60) state.history = state.history.slice(0, 60);
    saveHistory();
    renderHistory();
  }

  function removeHistory(id) {
    state.history = state.history.filter(function (x) { return x.id !== id; });
    saveHistory();
    renderHistory();
  }

  function onDownloadClick() {
    if (isDemo) {
      showToast('Это демо-режим — ссылка ненастоящая');
      return;
    }
    var res = state.result;
    if (!res) return;
    var url, title, fileBase;
    var yearPart = res.year ? ' (' + res.year + ')' : '';
    if (res.type === 'series') {
      var season = res.seasons && res.seasons[state.selectedSeasonIdx];
      var ep = currentEpisode();
      if (!season || !ep || !ep.url) {
        showError('Не удалось найти ссылку на выбранную серию');
        return;
      }
      var code = ep.label || ('S' + pad2(season.season) + 'E' + pad2(ep.episode));
      url = ep.url;
      title = res.title + yearPart + ' — ' + code;
      fileBase = res.title + yearPart + ' - ' + code;
    } else {
      url = res.downloadUrl;
      if (!url) {
        showError('Не найдена ссылка на видео. Попробуйте разобрать ссылку заново');
        return;
      }
      title = res.title + yearPart;
      fileBase = title;
    }
    var qLabel = optionLabel(state.currentOptions.qualities, state.selQuality);
    var aLabel = optionLabel(state.currentOptions.audios, state.selAudio);
    url = applyDownloadOptions(url, state.selQuality, state.selAudio);
    if (qLabel) {
      fileBase = fileBase + ' [' + qLabel + ']';
      title = title + ' · ' + qLabel;
    }
    if (aLabel) title = title + ' · ' + aLabel;
    var filename = sanitizeFilename(fileBase) + '.mp4';

    addHistory({
      id: 'h' + Date.now() + '_' + Math.floor(Math.random() * 100000),
      title: title,
      filename: filename,
      quality: qLabel,
      audio: aLabel,
      url: url,
      createdAt: Date.now()
    });

    triggerBrowserDownload(url);
    showToast('Скачивание началось — прогресс в загрузках браузера');
  }

  function renderHistory() {
    var list = $('downloadsList');
    var arr = state.history || [];
    $('dlCount').hidden = arr.length === 0;
    $('dlCount').textContent = String(arr.length);
    $('dlEmpty').hidden = arr.length > 0;
    $('clearHistoryBtn').hidden = arr.length === 0;
    list.innerHTML = '';

    arr.forEach(function (d) {
      var card = document.createElement('div');
      card.className = 'dl-card';
      card.setAttribute('data-id', d.id || '');

      var top = document.createElement('div');
      top.className = 'dl-top';
      var title = document.createElement('div');
      title.className = 'dl-title';
      title.textContent = d.title || 'Видео';
      var st = document.createElement('span');
      st.className = 'dl-status st-downloading';
      st.textContent = 'Браузер';
      top.appendChild(title);
      top.appendChild(st);
      card.appendChild(top);

      if (d.filename) {
        var file = document.createElement('div');
        file.className = 'dl-file';
        file.textContent = d.filename;
        card.appendChild(file);
      }

      if (d.quality || d.audio) {
        var optsLine = document.createElement('div');
        optsLine.className = 'history-opts';
        optsLine.textContent = [d.quality, d.audio].filter(Boolean).join(' · ');
        card.appendChild(optsLine);
      }

      var when = document.createElement('div');
      when.className = 'history-time';
      var whenText = fmtWhen(d.createdAt);
      if (whenText) when.appendChild(document.createTextNode(whenText + ' · '));
      when.appendChild(document.createTextNode('скачивание передано в браузер'));
      card.appendChild(when);

      var actions = document.createElement('div');
      actions.className = 'dl-actions';

      var again = document.createElement('button');
      again.type = 'button';
      again.className = 'dl-btn solid';
      again.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v10"/><path d="M7.5 10.5 12 15l4.5-4.5"/><path d="M5 19.5h14"/></svg>';
      again.appendChild(document.createTextNode('Скачать снова'));
      again.addEventListener('click', function () {
        if (isDemo) { showToast('Это демо-режим — ссылка ненастоящая'); return; }
        triggerBrowserDownload(d.url);
        showToast('Скачивание началось — прогресс в загрузках браузера');
      });
      actions.appendChild(again);

      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'dl-btn danger';
      del.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 7h15M9.5 7V5h5v2M7 7l.8 12h8.4L17 7M10 10.5v5M14 10.5v5"/></svg>';
      del.appendChild(document.createTextNode('Убрать'));
      del.addEventListener('click', function () { removeHistory(d.id); });
      actions.appendChild(del);

      card.appendChild(actions);
      list.appendChild(card);
    });
  }

  function clearHistory() {
    if (!state.history.length) return;
    state.history = [];
    saveHistory();
    renderHistory();
    showToast('История очищена');
  }

  /* ---------- clipboard ---------- */

  function prefillInput(text, autoResolve) {
    var t = text == null ? '' : String(text).trim();
    if (!t) { showToast('Буфер обмена пуст'); return; }
    if (t.length > 2000) t = t.slice(0, 2000);
    $('linkInput').value = t;
    $('clearBtn').hidden = false;
    hideError();
    if (autoResolve) doResolve();
    else {
      showToast('Ссылка вставлена');
      try { $('linkInput').focus(); } catch (e) {}
    }
  }

  function pasteFromClipboard() {
    if (isDemo) {
      prefillInput('https://liftw.ws/details.html?id=95206', false);
      return;
    }
    if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
      navigator.clipboard.readText().then(function (txt) {
        prefillInput(txt, false);
      }).catch(function () {
        showToast('Не удалось прочитать буфер — вставьте ссылку вручную');
        try { $('linkInput').focus(); } catch (e) {}
      });
    } else {
      showToast('Буфер обмена недоступен — вставьте ссылку вручную');
      try { $('linkInput').focus(); } catch (e) {}
    }
  }

  /* ---------- demo data (for previews and ?demo=1) ---------- */

  var DEMO_POSTER_MOVIE = 'https://img.liftw.ws/By9dCPDLhdkIZUgE7p4E1rK_M0exxz3rBgxXrH5lzRx8Bvnt0crZQSvSeHUc_CAYTyPqOpmwaVXsAu1Phpvw7EX9Q_vpDAhpSiZ9BiXGzfQlnJxO7AynMuExRPJjeo-pwk9xjRd_0PmM7KaVy0-AJN5UeQ3oyNF1XzugEBRknIQvmG31Mhc5d4wQza-gSNf0LSVWjIAAiVCysIYxmrvw_0wkRn5xN9CaC7CNLitOjJTnqoBtpjX56hrLn3_ltZZkqigVsyBdxEOogb71cnjwHgJgwVOpT16QwwTEJHq_DItWRq4L';
  var DEMO_POSTER_SERIES = 'https://img.liftw.ws/cl_m_MCexWOBhV1-8wfi_TzegAJJsNHGMA2XBuhCmxkkxim9IXKeYN0y7NymecZAe7w1ZJJgO8KlFzyR4Al_TpYBi94Dd6iicpjp5c89LYZ_w00mBKXAN152cXl1WTGoAnr8yV5_HtDPJ42YQn6BBrU4vZuZCFapdiSEU2BKocni_rI6PVFpNjHrn0al8ynUpHJLvurWjJL3uNTkg2vZn8Yn5INYtJ9wnKfOMJ0tZkvXPpgPly3XdDtcq6tiDCP0lZ3JxmCcr2VHvMX77Novs51Z2Klq1Q9MdFLAkYk9V8ogRgg';

  function buildDemoMovie() {
    return {
      ok: true, type: 'movie', id: '95206',
      title: 'От чужого имени',
      originalTitle: 'En nombre de otro',
      year: '2026', quality: 'FHD',
      poster: DEMO_POSTER_MOVIE,
      description: 'Антонио — водитель скорой помощи, который после смерти жены остаётся один с двумя детьми. Однажды он случайно оказывается втянут в опасную историю, где чужие тайны становятся его собственными. Теперь ему предстоит решить, кому можно верить, и чем он готов пожертвовать ради семьи.',
      pageUrl: 'https://liftw.ws/details.html?id=95206',
      downloadUrl: 'https://dl.showvid.ws/x-px?demo=1', seasons: [],
      hls: 'https://demo.interkh.com/master.m3u8', audioNames: ['Рус. Дублированный', 'Укр. Дубльований', 'Spanish Original']
    };
  }

  function buildDemoSeries() {
    var counts = [16, 20, 16, 18];
    var seasons = [];
    for (var s = 1; s <= counts.length; s++) {
      var eps = [];
      for (var e = 1; e <= counts[s - 1]; e++) {
        eps.push({
          season: String(s), episode: String(e),
          label: 'S' + pad2(s) + 'E' + pad2(e),
          title: 'Праздники (' + s + ' сезон) - ' + e + ' серия',
          duration: 1560 + (e % 4) * 95,
          url: 'https://dl.showvid.ws/x-px?demo=' + s + '-' + e,
          hls: 'https://demo.interkh.com/master.m3u8',
          audioNames: ['Рус. Оригинальный']
        });
      }
      seasons.push({ season: String(s), label: 'Сезон ' + s, episodes: eps });
    }
    return {
      ok: true, type: 'series', id: '69653',
      title: 'Праздники',
      originalTitle: '',
      year: '2023', quality: 'FHD',
      poster: DEMO_POSTER_SERIES,
      description: 'Майские праздники с традиционными шашлыками на даче, куда две дочери приезжают со своими женихами. Их ждёт ссора во время подготовки к застолью, неожиданные признания, конфликт менталитетов и даже стрельба, но семья Пыжовых всё равно соберётся вместе.',
      pageUrl: 'https://liftw.ws/details.html?id=69653',
      downloadUrl: '', seasons: seasons,
      hls: '', audioNames: []
    };
  }

  function buildDemoHistory() {
    if (demoState === 'empty') return [];
    var now = Date.now();
    if (demoState === 'series') {
      return [
        { id: 'dh1', title: 'Праздники (2023) — S04E18 · 720p · Рус. Оригинальный', filename: 'Праздники (2023) - S04E18 [720p].mp4', quality: '720p', audio: 'Рус. Оригинальный', url: 'https://dl.showvid.ws/x-px?demo=1', createdAt: now - 4 * 60 * 1000 },
        { id: 'dh2', title: 'Праздники (2023) — S04E17 · 360p · Рус. Оригинальный', filename: 'Праздники (2023) - S04E17 [360p].mp4', quality: '360p', audio: 'Рус. Оригинальный', url: 'https://dl.showvid.ws/x-px?demo=2', createdAt: now - 26 * 60 * 60 * 1000 }
      ];
    }
    return [
      { id: 'dh1', title: 'От чужого имени (2026) · 720p · Рус. Дублированный', filename: 'От чужого имени (2026) [720p].mp4', quality: '720p', audio: 'Рус. Дублированный', url: 'https://dl.showvid.ws/x-px?demo=1', createdAt: now - 8 * 60 * 1000 }
    ];
  }

  function demoInit() {
    $('linkInput').value = demoState === 'series' ? 'https://liftw.ws/details.html?id=69653' : 'https://liftw.ws/details.html?id=95206';
    $('clearBtn').hidden = false;
    state.history = buildDemoHistory();
    renderHistory();
    if (demoState !== 'empty') {
      showResult(demoState === 'series' ? buildDemoSeries() : buildDemoMovie());
    }
  }

  /* ---------- init ---------- */

  function init() {
    loadHistory();
    renderHistory();

    $('resolveBtn').addEventListener('click', doResolve);
    $('pasteBtn').addEventListener('click', pasteFromClipboard);
    $('pasteIconBtn').addEventListener('click', pasteFromClipboard);
    $('clearBtn').addEventListener('click', function () {
      $('linkInput').value = '';
      $('clearBtn').hidden = true;
      hideError();
      $('linkInput').focus();
    });
    $('linkInput').addEventListener('input', function () {
      $('clearBtn').hidden = !$('linkInput').value;
      hideError();
    });
    $('linkInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        doResolve();
      }
    });
    $('openSiteBtn').addEventListener('click', function () {
      if (isDemo) { showToast('Демо-режим'); return; }
      window.open('https://liftw.ws/', '_blank', 'noopener');
    });
    $('descMore').addEventListener('click', toggleDesc);
    $('qualitySelect').addEventListener('change', function () { state.selQuality = $('qualitySelect').value; });
    $('audioSelect').addEventListener('change', function () { state.selAudio = $('audioSelect').value; });
    $('seasonSelect').addEventListener('change', onSeasonChange);
    $('downloadBtn').addEventListener('click', onDownloadClick);
    $('resOpenSite').addEventListener('click', function () {
      var res = state.result;
      if (!res || !res.pageUrl) return;
      if (isDemo) { showToast('Демо-режим'); return; }
      window.open(res.pageUrl, '_blank', 'noopener');
    });
    $('clearHistoryBtn').addEventListener('click', clearHistory);
    $('installBtn').addEventListener('click', function () {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      var p = deferredPrompt;
      deferredPrompt = null;
      $('installBtn').hidden = true;
      try {
        p.userChoice.then(function () {}, function () {});
      } catch (e) {}
    });

    window.addEventListener('resize', function () {
      if (state.result && !state.descExpanded) checkDescOverflow();
    });

    window.addEventListener('beforeinstallprompt', function (e) {
      e.preventDefault();
      deferredPrompt = e;
      $('installBtn').hidden = false;
    });
    window.addEventListener('appinstalled', function () {
      deferredPrompt = null;
      $('installBtn').hidden = true;
    });

    if (isDemo) {
      demoInit();
    } else {
      // PWA share target / ?url= or ?text= prefill
      try {
        var params = new URLSearchParams(location.search);
        var shared = params.get('url') || params.get('text');
        if (shared && /liftw?\.ws|lift3\.ws|liftapp\.ink|showvid\.ws/i.test(shared)) {
          prefillInput(shared, true);
        } else if (shared) {
          prefillInput(shared, false);
        }
      } catch (e) {}
    }

    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      window.addEventListener('load', function () {
        navigator.serviceWorker.register('./sw.js').catch(function () {});
      });
    }
  }

  init();
})();
