'use strict';
// ===== ESTADO GLOBAL =====
let audioCtx = null;
const decks = [null, null]; // 0 = Pista A, 1 = Pista B  → { buffer, name, duration, bpm, offset, cue, wave }
let live = null;            // reproducción en curso { src, onStop }
let previewSet = [];        // previews generados

const STYLES = [
    { id: 'suave', name: '🌊 Fundido suave', desc: 'A baja mientras B sube, con curva de potencia constante.' },
    { id: 'bass',  name: '🔊 Intercambio de bajos', desc: 'B entra sin graves; a mitad de la transición se cambian los bajos y A se va.' },
    { id: 'echo',  name: '🌀 Salida con eco', desc: 'B sube y A se corta a mitad dejando un eco al ritmo.' },
];

// ===== UTILIDADES =====
const $ = id => document.getElementById(id);
const deckEl = i => document.querySelector(`.deck[data-deck="${i}"]`);
const fmt = t => {
    const m = Math.floor(t / 60);
    return `${m}:${(t - m * 60).toFixed(2).padStart(5, '0')}`;
};
const wait = ms => new Promise(r => setTimeout(r, ms));
function status(msg, cls = '') {
    const el = $('status');
    el.textContent = msg;
    el.className = 'status ' + cls;
}

// El AudioContext debe crearse/reanudarse dentro de un toque del usuario (Android)
function ctx() {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
}

// ===== BEATGRID =====
const beatLen = d => 60 / d.bpm;
function snap(d, t) {
    const p = beatLen(d);
    let s = d.offset + Math.round((t - d.offset) / p) * p;
    while (s < 0) s += p;
    while (s > d.duration - 0.05) s -= p;
    return s;
}

// Velocidad de B para igualar a A (prueba también la mitad/doble del tempo)
function syncInfo() {
    const A = decks[0], B = decks[1];
    const r0 = A.bpm / B.bpm;
    const rate = [r0, r0 / 2, r0 * 2].reduce((a, b) => Math.abs(Math.log(b)) < Math.abs(Math.log(a)) ? b : a);
    return { rate, pct: (rate - 1) * 100, bpmOut: B.bpm * rate };
}

// ===== CARGA Y ANÁLISIS =====
async function loadDeck(i, file) {
    ctx();
    stopLive();
    const el = deckEl(i);
    el.querySelector('.info').textContent = 'Cargando…';
    try {
        status(`Decodificando ${file.name}…`, 'busy');
        const buffer = await audioCtx.decodeAudioData(await file.arrayBuffer());
        status(`Detectando BPM de ${file.name}…`, 'busy');
        await wait(30); // deja que la pantalla se actualice antes del cálculo
        const res = BPM.analyze(buffer);
        const d = { buffer, name: file.name, duration: buffer.duration, bpm: res.bpm, offset: res.offset, cue: 0, wave: null };
        // Punto sugerido: A → 75 % de la canción; B → primer beat
        d.cue = snap(d, i === 0 ? d.duration * 0.75 : d.offset);
        decks[i] = d;
        el.querySelector('.deck-body').hidden = false;
        el.querySelector('.info').textContent = `${file.name} · ${fmt(d.duration)}`;
        d.wave = null;
        refreshDeck(i);
        status(`✅ ${file.name}: ${d.bpm.toFixed(2)} BPM`);
    } catch (e) {
        console.error(e);
        el.querySelector('.info').textContent = 'Sin cargar';
        status('❌ No se pudo leer ese archivo de audio', 'error');
    }
}

function setBpm(i, v) {
    const d = decks[i];
    if (!d || !(v >= 40 && v <= 250)) return;
    d.bpm = Math.round(v * 100) / 100;
    d.cue = snap(d, d.cue);
    refreshDeck(i);
}

function setCue(i, t) {
    const d = decks[i];
    d.cue = snap(d, Math.max(0, Math.min(d.duration, t)));
    refreshDeck(i);
}

function moveCue(i, beats) {
    const d = decks[i];
    if (d) setCue(i, d.cue + beats * beatLen(d));
}

// ===== DIBUJO =====
function fitCanvas(c) {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    return { w, h, dpr };
}

function drawWave(g, data, from, to, w, h, color) {
    const step = Math.max(1, Math.floor((to - from) / w));
    g.fillStyle = color;
    for (let x = 0; x < w; x++) {
        const s = from + Math.floor((x / w) * (to - from));
        let min = 1, max = -1;
        for (let j = 0; j < step; j += (step > 2000 ? 4 : 1)) {
            const v = data[s + j] || 0;
            if (v < min) min = v;
            if (v > max) max = v;
        }
        if (min > max) continue;
        const y1 = (1 - max) * h / 2, y2 = (1 - min) * h / 2;
        g.fillRect(x, y1, 1, Math.max(1, y2 - y1));
    }
}

function transitionSpan(i) {
    if (!decks[0] || !decks[1]) return 0;
    const fadeA = +$('bars').value * 4 * beatLen(decks[0]);
    return i === 0 ? fadeA : fadeA * syncInfo().rate;
}

function drawOverview(i) {
    const d = decks[i], c = deckEl(i).querySelector('.overview');
    const { w, h, dpr } = fitCanvas(c);
    const g = c.getContext('2d');
    if (!d.wave || d.wave.width !== w || d.wave.height !== h) {
        d.wave = document.createElement('canvas');
        d.wave.width = w; d.wave.height = h;
        drawWave(d.wave.getContext('2d'), d.buffer.getChannelData(0), 0, d.buffer.length, w, h, '#e94560');
    }
    g.drawImage(d.wave, 0, 0);
    const x = d.cue / d.duration * w;
    const span = transitionSpan(i) / d.duration * w;
    if (span) {
        g.fillStyle = 'rgba(255,210,63,0.25)';
        g.fillRect(x, 0, span, h);
    }
    g.fillStyle = '#ffd23f';
    g.fillRect(x - dpr, 0, 2 * dpr, h);
}

const ZOOM_WIN = 8; // segundos visibles en el zoom
function zoomRange(d) { return [d.cue - ZOOM_WIN / 2, d.cue + ZOOM_WIN / 2]; }

function drawZoom(i) {
    const d = decks[i], c = deckEl(i).querySelector('.zoom');
    const { w, h, dpr } = fitCanvas(c);
    const g = c.getContext('2d');
    g.fillStyle = '#000';
    g.fillRect(0, 0, w, h);
    const [t0, t1] = zoomRange(d);
    const sr = d.buffer.sampleRate;
    const toX = t => (t - t0) / (t1 - t0) * w;
    // Onda (solo la parte que existe)
    const a = Math.max(0, t0), b = Math.min(d.duration, t1);
    const xa = Math.floor(toX(a)), xb = Math.ceil(toX(b));
    g.save();
    g.translate(xa, 0);
    drawWave(g, d.buffer.getChannelData(0), Math.floor(a * sr), Math.floor(b * sr), xb - xa, h, '#c0395180');
    g.restore();
    // Rejilla de beats: el punto de mezcla es el "1"
    const p = beatLen(d);
    const kCue = Math.round((d.cue - d.offset) / p);
    g.font = `${11 * dpr}px monospace`;
    for (let k = Math.ceil((t0 - d.offset) / p); d.offset + k * p <= t1; k++) {
        const t = d.offset + k * p;
        if (t < 0) continue;
        const rel = ((k - kCue) % 4 + 4) % 4;
        const x = toX(t);
        g.fillStyle = rel === 0 ? 'rgba(168,216,234,0.9)' : 'rgba(168,216,234,0.3)';
        g.fillRect(x - (rel === 0 ? dpr : dpr / 2), 0, rel === 0 ? 2 * dpr : dpr, h);
        if (rel === 0) g.fillText('1', x + 3 * dpr, 12 * dpr);
    }
    // Punto de mezcla
    g.fillStyle = '#ffd23f';
    g.fillRect(toX(d.cue) - 1.5 * dpr, 0, 3 * dpr, h);
}

function refreshDeck(i) {
    const d = decks[i];
    if (!d) return;
    const el = deckEl(i);
    el.querySelector('.bpm').value = d.bpm.toFixed(2);
    el.querySelector('.cue-time').textContent = fmt(d.cue);
    drawOverview(i);
    drawZoom(i);
    updateMixPanel();
    clearPreviews();
}

function updateMixPanel() {
    const ready = decks[0] && decks[1];
    $('mixPanel').hidden = !ready;
    if (!ready) return;
    const { rate, pct, bpmOut } = syncInfo();
    const info = $('syncInfo');
    const sign = pct >= 0 ? '+' : '';
    info.textContent = `B: ${decks[1].bpm.toFixed(2)} → ${bpmOut.toFixed(2)} BPM (velocidad ×${rate.toFixed(3)}, ${sign}${pct.toFixed(1)} %)`;
    info.classList.toggle('warn', Math.abs(pct) > 8);
    if (Math.abs(pct) > 8) info.textContent += ' ⚠️ diferencia grande: el tono de B cambiará bastante';
    [0, 1].forEach(drawOverview);
}

// ===== REPRODUCCIÓN EN VIVO =====
function stopLive() {
    if (!live) return;
    const l = live;
    live = null;
    try { l.src.stop(); } catch (e) {}
    l.onStop && l.onStop();
}

function play(buffer, offset, onStop, onTick) {
    ctx();
    stopLive();
    const src = audioCtx.createBufferSource();
    src.buffer = buffer;
    src.connect(audioCtx.destination);
    const startAt = audioCtx.currentTime;
    src.start(0, offset);
    const me = { src, onStop };
    live = me;
    src.onended = () => { if (live === me) { live = null; onStop && onStop(); } };
    if (onTick) {
        const loop = () => {
            if (live !== me) return;
            onTick(offset + audioCtx.currentTime - startAt);
            requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
    }
}

function resetListenButtons() {
    document.querySelectorAll('.listen').forEach(b => b.textContent = '▶ Escuchar desde el punto');
    document.querySelectorAll('.preview .play').forEach(b => b.textContent = '▶ Preview');
}

// ===== MOTOR DE MEZCLA (render offline: rápido y exacto) =====
async function renderMix(style, full) {
    const A = decks[0], B = decks[1];
    const { rate } = syncInfo();
    const sr = 44100;
    const beat = beatLen(A);
    const bar = 4 * beat;
    const phase = +$('phase').value / 1000;

    const lead = full ? A.cue : Math.min(A.cue, 4 * bar);       // 4 compases antes del punto
    const tMix = lead;                                          // momento de la transición en el render
    const bAvail = (B.duration - B.cue) / rate;                 // cuánto le queda a B (ya acelerada)
    const fade = Math.min(+$('bars').value * bar, bAvail);
    const tail = full ? bAvail - fade : Math.min(4 * bar, bAvail - fade);
    const total = tMix + fade + Math.max(0, tail);

    const oc = new OfflineAudioContext(2, Math.ceil(total * sr), sr);

    // Salida: ganancia + limitador para que no sature
    const master = oc.createGain();
    master.gain.value = 0.9;
    const lim = oc.createDynamicsCompressor();
    lim.threshold.value = -2; lim.knee.value = 0; lim.ratio.value = 20;
    lim.attack.value = 0.002; lim.release.value = 0.15;
    master.connect(lim).connect(oc.destination);

    const chain = buf => {
        const src = oc.createBufferSource();
        src.buffer = buf;
        const eq = oc.createBiquadFilter();
        eq.type = 'lowshelf'; eq.frequency.value = 180; eq.gain.value = 0;
        const g = oc.createGain();
        src.connect(eq).connect(g).connect(master);
        return { src, eq, g };
    };
    const a = chain(A.buffer), b = chain(B.buffer);

    a.src.start(0, A.cue - lead);
    b.src.playbackRate.value = rate;
    let bOff = B.cue - phase * rate, bWhen = tMix;
    if (bOff < 0) { bWhen += -bOff / rate; bOff = 0; }
    b.src.start(bWhen, bOff);

    // Curvas de potencia constante
    const N = 256, up = new Float32Array(N), down = new Float32Array(N);
    for (let k = 0; k < N; k++) {
        const x = k / (N - 1);
        up[k] = Math.sin(x * Math.PI / 2);
        down[k] = Math.cos(x * Math.PI / 2);
    }
    a.g.gain.value = 1;
    b.g.gain.value = 0;
    const mid = tMix + fade / 2;

    if (style === 'suave') {
        a.g.gain.setValueCurveAtTime(down, tMix, fade);
        b.g.gain.setValueCurveAtTime(up, tMix, fade);
    } else if (style === 'bass') {
        b.eq.gain.value = -40;                                   // B sin graves
        b.g.gain.setValueCurveAtTime(up, tMix, fade / 2);
        a.eq.gain.setValueAtTime(0, mid - 0.03);                 // intercambio justo en el beat
        a.eq.gain.linearRampToValueAtTime(-40, mid);
        b.eq.gain.setValueAtTime(-40, mid - 0.03);
        b.eq.gain.linearRampToValueAtTime(0, mid);
        a.g.gain.setValueCurveAtTime(down, mid, fade / 2);
    } else if (style === 'echo') {
        b.g.gain.setValueCurveAtTime(up, tMix, fade / 2);
        // Eco de 1 beat alimentado con el último beat de A antes del corte
        const send = oc.createGain(), delay = oc.createDelay(4), fb = oc.createGain();
        const hp = oc.createBiquadFilter(), wet = oc.createGain();
        send.gain.value = 0;
        delay.delayTime.value = beat;
        fb.gain.value = 0.5;
        hp.type = 'highpass'; hp.frequency.value = 300;
        wet.gain.value = 0.8;
        a.eq.connect(send).connect(delay);
        delay.connect(hp).connect(fb).connect(delay);
        delay.connect(wet).connect(master);
        send.gain.setValueAtTime(1, mid - beat);
        send.gain.setValueAtTime(0, mid);
        a.g.gain.setValueAtTime(1, mid - 0.02);
        a.g.gain.linearRampToValueAtTime(0, mid);
    }

    const buffer = await oc.startRendering();
    return { buffer, tMix, fade, total };
}

// ===== PREVIEWS =====
function clearPreviews() {
    if (previewSet.length) stopLive();
    previewSet = [];
    $('previews').innerHTML = '';
}

async function generatePreviews() {
    ctx();
    stopLive();
    clearPreviews();
    $('btnRender').disabled = true;
    try {
        for (const st of STYLES) {
            status(`Generando preview: ${st.name}…`, 'busy');
            await wait(10);
            const r = await renderMix(st.id, false);
            addPreviewCard(st, r);
        }
        status('✅ Previews listos. Escúchalos y guarda la mezcla que más te guste.');
        $('previews').scrollIntoView({ behavior: 'smooth' });
    } catch (e) {
        console.error(e);
        status('❌ Error al generar: ' + e.message, 'error');
    }
    $('btnRender').disabled = false;
}

function addPreviewCard(st, r) {
    const card = document.createElement('div');
    card.className = 'preview';
    card.innerHTML = `
        <h3>${st.name}</h3>
        <p>${st.desc}</p>
        <canvas class="mini-wave"></canvas>
        <div class="row">
            <button class="play">▶ Preview</button>
            <button class="save secondary">💾 Mezcla completa</button>
        </div>
        <div class="row share-row" hidden>
            <button class="download secondary">⬇️ Descargar WAV</button>
            <button class="share secondary">📤 Compartir</button>
        </div>`;
    $('previews').appendChild(card);
    previewSet.push(card);

    const c = card.querySelector('canvas');
    const drawMini = pos => {
        const { w, h, dpr } = fitCanvas(c);
        const g = c.getContext('2d');
        if (!c._img) {
            c._img = document.createElement('canvas');
            c._img.width = w; c._img.height = h;
            const ig = c._img.getContext('2d');
            ig.fillStyle = '#000'; ig.fillRect(0, 0, w, h);
            ig.fillStyle = 'rgba(255,210,63,0.2)';
            ig.fillRect(r.tMix / r.total * w, 0, r.fade / r.total * w, h);
            drawWave(ig, r.buffer.getChannelData(0), 0, r.buffer.length, w, h, '#e94560');
        }
        g.drawImage(c._img, 0, 0);
        if (pos != null) {
            g.fillStyle = '#fff';
            g.fillRect(pos / r.total * w - dpr, 0, 2 * dpr, h);
        }
    };
    drawMini(null);

    const btnPlay = card.querySelector('.play');
    btnPlay.addEventListener('click', () => {
        if (live && btnPlay.textContent.startsWith('⏹')) { stopLive(); return; }
        resetListenButtons();
        btnPlay.textContent = '⏹ Detener';
        play(r.buffer, 0, () => { btnPlay.textContent = '▶ Preview'; drawMini(null); }, drawMini);
    });

    let saved = null;
    const btnSave = card.querySelector('.save');
    btnSave.addEventListener('click', async () => {
        stopLive();
        btnSave.disabled = true;
        try {
            status('Creando la mezcla completa… (puede tardar unos segundos)', 'busy');
            await wait(20);
            const full = await renderMix(st.id, true);
            status('Convirtiendo a WAV…', 'busy');
            await wait(20);
            const blob = encodeWAV(full.buffer);
            const name = `mezcla_${slug(decks[0].name)}_${slug(decks[1].name)}_${st.id}.wav`;
            saved = { blob, name };
            download(blob, name);
            const canShare = navigator.canShare && navigator.canShare({ files: [new File([blob], name, { type: 'audio/wav' })] });
            card.querySelector('.share-row').hidden = false;
            card.querySelector('.share').hidden = !canShare;
            status(`✅ Mezcla guardada: ${name} (${(blob.size / 1048576).toFixed(1)} MB, ${fmt(full.total)})`);
        } catch (e) {
            console.error(e);
            status('❌ No se pudo crear la mezcla: ' + e.message, 'error');
        }
        btnSave.disabled = false;
    });
    card.querySelector('.download').addEventListener('click', () => saved && download(saved.blob, saved.name));
    card.querySelector('.share').addEventListener('click', async () => {
        if (!saved) return;
        try {
            await navigator.share({ files: [new File([saved.blob], saved.name, { type: 'audio/wav' })], title: saved.name });
        } catch (e) { if (e.name !== 'AbortError') status('No se pudo compartir', 'error'); }
    });
}

// ===== EXPORTAR WAV (16 bits) =====
function encodeWAV(buf) {
    const ch = buf.numberOfChannels, sr = buf.sampleRate, n = buf.length;
    const bytes = n * ch * 2;
    const ab = new ArrayBuffer(44 + bytes);
    const v = new DataView(ab);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + bytes, true); str(8, 'WAVE');
    str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, ch, true);
    v.setUint32(24, sr, true); v.setUint32(28, sr * ch * 2, true); v.setUint16(32, ch * 2, true); v.setUint16(34, 16, true);
    str(36, 'data'); v.setUint32(40, bytes, true);
    const out = new Int16Array(ab, 44, n * ch);
    const chans = [];
    for (let c = 0; c < ch; c++) chans.push(buf.getChannelData(c));
    for (let i = 0, k = 0; i < n; i++) {
        for (let c = 0; c < ch; c++, k++) {
            const s = Math.max(-1, Math.min(1, chans[c][i]));
            out[k] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
    }
    return new Blob([ab], { type: 'audio/wav' });
}

const slug = s => s.replace(/\.[^.]+$/, '').replace(/[^\w\-]+/g, '_').slice(0, 25);

function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000); // no revocar de inmediato (Android)
}

// ===== EVENTOS =====
document.querySelectorAll('.deck').forEach(el => {
    const i = +el.dataset.deck;
    el.querySelector('input[type=file]').addEventListener('change', e => {
        const f = e.target.files[0];
        if (f) loadDeck(i, f);
        e.target.value = '';
    });
    el.querySelector('.bpm').addEventListener('change', e => setBpm(i, parseFloat(e.target.value)));
    el.querySelectorAll('[data-bpm]').forEach(b =>
        b.addEventListener('click', () => decks[i] && setBpm(i, decks[i].bpm * +b.dataset.bpm)));
    el.querySelectorAll('[data-move]').forEach(b =>
        b.addEventListener('click', () => moveCue(i, +b.dataset.move)));

    el.querySelector('.overview').addEventListener('pointerdown', e => {
        const d = decks[i]; if (!d) return;
        const r = e.currentTarget.getBoundingClientRect();
        setCue(i, (e.clientX - r.left) / r.width * d.duration);
    });
    el.querySelector('.zoom').addEventListener('pointerdown', e => {
        const d = decks[i]; if (!d) return;
        const r = e.currentTarget.getBoundingClientRect();
        const [t0, t1] = zoomRange(d);
        setCue(i, t0 + (e.clientX - r.left) / r.width * (t1 - t0));
    });

    const btn = el.querySelector('.listen');
    btn.addEventListener('click', () => {
        const d = decks[i]; if (!d) return;
        if (live && btn.textContent.startsWith('⏹')) { stopLive(); return; }
        resetListenButtons();
        btn.textContent = '⏹ Detener';
        play(d.buffer, d.cue, () => { btn.textContent = '▶ Escuchar desde el punto'; });
    });
});

$('bars').addEventListener('change', () => { updateMixPanel(); clearPreviews(); });
$('phase').addEventListener('input', e => {
    $('phaseVal').textContent = `${e.target.value > 0 ? '+' : ''}${e.target.value} ms`;
    clearPreviews();
});
$('btnRender').addEventListener('click', generatePreviews);

let resizeT;
window.addEventListener('resize', () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => [0, 1].forEach(i => decks[i] && (drawOverview(i), drawZoom(i))), 150);
});

// ===== SERVICE WORKER (PWA) =====
if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(err => console.error('Error SW:', err));
}
