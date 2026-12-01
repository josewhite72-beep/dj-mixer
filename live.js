'use strict';
// ===== MODO LIVE DJ =====
// Las dos pistas suenan en tiempo real. Usa las mismas canciones y el mismo análisis
// (BPM, beatgrid, volumen igualado) que el Auto-DJ.
// Grabación: se anotan tus movimientos con su tiempo exacto y al terminar se
// reproducen "fuera de tiempo" para generar un WAV limpio.
const LiveDJ = (() => {
    const NUDGE = 0.04;      // empujón temporal de velocidad (±4 %)
    const ZOOM_W = 6;        // segundos visibles en la onda que se desplaza
    const BIN = 256;         // muestras por pico precalculado

    const L = {
        active: false,
        built: false,
        xf: 0.5,
        rec: null,           // grabación en curso { t0, snap, events }
        recs: [],
        decks: [0, 1].map(i => ({
            i, d: null, src: null, playing: false, pos: 0,
            base: 1, nudge: 0, rate: 1, anchorT: 0, anchorP: 0,
            vol: 1, bass: false, nodes: null, peaks: null, ov: null,
        })),
    };
    let master = null, wakeLock = null, raf = 0;

    const $l = sel => document.querySelector(sel);
    const ldEl = i => document.querySelector(`.ldeck[data-deck="${i}"]`);
    const now = () => audioCtx.currentTime;
    const other = D => L.decks[1 - D.i];

    // ---------- Grafo de audio (en vivo) ----------
    function makeChain(c, out, D) {
        const norm = c.createGain();                 // igualación de volumen
        const eq = c.createBiquadFilter();           // quitar bajos
        eq.type = 'lowshelf'; eq.frequency.value = 180; eq.gain.value = D.bass ? -40 : 0;
        const vol = c.createGain(); vol.gain.value = D.vol;
        const xfg = c.createGain(); xfg.gain.value = xfGain(D.i, L.xf);
        norm.connect(eq).connect(vol).connect(xfg).connect(out);
        return { norm, eq, vol, xfg };
    }
    function makeMaster(c) {
        const g = c.createGain(); g.gain.value = 0.9;
        const lim = c.createDynamicsCompressor();
        lim.threshold.value = -2; lim.knee.value = 0; lim.ratio.value = 20;
        lim.attack.value = 0.002; lim.release.value = 0.15;
        g.connect(lim).connect(c.destination);
        return g;
    }
    // Crossfader de potencia constante: en el centro ambas a 0.71
    const xfGain = (i, x) => i === 0 ? Math.cos(x * Math.PI / 2) : Math.sin(x * Math.PI / 2);

    function build() {
        if (L.built) return;
        ctx();
        master = makeMaster(audioCtx);
        L.decks.forEach(D => D.nodes = makeChain(audioCtx, master, D));
        L.built = true;
    }

    // ---------- Grabación (partitura de movimientos) ----------
    function log(type, i, extra = {}) {
        if (L.rec) L.rec.events.push({ t: now() - L.rec.t0, type, i, ...extra });
    }

    // ---------- Transporte ----------
    function curPos(D) {
        if (!D.d) return 0;
        const p = D.playing ? D.anchorP + (now() - D.anchorT) * D.rate : D.pos;
        return Math.max(0, Math.min(D.d.duration, p));
    }

    function play(D, pos) {
        if (!D.d) return;
        build();
        const t = now();
        if (D.src) { try { D.src.stop(t); } catch (e) {} }
        pos = Math.max(0, Math.min(D.d.duration - 0.01, pos));
        const s = audioCtx.createBufferSource();
        s.buffer = D.d.buffer;
        s.playbackRate.value = D.rate;
        D.nodes.norm.gain.setValueAtTime(D.d.gain, t);
        s.connect(D.nodes.norm);
        s.start(t, pos);
        s.onended = () => {
            if (D.src !== s) return;
            D.src = null; D.playing = false; D.pos = D.d.duration;
            updateButtons(D);
        };
        D.src = s; D.playing = true; D.anchorT = t; D.anchorP = pos;
        log('play', D.i, { pos, rate: D.rate, buf: D.d.buffer, gain: D.d.gain });
        updateButtons(D);
        keepAwake();
    }

    function pause(D) {
        if (!D.playing) return;
        D.pos = curPos(D);
        const s = D.src; D.src = null; D.playing = false;
        try { s.stop(); } catch (e) {}
        log('pause', D.i);
        updateButtons(D);
    }

    function seek(D, pos) {
        if (!D.d) return;
        if (D.playing) play(D, pos);
        else D.pos = Math.max(0, Math.min(D.d.duration, pos));
    }

    function applyRate(D) {
        const r = D.base * (1 + D.nudge);
        if (D.playing) {
            const t = now();
            D.anchorP = curPos(D); D.anchorT = t;
            D.src.playbackRate.setValueAtTime(r, t);
        }
        D.rate = r;
        log('rate', D.i, { rate: r });
    }

    // Desfase real (s) de D respecto de O: positivo = D va adelantada
    function phaseDiff(D, O) {
        const pD = beatLen(D.d) / D.rate, pO = beatLen(O.d) / O.rate;
        const frac = (X, p) => { const b = beatLen(X.d), x = ((curPos(X) - X.d.offset) / b) % 1; return (x < 0 ? x + 1 : x) * p; };
        const P = Math.min(pD, pO);
        let diff = (frac(D, pD) - frac(O, pO)) % P;
        if (diff > P / 2) diff -= P;
        if (diff < -P / 2) diff += P;
        return diff;
    }

    // SYNC: iguala el tempo con la otra pista y, si ambas suenan, alinea los beats
    function sync(D) {
        const O = other(D);
        if (!D.d || !O.d) { status('Carga las dos pistas para usar SYNC'); return; }
        const t0 = (O.d.bpm * O.rate) / D.d.bpm;
        D.base = [t0, t0 / 2, t0 * 2].reduce((a, b) => Math.abs(Math.log(b)) < Math.abs(Math.log(a)) ? b : a);
        D.nudge = 0;
        applyRate(D);
        if (D.playing && O.playing) {
            const diff = phaseDiff(D, O);
            play(D, curPos(D) - diff * D.rate);
        }
        ldEl(D.i).querySelector('.ltempo').value = ((D.base - 1) * 100).toFixed(1);
        status(`SYNC: Pista ${D.i ? 'B' : 'A'} a ${(D.d.bpm * D.base).toFixed(1)} BPM`);
    }

    function setVol(D, v) {
        D.vol = v;
        if (L.built) D.nodes.vol.gain.setTargetAtTime(v, now(), 0.015);
        log('vol', D.i, { v });
    }
    function setBass(D, on) {
        D.bass = on;
        if (L.built) D.nodes.eq.gain.setTargetAtTime(on ? -40 : 0, now(), 0.01);
        log('bass', D.i, { on });
        ldEl(D.i).querySelector('.lbass').classList.toggle('on', on);
    }
    function setXf(x) {
        L.xf = x;
        if (L.built) L.decks.forEach(D => D.nodes.xfg.gain.setTargetAtTime(xfGain(D.i, x), now(), 0.015));
        log('xf', -1, { x });
    }

    // ---------- Grabar / generar WAV ----------
    function startRec() {
        build();
        L.rec = {
            t0: now(),
            xf: L.xf,
            snap: L.decks.map(D => ({
                playing: D.playing, pos: curPos(D), rate: D.rate, vol: D.vol, bass: D.bass,
                buf: D.d && D.d.buffer, gain: D.d ? D.d.gain : 1,
            })),
            events: [],
        };
        $l('#lrec').textContent = '⏹ Detener grabación';
        $l('#lrec').classList.add('recording');
        keepAwake();
    }

    async function stopRec() {
        const rec = L.rec;
        L.rec = null;
        const dur = now() - rec.t0;
        $l('#lrec').textContent = '⏺ Grabar';
        $l('#lrec').classList.remove('recording');
        $l('#lrecTime').textContent = '';
        if (dur < 1) { status('Grabación demasiado corta'); return; }
        $l('#lrec').disabled = true;
        try {
            status(`Generando WAV de la mezcla (${fmt(dur)})…`, 'busy');
            await wait(30);
            const buf = await renderRec(rec, dur);
            status('Convirtiendo a WAV…', 'busy');
            await wait(20);
            const blob = encodeWAV(buf);
            const d = new Date();
            const pad = n => String(n).padStart(2, '0');
            const name = `live-mix_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}.wav`;
            addRecCard({ buf, blob, name, dur });
            download(blob, name);
            status(`✅ Mezcla guardada: ${name} (${(blob.size / 1048576).toFixed(1)} MB)`);
        } catch (e) {
            console.error(e);
            status('❌ No se pudo generar la mezcla: ' + e.message, 'error');
        }
        $l('#lrec').disabled = false;
    }

    // Reproduce la partitura en un OfflineAudioContext con el mismo grafo que en vivo
    async function renderRec(rec, dur) {
        const sr = 44100;
        const oc = new OfflineAudioContext(2, Math.ceil((dur + 0.3) * sr), sr);
        const out = makeMaster(oc);
        const saveXf = L.xf;
        L.xf = rec.xf;
        const ch = rec.snap.map((s, i) => makeChain(oc, out, { i, vol: s.vol, bass: s.bass }));
        L.xf = saveXf;
        const cur = [null, null];
        const startSrc = (i, t, pos, rate, buf, gain) => {
            if (cur[i]) cur[i].stop(t);
            const s = oc.createBufferSource();
            s.buffer = buf;
            s.playbackRate.value = rate;
            ch[i].norm.gain.setValueAtTime(gain, t);
            s.connect(ch[i].norm);
            s.start(t, Math.min(pos, buf.duration - 0.01));
            cur[i] = s;
        };
        rec.snap.forEach((s, i) => { if (s.playing && s.buf) startSrc(i, 0, s.pos, s.rate, s.buf, s.gain); });
        for (const e of rec.events) {
            const c = ch[e.i];
            switch (e.type) {
                case 'play': startSrc(e.i, e.t, e.pos, e.rate, e.buf, e.gain); break;
                case 'pause': if (cur[e.i]) { cur[e.i].stop(e.t); cur[e.i] = null; } break;
                case 'rate': if (cur[e.i]) cur[e.i].playbackRate.setValueAtTime(e.rate, e.t); break;
                case 'vol': c.vol.gain.setTargetAtTime(e.v, e.t, 0.015); break;
                case 'bass': c.eq.gain.setTargetAtTime(e.on ? -40 : 0, e.t, 0.01); break;
                case 'xf': ch.forEach((cc, i) => cc.xfg.gain.setTargetAtTime(xfGain(i, e.x), e.t, 0.015)); break;
            }
        }
        cur.forEach(s => s && s.stop(dur));
        return oc.startRendering();
    }

    function addRecCard(r) {
        const card = document.createElement('div');
        card.className = 'preview';
        card.innerHTML = `
            <h3>🎚️ ${r.name}</h3>
            <p>${fmt(r.dur)} · ${(r.blob.size / 1048576).toFixed(1)} MB</p>
            <div class="row">
                <button class="play">▶ Escuchar</button>
                <button class="download secondary">⬇️ Descargar</button>
                <button class="share secondary">📤 Compartir</button>
            </div>`;
        $l('#lrecs').prepend(card);
        const f = new File([r.blob], r.name, { type: 'audio/wav' });
        card.querySelector('.share').hidden = !(navigator.canShare && navigator.canShare({ files: [f] }));
        const bp = card.querySelector('.play');
        bp.addEventListener('click', () => {
            if (bp.textContent.startsWith('⏹')) { stopLive(); return; }
            L.decks.forEach(pause);
            resetListenButtons();
            bp.textContent = '⏹ Detener';
            window.play(r.buf, 0, () => { bp.textContent = '▶ Escuchar'; });
        });
        card.querySelector('.download').addEventListener('click', () => download(r.blob, r.name));
        card.querySelector('.share').addEventListener('click', async () => {
            try { await navigator.share({ files: [f], title: r.name }); }
            catch (e) { if (e.name !== 'AbortError') status('No se pudo compartir', 'error'); }
        });
    }

    // Pantalla encendida mientras haya música en vivo
    async function keepAwake() {
        try {
            if ('wakeLock' in navigator && !wakeLock) {
                wakeLock = await navigator.wakeLock.request('screen');
                wakeLock.addEventListener('release', () => { wakeLock = null; });
            }
        } catch (e) {}
    }

    // ---------- Dibujo ----------
    function computePeaks(buf) {
        const x = buf.getChannelData(0), n = Math.floor(x.length / BIN);
        const mn = new Float32Array(n), mx = new Float32Array(n);
        for (let b = 0, k = 0; b < n; b++) {
            let lo = 1, hi = -1;
            for (let j = 0; j < BIN; j++, k++) { const v = x[k]; if (v < lo) lo = v; if (v > hi) hi = v; }
            mn[b] = lo; mx[b] = hi;
        }
        return { mn, mx, binDur: BIN / buf.sampleRate, n };
    }

    function drawPeaks(g, P, t0, t1, w, h, color) {
        g.fillStyle = color;
        for (let x = 0; x < w; x++) {
            const a = t0 + (x / w) * (t1 - t0), b = t0 + ((x + 1) / w) * (t1 - t0);
            let b0 = Math.floor(a / P.binDur), b1 = Math.max(b0 + 1, Math.floor(b / P.binDur));
            if (b1 <= 0 || b0 >= P.n) continue;
            b0 = Math.max(0, b0); b1 = Math.min(P.n, b1);
            let lo = 1, hi = -1;
            for (let k = b0; k < b1; k++) { if (P.mn[k] < lo) lo = P.mn[k]; if (P.mx[k] > hi) hi = P.mx[k]; }
            const y1 = (1 - hi) * h / 2, y2 = (1 - lo) * h / 2;
            g.fillRect(x, y1, 1, Math.max(1, y2 - y1));
        }
    }

    function drawDeck(D) {
        const el = ldEl(D.i);
        const ovc = el.querySelector('.lover'), zc = el.querySelector('.lzoom');
        const o = fitCanvas(ovc), z = fitCanvas(zc);
        if (!o.w || !z.w) return;
        const go = ovc.getContext('2d'), gz = zc.getContext('2d');
        go.fillStyle = gz.fillStyle = '#000';
        if (!D.d) { go.fillRect(0, 0, o.w, o.h); gz.fillRect(0, 0, z.w, z.h); return; }
        const pos = curPos(D), d = D.d, dpr = z.dpr;

        // Vista general (en caché)
        if (!D.ov || D.ov.width !== o.w || D.ov.height !== o.h) {
            D.ov = document.createElement('canvas');
            D.ov.width = o.w; D.ov.height = o.h;
            const g = D.ov.getContext('2d');
            g.fillStyle = '#000'; g.fillRect(0, 0, o.w, o.h);
            drawPeaks(g, D.peaks, 0, d.duration, o.w, o.h, COLORS[D.i]);
        }
        go.drawImage(D.ov, 0, 0);
        go.fillStyle = LINE;
        go.fillRect(d.cue / d.duration * o.w - dpr, 0, 2 * dpr, o.h);
        go.fillStyle = HEAD;
        go.fillRect(pos / d.duration * o.w - dpr, 0, 2 * dpr, o.h);

        // Onda que se desplaza con rejilla de beats
        const t0 = pos - ZOOM_W / 2, t1 = pos + ZOOM_W / 2;
        const toX = t => (t - t0) / (t1 - t0) * z.w;
        gz.fillRect(0, 0, z.w, z.h);
        drawPeaks(gz, D.peaks, t0, t1, z.w, z.h, COLORS[D.i] + 'c0');
        const p = beatLen(d), kRef = Math.round((d.cue - d.offset) / p);
        gz.font = `${10 * dpr}px monospace`;
        for (let k = Math.ceil((t0 - d.offset) / p); d.offset + k * p <= t1; k++) {
            const t = d.offset + k * p;
            if (t < 0) continue;
            const one = ((k - kRef) % 4 + 4) % 4 === 0;
            gz.fillStyle = one ? 'rgba(255,255,255,0.75)' : 'rgba(255,255,255,0.2)';
            gz.fillRect(toX(t) - dpr / 2, 0, one ? 2 * dpr : dpr, z.h);
            if (one) gz.fillText('1', toX(t) + 3 * dpr, z.h - 3 * dpr);
        }
        if (d.cue > t0 && d.cue < t1) { gz.fillStyle = LINE; gz.fillRect(toX(d.cue) - dpr, 0, 2 * dpr, z.h); }
        gz.fillStyle = HEAD;
        gz.fillRect(z.w / 2 - dpr, 0, 2 * dpr, z.h);

        // Datos y luces de beat
        el.querySelector('.ltime').textContent = fmt(pos);
        el.querySelector('.lbpm').textContent = `${(d.bpm * D.rate).toFixed(1)} BPM`;
        const pct = (D.rate - 1) * 100;
        el.querySelector('.lpct').textContent = `${pct >= 0 ? '+' : ''}${pct.toFixed(1)} %`;
        const k = Math.floor((pos - d.offset) / p + 1e-6);
        const rel = ((k - kRef) % 4 + 4) % 4;
        const fr = ((pos - d.offset) / p) - k;
        el.querySelectorAll('.lbeats i').forEach((dot, j) => {
            dot.className = j === rel && D.playing && fr < 0.5 ? 'on' : '';
        });
    }

    function updateButtons(D) {
        const el = ldEl(D.i);
        el.querySelector('.lplay').textContent = D.playing ? '⏸' : '▶';
        el.querySelector('.lplay').classList.toggle('on', D.playing);
    }

    function frame() {
        raf = 0;
        if (!L.active) return;
        L.decks.forEach(D => {
            // ¿Cambió la canción del deck (cargada desde el Auto-DJ o con 📂)?
            const d = decks[D.i];
            if (d !== D.d) {
                if (D.playing) pause(D);
                D.d = d; D.pos = d ? d.cue : 0; D.peaks = d ? computePeaks(d.buffer) : null; D.ov = null;
                D.base = 1; D.nudge = 0; D.rate = 1;
                const el = ldEl(D.i);
                el.querySelector('.lname').textContent = d ? d.name : 'Sin canción';
                el.querySelector('.ltempo').value = 0;
                el.classList.toggle('empty', !d);
            }
            drawDeck(D);
        });
        // Medidor de desfase
        const [A, B] = L.decks, ph = $l('#lphase');
        if (A.playing && B.playing) {
            const ms = phaseDiff(A, B) * 1000;
            const ok = Math.abs(ms) < 15;
            ph.textContent = ok ? '✓ Beats alineados' : `Desfase ${Math.abs(ms).toFixed(0)} ms · ${ms > 0 ? 'A' : 'B'} va adelantada`;
            ph.className = ok ? 'ok' : 'off';
        } else { ph.textContent = 'Desfase: — (suenan las dos para medir)'; ph.className = ''; }
        if (L.rec) $l('#lrecTime').textContent = '● ' + fmt(now() - L.rec.t0);
        raf = requestAnimationFrame(frame);
    }

    // ---------- Pestañas ----------
    function enter() {
        L.active = true;
        stopLive();                 // detener reproducción del Auto-DJ
        $('autoView').hidden = true;
        $('liveView').hidden = false;
        if (!raf) raf = requestAnimationFrame(frame);
    }
    function leave() {
        L.active = false;
        L.decks.forEach(pause);
        $('autoView').hidden = false;
        $('liveView').hidden = true;
        [0, 1].forEach(i => decks[i] && (drawOverview(i), drawZoom(i)));
    }

    // ---------- Eventos ----------
    function bind() {
        document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => {
            if (L.rec) { status('Detén la grabación antes de cambiar de modo'); return; }
            document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('active', x === b));
            b.dataset.tab === 'live' ? enter() : leave();
        }));

        L.decks.forEach(D => {
            const el = ldEl(D.i);
            el.querySelector('.lload').addEventListener('click', () =>
                document.querySelector(`.deck[data-deck="${D.i}"] input[type=file]`).click());
            el.querySelector('.lplay').addEventListener('click', () => {
                if (!D.d) return;
                ctx();
                D.playing ? pause(D) : play(D, D.pos >= D.d.duration - 0.02 ? D.d.cue : D.pos);
            });
            el.querySelector('.lcue').addEventListener('click', () => {
                if (!D.d) return;
                pause(D);
                D.pos = D.d.cue;
            });
            el.querySelector('.lsync').addEventListener('click', () => sync(D));
            el.querySelector('.lbass').addEventListener('click', () => setBass(D, !D.bass));
            el.querySelector('.ltempo').addEventListener('input', e => {
                D.base = 1 + parseFloat(e.target.value) / 100;
                applyRate(D);
            });
            el.querySelector('.lreset').addEventListener('click', () => {
                D.base = 1; applyRate(D); el.querySelector('.ltempo').value = 0;
            });
            el.querySelector('.lvol').addEventListener('input', e => setVol(D, parseFloat(e.target.value)));
            el.querySelectorAll('.lnudge').forEach(b => {
                const on = e => { e.preventDefault(); b.setPointerCapture(e.pointerId); D.nudge = +b.dataset.n * NUDGE; applyRate(D); };
                const off = () => { if (D.nudge) { D.nudge = 0; applyRate(D); } };
                b.addEventListener('pointerdown', on);
                b.addEventListener('pointerup', off);
                b.addEventListener('pointercancel', off);
            });
            // Tocar la onda para saltar a ese punto
            el.querySelector('.lover').addEventListener('pointerdown', e => {
                if (!D.d) return;
                const r = e.currentTarget.getBoundingClientRect();
                seek(D, (e.clientX - r.left) / r.width * D.d.duration);
            });
            el.querySelector('.lzoom').addEventListener('pointerdown', e => {
                if (!D.d) return;
                const r = e.currentTarget.getBoundingClientRect();
                seek(D, curPos(D) + ((e.clientX - r.left) / r.width - 0.5) * ZOOM_W);
            });
        });

        $('xf').addEventListener('input', e => setXf(parseFloat(e.target.value)));
        $('xfCenter').addEventListener('click', () => { $('xf').value = 0.5; setXf(0.5); });
        $('lrec').addEventListener('click', () => {
            ctx();
            L.rec ? stopRec() : startRec();
        });
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && L.active && (L.decks.some(D => D.playing) || L.rec)) {
                wakeLock = null; keepAwake();
            }
        });
    }
    bind();

    return { L, play, pause, sync, curPos, phaseDiff, setXf, setBass, setVol, startRec, stopRec, renderRec, enter, leave };
})();
