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
  var DASH_RE = /\bdash:\s*"([^"]+)"/;
  var DASHA_RE = /\bdasha:\s*"([^"]+)"/;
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
              dash: appendToken(ep.dash, secret),
              dasha: appendToken(ep.dasha, secret),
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
          var dm2 = DASH_RE.exec(s);
          var dhm2 = DASHA_RE.exec(s);
          return {
            ok: true, series: false,
            downloadUrl: appendSecret(dl2, secret),
            title: title,
            hls: hm2 ? appendToken(decodeJs(hm2[1]), secret) : '',
            dash: dm2 ? appendToken(decodeJs(dm2[1]), secret) : '',
            dasha: dhm2 ? appendToken(decodeJs(dhm2[1]), secret) : '',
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
      dash: '',
      dasha: '',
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
      description: '', pageUrl: '', seasons: [], downloadUrl: url, hls: '', dash: '', dasha: '', audioNames: []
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

  function parseHlsOptions(text, names) {
    var lines = String(text || '').split(/\r?\n/);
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
          mode: 'hls', format: 'mp4', key: km[1],
          width: Number(rm[1]), height: Number(rm[2]), label: Number(rm[2]) + 'p'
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
      audios.push({ key: key, index: idx, label: label });
    });
    return { qualities: qualities, audios: audios };
  }

  async function fetchOptions(hlsUrl, dashUrl, dashaUrl, audioNames) {
    try {
      var names = Array.isArray(audioNames) ? audioNames.map(function (x) { return String(x == null ? '' : x); }) : [];
      function hostOk(u) {
        if (!u || !/^https:\/\//i.test(u)) return false;
        try {
          var h = new URL(u).hostname.toLowerCase();
          return h === 'interkh.com' || /\.interkh\.com$/.test(h);
        } catch (e) { return false; }
      }
      var useHls = hostOk(hlsUrl);
      var useDash = hostOk(dashUrl) && !!window.LiftDash;
      var useDasha = hostOk(dashaUrl) && !!window.LiftDash;
      var results = await Promise.all([
        useHls ? fetchText(hlsUrl, 1024 * 1024) : Promise.resolve(null),
        useDash ? fetchText(dashUrl, 4 * 1024 * 1024) : Promise.resolve(null),
        useDasha ? fetchText(dashaUrl, 4 * 1024 * 1024) : Promise.resolve(null)
      ]);
      var hls = { qualities: [], audios: [] };
      if (results[0] && results[0].code === 200 && results[0].body) {
        hls = parseHlsOptions(results[0].body, names);
      }
      var dash = { qualities: [], audios: [] };
      if (useDash && results[1] && results[1].code === 200 && results[1].body) {
        try {
          var dopts = window.LiftDash.parseOptions(results[1].body, names, dashUrl);
          if (dopts && dopts.ok) {
            dash = dopts;
            (dash.qualities || []).forEach(function (q) {
              q.manifest = 'dash';
              q.key = 'dash:dash:' + q.repId;
            });
          }
        } catch (e) { /* DASH unavailable: keep HLS */ }
      }
      var dasha = { qualities: [], audios: [] };
      if (useDasha && results[2] && results[2].code === 200 && results[2].body) {
        try {
          var daopts = window.LiftDash.parseOptions(results[2].body, names, dashaUrl);
          if (daopts && daopts.ok) {
            dasha = daopts;
            (dasha.qualities || []).forEach(function (q) {
              q.manifest = 'dasha';
              q.key = 'dash:dasha:' + q.repId;
            });
          }
        } catch (e) { /* DASH AV1 unavailable */ }
      }
      var dashAll = dash.qualities || [];
      var dashaAll = dasha.qualities || [];
      var dashHigh = dashAll.filter(function (q) { return q.height >= 1080; });
      var dashaHigh = dashaAll.filter(function (q) { return q.height >= 1080; });
      var chosenDash = [];
      if (dashHigh.length) chosenDash = chosenDash.concat(dashHigh);
      if (dashaHigh.length) chosenDash = chosenDash.concat(dashaHigh);
      if (!chosenDash.length) {
        if (dashAll.length) chosenDash = chosenDash.concat(dashAll);
        else chosenDash = chosenDash.concat(dashaAll);
      }
      var qualities = chosenDash.slice();
      (hls.qualities || []).forEach(function (q) { qualities.push(q); });
      if (!qualities.length) {
        (dash.qualities || []).concat(dasha.qualities || []).forEach(function (q) { qualities.push(q); });
      }
      if (!qualities.length) return { ok: false, qualities: [], audios: [] };
      var sizeSource = dashAll.length ? dash : dasha;
      var audioBitrates = (sizeSource && sizeSource.audioBitrates) ? sizeSource.audioBitrates : [];

      var audioSource = (hls.audios || []).length ? hls : ((dash.audios || []).length ? dash : dasha);
      var count = Math.max((hls.audios || []).length, (dash.audios || []).length, (dasha.audios || []).length, names.length);
      var hlsByIndex = {};
      (hls.audios || []).forEach(function (a) { hlsByIndex[a.index] = a; });
      var dashByIndex = {};
      (audioSource.audios || []).forEach(function (a) { dashByIndex[a.index] = a.label; });
      var audios = [];
      var hlsAudioKeys = [];
      for (var i = 0; i < count; i++) {
        var hlsA = hlsByIndex[i];
        var label = (hlsA && hlsA.label) || dashByIndex[i] || names[i] || '';
        if (!label) continue;
        if (String(label).toLowerCase() === 'delete') continue;
        audios.push({ index: i, label: label });
        hlsAudioKeys[i] = hlsA ? hlsA.key : '';
      }
      return { ok: true, qualities: qualities, audios: audios, hlsAudioKeys: hlsAudioKeys, audioBitrates: audioBitrates };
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
      out.dash = '';
      out.dasha = '';
      out.audioNames = [];
    } else {
      out.type = 'movie';
      out.downloadUrl = parsed.downloadUrl;
      out.hls = parsed.hls || '';
      out.dash = parsed.dash || '';
      out.dasha = parsed.dasha || '';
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
  var QUEUE_KEY = 'liftdl_queue_v1';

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
    currentOptions: { qualities: [], audios: [], hlsAudioKeys: [] },
    selQuality: '',
    selAudio: '',
    pendingSelect: { season: null, episode: null, audio: null, quality: null }
  };
  var resolveSeq = 0;
  var deferredPrompt = null;
  var dashJob = { active: false, controller: null, entry: null, pauseRequested: false, cancelRequested: false };
  var wakeLock = null;
  var queue = [];
  var dirHandle = null;
  var jobSpeedState = { lastBytes: 0, lastTime: 0, speed: 0, expectedBytes: 0 };

  async function acquireWakeLock() {
    try {
      if (navigator.wakeLock && typeof navigator.wakeLock.request === 'function') {
        wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch (e) { wakeLock = null; }
  }

  async function releaseWakeLock() {
    try { if (wakeLock && typeof wakeLock.release === 'function') await wakeLock.release(); } catch (e) {}
    wakeLock = null;
  }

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
    var audios = demoState === 'series'
      ? [{ index: 0, label: 'Рус. Оригинальный' }]
      : [{ index: 0, label: 'Рус. Дублированный' }, { index: 1, label: 'Укр. Дубльований' }, { index: 2, label: 'Spanish Original' }];
    var bitrates = demoState === 'series' ? [125000] : [111580, 125942, 152824];
    return {
      ok: true,
      qualities: [
        { mode: 'dash', manifest: 'dash', key: 'dash:dash:5', repId: '5', label: '1080p', width: 1920, height: 1080, format: 'webm', codec: 'vp9', videoBytes: 6150000000, duration: 7728, sizeEstimate: 6300000000 },
        { mode: 'dash', manifest: 'dasha', key: 'dash:dasha:5', repId: '5', label: '1080p', width: 1920, height: 1080, format: 'webm', codec: 'av1', videoBytes: 4300000000, duration: 7728, sizeEstimate: 4440000000 },
        { mode: 'hls', key: 'v1', label: '720p', width: 1280, height: 720, format: 'mp4' },
        { mode: 'hls', key: 'v2', label: '360p', width: 640, height: 360, format: 'mp4' }
      ],
      audios: audios,
      hlsAudioKeys: audios.map(function (a, i) { return 'a' + (i + 1); }),
      audioBitrates: bitrates
    };
  }

  function requestOptions(hlsUrl, dashUrl, dashaUrl, audioNames) {
    if (isDemo) return Promise.resolve(demoOptions());
    return LiftResolver.fetchOptions(hlsUrl, dashUrl, dashaUrl, audioNames).catch(function () {
      return { ok: false, qualities: [], audios: [] };
    });
  }

  function currentSource() {
    var res = state.result;
    if (!res) return null;
    if (res.type === 'series') {
      var ep = currentEpisode();
      if (!ep) return null;
      return { hls: ep.hls || '', dash: ep.dash || '', dasha: ep.dasha || '', audioNames: normalizeNames(ep.audioNames) };
    }
    if (res.type === 'movie') {
      return { hls: res.hls || '', dash: res.dash || '', dasha: res.dasha || '', audioNames: normalizeNames(res.audioNames) };
    }
    return null;
  }

  function estimateQualityBytes(q) {
    if (q.videoBytes && q.duration) {
      var idx = selectedAudioIndex();
      var bitrates = (state.currentOptions && state.currentOptions.audioBitrates) || [];
      var aBps = Number(bitrates[idx]);
      if (!(aBps > 0)) aBps = Number(bitrates[0]) || 0;
      return Math.round(q.videoBytes + aBps * q.duration / 8);
    }
    return q.sizeEstimate || 0;
  }

  function qualityOptionText(q) {
    if (q.format === 'webm') {
      var est = estimateQualityBytes(q);
      return q.label + ' · WebM' + (q.codec === 'av1' ? ' (AV1)' : '') + (est ? ' · ~' + fmtBytes(est) : '');
    }
    return q.label + ' · MP4';
  }

  function refreshQualityLabels() {
    var qs = $('qualitySelect');
    if (!qs) return;
    var list = (state.currentOptions && state.currentOptions.qualities) || [];
    for (var i = 0; i < list.length && i < qs.options.length; i++) {
      qs.options[i].textContent = qualityOptionText(list[i]);
    }
  }

  function applyOptions(opts) {
    var qualities = (opts && Array.isArray(opts.qualities)) ? opts.qualities.filter(function (q) { return q && q.key; }) : [];
    var audios = (opts && Array.isArray(opts.audios)) ? opts.audios.filter(function (a) { return a && a.index != null; }) : [];
    var hlsAudioKeys = (opts && Array.isArray(opts.hlsAudioKeys)) ? opts.hlsAudioKeys : [];
    var audioBitrates = (opts && Array.isArray(opts.audioBitrates)) ? opts.audioBitrates : [];
    state.currentOptions = { qualities: qualities, audios: audios, hlsAudioKeys: hlsAudioKeys, audioBitrates: audioBitrates };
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
        o.textContent = qualityOptionText(q);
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
        o.value = String(a.index);
        o.textContent = a.label || ('Озвучка ' + (a.index + 1));
        as.appendChild(o);
      });
      state.selAudio = String(audios[0].index);
      as.value = state.selAudio;
    } else {
      aRow.hidden = true;
      state.selAudio = '';
    }
    refreshQualityLabels();
    if (state.pendingSelect) {
      if (state.pendingSelect.audio != null) {
        var wantA = Number(state.pendingSelect.audio);
        var foundA = false;
        for (var ai = 0; ai < audios.length; ai++) {
          if (Number(audios[ai].index) === wantA) { foundA = true; break; }
        }
        if (foundA) {
          state.selAudio = String(wantA);
          $('audioSelect').value = state.selAudio;
        }
        state.pendingSelect.audio = null;
      }
      if (state.pendingSelect.quality != null && state.pendingSelect.quality !== '') {
        var wantH = parseFloat(String(state.pendingSelect.quality).replace(/[^\d.]/g, ''));
        var wantFormat = state.pendingSelect.format ? String(state.pendingSelect.format).toLowerCase() : '';
        if (!wantFormat && String(state.pendingSelect.webm) === '1') wantFormat = 'webm';
        function matchFormat(q) {
          if (wantFormat === 'webm') return q.format === 'webm';
          if (wantFormat === 'mp4') return q.format === 'mp4';
          return true;
        }
        if (isFinite(wantH) && wantH > 0) {
          var foundQ = null;
          for (var qi = 0; qi < qualities.length; qi++) {
            if (qualities[qi].height === wantH && matchFormat(qualities[qi])) { foundQ = qualities[qi]; break; }
          }
          if (!foundQ) {
            for (var qj = 0; qj < qualities.length; qj++) {
              if (qualities[qj].height >= wantH && matchFormat(qualities[qj])) { foundQ = qualities[qj]; break; }
            }
          }
          if (foundQ) {
            state.selQuality = foundQ.key;
            $('qualitySelect').value = state.selQuality;
          } else {
            showToast(wantH + 'p' + (wantFormat ? ' ' + wantFormat.toUpperCase() : '') + ' для этого видео недоступно');
          }
        }
        state.pendingSelect.quality = null;
      }
    }
    updateDownloadLabel();
  }

  function refreshOptions() {
    var seq = ++state.optionsReqSeq;
    state.selQuality = '';
    state.selAudio = '';
    state.currentOptions = { qualities: [], audios: [], hlsAudioKeys: [] };
    var src = currentSource();
    var box = $('optionsBox');
    if (!src || (!src.hls && !src.dash && !src.dasha)) {
      box.hidden = true;
      return;
    }
    var cacheKey = (src.hls || '') + '|' + (src.dash || '') + '|' + (src.dasha || '');
    var cached = state.optionsCache[cacheKey];
    if (cached) {
      applyOptions(cached);
      return;
    }
    box.hidden = false;
    $('optLoading').hidden = false;
    $('qualityRow').hidden = true;
    $('audioRow').hidden = true;
    requestOptions(src.hls, src.dash, src.dasha, src.audioNames).then(function (opts) {
      if (seq !== state.optionsReqSeq) return;
      if (!opts || !opts.ok) {
        box.hidden = true;
        return;
      }
      state.optionsCache[cacheKey] = opts;
      applyOptions(opts);
    });
  }

  function selectedQualityOption() {
    var qs = (state.currentOptions && state.currentOptions.qualities) || [];
    for (var i = 0; i < qs.length; i++) {
      if (qs[i] && qs[i].key === state.selQuality) return qs[i];
    }
    return qs.length ? qs[0] : null;
  }

  function selectedAudioIndex() {
    var n = parseInt(state.selAudio, 10);
    return isFinite(n) ? n : 0;
  }

  function audioLabelByIndex(idx) {
    var as = (state.currentOptions && state.currentOptions.audios) || [];
    for (var i = 0; i < as.length; i++) {
      if (Number(as[i].index) === Number(idx)) return as[i].label || '';
    }
    return '';
  }

  function hlsAudioKeyFor(idx) {
    var keys = (state.currentOptions && state.currentOptions.hlsAudioKeys) || [];
    return keys[idx] || '';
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

  /* ---------- local build jobs: queue, pause/resume, progress ---------- */

  function newJobId() {
    return 'j' + Date.now() + '_' + Math.floor(Math.random() * 100000);
  }

  function normalizeProgress(p) {
    if (!p || typeof p !== 'object') p = {};
    ['video', 'audio'].forEach(function (k) {
      if (!p[k] || typeof p[k] !== 'object') p[k] = { done: 0, bytes: 0, checkpoints: [] };
      if (!Array.isArray(p[k].checkpoints)) p[k].checkpoints = [];
      p[k].done = Number(p[k].done) || 0;
      p[k].bytes = Number(p[k].bytes) || 0;
    });
    return p;
  }

  function loadQueue() {
    try {
      var raw = localStorage.getItem(QUEUE_KEY);
      var arr = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(arr)) arr = [];
      queue = arr.filter(function (e) {
        return e && e.id && e.params && e.params.filename && (e.kind === 'dash' || e.kind === 'hls');
      }).map(function (e) {
        e.progress = normalizeProgress(e.progress);
        if (e.status === 'running') e.status = 'paused';
        if (['queued', 'paused', 'error'].indexOf(e.status) === -1) e.status = 'paused';
        e.error = e.error || '';
        return e;
      });
    } catch (e) { queue = []; }
  }

  function saveQueue() {
    try { localStorage.setItem(QUEUE_KEY, JSON.stringify(queue)); } catch (e) {}
  }

  var queueSaveTimer = null;
  function scheduleSaveQueue() {
    if (queueSaveTimer) return;
    queueSaveTimer = setTimeout(function () { queueSaveTimer = null; saveQueue(); }, 700);
  }

  function queueEntryById(id) {
    for (var i = 0; i < queue.length; i++) if (queue[i].id === id) return queue[i];
    return null;
  }

  async function dropQueueEntry(id) {
    queue = queue.filter(function (x) { return x.id !== id; });
    saveQueue();
    renderQueue();
    if (window.LiftDash && LiftDash.cleanupJob) {
      try { await LiftDash.cleanupJob(id); } catch (e) {}
    }
  }

  function entryDownloadedBytes(entry) {
    var p = entry.progress || {};
    return ((p.video && Number(p.video.bytes)) || 0) + ((p.audio && Number(p.audio.bytes)) || 0);
  }

  function renderQueue() {
    var section = $('queueSection');
    if (!section) return;
    var visible = queue.filter(function (e) { return e.status !== 'running'; });
    section.hidden = visible.length === 0;
    $('queueCount').hidden = visible.length === 0;
    $('queueCount').textContent = String(visible.length);
    var list = $('queueList');
    list.innerHTML = '';
    visible.forEach(function (entry) {
      var card = document.createElement('div');
      card.className = 'dl-card';
      var top = document.createElement('div');
      top.className = 'dl-top';
      var title = document.createElement('div');
      title.className = 'dl-title';
      title.textContent = entry.params.title || entry.params.filename;
      var st = document.createElement('span');
      st.className = 'dl-status st-' + (entry.status === 'queued' ? 'queued' : entry.status);
      st.textContent = entry.status === 'queued' ? 'В очереди' : (entry.status === 'paused' ? 'Пауза' : (entry.status === 'error' ? 'Ошибка' : entry.status));
      top.appendChild(title);
      top.appendChild(st);
      card.appendChild(top);
      var file = document.createElement('div');
      file.className = 'dl-file';
      file.textContent = entry.params.filename;
      card.appendChild(file);
      var bytes = entryDownloadedBytes(entry);
      var meta = document.createElement('div');
      meta.className = 'dl-meta' + (entry.status === 'error' ? ' error-text' : '');
      if (entry.status === 'error') meta.textContent = entry.error || 'Ошибка сборки — можно повторить';
      else if (entry.status === 'paused') meta.textContent = (bytes > 0 ? 'Скачано ' + fmtBytes(bytes) + ' · ' : '') + 'на паузе — можно продолжить с того же места';
      else meta.textContent = 'Ожидает своей очереди';
      card.appendChild(meta);
      var actions = document.createElement('div');
      actions.className = 'dl-actions';
      var go = document.createElement('button');
      go.type = 'button';
      go.className = 'dl-btn solid';
      go.textContent = entry.status === 'paused' ? 'Продолжить' : (entry.status === 'error' ? 'Повторить' : 'Запустить');
      go.addEventListener('click', function () { resumeQueueEntry(entry.id); });
      actions.appendChild(go);
      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'dl-btn danger';
      del.textContent = 'Удалить';
      del.addEventListener('click', function () { dropQueueEntry(entry.id); });
      actions.appendChild(del);
      card.appendChild(actions);
      list.appendChild(card);
    });
  }

  /* ----- IDB storage for the chosen directory handle ----- */

  function idbOpen() {
    return new Promise(function (resolve, reject) {
      try {
        var req = indexedDB.open('liftdl', 1);
        req.onupgradeneeded = function () {
          if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv');
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      } catch (e) { reject(e); }
    });
  }

  async function idbSet(key, val) {
    try {
      var db = await idbOpen();
      await new Promise(function (resolve, reject) {
        var tx = db.transaction('kv', 'readwrite');
        tx.objectStore('kv').put(val, key);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
      try { db.close(); } catch (e) {}
    } catch (e) {}
  }

  async function idbGet(key) {
    try {
      var db = await idbOpen();
      var val = await new Promise(function (resolve, reject) {
        var req = db.transaction('kv', 'readonly').objectStore('kv').get(key);
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      });
      try { db.close(); } catch (e) {}
      return val == null ? null : val;
    } catch (e) { return null; }
  }

  /* ----- job progress UI ----- */

  function fmtSpeed(bps) {
    if (!bps || bps <= 0) return '';
    var kb = bps / 1024;
    if (kb < 1024) return Math.round(kb) + ' КБ/с';
    return (kb / 1024).toFixed(1).replace('.', ',') + ' МБ/с';
  }

  function showJobBox(title, text) {
    $('jobBox').hidden = false;
    $('jobTitle').textContent = title || 'Сборка';
    $('jobPct').textContent = '0%';
    $('jobFill').style.width = '0%';
    var bar = $('jobFill').parentNode;
    if (bar) bar.classList.add('indeterminate');
    $('jobMeta').textContent = text || '';
    $('jobMeta').classList.remove('error-text');
    $('jobCancel').hidden = false;
    $('jobPause').hidden = false;
    $('jobClose').hidden = true;
    jobSpeedState = { lastBytes: 0, lastTime: Date.now(), speed: 0, expectedBytes: 0 };
    try { $('jobBox').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) {}
  }

  function updateJobBox(ev) {
    if (!ev) return;
    var pct = Math.max(0, Math.min(100, Number(ev.pct) || 0));
    $('jobPct').textContent = pct + '%';
    $('jobFill').style.width = pct + '%';
    var bar = $('jobFill').parentNode;
    if (bar) {
      if (ev.stage === 'prepare' || (ev.stage === 'download' && pct === 0)) bar.classList.add('indeterminate');
      else bar.classList.remove('indeterminate');
    }
    var text = ev.text || '';
    if (typeof ev.bytes === 'number' && ev.stage === 'download') {
      var now = Date.now();
      if (ev.expectedBytes) jobSpeedState.expectedBytes = ev.expectedBytes;
      var dt = (now - jobSpeedState.lastTime) / 1000;
      if (dt >= 0.35) {
        var inst = (ev.bytes - jobSpeedState.lastBytes) / dt;
        if (inst >= 0) jobSpeedState.speed = jobSpeedState.speed > 0 ? (jobSpeedState.speed * 0.55 + inst * 0.45) : inst;
        jobSpeedState.lastBytes = ev.bytes;
        jobSpeedState.lastTime = now;
      }
      var expected = jobSpeedState.expectedBytes;
      var parts = [fmtBytes(ev.bytes) + (expected && expected > ev.bytes ? ' из ~' + fmtBytes(expected) : '')];
      if (jobSpeedState.speed > 1024) {
        parts.push(fmtSpeed(jobSpeedState.speed));
        if (expected && expected > ev.bytes) {
          var eta = (expected - ev.bytes) / jobSpeedState.speed;
          parts.push('осталось ~' + fmtDuration(eta));
        }
      }
      if (parts.length > 1 || expected) text = parts.join(' · ');
    }
    $('jobMeta').textContent = text;
  }

  function finishJobBox() {
    $('jobPct').textContent = '100%';
    $('jobFill').style.width = '100%';
    var bar = $('jobFill').parentNode;
    if (bar) bar.classList.remove('indeterminate');
    $('jobMeta').textContent = 'Готово: файл сохранён';
    $('jobPause').hidden = true;
    $('jobCancel').hidden = true;
    $('jobClose').hidden = false;
    setTimeout(function () { if (!dashJob.active && !$('jobBox').hidden) $('jobBox').hidden = true; }, 6000);
  }

  function hideJobBox() {
    $('jobBox').hidden = true;
  }

  /* ----- queue runner ----- */

  function historyItemFromEntry(entry) {
    var p = entry.params;
    var isHls = entry.kind === 'hls';
    var item = {
      id: 'h' + Date.now() + '_' + Math.floor(Math.random() * 100000),
      title: p.title,
      filename: p.filename,
      quality: p.qualityLabel,
      audio: p.audioLabel,
      mode: isHls ? 'hls' : 'dash',
      url: '',
      createdAt: Date.now()
    };
    if (isHls) {
      item.hlsUrl = p.hlsUrl;
      item.videoKey = p.videoKey;
      item.audioKey = p.audioKey || '';
      item.height = p.height || 0;
    } else {
      item.dashUrl = p.dashUrl;
      item.repId = p.repId;
      item.audioIndex = p.audioIndex;
      item.height = p.height || 0;
      item.codec = p.codec || '';
    }
    return item;
  }

  async function runQueueEntry(entry, out) {
    if (!window.LiftDash) return;
    if (dashJob.active) {
      try { if (out && out.writable) await out.writable.abort(); } catch (e) {}
      showToast('Дождитесь завершения текущей сборки');
      return;
    }
    var controller = new AbortController();
    dashJob.active = true;
    dashJob.controller = controller;
    dashJob.pauseRequested = false;
    dashJob.cancelRequested = false;
    dashJob.entry = entry;
    entry.status = 'running';
    entry.error = '';
    entry.updatedAt = Date.now();
    saveQueue();
    renderQueue();
    hideError();
    var isHls = entry.kind === 'hls';
    var titleLabel = (entry.params.qualityLabel || (isHls ? 'MP4' : '1080p')) + (isHls ? ' MP4' : ' WebM');
    showJobBox(titleLabel, 'Подготовка ' + (entry.params.qualityLabel || '') + '…');
    try { await acquireWakeLock(); } catch (e) {}

    try {
      var common = {
        jobId: entry.id,
        progress: entry.progress,
        qualityLabel: entry.params.qualityLabel,
        audioLabel: entry.params.audioLabel,
        signal: controller.signal,
        onEvent: function (ev) {
          updateJobBox(ev);
          entry.updatedAt = Date.now();
          scheduleSaveQueue();
        }
      };
      if (isHls) {
        common.hlsUrl = entry.params.hlsUrl;
        common.videoKey = entry.params.videoKey;
        common.audioKey = entry.params.audioKey;
        common.height = entry.params.height || 0;
        await LiftDash.runHls(common, out);
      } else {
        common.dashUrl = entry.params.dashUrl;
        common.repId = entry.params.repId;
        common.audioIndex = entry.params.audioIndex;
        common.height = entry.params.height || 0;
        common.codec = entry.params.codec || '';
        await LiftDash.run(common, out);
      }
      dashJob.active = false;
      dashJob.controller = null;
      dashJob.entry = null;
      await releaseWakeLock();
      var wasDir = !!entry.useDir;
      queue = queue.filter(function (x) { return x.id !== entry.id; });
      saveQueue();
      if (entry.params.addHistory !== false) addHistory(historyItemFromEntry(entry));
      finishJobBox();
      renderQueue();
      showToast(out.mode === 'fs' ? 'Сохранено: ' + entry.params.filename : 'Файл передан в загрузки браузера');
      if (wasDir) setTimeout(runNextQueuedDir, 80);
    } catch (e) {
      var paused = !!(e && e.name === 'AbortError' && dashJob.pauseRequested);
      var canceled = !!(e && e.name === 'AbortError' && dashJob.cancelRequested);
      dashJob.active = false;
      dashJob.controller = null;
      dashJob.entry = null;
      await releaseWakeLock();
      hideJobBox();
      if (paused) {
        entry.status = 'paused';
        entry.updatedAt = Date.now();
        saveQueue();
        renderQueue();
        showToast('Пауза — загрузку можно продолжить с того же места');
      } else if (canceled) {
        queue = queue.filter(function (x) { return x.id !== entry.id; });
        if (entry.useDir) {
          queue.forEach(function (x) { if (x.useDir && x.status === 'queued') x.status = 'paused'; });
        }
        saveQueue();
        renderQueue();
        try { await LiftDash.cleanupJob(entry.id); } catch (ignored) {}
        showToast('Отменено');
      } else {
        entry.status = 'error';
        entry.error = (e && e.message) ? e.message : 'Не удалось подготовить файл';
        entry.updatedAt = Date.now();
        saveQueue();
        renderQueue();
        showToast(entry.error);
      }
    }
  }

  async function startLocalJob(params) {
    if (!window.LiftDash) {
      showToast('Сборка недоступна: не загрузился модуль dash.js');
      return;
    }
    if (dashJob.active) {
      showToast('Дождитесь завершения текущей сборки');
      return;
    }
    var isHls = params.kind === 'hls';
    var entry = {
      id: newJobId(),
      kind: isHls ? 'hls' : 'dash',
      useDir: false,
      status: 'queued',
      params: {
        hlsUrl: params.hlsUrl || '',
        videoKey: params.videoKey || '',
        audioKey: params.audioKey || '',
        dashUrl: params.dashUrl || '',
        repId: params.repId || '',
        audioIndex: Number(params.audioIndex) || 0,
        height: Number(params.height) || 0,
        codec: params.codec || '',
        format: params.format || (isHls ? 'mp4' : 'webm'),
        qualityLabel: params.qualityLabel || '',
        audioLabel: params.audioLabel || '',
        filename: params.filename,
        title: params.title
      },
      progress: normalizeProgress(null),
      error: '',
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    entry.params.addHistory = params.addHistory !== false;
    queue.push(entry);
    saveQueue();
    renderQueue();
    var out;
    try {
      out = await LiftDash.pickOutput(entry.params.filename);
    } catch (e) {
      await dropQueueEntry(entry.id);
      if (e && e.userAborted) { showToast('Сохранение отменено'); return; }
      showToast('Не удалось выбрать файл: ' + ((e && e.message) || e));
      return;
    }
    await runQueueEntry(entry, out);
  }

  async function ensureDirHandle() {
    if (dirHandle) {
      try {
        var perm = (typeof dirHandle.queryPermission === 'function') ? await dirHandle.queryPermission({ mode: 'readwrite' }) : 'granted';
        if (perm !== 'granted' && typeof dirHandle.requestPermission === 'function') perm = await dirHandle.requestPermission({ mode: 'readwrite' });
        if (perm === 'granted') return dirHandle;
      } catch (e) {}
    }
    try {
      var saved = await idbGet('dir');
      if (saved) {
        var p2 = (typeof saved.queryPermission === 'function') ? await saved.queryPermission({ mode: 'readwrite' }) : 'granted';
        if (p2 !== 'granted' && typeof saved.requestPermission === 'function') p2 = await saved.requestPermission({ mode: 'readwrite' });
        if (p2 === 'granted') { dirHandle = saved; return dirHandle; }
      }
    } catch (e) {}
    try {
      var picked = await LiftDash.pickDirectory();
      if (picked) { dirHandle = picked; idbSet('dir', picked); return dirHandle; }
    } catch (e) {
      if (e && e.userAborted) { showToast('Выбор папки отменён'); return null; }
      showToast('Не удалось выбрать папку: ' + ((e && e.message) || e));
      return null;
    }
    showToast('Браузер не поддерживает выбор папки — скачивайте серии по одной');
    return null;
  }

  function runNextQueuedDir() {
    if (dashJob.active) return;
    var next = null;
    for (var i = 0; i < queue.length; i++) {
      if (queue[i].useDir && queue[i].status === 'queued') { next = queue[i]; break; }
    }
    if (!next) { renderQueue(); return; }
    if (!dirHandle) {
      queue.forEach(function (x) { if (x.useDir && x.status === 'queued') x.status = 'paused'; });
      saveQueue();
      renderQueue();
      return;
    }
    (async function () {
      var out;
      try {
        var fh = await dirHandle.getFileHandle(next.params.filename, { create: true });
        var w = await fh.createWritable();
        out = { writable: w, mode: 'fs', filename: next.params.filename };
      } catch (e) {
        next.status = 'error';
        next.error = 'Не удалось открыть файл в выбранной папке: ' + ((e && e.message) || e);
        saveQueue();
        renderQueue();
        return;
      }
      runQueueEntry(next, out);
    })();
  }

  async function resumeQueueEntry(id) {
    if (!window.LiftDash) { showToast('Сборка недоступна'); return; }
    if (dashJob.active) { showToast('Дождитесь завершения текущей сборки'); return; }
    var entry = queueEntryById(id);
    if (!entry) return;
    if (entry.useDir) {
      var dh = await ensureDirHandle();
      if (!dh) return;
      entry.status = 'queued';
      entry.error = '';
      saveQueue();
      renderQueue();
      runNextQueuedDir();
      return;
    }
    var out;
    try {
      out = await LiftDash.pickOutput(entry.params.filename);
    } catch (e) {
      if (e && e.userAborted) { showToast('Сохранение отменено'); return; }
      showToast('Не удалось выбрать файл: ' + ((e && e.message) || e));
      return;
    }
    await runQueueEntry(entry, out);
  }

  async function startSeasonQueue() {
    if (isDemo) { showToast('Демо-режим: очередь серий недоступна'); return; }
    if (!window.LiftDash) { showToast('Сборка недоступна'); return; }
    if (dashJob.active) { showToast('Дождитесь завершения текущей сборки'); return; }
    if (queue.length > 0) { showToast('Сначала завершите или удалите незавершённые загрузки в очереди'); return; }
    var res = state.result;
    if (!res || res.type !== 'series') return;
    var season = res.seasons && res.seasons[state.selectedSeasonIdx];
    var eps = (season && season.episodes) || [];
    if (!season || eps.length === 0) return;
    var qOpt = selectedQualityOption();
    if (!qOpt || (qOpt.mode !== 'dash' && qOpt.mode !== 'hls')) {
      showToast('Для этого видео выбор качества недоступен');
      return;
    }
    var aIdx = selectedAudioIndex();
    var aLabel = audioLabelByIndex(aIdx);
    var dir;
    try {
      dir = await LiftDash.pickDirectory();
    } catch (e) {
      if (e && e.userAborted) return;
      showToast('Не удалось выбрать папку: ' + ((e && e.message) || e));
      return;
    }
    if (!dir) { showToast('Браузер не поддерживает выбор папки — скачивайте серии по одной'); return; }
    dirHandle = dir;
    idbSet('dir', dir);
    var yearPart = res.year ? ' (' + res.year + ')' : '';
    var isHls = qOpt.mode === 'hls';
    var entries = [];
    eps.forEach(function (ep) {
      var code = ep.label || ('S' + pad2(season.season) + 'E' + pad2(ep.episode));
      var fileBase = res.title + yearPart + ' - ' + code + ' [' + (qOpt.label || '') + ']';
      var filename = sanitizeFilename(fileBase) + (isHls ? '.mp4' : '.webm');
      var title = res.title + yearPart + ' — ' + code + (qOpt.label ? ' · ' + qOpt.label : '') + (aLabel ? ' · ' + aLabel : '');
      var params = {
        qualityLabel: qOpt.label || '',
        audioLabel: aLabel,
        filename: filename,
        title: title,
        format: isHls ? 'mp4' : 'webm',
        height: Number(qOpt.height) || 0,
        codec: qOpt.codec || ''
      };
      if (isHls) {
        params.hlsUrl = ep.hls || '';
        params.videoKey = qOpt.key;
        params.audioKey = hlsAudioKeyFor(aIdx);
        if (!params.hlsUrl) return;
      } else {
        var manifestField = qOpt.manifest === 'dasha' ? 'dasha' : 'dash';
        params.dashUrl = ep[manifestField] || ep.dash || ep.dasha || '';
        params.repId = qOpt.repId;
        params.audioIndex = aIdx;
        if (!params.dashUrl) return;
      }
      entries.push({
        id: newJobId(), kind: isHls ? 'hls' : 'dash', useDir: true, status: 'queued',
        params: params, progress: normalizeProgress(null), error: '',
        createdAt: Date.now(), updatedAt: Date.now()
      });
    });
    if (!entries.length) { showToast('Не удалось подготовить очередь серий'); return; }
    queue = entries;
    saveQueue();
    renderQueue();
    showToast('В очереди ' + entries.length + ' ' + plural(entries.length, ['серия', 'серии', 'серий']));
    runNextQueuedDir();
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
      if (state.pendingSelect && state.pendingSelect.season != null && state.pendingSelect.episode != null) {
        var wantS = String(state.pendingSelect.season);
        var wantE = String(state.pendingSelect.episode);
        for (var si = 0; si < data.seasons.length; si++) {
          var se = data.seasons[si];
          if (!se || String(se.season) !== wantS) continue;
          var selEps = se.episodes || [];
          for (var ei = 0; ei < selEps.length; ei++) {
            if (String(selEps[ei].episode) === wantE) {
              state.selectedSeasonIdx = si;
              state.selectedEpIdx = ei;
              state.seasonChoice[si] = ei;
              break;
            }
          }
          break;
        }
        state.pendingSelect.season = null;
        state.pendingSelect.episode = null;
        sel.value = String(state.selectedSeasonIdx);
      }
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
    var q = selectedQualityOption();
    var isWebm = !!(q && q.mode === 'dash');
    var qLabel = q ? (q.label || '') : '';
    var label = 'Скачать · MP4';
    var duration = '';
    if (res.type === 'series') {
      var season = res.seasons && res.seasons[state.selectedSeasonIdx];
      var ep = currentEpisode();
      var s = season ? season.season : '';
      var code = ep ? (ep.label || ('S' + pad2(s) + 'E' + pad2(ep.episode))) : '';
      if (isWebm) label = code ? ('Скачать ' + qLabel + ' WebM · ' + code) : ('Скачать ' + qLabel + ' WebM');
      else if (q) label = code ? ('Скачать ' + qLabel + ' MP4 · ' + code) : ('Скачать ' + qLabel + ' MP4');
      else label = code ? ('Скачать · ' + code) : 'Скачать серию · MP4';
      if (ep && ep.duration) duration = fmtDuration(ep.duration);
    } else if (res.type === 'direct') {
      label = 'Скачать видео · MP4';
    } else if (isWebm) {
      label = 'Скачать ' + qLabel + ' · WebM';
    } else if (q) {
      label = 'Скачать ' + qLabel + ' · MP4';
    } else {
      label = 'Скачать фильм · MP4';
    }
    $('downloadBtnLabel').textContent = label;
    $('resDuration').textContent = duration;
    updateSeasonButton(q);
  }

  function updateSeasonButton(q) {
    var btn = $('downloadSeasonBtn');
    if (!btn) return;
    var res = state.result;
    if (!res || res.type !== 'series' || !q || (q.mode !== 'dash' && q.mode !== 'hls')) {
      btn.hidden = true;
      return;
    }
    var season = res.seasons && res.seasons[state.selectedSeasonIdx];
    var eps = (season && season.episodes) || [];
    if (!eps.length) { btn.hidden = true; return; }
    btn.hidden = false;
    btn.textContent = 'Скачать весь сезон (' + eps.length + ' ' + plural(eps.length, ['серия', 'серии', 'серий']) + ') · ' + (q.format === 'webm' ? 'WebM' : 'MP4');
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
        state.history = arr.filter(function (x) {
          return x && x.title && (x.url || (x.mode === 'dash' && x.dashUrl) || (x.mode === 'hls' && x.hlsUrl));
        }).slice(0, 60);
      }
    } catch (e) { state.history = []; }
  }

  function saveHistory() {
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history.slice(0, 60))); } catch (e) {}
  }

  function addHistory(item) {
    state.history = state.history.filter(function (x) { return item.url ? x.url !== item.url : true; });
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
    var url = '';
    var title, fileBase;
    var yearPart = res.year ? ' (' + res.year + ')' : '';
    if (res.type === 'series') {
      var season = res.seasons && res.seasons[state.selectedSeasonIdx];
      var ep = currentEpisode();
      if (!season || !ep) {
        showError('Не удалось найти ссылку на выбранную серию');
        return;
      }
      var code = ep.label || ('S' + pad2(season.season) + 'E' + pad2(ep.episode));
      url = ep.url || '';
      title = res.title + yearPart + ' — ' + code;
      fileBase = res.title + yearPart + ' - ' + code;
    } else {
      url = res.downloadUrl || '';
      title = res.title + yearPart;
      fileBase = title;
    }
    var qOpt = selectedQualityOption();
    var aIdx = selectedAudioIndex();
    var qLabel = qOpt ? (qOpt.label || '') : '';
    var aLabel = audioLabelByIndex(aIdx);

    if (qOpt && qOpt.mode === 'dash') {
      var src = currentSource();
      var manifestUrl = '';
      if (src) {
        if (qOpt.manifest === 'dasha') manifestUrl = src.dasha || src.dash || '';
        else manifestUrl = src.dash || src.dasha || '';
      }
      if (!manifestUrl) {
        showError('Не удалось найти 1080p-манифест. Разберите ссылку заново');
        return;
      }
      var webmBase = fileBase + (qLabel ? ' [' + qLabel + ']' : '');
      var webmName = sanitizeFilename(webmBase) + '.webm';
      var fullTitle = title + (qLabel ? ' · ' + qLabel : '') + (aLabel ? ' · ' + aLabel : '');
      startLocalJob({
        kind: 'dash',
        dashUrl: manifestUrl,
        repId: qOpt.repId,
        audioIndex: aIdx,
        height: qOpt.height || 0,
        codec: qOpt.codec || '',
        format: 'webm',
        qualityLabel: qLabel || '1080p',
        audioLabel: aLabel,
        filename: webmName,
        title: fullTitle,
        addHistory: true
      });
      return;
    }

    if (qOpt && qOpt.mode === 'hls') {
      var srcH = currentSource();
      if (!srcH || !srcH.hls) {
        showError('Не удалось найти HLS-плейлист. Разберите ссылку заново');
        return;
      }
      var mp4Base = fileBase + (qLabel ? ' [' + qLabel + ']' : '');
      var mp4Name = sanitizeFilename(mp4Base) + '.mp4';
      var mp4Title = title + (qLabel ? ' · ' + qLabel : '') + (aLabel ? ' · ' + aLabel : '');
      startLocalJob({
        kind: 'hls',
        hlsUrl: srcH.hls,
        videoKey: qOpt.key,
        audioKey: hlsAudioKeyFor(aIdx),
        height: qOpt.height || 0,
        format: 'mp4',
        qualityLabel: qLabel || 'MP4',
        audioLabel: aLabel,
        filename: mp4Name,
        title: mp4Title,
        addHistory: true
      });
      return;
    }

    if (!url) {
      showError('Не найдена ссылка на видео. Попробуйте разобрать ссылку заново');
      return;
    }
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
      var isLocal = d.mode === 'dash' || d.mode === 'hls';
      var st = document.createElement('span');
      st.className = 'dl-status ' + (isLocal ? 'st-done' : 'st-downloading');
      st.textContent = d.mode === 'dash' ? 'WebM' : (d.mode === 'hls' ? 'MP4' : 'Браузер');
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
      when.appendChild(document.createTextNode(d.mode === 'dash' ? 'WebM собран в браузере' : (d.mode === 'hls' ? 'MP4 собран в браузере' : 'скачивание передано в браузер')));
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
        if ((d.mode === 'dash' && d.dashUrl) || (d.mode === 'hls' && d.hlsUrl)) {
          var isHlsItem = d.mode === 'hls';
          startLocalJob({
            kind: isHlsItem ? 'hls' : 'dash',
            dashUrl: d.dashUrl,
            repId: d.repId,
            audioIndex: d.audioIndex || 0,
            hlsUrl: d.hlsUrl,
            videoKey: d.videoKey,
            audioKey: d.audioKey || '',
            height: d.height || 0,
            codec: d.codec || '',
            format: isHlsItem ? 'mp4' : 'webm',
            qualityLabel: d.quality || (isHlsItem ? 'MP4' : '1080p'),
            audioLabel: d.audio || '',
            filename: d.filename || (isHlsItem ? 'video.mp4' : 'video.webm'),
            title: d.title || 'Видео',
            addHistory: false
          });
          return;
        }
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
      hls: 'https://demo.interkh.com/master.m3u8',
      dash: 'https://demo.interkh.com/manifest.mpd',
      dasha: '',
      audioNames: ['Рус. Дублированный', 'Укр. Дубльований', 'Spanish Original']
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
          dash: 'https://demo.interkh.com/manifest.mpd',
          dasha: '',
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
      hls: '', dash: '', dasha: '', audioNames: []
    };
  }

  function buildDemoHistory() {
    if (demoState === 'empty') return [];
    var now = Date.now();
    if (demoState === 'series') {
      return [
        { id: 'dh1', title: 'Праздники (2023) — S04E18 · 1080p · Рус. Оригинальный', filename: 'Праздники (2023) - S04E18 [1080p].webm', quality: '1080p', audio: 'Рус. Оригинальный', mode: 'dash', dashUrl: 'https://demo.interkh.com/manifest.mpd', repId: '5', audioIndex: 0, url: '', createdAt: now - 4 * 60 * 1000 },
        { id: 'dh2', title: 'Праздники (2023) — S04E17 · 360p · Рус. Оригинальный', filename: 'Праздники (2023) - S04E17 [360p].mp4', quality: '360p', audio: 'Рус. Оригинальный', mode: 'hls', hlsUrl: 'https://demo.interkh.com/master.m3u8', videoKey: 'v2', audioKey: 'a1', url: '', createdAt: now - 26 * 60 * 60 * 1000 }
      ];
    }
    return [
      { id: 'dh1', title: 'От чужого имени (2026) · 1080p · Рус. Дублированный', filename: 'От чужого имени (2026) [1080p].webm', quality: '1080p', audio: 'Рус. Дублированный', mode: 'dash', dashUrl: 'https://demo.interkh.com/manifest.mpd', repId: '5', audioIndex: 0, url: '', createdAt: now - 8 * 60 * 1000 }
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

  /* ---------- search & catalog at lift.ws ---------- */

  var searchState = { tab: 'film', query: '', seq: 0 };
  var waitingWorker = null;
  var swReloadPending = false;

  function isSerialItem(it) {
    return Number(it.type) === 3 || !!it.serial_status;
  }

  function demoCatalog(tab) {
    if (tab === 'serial') {
      return [{ id: 69653, type: 3, name: 'Праздники', year: 2023, quality: 'FHD', serial_status: '4 сезон 18 серия', poster: DEMO_POSTER_SERIES, demoType: 'series' }];
    }
    return [{ id: 95206, type: 1, name: 'От чужого имени', year: 2026, quality: 'FHD', poster: DEMO_POSTER_MOVIE, demoType: 'movie' }];
  }

  async function fetchCatalog(type) {
    if (isDemo) return demoCatalog(type);
    var url = API_BASE + '/list?type=' + (type === 'serial' ? 'serial' : 'film') + '&last=true&limit=12';
    var h = await fetchText(url, 2 * 1024 * 1024);
    if (h.code !== 200 || !h.body) throw new Error(h.error || ('HTTP ' + h.code));
    var data = JSON.parse(h.body);
    return Array.isArray(data) ? data : (data && Array.isArray(data.items) ? data.items : []);
  }

  async function fetchSearch(query) {
    if (isDemo) {
      var all = demoCatalog('film').concat(demoCatalog('serial'));
      var ql = query.toLowerCase();
      return all.filter(function (it) {
        return it.name.toLowerCase().indexOf(ql) !== -1 && (searchState.tab === 'serial' ? isSerialItem(it) : !isSerialItem(it));
      });
    }
    var url = API_BASE + '/search?q=' + encodeURIComponent(query);
    var h = await fetchText(url, 2 * 1024 * 1024);
    if (h.code !== 200 || !h.body) throw new Error(h.error || ('HTTP ' + h.code));
    var data = JSON.parse(h.body);
    var items = Array.isArray(data) ? data : (data && Array.isArray(data.items) ? data.items : []);
    return items.filter(function (it) {
      return searchState.tab === 'serial' ? isSerialItem(it) : !isSerialItem(it);
    });
  }

  function openSearchItem(item) {
    var id = item && item.id;
    if (id == null) return;
    $('linkInput').value = 'https://liftw.ws/details.html?id=' + encodeURIComponent(String(id));
    $('clearBtn').hidden = false;
    hideError();
    if (isDemo) {
      demoState = item.demoType === 'series' ? 'series' : 'movie';
      try { $('linkInput').scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
    } else {
      try { $('linkInput').scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
    }
    doResolve();
  }

  function searchCard(item) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'search-item';
    var poster = document.createElement('div');
    poster.className = 'search-poster';
    if (item.poster && /^https?:\/\//i.test(String(item.poster))) {
      var img = document.createElement('img');
      img.loading = 'lazy';
      img.alt = '';
      img.src = item.poster;
      img.onerror = function () { img.remove(); };
      poster.appendChild(img);
    }
    if (item.quality) {
      var qb = document.createElement('span');
      qb.className = 'qbadge';
      qb.textContent = String(item.quality);
      poster.appendChild(qb);
    }
    var name = document.createElement('div');
    name.className = 'search-name';
    name.textContent = item.name || 'Без названия';
    var sub = document.createElement('div');
    sub.className = 'search-sub';
    sub.textContent = [item.year, item.serial_status].filter(Boolean).join(' · ');
    btn.appendChild(poster);
    btn.appendChild(name);
    if (sub.textContent) btn.appendChild(sub);
    btn.addEventListener('click', function () { openSearchItem(item); });
    return btn;
  }

  function renderSearchSkeleton() {
    var grid = $('searchResults');
    grid.innerHTML = '';
    for (var i = 0; i < 6; i++) {
      var cell = document.createElement('div');
      var sk = document.createElement('div');
      sk.className = 'search-skeleton';
      var sk2 = document.createElement('div');
      sk2.className = 'search-skeleton-text';
      cell.appendChild(sk);
      cell.appendChild(sk2);
      grid.appendChild(cell);
    }
    $('searchEmpty').hidden = true;
    $('searchInfo').textContent = 'Загрузка…';
  }

  function renderSearchResults(items, info) {
    var grid = $('searchResults');
    grid.innerHTML = '';
    items.slice(0, 12).forEach(function (it) { grid.appendChild(searchCard(it)); });
    $('searchEmpty').hidden = items.length > 0;
    if (items.length === 0) $('searchEmpty').textContent = 'Ничего не найдено';
    $('searchInfo').textContent = info || '';
  }

  async function loadSearchResults(query) {
    var seq = ++searchState.seq;
    var q = (query || '').trim();
    searchState.query = q;
    renderSearchSkeleton();
    try {
      var items = q ? await fetchSearch(q) : await fetchCatalog(searchState.tab);
      if (seq !== searchState.seq) return;
      var info;
      if (q) info = 'Найдено: ' + items.length;
      else info = searchState.tab === 'film' ? 'Популярные фильмы' : 'Популярные сериалы';
      renderSearchResults(items, info);
    } catch (e) {
      if (seq !== searchState.seq) return;
      $('searchResults').innerHTML = '';
      $('searchEmpty').hidden = false;
      $('searchEmpty').textContent = 'Не удалось загрузить каталог: ' + ((e && e.message) || e);
      $('searchInfo').textContent = '';
    }
  }

  function doSearch() {
    loadSearchResults($('searchInput').value);
  }

  function setSearchTab(tab) {
    if (searchState.tab === tab) return;
    searchState.tab = tab;
    $('tabFilms').classList.toggle('active', tab === 'film');
    $('tabSerials').classList.toggle('active', tab === 'serial');
    $('tabFilms').setAttribute('aria-selected', tab === 'film' ? 'true' : 'false');
    $('tabSerials').setAttribute('aria-selected', tab === 'serial' ? 'true' : 'false');
    $('searchInput').value = '';
    loadSearchResults('');
  }

  function init() {
    loadHistory();
    renderHistory();
    loadQueue();
    renderQueue();
    if (window.LiftDash && LiftDash.cleanupStale) {
      try { LiftDash.cleanupStale(queue.map(function (e) { return e.id; })); } catch (e) {}
    }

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
    $('qualitySelect').addEventListener('change', function () {
      state.selQuality = $('qualitySelect').value;
      updateDownloadLabel();
    });
    $('audioSelect').addEventListener('change', function () {
      state.selAudio = $('audioSelect').value;
      refreshQualityLabels();
    });
    $('seasonSelect').addEventListener('change', onSeasonChange);
    $('downloadBtn').addEventListener('click', onDownloadClick);
    $('resOpenSite').addEventListener('click', function () {
      var res = state.result;
      if (!res || !res.pageUrl) return;
      if (isDemo) { showToast('Демо-режим'); return; }
      window.open(res.pageUrl, '_blank', 'noopener');
    });
    $('clearHistoryBtn').addEventListener('click', clearHistory);
    $('jobPause').addEventListener('click', function () {
      if (dashJob.active && dashJob.controller) {
        dashJob.pauseRequested = true;
        dashJob.controller.abort();
      }
    });
    $('jobCancel').addEventListener('click', function () {
      if (dashJob.active && dashJob.controller) {
        dashJob.cancelRequested = true;
        dashJob.controller.abort();
      }
    });
    $('jobClose').addEventListener('click', hideJobBox);
    $('downloadSeasonBtn').addEventListener('click', startSeasonQueue);
    $('searchBtn').addEventListener('click', doSearch);
    $('searchInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        doSearch();
      }
    });
    $('searchInput').addEventListener('search', function () {
      if (!$('searchInput').value) loadSearchResults('');
    });
    $('tabFilms').addEventListener('click', function () { setSearchTab('film'); });
    $('tabSerials').addEventListener('click', function () { setSearchTab('serial'); });
    $('updateBar').addEventListener('click', function () {
      if (waitingWorker) {
        swReloadPending = true;
        waitingWorker.postMessage('SKIP_WAITING');
      }
    });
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
    window.addEventListener('beforeunload', function (e) {
      if (dashJob.active) {
        e.preventDefault();
        e.returnValue = '';
        return '';
      }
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
      // PWA share target / ?url= or ?text= prefill (+ optional season/episode/audio/quality)
      try {
        var params = new URLSearchParams(location.search);
        state.pendingSelect = {
          season: params.get('season'),
          episode: params.get('episode'),
          audio: params.get('audio'),
          quality: params.get('quality'),
          webm: params.get('webm'),
          format: params.get('format')
        };
        var shared = params.get('url') || params.get('text');
        if (shared && /liftw?\.ws|lift3\.ws|liftapp\.ink|showvid\.ws/i.test(shared)) {
          prefillInput(shared, true);
        } else if (shared) {
          prefillInput(shared, false);
        }
      } catch (e) {}
    }

    loadSearchResults('');

    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      window.addEventListener('load', function () {
        navigator.serviceWorker.register('./sw.js').then(function (reg) {
          if (reg.waiting && navigator.serviceWorker.controller) {
            waitingWorker = reg.waiting;
            $('updateBar').hidden = false;
          }
          reg.addEventListener('updatefound', function () {
            var nw = reg.installing;
            if (!nw) return;
            nw.addEventListener('statechange', function () {
              if (nw.state === 'installed' && navigator.serviceWorker.controller) {
                waitingWorker = nw;
                $('updateBar').hidden = false;
              }
            });
          });
        }).catch(function () {});
        navigator.serviceWorker.addEventListener('controllerchange', function () {
          if (!swReloadPending) return;
          swReloadPending = false;
          try { location.reload(); } catch (e) {}
        });
      });
    }
  }

  init();
})();
