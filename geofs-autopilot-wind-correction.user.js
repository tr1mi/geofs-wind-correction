// SEEING THIS AS PLAIN TEXT? Either use Tampermonkey to install it, or copy the script into the GeoFS page (you'll have to paste the script every time you open GeoFS).

// How to use Tampermonkey to install this:
// 1. Get Tampermonkey from https://www.tampermonkey.net/
// 2. In Chrome or Edge, you may also need to open Tampermonkey's
//    extension details and turn on "Allow User Scripts".
// 3. Come back to this page and refresh it.
// 4. Click "Install", then reload GeoFS.

// How to copy the script into GeoFS (you will need to do this every time you open GeoFS):
// 1. Select the entire script with Ctrl/Cmd+A and copy it.
// 2. In GeoFS, open the console by pressing F12 or Ctrl+Shift+J/Cmd+Option+J. Paste the script there and run it.

// ==UserScript==
// @name         GeoFS Autopilot Wind Correction (3.9 + 4.0)
// @namespace    geofs-wind-correction
// @version      1.1
// @description  Adds a wind correction angle to the stock autopilot so its HDG and NAV courses become ground tracks.
// @author       hillscore/Claude
// @match        https://geo-fs.com/geofs.php*
// @match        https://*.geo-fs.com/geofs.php*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const CFG = {
        maxWcaDeg: 64,             // largest wind correction angle the script will add
        boxWidthPx: 65,            // width of the read-only correction box in the autopilot bar
        minSpeedMs: 12             // no correction below this TAS or ground speed (about 23 kt)
    };

    const RAD = Math.PI / 180;
    const wrap360 = a => ((a % 360) + 360) % 360;
    const wrap180 = a => wrap360(a + 180) - 180;
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    const bearing = (east, north) => wrap360(Math.atan2(east, north) / RAD);

    // angle: degrees being added now. limited: something is stopping the normal correction (number turns red).
    const S = { enabled: true, angle: 0, limited: false };
    window.geofsWindCorrect = S;

    // ---------------------------------------------------------------- flight data
    function readData() {
        const ac = window.geofs && geofs.aircraft && geofs.aircraft.instance;
        const wind = window.weather && weather.currentWindVector;            // m/s [east, north, up]
        if (!ac || !wind) return null;
        const ground = ac.velocity || (ac.rigidBody && ac.rigidBody.v_linearVelocity);
        // TRUE airspeed from the physics engine, in m/s.
        // Do NOT use geofs.animation.values.kias here: on 4.0 that is indicated airspeed.
        const tas = ac.trueAirSpeed;
        if (!ground || ![tas, wind[0], wind[1], ground[0], ground[1]].every(Number.isFinite)) return null;

        // Air moving more than 35 deg away from where the nose points means a stall, spin or similar.
        const airDir = ac.airVelocityDirection;
        const heading = ac.htr ? ac.htr[0] : geofs.animation.values.heading;
        const abnormal = !!airDir && Math.abs(wrap180(bearing(airDir[0], airDir[1]) - heading)) > 35;

        return {
            tas,
            groundSpeed: Math.hypot(ground[0], ground[1]),
            windSpeed: Math.hypot(wind[0], wind[1]),
            windToward: bearing(wind[0], wind[1]),
            onGround: !!ac.groundContact,
            abnormal
        };
    }

    // ---------------------------------------------------------------- wind triangle
    // Inputs: true airspeed, the autopilot's desired track, wind speed and direction. Nothing else.
    function windCorrection(d, desiredTrack) {
        if (!d || d.onGround || d.abnormal || !(d.tas > CFG.minSpeedMs) || !(d.groundSpeed > CFG.minSpeedMs)) {
            return { angle: 0, limited: true };
        }
        const crosswind = d.windSpeed * Math.sin((d.windToward - desiredTrack) * RAD); // + pushes you right
        const exact = -Math.asin(clamp(crosswind / d.tas, -1, 1)) / RAD;
        return {
            angle: clamp(exact, -CFG.maxWcaDeg, CFG.maxWcaDeg),
            limited: Math.abs(exact) > CFG.maxWcaDeg
        };
    }

    // Shift the heading the autopilot sees, for the duration of its own update only.
    function shiftHeading(offset) {
        const v = geofs.animation.values;
        const htr = geofs.aircraft.instance.htr;
        const heading = v.heading, heading360 = v.heading360, htr0 = htr && htr[0];
        // AP holds "seen heading = course", so the real nose ends up at course + offset.
        if (Number.isFinite(heading)) v.heading = heading - offset;
        if (Number.isFinite(heading360)) v.heading360 = wrap360(heading360 - offset);
        if (Number.isFinite(htr0)) htr[0] = htr0 - offset;
        return function restore() {
            v.heading = heading;
            v.heading360 = heading360;
            if (Number.isFinite(htr0)) htr[0] = htr0;
        };
    }

    // ---------------------------------------------------------------- hooks
    const hooked = new WeakSet();
    let busy = false;

    function hookAutopilot(ap) {
        if (hooked.has(ap) || typeof ap.update !== 'function') return;
        hooked.add(ap);

        const origUpdate = ap.update;
        ap.update = function () {
            if (busy) return origUpdate.apply(this, arguments);
            S.angle = 0;
            S.limited = false;
            if (!ap.on || !S.enabled) return origUpdate.apply(this, arguments);

            let restore = null;
            busy = true;
            try {
                try {
                    const result = windCorrection(readData(), Number(ap.values.course) || 0);
                    S.angle = result.angle;
                    S.limited = result.limited;
                    if (S.angle) restore = shiftHeading(S.angle);
                } catch (e) {
                    S.limited = true;
                    console.warn('[WindCorr]', e);
                }
                return origUpdate.apply(this, arguments);
            } finally {
                if (restore) restore();
                busy = false;
            }
        };
        console.log('[WindCorr] hooked autopilot, GeoFS version', geofs.version);
    }

    // ---------------------------------------------------------------- field in the autopilot bar
    let ui = null;

    // Copied from the heading box so ours looks the same, however GeoFS's stylesheet targets it.
    const COPY = ['boxSizing', 'width', 'height', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'color',
        'textAlign', 'textShadow', 'backgroundColor', 'boxShadow', 'borderRadius',
        'borderTop', 'borderRight', 'borderBottom', 'borderLeft',
        'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
        'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'];

    function setSwitch(on) {
        S.enabled = on;
        ui.on.classList.toggle('green-pad', on);
        ui.off.classList.toggle('green-pad', !on);
    }

    function buildField() {
        if (ui && ui.control.isConnected) return;
        const vs = document.querySelector('.geofs-autopilot-bar .geofs-autopilot-verticalSpeed');
        const after = vs && vs.closest('.geofs-autopilot-control');
        if (!after) return;

        if (!document.getElementById('geofs-windcorr-style')) {
            const style = document.createElement('style');
            style.id = 'geofs-windcorr-style';
            style.textContent =
                '.geofs-autopilot-bar, .geofs-autopilot-controls { overflow: visible !important; }' +
                '.geofs-autopilot-controls { white-space: nowrap; }' +
                // invisible, zero-width -/+ keep the row aligned with the other fields
                '.geofs-windcorr .numberDown, .geofs-windcorr .numberUp { visibility: hidden !important;' +
                ' width: 0 !important; min-width: 0 !important; padding-left: 0 !important; padding-right: 0 !important;' +
                ' margin-left: 0 !important; margin-right: 0 !important; border-left-width: 0 !important;' +
                ' border-right-width: 0 !important; }' +
                '.geofs-windcorr-value { pointer-events: none; cursor: default; }' +
                '.geofs-windcorr .geofs-windcorr-label { position: absolute !important; margin: 0 !important;' +
                ' right: auto !important; bottom: auto !important; width: max-content !important;' +
                ' white-space: nowrap; transform: translateX(-50%); padding: 0 !important; height: auto !important;' +
                ' line-height: normal !important; pointer-events: none; }';
            document.head.appendChild(style);
        }

        const control = document.createElement('div');
        control.className = 'geofs-autopilot-control geofs-windcorr';
        control.innerHTML =
            '<a class="numberDown">-</a><input class="numberValue geofs-windcorr-value" value="0\u00B0" readonly tabindex="-1"><a class="numberUp">+</a>\n' +
            '<span class="geofs-autopilot-switch geofs-windcorr-switch"><a class="switchLeft">ON</a><a class="switchRight">OFF</a></span>\n' +
            '<span class="geofs-windcorr-label">WIND CORRECTION</span>';
        control.style.textAlign = 'center';
        after.after(control);

        ui = {
            control,
            value: control.querySelector('.geofs-windcorr-value'),
            sw: control.querySelector('.geofs-windcorr-switch'),
            on: control.querySelector('.switchLeft'),
            off: control.querySelector('.switchRight'),
            label: control.querySelector('.geofs-windcorr-label'),
            styled: false
        };
        // GeoFS has a page-wide handler for every switch; stop our clicks before they reach it.
        ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'click']
            .forEach(type => ui.sw.addEventListener(type, e => e.stopPropagation()));
        ui.on.addEventListener('click', () => setSwitch(true));
        ui.off.addEventListener('click', () => setSwitch(false));
        setSwitch(S.enabled);
    }

    // Put the label directly under the switch, measured so the two can never overlap.
    function layoutField() {
        const course = document.querySelector('.geofs-autopilot-bar .geofs-autopilot-course');
        if (!course || !course.offsetWidth) return;   // panel is hidden
        if (!ui.styled && document.activeElement !== course) {
            const from = getComputedStyle(course);
            COPY.forEach(prop => { ui.value.style[prop] = from[prop]; });
            // Turn the copied box into a pill with semicircle ends, like the other fields.
            const st = ui.value.style;
            const edge = from.borderTopWidth + ' ' + from.borderTopStyle + ' ' + from.borderTopColor;
            st.boxSizing = 'border-box';
            st.width = CFG.boxWidthPx + 'px';
            st.height = course.offsetHeight + 'px';
            st.border = edge;
            st.borderRadius = '999px';
            st.paddingLeft = st.paddingRight = '0';
            st.textAlign = 'center';
            ui.color = from.color;
            ui.styled = true;
        }
        const control = ui.control;
        if (getComputedStyle(control).position === 'static') control.style.position = 'relative';
        const box = control.getBoundingClientRect();
        if (!box.width) return;
        const scale = box.width / control.offsetWidth || 1;
        const on = ui.on.getBoundingClientRect();
        const off = ui.off.getBoundingClientRect();
        const bottom = Math.max(on.bottom, off.bottom);
        const center = (Math.min(on.left, off.left) + Math.max(on.right, off.right)) / 2;
        ui.label.style.top = ((bottom - box.top) / scale - control.clientTop + 4) + 'px';
        ui.label.style.left = ((center - box.left) / scale - control.clientLeft) + 'px';
    }

    function refreshField() {
        if (!ui || !ui.control.isConnected) return;
        const ap = window.geofs && geofs.autopilot;
        const active = !!(ap && ap.on && S.enabled);
        const c = active ? Math.round(S.angle) : 0;          // + means nose right of the course
        const text = (c > 0 ? '+' : '') + c + '\u00B0';
        if (ui.value.value !== text) ui.value.value = text;
        layoutField();
        // Red = the correction is paused (on ground, too slow, stall/spin, no data) or capped at the maximum.
        ui.value.style.color = active && S.limited ? '#ff4d4d' : ui.color || '';
    }

    // Keep checking: GeoFS loads slowly, and the autopilot object can be replaced.
    setInterval(() => {
        const g = window.geofs;
        if (g && g.autopilot && g.animation && g.animation.values && g.aircraft && g.aircraft.instance) {
            hookAutopilot(g.autopilot);
        }
        buildField();
    }, 1000);
    setInterval(refreshField, 200);
})();
