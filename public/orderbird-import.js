/*
 * "Yumas Import" — run by the bookmark from inside a logged-in MY orderbird tab.
 *
 * For each restaurant it asks the Yumas app for the last Z-report on file,
 * fetches every Z-report after it (CSV plus the shift's opening time) the same
 * way the "Export" button does, and sends them to the app. MY orderbird turns
 * away requests from servers, so this has to run in the user's own browser.
 *
 * Loaded fresh on every click (the bookmark adds a timestamp), so changes here
 * reach the bookmark without setting it up again.
 */
(function () {
  var self = document.currentScript;
  var src = new URL(self.src);
  var APP = src.origin;
  var TOKEN = src.searchParams.get('t') || '';
  var MAX_PER_VENUE = 60;

  if (window.__yumasImportRunning) return;

  if (location.hostname !== 'my.orderbird.com') {
    alert('Open my.orderbird.com and log in first, then click "Yumas Import" again.');
    return;
  }
  var switchForm = document.querySelector('form[action*="switch"]');
  var csrfInput = switchForm && switchForm.querySelector('[name=csrfmiddlewaretoken]');
  if (!switchForm || !csrfInput) {
    alert('Please log in to MY orderbird first, then click "Yumas Import" again.');
    return;
  }
  window.__yumasImportRunning = true;

  // ── A small progress box ────────────────────────────────────────────────
  var box = document.createElement('div');
  box.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483647;width:340px;max-height:70vh;overflow:auto;' +
    'background:#fff;border:2px solid #1B5E20;border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.25);' +
    'font:13px/1.45 system-ui,sans-serif;color:#1f2937;padding:14px 16px';
  box.innerHTML = '<div style="font-weight:700;color:#1B5E20;margin-bottom:6px">Yumas Import</div><div id="yumas-log"></div>';
  document.body.appendChild(box);
  var logEl = box.querySelector('#yumas-log');
  function log(text, color) {
    var p = document.createElement('div');
    p.textContent = text;
    if (color) p.style.color = color;
    logEl.appendChild(p);
    box.scrollTop = box.scrollHeight;
  }
  function finish(ok) {
    var b = document.createElement('button');
    b.textContent = 'Close';
    b.style.cssText = 'margin-top:10px;padding:5px 14px;border-radius:8px;border:1px solid #1B5E20;background:' + (ok ? '#1B5E20;color:#fff' : '#fff;color:#1B5E20') + ';cursor:pointer;font-weight:600';
    b.onclick = function () { box.remove(); };
    box.appendChild(b);
    window.__yumasImportRunning = false;
  }

  var current = switchForm.querySelector('.venue-select__option--selected');
  var originalVenue = current ? current.value : null;

  function switchTo(venueId) {
    var body = new URLSearchParams({ csrfmiddlewaretoken: csrfInput.value, venue_id: venueId, next: '/reports' });
    return fetch('/switch/', { method: 'POST', credentials: 'include', body: body }).then(function (r) {
      if (!r.ok) throw new Error('could not switch restaurant (HTTP ' + r.status + ')');
    });
  }

  /* The report pages since the redesign: /reports/?period=shift&zCounter=695
     and /reports/?period=day&date=…, data in "var client_context = {…};". */
  function clientContext(html) {
    var m = html.match(/var client_context = (\{[\s\S]*?\n\});/);
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch (e) { return null; }
  }
  /* "2026-12-08T11:43:36.890000+01:00" → "2026-12-08 11:43", the venue's own time. */
  function localTime(iso) { return iso ? iso.slice(0, 10) + ' ' + iso.slice(11, 16) : null; }

  /* The shift's opening and closing time. */
  function shiftTimes(z) {
    return fetch('/reports/shift/' + z, { credentials: 'include' }).then(function (r) {
      return r.ok ? r.text() : '';
    }).then(function (html) {
      /* Since MY orderbird's redesign (December 2026) the report pages carry
         their data as JSON — start, end, and whether the shift is still open.
         Without it every shift looked open, and the import stopped at the
         first one reporting "up to date". */
      var ctx = clientContext(html);
      var rep = ctx && ctx.report && ctx.report.report;
      if (rep && rep.startTime) {
        return { start: localTime(rep.startTime), end: rep.isOpen ? null : localTime(rep.endTime) };
      }
      /* The page before the redesign: "05.10.2026 11:33 - 05.10.2026 15:05". */
      var m = html.match(/(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2})\s*-\s*(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2})/);
      if (!m) return { start: null, end: null };
      return {
        start: m[3] + '-' + m[2] + '-' + m[1] + ' ' + m[4] + ':' + m[5],
        end:   m[8] + '-' + m[7] + '-' + m[6] + ' ' + m[9] + ':' + m[10],
      };
    });
  }

  /* Lunch left open into the evening: opened before 15:00, still open at
     18:00. The app splits such a Z-report at 16:00 (lib/orderbird-import.ts). */
  var SPLIT_HOUR = 16;
  function leftOpen(t) {
    if (!t.start || !t.end) return false;
    var startHour = Number(t.start.slice(11, 13));
    var endHour = Number(t.end.slice(11, 13));
    return startHour < 15 && (t.end.slice(0, 10) !== t.start.slice(0, 10) || endHour >= 18);
  }

  /* What was taken from the shift's opening hour until 16:00, read off the
     day view's hourly chart (all categories, paid). */
  function lunchGross(start) {
    var date = start.slice(0, 10), from = Number(start.slice(11, 13));
    return fetch('/reports/day/' + date, { credentials: 'include' }).then(function (r) {
      return r.ok ? r.text() : '';
    }).then(function (html) {
      /* The redesigned day view: hourly buckets, every category's series in cents. */
      var ctx = clientContext(html);
      var chart = ctx && ctx.chart;
      if (chart && chart.buckets && chart.series) {
        var cents = 0;
        chart.buckets.forEach(function (b, i) {
          var h = Number(b.slice(11, 13));
          if (h >= from && h < SPLIT_HOUR) chart.series.forEach(function (s) { cents += Number((s.values || [])[i] || 0); });
        });
        return Math.round(cents) / 100;
      }
      var m = html.match(/var dataset = \{[\s\S]*?\};/);
      if (!m) return null;
      var sum = 0, re = /\["(\d{2}):00",\s*"(-?[\d.]+)"\]/g, x;
      while ((x = re.exec(m[0]))) {
        var h = Number(x[1]);
        if (h >= from && h < SPLIT_HOUR) sum += Number(x[2]);
      }
      return Math.round(sum * 100) / 100;
    });
  }

  async function fetchVenue(v) {
    var shifts = [];
    await switchTo(v.venueId);
    for (var z = v.lastZ + 1, n = 0; n < MAX_PER_VENUE; z++, n++) {
      var r = await fetch('/reports/csv/shift/' + z, { credentials: 'include' });
      if (r.status === 404) break; // not closed yet
      var type = r.headers.get('content-type') || '';
      if (!r.ok || type.indexOf('csv') === -1) throw new Error('Z-report ' + z + ' could not be fetched (HTTP ' + r.status + ')');
      var csv = await r.text();
      var t = await shiftTimes(z);
      /* No closing time: the shift is still running. MY orderbird hands out
         its CSV all the same, with whatever it has taken so far — stop here
         and fetch it once it is closed. */
      if (!t.end) break;
      var shift = { z: z, csv: csv, start: t.start, end: t.end };
      if (leftOpen(t)) shift.lunchGross = await lunchGross(t.start);
      shifts.push(shift);
    }
    /* Z-reports the app thinks were fetched while still open, fetched again. */
    var recheck = v.recheck || [];
    for (var i = 0; i < recheck.length; i++) {
      var rz = recheck[i];
      var rr = await fetch('/reports/csv/shift/' + rz, { credentials: 'include' });
      if (!rr.ok || (rr.headers.get('content-type') || '').indexOf('csv') === -1) continue;
      var rcsv = await rr.text();
      var rt = await shiftTimes(rz);
      if (!rt.end) continue;
      var again = { z: rz, csv: rcsv, start: rt.start, end: rt.end, recheck: true };
      if (leftOpen(rt)) again.lunchGross = await lunchGross(rt.start);
      shifts.push(again);
    }
    return shifts;
  }

  (async function run() {
    try {
      log('Asking the Yumas app where to start…');
      var st = await fetch(APP + '/api/webhooks/orderbird-shifts', { headers: { 'X-Import-Token': TOKEN } });
      var status = await st.json();
      if (!st.ok) throw new Error(status.error || ('HTTP ' + st.status));

      var payload = [];
      for (var i = 0; i < status.venues.length; i++) {
        var v = status.venues[i];
        if (v.lastZ == null) {
          payload.push({ venueId: v.venueId, shifts: [], error: v.location + ': no Z-report on file yet — upload one by hand first' });
          log(v.location + ': skipped (nothing on file yet)', '#b45309');
          continue;
        }
        try {
          var shifts = await fetchVenue(v);
          payload.push({ venueId: v.venueId, shifts: shifts });
          log(v.location + ': ' + (shifts.length ? shifts.length + ' new Z-report' + (shifts.length === 1 ? '' : 's') : 'up to date'));
        } catch (e) {
          payload.push({ venueId: v.venueId, shifts: [], error: v.location + ': ' + e.message });
          log(v.location + ': ' + e.message, '#b91c1c');
        }
      }

      if (originalVenue) await switchTo(originalVenue).catch(function () {});

      /*
       * Sent in small batches, not all at once. Twelve Z-reports in one
       * request took longer to save than the app is allowed to run: the
       * server was stopped partway through, one restaurant's shifts were in
       * and the rest were not, and the browser saw only "Failed to fetch".
       * A few shifts per request finishes well inside the limit, and a batch
       * that fails no longer takes the others with it.
       */
      var BATCH = 3;
      var batches = [];
      payload.forEach(function (v) {
        if (v.error && !(v.shifts || []).length) { batches.push({ venueId: v.venueId, shifts: [], error: v.error }); return; }
        for (var k = 0; k < (v.shifts || []).length; k += BATCH) {
          batches.push({ venueId: v.venueId, shifts: v.shifts.slice(k, k + BATCH), error: k === 0 ? v.error : undefined });
        }
      });

      var imported = [], problems = [];
      for (var b = 0; b < batches.length; b++) {
        log('Sending to the Yumas app… (' + (b + 1) + '/' + batches.length + ')');
        try {
          var res = await fetch(APP + '/api/webhooks/orderbird-shifts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Import-Token': TOKEN },
            body: JSON.stringify({ venues: [batches[b]] }),
          });
          var out = await res.json();
          (out.imported || []).forEach(function (s) {
            imported.push(s);
            log('✓ ' + s.location + ' · ' + s.date.split('-').reverse().join('.') + ' · ' + (s.shift === 'lunch' ? 'Lunch' : 'Dinner') +
              ' · € ' + Number(s.gross).toFixed(2).replace('.', ','), '#166534');
          });
          if (out.error) problems.push(out.error);
        } catch (e) {
          problems.push('batch ' + (b + 1) + ': ' + e.message);
        }
      }

      if (problems.length) {
        log('Problem: ' + problems.join(' · '), '#b91c1c');
        log('Click "Yumas Import" again — it picks up where it stopped.', '#b45309');
        finish(false);
      } else {
        log(imported.length ? 'Done — ' + imported.length + ' shift(s) imported.' : 'Done — everything was already up to date.', '#1B5E20');
        finish(true);
      }
    } catch (e) {
      if (originalVenue) await switchTo(originalVenue).catch(function () {});
      log('Failed: ' + e.message, '#b91c1c');
      finish(false);
    }
  })();
})();
