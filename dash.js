/* Lift Загрузчик — 1080p WebM pipeline (DASH VP9 + Opus -> WebM) */
(function () {
  'use strict';

  var OPFS_TMP = 'liftdl_tmp';
  var OPFS_OUT = 'liftdl_output.webm';
  var CONCURRENCY = 8;
  var MAX_RETRIES = 4;

  function fmtBytes(b) {
    b = Number(b) || 0;
    if (b < 1024) return b + ' Б';
    var kb = b / 1024;
    if (kb < 1024) return Math.round(kb) + ' КБ';
    var mb = kb / 1024;
    if (mb < 1024) return mb.toFixed(1).replace('.', ',') + ' МБ';
    return (mb / 1024).toFixed(2).replace('.', ',') + ' ГБ';
  }

  function abortError() {
    var e = new Error('Отменено');
    e.name = 'AbortError';
    return e;
  }

  function sleep(ms, signal) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(resolve, ms);
      if (signal) {
        if (signal.aborted) { clearTimeout(timer); reject(abortError()); return; }
        signal.addEventListener('abort', function onAbort() {
          clearTimeout(timer);
          reject(abortError());
        }, { once: true });
      }
    });
  }

  function childrenByLocal(node, name) {
    var out = [];
    if (!node) return out;
    for (var i = 0; i < node.children.length; i++) {
      if (node.children[i].localName === name) out.push(node.children[i]);
    }
    return out;
  }

  function parseIsoDuration(s) {
    if (!s) return 0;
    var m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(s);
    if (!m) return 0;
    return parseFloat(m[1] || 0) * 86400 + parseFloat(m[2] || 0) * 3600 +
      parseFloat(m[3] || 0) * 60 + parseFloat(m[4] || 0);
  }

  function parseMpd(text, mpdUrl) {
    var xml = new DOMParser().parseFromString(text, 'application/xml');
    if (!xml || xml.getElementsByTagName('parsererror').length) {
      throw new Error('Некорректный DASH-манифест');
    }
    var mpd = xml.documentElement;
    if (!mpd || mpd.localName !== 'MPD') throw new Error('Это не DASH-манифест');
    var duration = parseIsoDuration(mpd.getAttribute('mediaPresentationDuration'));
    var period = childrenByLocal(mpd, 'Period')[0];
    if (!period) throw new Error('В DASH-манифесте нет Period');

    var topBase = childrenByLocal(mpd, 'BaseURL').map(function (n) { return (n.textContent || '').trim(); }).filter(Boolean);
    var periodBase = childrenByLocal(period, 'BaseURL').map(function (n) { return (n.textContent || '').trim(); }).filter(Boolean);
    var bases = [mpdUrl];
    if (topBase.length) bases = topBase.map(function (b) { return new URL(b, mpdUrl).href; });
    if (periodBase.length) {
      var next = [];
      bases.forEach(function (b) {
        periodBase.forEach(function (pb) { next.push(new URL(pb, b).href); });
      });
      bases = next;
    }
    var baseUrl = bases[0] || mpdUrl;

    function templateFor(rep, aset) {
      var st = childrenByLocal(rep, 'SegmentTemplate')[0] || childrenByLocal(aset, 'SegmentTemplate')[0];
      if (!st) return null;
      function attr(name) {
        if (st.hasAttribute(name)) return st.getAttribute(name);
        if (aset.hasAttribute(name)) return aset.getAttribute(name);
        if (rep.hasAttribute(name)) return rep.getAttribute(name);
        return null;
      }
      var tlNode = childrenByLocal(st, 'SegmentTimeline')[0];
      var timeline = [];
      if (tlNode) {
        childrenByLocal(tlNode, 'S').forEach(function (s) {
          timeline.push({
            t: s.hasAttribute('t') ? Number(s.getAttribute('t')) : null,
            d: Number(s.getAttribute('d')),
            r: s.hasAttribute('r') ? Number(s.getAttribute('r')) : 0
          });
        });
      }
      return {
        initialization: attr('initialization'),
        media: attr('media'),
        startNumber: parseInt(attr('startNumber') || '1', 10) || 1,
        timescale: parseFloat(attr('timescale') || '1') || 1,
        duration: attr('duration') ? Number(attr('duration')) : 0,
        timeline: timeline,
        presentationTimeOffset: parseFloat(attr('presentationTimeOffset') || '0') || 0
      };
    }

    function countFromTemplate(tpl) {
      if (!tpl) return 0;
      if (tpl.timeline.length) {
        var total = 0;
        tpl.timeline.forEach(function (s) { total += (s.r >= 0 ? s.r + 1 : 1); });
        return total;
      }
      if (tpl.duration > 0 && duration > 0) return Math.ceil(duration * tpl.timescale / tpl.duration);
      return 0;
    }

    function buildSegments(rep, tpl) {
      if (!tpl || !tpl.media) return { initUrl: '', urls: [] };
      var base = baseUrl;
      function expand(template, number, time) {
        var s = template;
        s = s.replace(/\$RepresentationID\$/g, rep.id);
        s = s.replace(/\$Bandwidth\$/g, String(rep.bandwidth || ''));
        s = s.replace(/\$Number\$/g, String(number));
        s = s.replace(/\$Time\$/g, String(time));
        s = s.replace(/\$Number%0(\d+)d\$/g, function (_, w) {
          return String(number).padStart(parseInt(w, 10), '0');
        });
        return new URL(s, base).href;
      }
      var urls = [];
      if (tpl.timeline.length) {
        var number = tpl.startNumber;
        var time = 0;
        tpl.timeline.forEach(function (entry) {
          var t = entry.t != null ? entry.t : time;
          var count = entry.r >= 0 ? entry.r + 1 : 1;
          for (var i = 0; i < count; i++) {
            urls.push(expand(tpl.media, number, t));
            t += entry.d;
            time = t;
            number++;
          }
        });
      } else if (tpl.duration > 0) {
        var count2 = countFromTemplate(tpl);
        var number2 = tpl.startNumber;
        var t2 = tpl.presentationTimeOffset;
        for (var i2 = 0; i2 < count2; i2++) {
          urls.push(expand(tpl.media, number2, t2));
          t2 += tpl.duration;
          number2++;
        }
      }
      return {
        initUrl: tpl.initialization ? expand(tpl.initialization, tpl.startNumber, tpl.presentationTimeOffset) : '',
        urls: urls,
        totalCount: urls.length
      };
    }

    var videoReps = [];
    var audioSets = [];
    var audioOrder = 0;

    childrenByLocal(period, 'AdaptationSet').forEach(function (aset) {
      var contentType = aset.getAttribute('contentType') || '';
      var reps = childrenByLocal(aset, 'Representation');
      var isVideo = contentType === 'video' || reps.some(function (r) { return /^video\//.test(r.getAttribute('mimeType') || ''); });
      var isAudio = contentType === 'audio' || reps.some(function (r) { return /^audio\//.test(r.getAttribute('mimeType') || ''); });

      if (isVideo) {
        reps.forEach(function (rep) {
          var mime = rep.getAttribute('mimeType') || '';
          if (mime && !/^video\//.test(mime)) return;
          var codecs = (rep.getAttribute('codecs') || '').toLowerCase();
          var tpl = templateFor(rep, aset);
          videoReps.push({
            id: rep.getAttribute('id') || '',
            width: parseInt(rep.getAttribute('width') || '0', 10),
            height: parseInt(rep.getAttribute('height') || '0', 10),
            bandwidth: parseInt(rep.getAttribute('bandwidth') || '0', 10),
            codecs: codecs,
            mime: mime,
            tpl: tpl
          });
        });
      } else if (isAudio) {
        var lang = aset.getAttribute('lang') || '';
        var lm = /(\d+)\s*$/.exec(lang);
        for (var r = 0; r < reps.length; r++) {
          var rep = reps[r];
          var mime2 = rep.getAttribute('mimeType') || '';
          if (mime2 && !/^audio\//.test(mime2)) continue;
          var tpl2 = templateFor(rep, aset);
          audioSets.push({
            order: audioOrder++,
            lang: lang,
            langIndex: lm ? parseInt(lm[1], 10) : null,
            repId: rep.getAttribute('id') || '',
            bandwidth: parseInt(rep.getAttribute('bandwidth') || '0', 10),
            mime: mime2,
            codecs: (rep.getAttribute('codecs') || '').toLowerCase(),
            tpl: tpl2
          });
          break; // one representation per audio adaptation set
        }
      }
    });

    audioSets.sort(function (a, b) {
      var ai = a.langIndex != null ? a.langIndex : a.order;
      var bi = b.langIndex != null ? b.langIndex : b.order;
      return ai - bi;
    });

    return {
      mpdUrl: mpdUrl,
      baseUrl: baseUrl,
      duration: duration,
      videoReps: videoReps,
      audioSets: audioSets,
      buildVideoSegments: function (rep) { return buildSegments(rep, rep.tpl); },
      buildAudioSegments: function (set) { return buildSegments(set, set.tpl); }
    };
  }

  /** Parses DASH options for the quality/audio UI. */
  function parseOptions(mpdText, audioNames, mpdUrl) {
    var parsed = parseMpd(mpdText, mpdUrl || 'https://dash.invalid/manifest.mpd');
    var names = Array.isArray(audioNames) ? audioNames.map(function (x) { return String(x == null ? '' : x); }) : [];
    var audioBandwidth = parsed.audioSets.length ? (parsed.audioSets[0].bandwidth || 0) : 0;
    var qualities = [];
    parsed.videoReps.forEach(function (rep) {
      if (!rep.height) return;
      var codec = '';
      if (/av01/.test(rep.codecs)) codec = 'av1';
      else if (/vp09|vp9/.test(rep.codecs)) codec = 'vp9';
      var estimate = 0;
      var videoBytes = 0;
      if (parsed.duration > 0 && rep.bandwidth > 0) {
        videoBytes = Math.round(rep.bandwidth * parsed.duration / 8);
        estimate = Math.round((rep.bandwidth + audioBandwidth) * parsed.duration / 8);
      }
      qualities.push({
        mode: 'dash',
        key: 'dash:' + rep.id,
        repId: rep.id,
        label: rep.height + 'p',
        width: rep.width,
        height: rep.height,
        format: 'webm',
        codec: codec,
        sizeEstimate: estimate,
        videoBytes: videoBytes,
        duration: parsed.duration || 0
      });
    });
    qualities.sort(function (a, b) { return b.height - a.height; });
    var audios = [];
    parsed.audioSets.forEach(function (s, i) {
      var label = names[i] || ('Озвучка ' + (i + 1));
      if (String(label).toLowerCase() === 'delete') return;
      audios.push({ index: i, label: label });
    });
    var audioBitrates = parsed.audioSets.map(function (s) { return s.bandwidth || 0; });
    return { ok: true, qualities: qualities, audios: audios, duration: parsed.duration, audioBitrates: audioBitrates };
  }

  /* ------------------------------------------------------------ networking */

  async function fetchBuffer(url, signal) {
    var lastErr = null;
    for (var attempt = 0; attempt < MAX_RETRIES; attempt++) {
      if (signal && signal.aborted) throw abortError();
      var res = null;
      try {
        res = await fetch(url, { mode: 'cors', credentials: 'omit', cache: 'no-store', signal: signal });
        if (!res.ok) {
          var httpErr = new Error('HTTP ' + res.status + ' при загрузке сегмента');
          httpErr.status = res.status;
          if (res.status >= 400 && res.status < 500) throw httpErr;
          throw httpErr;
        }
        return await res.arrayBuffer();
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        if (signal && signal.aborted) throw abortError();
        if (e && e.status >= 400 && e.status < 500) throw e;
        lastErr = e;
        if (attempt < MAX_RETRIES - 1) await sleep(500 * (attempt + 1), signal);
      }
    }
    throw lastErr || new Error('Не удалось загрузить сегмент');
  }

  async function fetchMpdText(url, signal) {
    var lastErr = null;
    for (var attempt = 0; attempt < MAX_RETRIES; attempt++) {
      if (signal && signal.aborted) throw abortError();
      try {
        var res = await fetch(url, { mode: 'cors', credentials: 'omit', cache: 'no-store', signal: signal });
        if (!res.ok) throw new Error('HTTP ' + res.status + ' при загрузке DASH-манифеста');
        return await res.text();
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        if (signal && signal.aborted) throw abortError();
        lastErr = e;
        if (attempt < MAX_RETRIES - 1) await sleep(700 * (attempt + 1), signal);
      }
    }
    throw lastErr || new Error('Не удалось загрузить DASH-манифест');
  }

  /* ------------------------------------------------------------ OPFS */

  async function getRoot() {
    if (!navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
      throw new Error('Браузер не поддерживает OPFS — 1080p-сборка недоступна в этом браузере');
    }
    return await navigator.storage.getDirectory();
  }

  function jobTmpName(jobId) {
    return OPFS_TMP + (jobId ? '_' + jobId : '');
  }

  async function removeDirQuiet(root, name) {
    try { await root.removeEntry(name, { recursive: true }); } catch (e) { /* ignore */ }
  }

  async function cleanupJob(jobId) {
    try {
      var root = await getRoot();
      await removeDirQuiet(root, jobTmpName(jobId));
      try { await root.removeEntry(OPFS_OUT + '_' + (jobId || 'default')); } catch (e) {}
    } catch (e) {}
  }

  async function cleanupStale(activeIds) {
    try {
      var root = await getRoot();
      var keep = {};
      (activeIds || []).forEach(function (id) { if (id) keep[id] = true; });
      var toRemove = [];
      if (typeof root.entries === 'function') {
        for await (var entry of root.entries()) {
          var name = entry[0];
          if (name.indexOf(OPFS_TMP + '_') === 0) {
            var jobId = name.slice(OPFS_TMP.length + 1);
            if (jobId && keep[jobId]) continue;
            toRemove.push([name, true]);
          } else if (name.indexOf(OPFS_OUT) === 0) {
            toRemove.push([name, true]);
          }
        }
      }
      for (var i = 0; i < toRemove.length; i++) {
        await removeDirQuiet(root, toRemove[i][0]);
      }
    } catch (e) {}
  }

  function ensureTrackProgress(progress, key) {
    if (!progress) return { done: 0, bytes: 0, checkpoints: [] };
    var t = progress[key];
    if (!t || typeof t !== 'object') {
      t = { done: 0, bytes: 0, checkpoints: [] };
      progress[key] = t;
    }
    if (!Array.isArray(t.checkpoints)) t.checkpoints = [];
    return t;
  }

  /**
   * Downloads [init?] + segment URLs sequentially into an OPFS file using a pipelined
   * window of CONCURRENCY fetches. Supports resume: trackProg keeps the last checkpoints
   * [partsDone, bytesWritten]; on start we pick the newest checkpoint that fits into the
   * existing file, truncate to it and continue from the next part.
   */
  async function downloadTrack(dir, fileName, segInfo, trackProg, onPart, signal) {
    var parts = [];
    if (segInfo.initUrl) parts.push(segInfo.initUrl);
    for (var i = 0; i < segInfo.urls.length; i++) parts.push(segInfo.urls[i]);
    var total = parts.length;
    if (!trackProg) trackProg = { done: 0, bytes: 0, checkpoints: [] };
    if (!Array.isArray(trackProg.checkpoints)) trackProg.checkpoints = [];

    var existingHandle = null;
    var actualSize = 0;
    try {
      existingHandle = await dir.getFileHandle(fileName);
      var existingFile = await existingHandle.getFile();
      actualSize = existingFile.size;
    } catch (e) {
      existingHandle = null;
      actualSize = 0;
    }

    var checkpoints = trackProg.checkpoints;
    var done = 0, bytes = 0, cpIndex = -1;
    for (var ci = checkpoints.length - 1; ci >= 0; ci--) {
      var cp = checkpoints[ci];
      if (cp && cp[0] >= 0 && cp[0] <= total && cp[1] <= actualSize) {
        done = cp[0];
        bytes = cp[1];
        cpIndex = ci;
        break;
      }
    }
    if (done === total && total > 0) {
      trackProg.done = done;
      trackProg.bytes = bytes;
      if (onPart) onPart(done, bytes, true);
      return { parts: total, bytes: bytes, resumed: true };
    }

    var fileHandle;
    var writable;
    if (existingHandle && done > 0) {
      fileHandle = existingHandle;
      writable = await fileHandle.createWritable({ keepExistingData: true });
      await writable.truncate(bytes);
      await writable.seek(bytes);
      trackProg.checkpoints = checkpoints.slice(0, cpIndex + 1);
    } else {
      fileHandle = await dir.getFileHandle(fileName, { create: true });
      writable = await fileHandle.createWritable();
      done = 0;
      bytes = 0;
      trackProg.checkpoints = [[0, 0]];
    }
    trackProg.done = done;
    trackProg.bytes = bytes;
    var resumedFrom = done;
    if (onPart) onPart(done, bytes, true);

    var nextFetch = done;
    var nextWrite = done;
    var buffers = new Map();
    var inflight = new Set();
    var error = null;

    function launch() {
      while (!error && nextFetch < total && inflight.size < CONCURRENCY) {
        (function (idx) {
          var p = fetchBuffer(parts[idx], signal).then(function (buf) {
            buffers.set(idx, buf);
          }).catch(function (e) {
            if (!error) error = e;
          }).then(function () {
            inflight.delete(p);
            launch();
          });
          inflight.add(p);
        })(nextFetch++);
      }
    }
    launch();

    try {
      while (nextWrite < total) {
        if (signal && signal.aborted) throw abortError();
        if (buffers.has(nextWrite)) {
          var buf = buffers.get(nextWrite);
          buffers.delete(nextWrite);
          var u8 = new Uint8Array(buf);
          await writable.write(u8);
          nextWrite++;
          done = nextWrite;
          bytes += u8.byteLength;
          trackProg.done = done;
          trackProg.bytes = bytes;
          trackProg.checkpoints.push([done, bytes]);
          if (trackProg.checkpoints.length > 96) {
            trackProg.checkpoints.splice(0, trackProg.checkpoints.length - 96);
          }
          if (onPart) onPart(done, bytes, false);
          launch();
          continue;
        }
        if (error) throw error;
        if (inflight.size === 0) throw new Error('Не удалось получить сегмент');
        await Promise.race(Array.from(inflight));
      }
      await writable.close();
      return { parts: nextWrite, bytes: bytes, resumed: resumedFrom > 0 };
    } catch (e) {
      // Close (not abort) so the already downloaded prefix stays on disk for resume.
      try { await writable.close(); } catch (ignored) {}
      throw e;
    }
  }

  /* ------------------------------------------------------------ output */

  async function pickDirectory() {
    if (typeof window.__liftTestPickDirectory === 'function') {
      return await window.__liftTestPickDirectory();
    }
    if (typeof window.showDirectoryPicker !== 'function') return null;
    try {
      return await window.showDirectoryPicker({ id: 'liftdl', mode: 'readwrite', startIn: 'downloads' });
    } catch (e) {
      if (e && e.name === 'AbortError') {
        var err = new Error('Выбор папки отменён');
        err.userAborted = true;
        throw err;
      }
      throw e;
    }
  }

  async function pickOutput(filename) {
    if (typeof window.__liftOpenOutputWritable === 'function') {
      var testOut = await window.__liftOpenOutputWritable(filename);
      if (testOut) return testOut;
    }
    if (typeof window.showSaveFilePicker === 'function') {
      var handle = null;
      try {
        handle = await window.showSaveFilePicker({
          suggestedName: filename,
          types: [{ description: 'Видео WebM', accept: { 'video/webm': ['.webm'] } }]
        });
      } catch (e) {
        if (e && e.name === 'AbortError') {
          var err = new Error('Сохранение отменено');
          err.userAborted = true;
          throw err;
        }
        handle = null; // e.g. NotAllowedError — fall back to OPFS
      }
      if (handle) {
        var writable = await handle.createWritable();
        return { writable: writable, mode: 'fs', filename: filename };
      }
    }
    // Fallback: write into OPFS, then hand the finished file to the browser's download manager.
    var root = await getRoot();
    try { await root.removeEntry(OPFS_OUT); } catch (e) {}
    var fh = await root.getFileHandle(OPFS_OUT, { create: true });
    var w = await fh.createWritable();
    return { writable: w, mode: 'opfs', handle: fh, filename: filename };
  }

  function triggerBlobDownload(blobUrl, filename) {
    var a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { if (a.parentNode) a.parentNode.removeChild(a); }, 1500);
  }

  async function finishOpfsOutput(out) {
    if (!out || out.mode !== 'opfs' || !out.handle) return;
    var file = await out.handle.getFile();
    var url = URL.createObjectURL(file);
    triggerBlobDownload(url, out.filename);
    setTimeout(function () { try { URL.revokeObjectURL(url); } catch (e) {} }, 10 * 60 * 1000);
  }

  /* ------------------------------------------------------------ pipeline */

  async function run(job, out) {
    var signal = job.signal;
    var emit = typeof job.onEvent === 'function' ? job.onEvent : function () {};
    var root = await getRoot();
    var output = null;
    var vin = null;
    var ain = null;

    var tmpName = jobTmpName(job.jobId);
    try {
      var dir = await root.getDirectoryHandle(tmpName, { create: true });
      var progress = job.progress || (job.progress = {});
      var vProg = ensureTrackProgress(progress, 'video');
      var aProg = ensureTrackProgress(progress, 'audio');

      emit({ stage: 'prepare', pct: 0, text: 'Читаем DASH-манифест…' });
      var mpdText = await fetchMpdText(job.dashUrl, signal);
      var parsed = parseMpd(mpdText, job.dashUrl);

      var rep = null;
      parsed.videoReps.forEach(function (r) { if (String(r.id) === String(job.repId)) rep = r; });
      if (rep && job.height && Number(rep.height) !== Number(job.height)) {
        var altRep = null;
        parsed.videoReps.forEach(function (r) { if (!altRep && Number(r.height) === Number(job.height)) altRep = r; });
        if (altRep) rep = altRep;
      }
      if (!rep && job.height) {
        parsed.videoReps.forEach(function (r) { if (!rep && Number(r.height) === Number(job.height)) rep = r; });
      }
      if (!rep) throw new Error('В DASH-манифесте не найдено выбранное качество');
      var audioIdx = Number(job.audioIndex) || 0;
      if (audioIdx < 0 || audioIdx >= parsed.audioSets.length) audioIdx = 0;
      var audioSet = parsed.audioSets[audioIdx];
      if (!audioSet) throw new Error('В DASH-манифесте не найдена озвучка');

      var vSeg = parsed.buildVideoSegments(rep);
      var aSeg = parsed.buildAudioSegments(audioSet);
      var limits = window.__liftTestMaxSegments || {};
      if (Number(limits.video) > 0) vSeg = { initUrl: vSeg.initUrl, urls: vSeg.urls.slice(0, Number(limits.video)) };
      if (Number(limits.audio) > 0) aSeg = { initUrl: aSeg.initUrl, urls: aSeg.urls.slice(0, Number(limits.audio)) };
      if (!vSeg.urls.length) throw new Error('В DASH-манифесте нет сегментов видео');

      // Rough storage check (origin quota). Output via File System Access does not use origin quota.
      try {
        if (navigator.storage && typeof navigator.storage.estimate === 'function') {
          var est = await navigator.storage.estimate();
          var need = ((rep.bandwidth + (audioSet.bandwidth || 0)) * parsed.duration / 8) * 0.95;
          if (Number(limits.video) > 0) need = Math.min(need, 150 * 1024 * 1024);
          if (out && out.mode === 'opfs') need *= 2; // OPFS inputs + OPFS output when no file picker
          var left = (est.quota || 0) - (est.usage || 0);
          if (est.quota && need > left * 0.9) {
            var spaceErr = new Error('Недостаточно места в хранилище браузера для 1080p WebM: нужно ≈ ' + fmtBytes(need) + ', доступно ≈ ' + fmtBytes(Math.max(0, left)) + '. Освободите место и попробуйте снова');
            spaceErr.noSpace = true;
            throw spaceErr;
          }
        }
      } catch (se) {
        if (se && se.noSpace) throw se;
      }

      var vTotal = (vSeg.initUrl ? 1 : 0) + vSeg.urls.length;
      var aTotal = (aSeg.initUrl ? 1 : 0) + aSeg.urls.length;
      var expectedBytes = (parsed.duration > 0 && rep.bandwidth > 0)
        ? Math.round((rep.bandwidth + (audioSet.bandwidth || 0)) * parsed.duration / 8) : 0;
      var vDone = Number(vProg.done) || 0, aDone = Number(aProg.done) || 0;
      var vBytes = Number(vProg.bytes) || 0, aBytes = Number(aProg.bytes) || 0;
      var lastEmit = 0;
      function emitDownload(force) {
        var now = Date.now();
        if (!force && now - lastEmit < 250) return;
        lastEmit = now;
        var done = vDone + aDone;
        var total = vTotal + aTotal;
        var pct = total ? Math.min(100, Math.floor(done * 100 / total)) : 0;
        emit({
          stage: 'download',
          pct: pct,
          bytes: vBytes + aBytes,
          expectedBytes: expectedBytes,
          text: 'Скачиваем WebM: ' + done + ' из ' + total + ' сегментов · ' + fmtBytes(vBytes + aBytes)
        });
      }
      emitDownload(true);
      await Promise.all([
        downloadTrack(dir, 'video.webm', vSeg, vProg, function (done, bytes) {
          vDone = done; vBytes = bytes; emitDownload();
        }, signal),
        downloadTrack(dir, 'audio.webm', aSeg, aProg, function (done, bytes) {
          aDone = done; aBytes = bytes; emitDownload();
        }, signal)
      ]);
      emitDownload(true);
      if (signal && signal.aborted) throw abortError();

      emit({ stage: 'mux', pct: 0, text: 'Собираем WebM: 1080p + ' + (job.audioLabel || 'озвучка') + '…' });
      var mb = await import('./mediabunny.min.js');
      var vFile = await (await dir.getFileHandle('video.webm')).getFile();
      var aFile = await (await dir.getFileHandle('audio.webm')).getFile();
      vin = new mb.Input({ source: new mb.BlobSource(vFile), formats: [mb.WEBM] });
      ain = new mb.Input({ source: new mb.BlobSource(aFile), formats: [mb.WEBM] });
      output = new mb.Output({
        format: new mb.WebMOutputFormat(),
        target: new mb.StreamTarget(out.writable, { chunked: true, chunkSize: 4 * 1024 * 1024 })
      });
      var vConv = await mb.Conversion.init({ input: vin, output: output, audio: { discard: true }, composable: true });
      var aConv = await mb.Conversion.init({ input: ain, output: output, video: { discard: true }, composable: true });
      if (!vConv.isValid || !aConv.isValid) {
        throw new Error('Не удалось подготовить дорожки WebM для сборки');
      }
      var vp = 0, ap = 0, lastMuxEmit = 0;
      function emitMux(force) {
        var now = Date.now();
        if (!force && now - lastMuxEmit < 300) return;
        lastMuxEmit = now;
        var pct = Math.min(99, Math.floor((vp + ap) * 50));
        emit({ stage: 'mux', pct: pct, text: 'Собираем WebM… ' + pct + '%' });
      }
      vConv.onProgress = function (p) { vp = p; emitMux(); };
      aConv.onProgress = function (p) { ap = p; emitMux(); };
      await output.start();
      var until = 10;
      while (vConv.state !== 'done' || aConv.state !== 'done') {
        if (signal && signal.aborted) throw abortError();
        if (vConv.state !== 'done') await vConv.execute({ until: until });
        if (aConv.state !== 'done') await aConv.execute({ until: until });
        until += 10;
      }
      emit({ stage: 'mux', pct: 100, text: 'Завершаем файл…' });
      await output.finalize();
      output = null;
      try { vin.dispose(); } catch (e) {}
      try { ain.dispose(); } catch (e) {}
      vin = null; ain = null;
      emit({ stage: 'save', pct: 100, text: 'Готово: ' + out.filename });
      await removeDirQuiet(root, tmpName);
      if (out.mode === 'opfs') await finishOpfsOutput(out);
      return { mode: out.mode, filename: out.filename };
    } catch (e) {
      if (output) {
        try { await output.cancel(); } catch (ignored) {}
        output = null;
      } else if (out && out.writable) {
        try { await out.writable.abort(); } catch (ignored) {}
      }
      if (out && out.mode === 'opfs' && out.handle) {
        try { await root.removeEntry(OPFS_OUT); } catch (ignored) {}
      }
      try { vin && vin.dispose(); } catch (ignored) {}
      try { ain && ain.dispose(); } catch (ignored) {}
      throw e;
    }
  }

  /* ------------------------------------------------------------ HLS -> MP4 pipeline */

  function parseHlsAttrs(str) {
    var out = {};
    var re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
    var m;
    while ((m = re.exec(str))) {
      var v = m[2];
      if (v.charAt(0) === '"') v = v.slice(1, -1);
      out[m[1]] = v;
    }
    return out;
  }

  function parseHlsMaster(text, masterUrl) {
    var lines = String(text || '').split(/\r?\n/);
    var variants = [];
    var audios = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (line.indexOf('#EXT-X-STREAM-INF:') === 0) {
        var attrs = parseHlsAttrs(line.slice('#EXT-X-STREAM-INF:'.length));
        var j = i + 1;
        while (j < lines.length && (!lines[j].trim() || lines[j].trim().charAt(0) === '#')) j++;
        if (j < lines.length) {
          var uri = lines[j].trim();
          var url = new URL(uri, masterUrl).href;
          var km = /-(v\d+)\.m3u8/.exec(url) || /-(v\d+)\.m3u8/.exec(uri);
          var key = km ? km[1] : ('v' + (variants.length + 1));
          var res = /(\d+)x(\d+)/.exec(attrs.RESOLUTION || '');
          variants.push({
            key: key,
            url: url,
            width: res ? Number(res[1]) : 0,
            height: res ? Number(res[2]) : 0,
            bandwidth: Number(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || 0)
          });
          i = j;
        }
      } else if (line.indexOf('#EXT-X-MEDIA:') === 0) {
        var a = parseHlsAttrs(line.slice('#EXT-X-MEDIA:'.length));
        if (a.TYPE === 'AUDIO' && a.URI) {
          var aurl = new URL(a.URI, masterUrl).href;
          var akm = /-(a\d+)\.m3u8/.exec(aurl) || /-(a\d+)\.m3u8/.exec(a.URI);
          audios.push({
            key: akm ? akm[1] : ('a' + (audios.length + 1)),
            url: aurl,
            name: a.NAME || ''
          });
        }
      }
    }
    return { variants: variants, audios: audios };
  }

  function parseHlsMedia(text, playlistUrl) {
    var lines = String(text || '').split(/\r?\n/);
    var urls = [];
    var duration = 0;
    var encrypted = false;
    var pending = false;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      if (line.indexOf('#EXT-X-KEY:') === 0) {
        var k = parseHlsAttrs(line.slice('#EXT-X-KEY:'.length));
        if (k.METHOD && k.METHOD !== 'NONE') encrypted = true;
      } else if (line.indexOf('#EXTINF:') === 0) {
        var d = parseFloat(line.slice('#EXTINF:'.length).split(',')[0]);
        if (isFinite(d)) duration += d;
        pending = true;
      } else if (line.charAt(0) !== '#') {
        if (pending) {
          urls.push(new URL(line, playlistUrl).href);
          pending = false;
        }
      }
    }
    return { urls: urls, duration: duration, encrypted: encrypted };
  }

  async function runHls(job, out) {
    var signal = job.signal;
    var emit = typeof job.onEvent === 'function' ? job.onEvent : function () {};
    var root = await getRoot();
    var output = null;
    var vin = null;
    var ain = null;

    var tmpName = jobTmpName(job.jobId);
    try {
      var dir = await root.getDirectoryHandle(tmpName, { create: true });
      var progress = job.progress || (job.progress = {});
      var vProg = ensureTrackProgress(progress, 'video');
      var aProg = ensureTrackProgress(progress, 'audio');

      emit({ stage: 'prepare', pct: 0, text: 'Читаем HLS-плейлист…' });
      var masterText = await fetchMpdText(job.hlsUrl, signal);
      var master = parseHlsMaster(masterText, job.hlsUrl);
      var variant = null;
      if (job.height > 0) {
        for (var vi = 0; vi < master.variants.length; vi++) {
          if (Number(master.variants[vi].height) === Number(job.height)) { variant = master.variants[vi]; break; }
        }
      }
      if (!variant) {
        for (var i = 0; i < master.variants.length; i++) {
          if (String(master.variants[i].key) === String(job.videoKey)) { variant = master.variants[i]; break; }
        }
      }
      if (!variant && master.variants.length) {
        for (var vj = 0; vj < master.variants.length; vj++) {
          if (!variant || master.variants[vj].height > variant.height) variant = master.variants[vj];
        }
      }
      if (!variant) throw new Error('В HLS-плейлисте не найдено выбранное качество');
      var audio = null;
      if (job.audioKey) {
        for (var j = 0; j < master.audios.length; j++) {
          if (String(master.audios[j].key) === String(job.audioKey)) { audio = master.audios[j]; break; }
        }
        if (!audio && master.audios.length) audio = master.audios[0];
      }

      var mediaTexts = await Promise.all([
        fetchMpdText(variant.url, signal),
        audio ? fetchMpdText(audio.url, signal) : Promise.resolve(null)
      ]);
      var vMedia = parseHlsMedia(mediaTexts[0], variant.url);
      if (vMedia.encrypted) throw new Error('Зашифрованный HLS не поддерживается');
      var aMedia = audio && mediaTexts[1] ? parseHlsMedia(mediaTexts[1], audio.url) : { urls: [], duration: 0, encrypted: false };
      if (aMedia.encrypted) throw new Error('Зашифрованный HLS не поддерживается');

      var vSeg = { initUrl: '', urls: vMedia.urls.slice() };
      var aSeg = { initUrl: '', urls: aMedia.urls.slice() };
      var limits = window.__liftTestMaxSegments || {};
      if (Number(limits.video) > 0) vSeg.urls = vSeg.urls.slice(0, Number(limits.video));
      if (Number(limits.audio) > 0) aSeg.urls = aSeg.urls.slice(0, Number(limits.audio));
      if (!vSeg.urls.length) throw new Error('В HLS-плейлисте нет сегментов видео');

      try {
        if (navigator.storage && typeof navigator.storage.estimate === 'function') {
          var totalDur = Math.max(vMedia.duration, aMedia.duration);
          var need = variant.bandwidth > 0 && totalDur > 0 ? (variant.bandwidth * totalDur / 8 * 0.9) : 0;
          if (Number(limits.video) > 0) need = Math.min(need, 120 * 1024 * 1024);
          if (out && out.mode === 'opfs') need *= 2;
          if (need > 0) {
            var est = await navigator.storage.estimate();
            var left = (est.quota || 0) - (est.usage || 0);
            if (est.quota && need > left * 0.9) {
              var spaceErr = new Error('Недостаточно места в хранилище браузера для MP4: нужно ≈ ' + fmtBytes(need) + ', доступно ≈ ' + fmtBytes(Math.max(0, left)) + '. Освободите место и попробуйте снова');
              spaceErr.noSpace = true;
              throw spaceErr;
            }
          }
        }
      } catch (se) {
        if (se && se.noSpace) throw se;
      }

      var vTotal = vSeg.urls.length;
      var aTotal = aSeg.urls.length;
      var expectedBytes = (variant.bandwidth > 0 && vMedia.duration > 0)
        ? Math.round(variant.bandwidth * Math.max(vMedia.duration, aMedia.duration) / 8) : 0;
      var vDone = Number(vProg.done) || 0, aDone = Number(aProg.done) || 0;
      var vBytes = Number(vProg.bytes) || 0, aBytes = Number(aProg.bytes) || 0;
      var lastEmit = 0;
      function emitDownload(force) {
        var now = Date.now();
        if (!force && now - lastEmit < 250) return;
        lastEmit = now;
        var done = vDone + aDone;
        var total = vTotal + aTotal;
        var pct = total ? Math.min(100, Math.floor(done * 100 / total)) : 0;
        emit({
          stage: 'download',
          pct: pct,
          bytes: vBytes + aBytes,
          expectedBytes: expectedBytes,
          text: 'Скачиваем MP4: ' + done + ' из ' + total + ' сегментов · ' + fmtBytes(vBytes + aBytes)
        });
      }
      emitDownload(true);
      await Promise.all([
        downloadTrack(dir, 'video.ts', vSeg, vProg, function (done, bytes) {
          vDone = done; vBytes = bytes; emitDownload();
        }, signal),
        aTotal > 0 ? downloadTrack(dir, 'audio.ts', aSeg, aProg, function (done, bytes) {
          aDone = done; aBytes = bytes; emitDownload();
        }, signal) : Promise.resolve()
      ]);
      emitDownload(true);
      if (signal && signal.aborted) throw abortError();

      emit({ stage: 'mux', pct: 0, text: 'Собираем MP4: ' + (job.qualityLabel || '') + ' + ' + (job.audioLabel || 'озвучка') + '…' });
      var mb = await import('./mediabunny.min.js');
      var vFile = await (await dir.getFileHandle('video.ts')).getFile();
      vin = new mb.Input({ source: new mb.BlobSource(vFile), formats: [mb.MPEG_TS] });
      output = new mb.Output({
        format: new mb.Mp4OutputFormat(),
        target: new mb.StreamTarget(out.writable, { chunked: true, chunkSize: 4 * 1024 * 1024 })
      });
      var vConv = await mb.Conversion.init({ input: vin, output: output, audio: { discard: true }, composable: true });
      var aConv = null;
      if (aTotal > 0) {
        var aFile = await (await dir.getFileHandle('audio.ts')).getFile();
        ain = new mb.Input({ source: new mb.BlobSource(aFile), formats: [mb.MPEG_TS] });
        aConv = await mb.Conversion.init({ input: ain, output: output, video: { discard: true }, composable: true });
      }
      if (!vConv.isValid || (aConv && !aConv.isValid)) {
        throw new Error('Не удалось подготовить дорожки MP4 для сборки');
      }
      var vp = 0, ap = aConv ? 0 : 1, lastMuxEmit = 0;
      function emitMux(force) {
        var now = Date.now();
        if (!force && now - lastMuxEmit < 300) return;
        lastMuxEmit = now;
        var pct = Math.min(99, Math.floor((vp + ap) * 50));
        emit({ stage: 'mux', pct: pct, text: 'Собираем MP4… ' + pct + '%' });
      }
      vConv.onProgress = function (p) { vp = p; emitMux(); };
      if (aConv) aConv.onProgress = function (p) { ap = p; emitMux(); };
      await output.start();
      var until = 10;
      while (vConv.state !== 'done' || (aConv && aConv.state !== 'done')) {
        if (signal && signal.aborted) throw abortError();
        if (vConv.state !== 'done') await vConv.execute({ until: until });
        if (aConv && aConv.state !== 'done') await aConv.execute({ until: until });
        until += 10;
      }
      emit({ stage: 'mux', pct: 100, text: 'Завершаем файл…' });
      await output.finalize();
      output = null;
      try { vin.dispose(); } catch (e) {}
      try { if (ain) ain.dispose(); } catch (e) {}
      vin = null; ain = null;
      emit({ stage: 'save', pct: 100, text: 'Готово: ' + out.filename });
      await removeDirQuiet(root, tmpName);
      if (out.mode === 'opfs') await finishOpfsOutput(out);
      return { mode: out.mode, filename: out.filename };
    } catch (e) {
      if (output) {
        try { await output.cancel(); } catch (ignored) {}
        output = null;
      } else if (out && out.writable) {
        try { await out.writable.abort(); } catch (ignored) {}
      }
      if (out && out.mode === 'opfs' && out.handle) {
        try { await root.removeEntry(OPFS_OUT); } catch (ignored) {}
      }
      try { vin && vin.dispose(); } catch (ignored) {}
      try { ain && ain.dispose(); } catch (ignored) {}
      throw e;
    }
  }

  window.LiftDash = {
    parseMpd: parseMpd,
    parseOptions: parseOptions,
    parseHlsMaster: parseHlsMaster,
    parseHlsMedia: parseHlsMedia,
    pickOutput: pickOutput,
    run: run,
    runHls: runHls,
    cleanupJob: cleanupJob,
    cleanupStale: cleanupStale,
    pickDirectory: pickDirectory,
    fmtBytes: fmtBytes
  };
})();
