'use strict';
// ===== AUTO-DJ · PARTY MODE =====
// Cola de canciones que se mezclan solas sin parar:
//  · cada canción entra en la parte movida de su intro y sale al final de su 2.º coro
//  · transición automática: corte en el compás si los tempos difieren > 6 %, si no intercambio de bajos
//  · en memoria solo la canción que suena y la siguiente; del resto se guarda solo su análisis
//  · cada transición se programa con anticipación en el reloj de audio
const Party = (() => {
    const RAMP_BARS = 8;        // compases para que la canción nueva vuelva a su tempo original
    const LOOKAHEAD = 1.2;      // margen mínimo (s) para programar una mezcla
    const P = {
        active: false,
        queue: [],              // { id, file, name, status: 'pendiente'|'analizando'|'lista'|'error'|'sonó', an }
        cur: null,              // pista sonando (Track)
        nxt: null,              // pista siguiente ya decodificada (Track) o null
        trans: null,            // transición programada
        running: false,
        paused: false,
        analyzing: false,
        decoding: false,
        mixAsap: false,
        master: null,
        timer: 0, raf: 0, seq: 0,
    };
    const $p = sel => document.querySelector(sel);
    const now = () => audioCtx.currentTime;

    // ---------- Análisis en segundo plano (no guarda el audio, solo los datos) ----------
    async function analyzeQueue() {
        if (P.analyzing) return;
        P.analyzing = true;
        try {
            for (;;) {
                const it = P.queue.find(q => q.status === 'pendiente');
                if (!it) break;
                it.status = 'analizando'; renderQueue();
                try {
                    const buf = await audioCtx.decodeAudioData(await it.file.arrayBuffer());
                    await wait(15);
                    const r = BPM.analyze(buf);
                    await wait(15);
                    const st = Structure.analyze(buf, r);
                    const an = {
                        bpm: r.bpm, offset: r.offset, duration: buf.duration,
                        loud: Math.max(1e-4, BPM.loudness(r.features)),
                        inPoint: st.inPoint, outPoint: st.outPoint, choruses: st.choruses,
                        downbeatBeat: st.downbeatBeat, method: st.method,
                    };
                    // Seguridad: la salida debe quedar al menos 45 s después de la entrada
                    if (!(an.outPoint > an.inPoint + 45)) {
                        an.outPoint = downbeatAtOrAfter(an, Math.min(an.duration - 10, an.inPoint + 150));
                        an.method = 'respaldo';
                    }
                    it.an = an;
                    it.status = 'lista';
                } catch (e) {
                    console.warn('No se pudo analizar', it.name, e);
                    it.status = 'error';
                }
                renderQueue();
                tick();
                await wait(30);
            }
        } finally { P.analyzing = false; }
    }

    // Beats y "1" del compás de una canción analizada (tiempos en la canción)
    const beatLenA = an => 60 / an.bpm;
    function downbeatAtOrAfter(an, pos) {
        const p = beatLenA(an), m = an.downbeatBeat || 0;
        let k = Math.ceil(((pos - an.offset) / p - m) / 4 - 1e-6) * 4 + m;
        return an.offset + k * p;
    }

    // Ajuste de volumen: todas al volumen típico (mediana) de la cola
    function gainFor(an) {
        const l = P.queue.filter(q => q.an).map(q => q.an.loud).sort((a, b) => a - b);
        const ref = l.length ? l[Math.floor(l.length / 2)] : an.loud;
        return Math.max(0.25, Math.min(4, ref / an.loud));
    }

    // ---------- Pista en reproducción ----------
    // La velocidad puede ser constante y luego subir/bajar en rampa hasta 1 (vuelta al tempo original).
    // Con esos tramos se sabe en todo momento en qué punto de la canción va y cuándo llegará a un punto.
    class Track {
        constructor(item, buf) { this.item = item; this.an = item.an; this.buf = buf; this.segs = null; }
        start(when, pos, r0 = 1, constUntil = when, rampDur = 0) {
            const c = audioCtx;
            this.src = c.createBufferSource();
            this.src.buffer = this.buf;
            this.norm = c.createGain(); this.norm.gain.value = gainFor(this.an);
            this.eq = c.createBiquadFilter(); this.eq.type = 'lowshelf'; this.eq.frequency.value = 180; this.eq.gain.value = 0;
            this.g = c.createGain(); this.g.gain.value = 1;
            this.src.connect(this.norm).connect(this.eq).connect(this.g).connect(P.master);
            this.src.playbackRate.value = r0;
            this.segs = [];
            let p = pos;
            if (r0 !== 1) {
                this.segs.push({ t0: when, t1: constUntil, r0, r1: r0, p0: p });
                p += (constUntil - when) * r0;
                this.segs.push({ t0: constUntil, t1: constUntil + rampDur, r0, r1: 1, p0: p });
                p += rampDur * (r0 + 1) / 2;
                this.segs.push({ t0: constUntil + rampDur, t1: Infinity, r0: 1, r1: 1, p0: p });
                this.src.playbackRate.setValueAtTime(r0, constUntil);
                this.src.playbackRate.linearRampToValueAtTime(1, constUntil + rampDur);
            } else {
                this.segs.push({ t0: when, t1: Infinity, r0: 1, r1: 1, p0: p });
            }
            this.src.start(when, pos);
            const me = this;
            this.src.onended = () => { if (P.cur === me && !P.trans) onCurrentEnded(); };
        }
        posAt(t) {
            const s0 = this.segs[0];
            if (t <= s0.t0) return s0.p0;
            for (const s of this.segs) {
                if (t <= s.t1) {
                    const dt = t - s.t0, k = s.t1 === Infinity ? 0 : (s.r1 - s.r0) / (s.t1 - s.t0);
                    return Math.min(this.an.duration, s.p0 + s.r0 * dt + 0.5 * k * dt * dt);
                }
            }
            return this.an.duration;
        }
        rateAt(t) {
            for (const s of this.segs) if (t <= s.t1) {
                return s.t1 === Infinity ? s.r0 : s.r0 + (s.r1 - s.r0) * Math.max(0, t - s.t0) / (s.t1 - s.t0);
            }
            return 1;
        }
        timeAt(pos) {
            for (const s of this.segs) {
                const pEnd = s.t1 === Infinity ? Infinity : this.posAt(s.t1);
                if (pos <= pEnd) {
                    const d = pos - s.p0;
                    if (s.t1 === Infinity || s.r1 === s.r0) return s.t0 + d / s.r0;
                    const k = (s.r1 - s.r0) / (s.t1 - s.t0);         // 0.5k·dt² + r0·dt − d = 0
                    return s.t0 + (-s.r0 + Math.sqrt(s.r0 * s.r0 + 2 * k * d)) / k;
                }
            }
            return Infinity;
        }
        stop(t) { try { this.src.stop(t); } catch (e) {} }
        release() { try { this.src.disconnect(); this.g.disconnect(); } catch (e) {} this.buf = null; }
    }

    function buildMaster() {
        if (P.master) return;
        ctx();
        const g = audioCtx.createGain(); g.gain.value = 0.9;
        const lim = audioCtx.createDynamicsCompressor();
        lim.threshold.value = -2; lim.knee.value = 0; lim.ratio.value = 20;
        lim.attack.value = 0.002; lim.release.value = 0.15;
        g.connect(lim).connect(audioCtx.destination);
        P.master = g;
    }

    // ---------- Cola ----------
    const upcoming = () => P.queue.filter(q => q.status !== 'sonó' && (!P.cur || q !== P.cur.item));
    function nextItem() {
        return upcoming().find(q => q.status === 'lista') || null;
    }

    function applyOrder() {
        const mode = $('pOrder').value;
        const played = P.queue.filter(q => q.status === 'sonó' || (P.cur && q === P.cur.item));
        let rest = P.queue.filter(q => !played.includes(q));
        if (mode === 'tempo') {
            const fold = b => { while (b < 80) b *= 2; while (b >= 160) b /= 2; return b; };
            const ready = rest.filter(q => q.an).sort((a, b) => fold(a.an.bpm) - fold(b.an.bpm));
            rest = [...ready, ...rest.filter(q => !q.an)];
        } else if (mode === 'random') {
            for (let i = rest.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rest[i], rest[j]] = [rest[j], rest[i]]; }
        }
        P.queue = [...played, ...rest];
        invalidateNext();
        renderQueue();
    }

    // Si cambia la siguiente canción, se descarta la preparada y la transición programada
    function invalidateNext() {
        const want = nextItem();
        if (P.nxt && P.nxt.item !== want) {
            if (!cancelTransition()) return;              // la mezcla ya está sonando: se respeta
            P.nxt.release(); P.nxt = null;
        }
        tick();
    }

    async function prepareNext() {
        const it = nextItem();
        if (!it || P.decoding || (P.nxt && P.nxt.item === it)) return;
        P.decoding = true;
        const seq = ++P.seq;
        try {
            const buf = await audioCtx.decodeAudioData(await it.file.arrayBuffer());
            if (seq !== P.seq || nextItem() !== it) return;   // cambió la cola mientras se decodificaba
            P.nxt = new Track(it, buf);
        } catch (e) {
            console.warn(e); it.status = 'error';
        } finally { P.decoding = false; renderQueue(); tick(); }
    }

    // ---------- Transiciones ----------
    function styleFor(A, B) {
        const forced = $('pStyle').value;
        if (forced !== 'auto') return forced;
        return Math.abs(Math.log(tempoRatio(A, B))) > Math.log(1.06) ? 'cut' : 'bass';
    }
    // Cuánto más rápida debe ir B para igualar a A (con mitad/doble de tempo)
    function tempoRatio(A, B, t) {
        const r0 = (A.an.bpm * (t != null ? A.rateAt(t) : 1)) / B.an.bpm;
        return [r0, r0 / 2, r0 * 2].reduce((a, b) => Math.abs(Math.log(b)) < Math.abs(Math.log(a)) ? b : a);
    }

    function scheduleTransition(asap = false) {
        const A = P.cur, B = P.nxt;
        if (!A || !B || P.trans) return;
        const tNow = now();
        // Punto de salida de A: final de su 2.º coro, o el siguiente "1" si se pidió "Mezclar ya"
        let outPos = A.outPos;
        let tOut = A.timeAt(outPos);
        if (asap || tOut < tNow + LOOKAHEAD) {
            outPos = downbeatAtOrAfter(A.an, A.posAt(tNow + LOOKAHEAD));
            tOut = A.timeAt(outPos);
        }
        if (!(tOut < Infinity) || outPos >= A.an.duration - 0.2) {
            // A no llega a ese punto: mezclar al final de la canción
            outPos = A.an.duration - 0.25; tOut = A.timeAt(outPos);
        }
        const style = styleFor(A, B);
        const pB = beatLenA(B.an);
        if (style === 'cut') {
            B.start(tOut, B.an.inPoint, 1);
            A.g.gain.setValueAtTime(1, tOut - 0.02);
            A.g.gain.linearRampToValueAtTime(0, tOut);
            B.g.gain.setValueAtTime(0, tOut);
            B.g.gain.linearRampToValueAtTime(1, tOut + 0.005);
            A.stop(tOut + 0.05);
            P.trans = { tOut, tEnd: tOut + 0.05, style, outPos };
        } else {
            // Intercambio de bajos: traslapo de ~4 s en beats de A
            const rB = tempoRatio(A, B, tOut);
            const pA = beatLenA(A.an) / A.rateAt(tOut);
            let n = Math.round(4 / pA); n = n >= 6 ? Math.round(n / 4) * 4 || 4 : Math.max(2, n);
            const fade = n * pA, mid = tOut + fade / 2;
            B.start(tOut, B.an.inPoint, rB, tOut + fade, RAMP_BARS * 4 * pB);
            const N = 128, up = new Float32Array(N), down = new Float32Array(N);
            for (let k = 0; k < N; k++) { const x = k / (N - 1); up[k] = Math.sin(x * Math.PI / 2); down[k] = Math.cos(x * Math.PI / 2); }
            B.g.gain.value = 0;
            B.g.gain.setValueCurveAtTime(up, tOut, fade / 2);
            B.eq.gain.setValueAtTime(-40, tOut);
            B.eq.gain.setValueAtTime(-40, mid - 0.03);
            B.eq.gain.linearRampToValueAtTime(0, mid);
            A.eq.gain.setValueAtTime(0, mid - 0.03);
            A.eq.gain.linearRampToValueAtTime(-40, mid);
            A.g.gain.setValueCurveAtTime(down, mid, fade / 2);
            A.stop(tOut + fade + 0.1);
            P.trans = { tOut, tEnd: tOut + fade + 0.1, style, outPos };
        }
        P.mixAsap = false;
        updateMediaSession();
    }

    function cancelTransition() {
        const T = P.trans;
        if (!T || !P.cur) { P.trans = null; return true; }
        if (now() > T.tOut - 0.1) return false;          // ya empezó: no se puede cancelar
        const A = P.cur, t = now();
        [A.g.gain, A.eq.gain].forEach(prm => { prm.cancelScheduledValues(t); });
        A.g.gain.setValueAtTime(1, t); A.eq.gain.setValueAtTime(0, t);
        A.stop(t + 1e6);                                  // la última orden de parada es la que vale: A sigue sonando
        if (P.nxt) {                                      // B no llegó a sonar: se prepara de nuevo con el mismo audio
            P.nxt.stop(t);
            try { P.nxt.src.disconnect(); P.nxt.g.disconnect(); } catch (e) {}
            P.nxt = new Track(P.nxt.item, P.nxt.buf);
        }
        P.trans = null;
        return true;
    }

    // Avanza cuando la transición terminó: la siguiente pasa a ser la actual
    function advance() {
        const T = P.trans;
        if (!T || now() < T.tEnd) return;
        const old = P.cur;
        old.item.status = 'sonó';
        old.release();
        P.cur = P.nxt; P.nxt = null; P.trans = null;
        P.cur.outPos = P.cur.an.outPoint;
        renderQueue();
        updateMediaSession();
    }

    function onCurrentEnded() {
        if (P.trans) return;
        P.cur.item.status = 'sonó';
        P.cur.release(); P.cur = null;
        P.running = false;
        renderQueue(); renderNow();
        status('🎉 Fin de la fiesta: no quedan canciones en la cola');
    }

    // Bucle de control (cada 0.5 s y tras cada evento)
    function tick() {
        if (!P.running || P.paused) return;
        advance();
        if (!P.nxt) prepareNext();
        else if (!P.trans) scheduleTransition(P.mixAsap);
    }

    // ---------- Controles ----------
    async function startParty() {
        buildMaster();
        if (P.running) return;
        const it = upcoming().find(q => q.status === 'lista');
        if (!it) { status('Espera a que termine de analizarse al menos una canción'); return; }
        status(`Preparando ${it.name}…`, 'busy');
        const buf = await audioCtx.decodeAudioData(await it.file.arrayBuffer());
        P.cur = new Track(it, buf);
        P.cur.outPos = it.an.outPoint;
        P.cur.start(now() + 0.1, 0, 1);       // la primera suena desde el principio
        P.running = true; P.paused = false;
        renderQueue();
        updateMediaSession();
        keepAwake();
        status(`🎉 Fiesta en marcha: ${it.name}`);
        tick();
    }

    async function togglePause() {
        if (!P.running) return startParty();
        if (P.paused) { await audioCtx.resume(); P.paused = false; status('▶ Reanudado'); tick(); }
        else { await audioCtx.suspend(); P.paused = true; status('⏸ En pausa'); }
        renderNow();
        if ('mediaSession' in navigator) navigator.mediaSession.playbackState = P.paused ? 'paused' : 'playing';
    }

    function mixNow() {
        if (!P.running || P.paused) return;
        if (P.trans && !cancelTransition()) { status('La mezcla ya está en curso'); return; }
        if (!P.nxt) { P.mixAsap = true; status('Preparando la siguiente canción para mezclar…'); prepareNext(); return; }
        scheduleTransition(true);
        status('⏭ Mezclando en el próximo compás');
    }

    // Extender: sale al final del siguiente coro (o 8 compases más)
    function extend() {
        if (!P.running || !P.cur) return;
        if (P.trans && !cancelTransition()) { status('La mezcla ya está en curso'); return; }
        const A = P.cur, an = A.an;
        const later = (an.choruses || []).map(c => c.t1).filter(t => t > A.outPos + 1);
        A.outPos = later.length ? later[0] : downbeatAtOrAfter(an, A.outPos + 8 * 4 * beatLenA(an));
        if (A.outPos > an.duration - 1) A.outPos = an.duration - 0.25;
        status(`➕ Se extiende hasta ${fmt(A.outPos).slice(0, -3)}`);
        tick();
    }

    function stopParty() {
        if (!P.running) return;
        if (P.paused) audioCtx.resume();
        P.paused = false;
        [P.cur, P.nxt].forEach(T => T && (T.stop(0), T.release()));
        P.cur = null; P.nxt = null; P.trans = null; P.running = false;
        renderQueue(); renderNow();
        status('⏹ Fiesta detenida');
    }

    // ---------- Pantalla encendida y controles en pantalla de bloqueo ----------
    let wakeLock = null;
    async function keepAwake() {
        try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => wakeLock = null); } } catch (e) {}
    }
    function updateMediaSession() {
        if (!('mediaSession' in navigator) || !P.cur) return;
        try {
            navigator.mediaSession.metadata = new MediaMetadata({
                title: P.cur.item.name.replace(/\.[^.]+$/, ''),
                artist: 'DJ Mixer · Party Mode',
                artwork: [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
            });
            navigator.mediaSession.playbackState = P.paused ? 'paused' : 'playing';
        } catch (e) {}
    }
    if ('mediaSession' in navigator) {
        try {
            navigator.mediaSession.setActionHandler('nexttrack', () => mixNow());
            navigator.mediaSession.setActionHandler('pause', () => { if (!P.paused) togglePause(); });
            navigator.mediaSession.setActionHandler('play', () => { if (P.paused) togglePause(); });
        } catch (e) {}
    }

    // ---------- Pantalla ----------
    function renderQueue() {
        const ul = $p('#pQueue');
        if (!ul) return;
        const cur = P.cur && P.cur.item, nxt = nextItem();
        ul.innerHTML = '';
        P.queue.forEach((q, idx) => {
            const li = document.createElement('li');
            li.className = 'pitem ' + (q === cur ? 'now' : q.status === 'sonó' ? 'done' : q === nxt ? 'next' : '');
            const an = q.an;
            const tag = q === cur ? '🔊 Sonando' : q === nxt ? '⏭ Siguiente' : q.status === 'sonó' ? '✓ Sonó'
                : q.status === 'analizando' ? '⏳ Analizando…' : q.status === 'pendiente' ? '… en espera' : q.status === 'error' ? '⚠️ No se pudo leer' : '';
            const meta = an ? `${an.bpm.toFixed(0)} BPM · ${fmt(Math.max(0, an.outPoint - an.inPoint)).slice(0, -3)}${an.method === 'coro' ? '' : ' · sin 2.º coro claro'}` : '';
            li.innerHTML = `<div class="pmain"><span class="pname">${idx + 1}. ${escapeHtml(q.name.replace(/\.[^.]+$/, ''))}</span>
                <span class="pmeta">${tag}${meta ? ' · ' + meta : ''}</span></div>
                <div class="pbtns">${q === cur || q.status === 'sonó' ? '' :
                `<button class="mini" data-act="up" ${idx === 0 ? 'disabled' : ''}>▲</button><button class="mini" data-act="down">▼</button><button class="mini" data-act="del">✕</button>`}</div>`;
            li.querySelectorAll('button').forEach(b => b.addEventListener('click', () => itemAction(q, b.dataset.act)));
            ul.appendChild(li);
        });
        const left = upcoming().length;
        $p('#pCount').textContent = P.queue.length ? `${P.queue.length} canciones · ${left} por sonar` : 'La cola está vacía';
        $p('#pStart').disabled = !P.queue.some(q => q.status === 'lista') && !P.running;
    }
    const escapeHtml = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

    function itemAction(q, act) {
        const i = P.queue.indexOf(q);
        if (act === 'del') P.queue.splice(i, 1);
        if (act === 'up' && i > 0) [P.queue[i - 1], P.queue[i]] = [P.queue[i], P.queue[i - 1]];
        if (act === 'down' && i < P.queue.length - 1) [P.queue[i + 1], P.queue[i]] = [P.queue[i], P.queue[i + 1]];
        $('pOrder').value = 'mine';
        invalidateNext();
        renderQueue();
    }

    function renderNow() {
        const box = $p('#pNow');
        if (!P.running || !P.cur) {
            box.querySelector('.ptitle').textContent = 'Nada sonando';
            box.querySelector('.psub').textContent = 'Agrega canciones y toca ▶ Empezar';
            box.querySelector('.pnext').textContent = '';
            $p('#pStart').textContent = '▶ Empezar fiesta';
            const c = box.querySelector('canvas'), { w, h } = fitCanvas(c);
            if (w) { const g = c.getContext('2d'); g.fillStyle = '#000'; g.fillRect(0, 0, w, h); }
            return;
        }
        $p('#pStart').textContent = P.paused ? '▶ Reanudar' : '⏸ Pausa';
        const A = P.cur, t = now(), pos = A.posAt(t), an = A.an;
        box.querySelector('.ptitle').textContent = A.item.name.replace(/\.[^.]+$/, '');
        box.querySelector('.psub').textContent = `${fmt(pos).slice(0, -3)} / ${fmt(an.duration).slice(0, -3)} · ${(an.bpm * A.rateAt(t)).toFixed(1)} BPM`;
        const nx = P.nxt ? P.nxt.item : nextItem();
        let txt = '';
        if (P.trans) {
            const dt = P.trans.tOut - t;
            txt = dt > 0 ? `Mezcla en ${fmt(dt).slice(0, -3)} → ${nx ? nx.name.replace(/\.[^.]+$/, '') : ''} (${P.trans.style === 'cut' ? '✂️ corte' : '🔊 intercambio de bajos'})`
                         : `🎚️ Mezclando…`;
        } else if (nx) txt = P.nxt ? `Siguiente: ${nx.name.replace(/\.[^.]+$/, '')}` : `Preparando: ${nx.name.replace(/\.[^.]+$/, '')}…`;
        else txt = P.queue.some(q => q.status === 'analizando' || q.status === 'pendiente') ? 'Analizando más canciones…' : 'Última canción de la cola';
        box.querySelector('.pnext').textContent = txt;
        drawNow(box.querySelector('canvas'), A, pos);
    }

    function drawNow(c, A, pos) {
        const { w, h, dpr } = fitCanvas(c);
        if (!w) return;
        const g = c.getContext('2d'), an = A.an;
        if (!A.img || A.img.width !== w) {
            A.img = document.createElement('canvas'); A.img.width = w; A.img.height = h;
            const ig = A.img.getContext('2d');
            ig.fillStyle = '#000'; ig.fillRect(0, 0, w, h);
            drawWave(ig, A.buf.getChannelData(0), 0, A.buf.length, w, h, '#b14fff');
        }
        g.drawImage(A.img, 0, 0);
        g.font = `bold ${9 * dpr}px sans-serif`;
        (an.choruses || []).forEach((ch, n) => {
            const x0 = ch.t0 / an.duration * w, x1 = ch.t1 / an.duration * w;
            g.fillStyle = 'rgba(255,210,63,0.7)'; g.fillRect(x0, 0, x1 - x0, 10 * dpr);
            g.fillStyle = '#222'; g.fillText('C' + (n + 1), x0 + 2 * dpr, 8.5 * dpr);
        });
        const xo = (P.trans ? P.trans.outPos : A.outPos) / an.duration * w;
        g.fillStyle = '#ff5c8a'; g.fillRect(xo - dpr, 0, 2 * dpr, h);
        g.fillStyle = 'rgba(0,0,0,0.45)'; g.fillRect(xo + dpr, 0, w - xo, h);
        g.fillStyle = HEAD; g.fillRect(pos / an.duration * w - dpr, 0, 2 * dpr, h);
    }

    function frame() {
        P.raf = 0;
        if (!P.active) return;
        renderNow();
        P.raf = requestAnimationFrame(frame);
    }

    // ---------- Pestañas (Auto-DJ / Live / Party) ----------
    function switchTab(tab) {
        const cur = document.querySelector('.tabs button.active').dataset.tab;
        if (tab === cur) return;
        if (LiveDJ.busy()) { status('Detén la grabación del modo Live antes de cambiar de modo'); return; }
        if (P.running && tab !== 'party') { status('🎉 La fiesta sigue sonando. Detenla (⏹) antes de cambiar de modo'); return; }
        stopLive();
        if (cur === 'live') LiveDJ.leave();
        P.active = tab === 'party';
        document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
        $('autoView').hidden = tab !== 'auto';
        $('liveView').hidden = tab !== 'live';
        $('partyView').hidden = tab !== 'party';
        if (tab === 'live') LiveDJ.enter();
        if (tab === 'auto') [0, 1].forEach(i => decks[i] && (drawOverview(i), drawZoom(i)));
        if (tab === 'party') { renderQueue(); if (!P.raf) P.raf = requestAnimationFrame(frame); }
    }

    // ---------- Eventos ----------
    document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
    $('pFiles').addEventListener('change', e => {
        ctx();
        // El selector acepta cualquier archivo (así Android permite elegir varios); aquí se filtra el audio
        const AUDIO = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|wma|amr|3gp|webm|mp4)$/i;
        let added = 0, skipped = 0;
        for (const f of e.target.files) {
            if ((f.type && f.type.startsWith('audio/')) || AUDIO.test(f.name)) {
                P.queue.push({ id: Math.random().toString(36).slice(2), file: f, name: f.name, status: 'pendiente', an: null });
                added++;
            } else skipped++;
        }
        e.target.value = '';
        status(`➕ ${added} canci${added === 1 ? 'ón agregada' : 'ones agregadas'}` + (skipped ? ` · ${skipped} archivo(s) ignorado(s) por no ser audio` : ''));
        renderQueue();
        analyzeQueue().then(() => { if ($('pOrder').value !== 'mine') applyOrder(); });
    });
    $('pStart').addEventListener('click', () => { ctx(); togglePause(); });
    $('pNext').addEventListener('click', mixNow);
    $('pExtend').addEventListener('click', extend);
    $('pStop').addEventListener('click', stopParty);
    $('pOrder').addEventListener('change', applyOrder);
    $('pStyle').addEventListener('change', () => { if (P.trans && cancelTransition()) tick(); });
    P.timer = setInterval(tick, 500);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && P.running) { wakeLock = null; keepAwake(); tick(); }
    });

    return { P, Track, startParty, mixNow, extend, stopParty, togglePause, tick, switchTab, applyOrder, scheduleTransition, cancelTransition };
})();
