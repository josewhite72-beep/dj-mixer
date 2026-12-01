'use strict';
// ===== ESTADO GLOBAL =====
let audioCtx = null;
// decks[i] → { buffer, name, duration, bpm, offset, cue (sugerencia), final (punto elegido), feat, loud, gain, wave }
const decks = [null, null]; // 0 = Pista A, 1 = Pista B
let live = null;            // reproducción en curso { src, onStop }
let previewSet = [];        // previews generados

const COLORS = ['#e94560', '#3a86ff']; // A rojo, B azul
const LINE = '#2ecc71';                // línea de sugerencia (verde)

const STYLES = [
    { id: 'bass',  name: '🔊 Intercambio de bajos', desc: 'B entra sin graves; a mitad del traslapo se cambian los bajos y A se va.' },
    { id: 'cut',   name: '✂️ Corte en el compás', desc: 'A termina justo al cerrar el compás y B entra de golpe en el "1", cada una a su tempo y tono originales.' },
    { id: 'suave', name: '🌊 Fundido suave', desc: 'A baja mientras B sube, con curva de potencia constante.' },
    { id: 'echo',  name: '🌀 Salida con eco', desc: 'B sube y A se corta a mitad dejando un eco al ritmo.' },
];
// Corte si los tempos difieren más de un 6 %; si no, intercambio de bajos
const recommendedStyle = () => Math.abs(Math.log(syncInfo().rate)) > Math.log(1.06) ? 'cut' : 'bass';

// ===== UTILIDADES =====
const $ = id => document.getElementById(id);
const deckEl = i => document.querySelector(`.deck[data-deck="${i}"]`);
const fmt = t => {
    const m = Math.floor(t / 60);
    return `${m}:${(t - m * 60).toFixed(2).padStart(5, '0')}`;
};
const wait = ms => new Promise(r => setTimeout(r, ms));
const dB = g => (g >= 1 ? '+' : '') + (20 * Math.log10(g)).toFixed(1) + ' dB';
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
// Índice de un beat que es "1" de compás (de la estructura; si no hay, el punto de mezcla)
const barRefK = d => d.struct ? d.struct.downbeatBeat : Math.round((d.final - d.offset) / beatLen(d));
function snapBar(d, t) {
    const p = beatLen(d), m = barRefK(d);
    let k = Math.round(((t - d.offset) / p - m) / 4) * 4 + m;
    while (d.offset + k * p < 0) k += 4;
    while (d.offset + k * p > d.duration - 0.05) k -= 4;
    return d.offset + k * p;
}
function runStructure(d) {
    try { d.struct = Structure.analyze(d.buffer, { bpm: d.bpm, offset: d.offset, features: d.feat }); }
    catch (e) { console.warn('Estructura no disponible', e); d.struct = null; }
}
// Punto según la estructura: A → final del 2.º coro · B → intro movido
const structPoint = (i, d) => d.struct ? (i === 0 ? d.struct.outPoint : d.struct.inPoint) : null;
function snap(d, t) {
    const p = beatLen(d);
    let s = d.offset + Math.round((t - d.offset) / p) * p;
    while (s < 0) s += p;
    while (s > d.duration - 0.05) s -= p;
    return s;
}

// Tempo durante la mezcla: A y B se encuentran a mitad de camino.
//  · rate = cuánto más rápida debe sonar B respecto de A (prueba mitad/doble tempo)
//  · sA = velocidad de A en el traslapo (A acelera/frena poco a poco antes)
//  · sB = velocidad de B en el traslapo (después vuelve poco a poco a 1)
//  · T  = tempo común (BPM) durante el traslapo
function syncInfo() {
    const A = decks[0], B = decks[1];
    const r0 = A.bpm / B.bpm;
    const rate = [r0, r0 / 2, r0 * 2].reduce((a, b) => Math.abs(Math.log(b)) < Math.abs(Math.log(a)) ? b : a);
    const sA = 1 / Math.sqrt(rate), sB = Math.sqrt(rate);
    return { rate, sA, sB, T: A.bpm * sA };
}
const commonBeat = () => 60 / syncInfo().T; // duración de un beat durante el traslapo

// Traslapo: número de beats de A que cae entre 3 y 5 s (prefiere compases completos)
function overlapBeats() {
    const p = commonBeat();
    const target = +$('overlap').value;
    const lo = Math.ceil(3 / p), hi = Math.floor(5 / p);
    let opts = [];
    for (let n = lo; n <= hi; n++) opts.push(n);
    if (!opts.length) return Math.max(1, Math.round(target / p));
    const pick = list => list.reduce((a, b) => Math.abs(b * p - target) < Math.abs(a * p - target) ? b : a);
    const bars = opts.filter(n => n % 4 === 0), halves = opts.filter(n => n % 2 === 0);
    const best = pick(opts);
    // Usa compases completos si quedan a menos de 0.6 s del valor pedido
    if (bars.length && Math.abs(pick(bars) * p - target) < 0.6) return pick(bars);
    if (halves.length && Math.abs(pick(halves) * p - target) < 0.4) return pick(halves);
    return best;
}
const overlapSec = () => overlapBeats() * commonBeat();

// ===== VOLUMEN IGUALADO =====
// Ambas pistas se llevan al promedio de sus volúmenes percibidos
function updateGains() {
    const [A, B] = decks;
    if (A && B) {
        const ref = Math.sqrt(A.loud * B.loud);
        A.gain = Math.min(4, ref / A.loud);
        B.gain = Math.min(4, ref / B.loud);
    } else {
        decks.forEach(d => d && (d.gain = 1));
    }
}

// ===== CARACTERÍSTICAS POR BEAT (para elegir el mejor punto) =====
function beatFeat(d) {
    const key = `${d.bpm}|${d.offset}`;
    if (d.bf && d.bf.key === key) return d.bf;
    const { env, fps, midMS, fullMS } = d.feat;
    const p = beatLen(d), pf = p * fps, nF = env.length;
    const on = [], off = [], mid = [], full = [];
    const maxAround = (c, r) => {
        let m = 0;
        for (let j = Math.max(0, c - r); j <= Math.min(nF - 1, c + r); j++) m = Math.max(m, env[j]);
        return m;
    };
    for (let k = 0; ; k++) {
        const t = d.offset + k * p;
        const fi = Math.round(t * fps);
        if (fi + pf >= nF) break;
        on.push(maxAround(fi, 2));
        off.push(maxAround(Math.round((t + p / 2) * fps), 1));
        let sm = 0, sf = 0, c = 0;
        for (let j = fi; j < fi + pf; j++, c++) { sm += midMS[j]; sf += fullMS[j]; }
        mid.push(Math.log(1e-6 + sm / c));
        full.push(Math.log(1e-6 + sf / c));
    }
    d.bf = { key, n: on.length, on, off, mid, full };
    return d.bf;
}

// Busca, cerca de la sugerencia, el beat donde la mezcla sonará más limpia:
//  · ritmo claro durante el traslapo (golpes marcados, contratiempos suaves)
//  · poca voz/melodía en el traslapo (menos choque entre canciones)
//  · inicio de frase (cambio de energía): A suele "bajar", B suele "arrancar"
//  · golpe fuerte en el beat de entrada, sin alejarse mucho de la sugerencia
function choosePoint(i) {
    const d = decks[i];
    if (!d) return;
    if (!$('auto').checked || !decks[0] || !decks[1]) { d.final = d.cue; return; }
    if (d.struct) { d.final = snapBar(d, d.cue); return; }   // respeta las frases de la canción
    const bf = beatFeat(d);
    const p = beatLen(d);
    const fadeDeck = overlapSec() * (i === 0 ? syncInfo().sA : syncInfo().sB); // traslapo en tiempo de la pista
    const nb = Math.max(1, Math.round(fadeDeck / p));
    const ks = Math.round((d.cue - d.offset) / p);
    const R = Math.max(2, Math.min(12, Math.floor(6 / p)));
    const FLOOR = Math.log(1e-6);
    const win = (arr, a, b, empty = 0) => {
        a = Math.max(0, a); b = Math.min(bf.n, b);
        if (b <= a) return empty;
        let s = 0;
        for (let j = a; j < b; j++) s += arr[j];
        return s / (b - a);
    };
    const C = [];
    for (let k = ks - R; k <= ks + R; k++) {
        if (k < 0 || k + nb >= bf.n) continue;
        const before = win(bf.full, k - 8, k, FLOOR), after = win(bf.full, k, k + 8, FLOOR);
        C.push({
            k,
            clarity: win(bf.on, k, k + nb) - win(bf.off, k, k + nb),
            density: win(bf.mid, k, k + nb),
            change: i === 0 ? before - after : Math.abs(after - before),
            down: bf.on[k] - (win(bf.on, k - 2, k) + win(bf.on, k + 1, k + 3)) / 2,
            dist: Math.abs(k - ks) / R,
        });
    }
    if (!C.length) { d.final = d.cue; return; }
    const z = f => {
        const v = C.map(c => c[f]);
        const m = v.reduce((a, b) => a + b, 0) / v.length;
        const sd = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length) || 1;
        C.forEach(c => c['z_' + f] = (c[f] - m) / sd);
    };
    ['clarity', 'density', 'change', 'down'].forEach(z);
    let best = C[0], bestS = -Infinity;
    for (const c of C) {
        const s = c.z_clarity - 0.8 * c.z_density + c.z_change + 0.5 * c.z_down - 1.5 * c.dist;
        if (s > bestS) { bestS = s; best = c; }
    }
    d.final = d.offset + best.k * p;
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
        status(`Analizando ${file.name} (BPM, volumen, estructura)…`, 'busy');
        await wait(30); // deja que la pantalla se actualice antes del cálculo
        const res = BPM.analyze(buffer);
        const d = {
            buffer, name: file.name, duration: buffer.duration,
            bpm: res.bpm, offset: res.offset, feat: res.features,
            loud: Math.max(1e-4, BPM.loudness(res.features)), gain: 1,
            cue: 0, final: 0, wave: null,
        };
        status(`Buscando coros e intro de ${file.name}…`, 'busy');
        await wait(30);
        runStructure(d);
        // Punto inicial: A → final del 2.º coro; B → intro movido (si no hay estructura: 75 % / primer beat)
        const sp = structPoint(i, d);
        d.cue = sp != null ? sp : snap(d, i === 0 ? d.duration * 0.75 : d.offset);
        d.final = d.cue;
        decks[i] = d;
        el.querySelector('.deck-body').hidden = false;
        updateGains();
        refreshAll();
        status(`✅ ${file.name}: ${d.bpm.toFixed(2)} BPM`);
    } catch (e) {
        console.error(e);
        el.querySelector('.info').textContent = 'Sin cargar';
        status('❌ No se pudo leer ese archivo de audio', 'error');
    }
}

// Cambia el BPM y recalcula con precisión dónde caen los beats
function setBpm(i, v) {
    const d = decks[i];
    if (!d || !(v >= 40 && v <= 250)) return;
    const r = BPM.refine(d.feat, v);
    d.bpm = r.bpm;
    d.offset = r.offset;
    runStructure(d);
    d.cue = snap(d, d.cue);
    refreshAll();
    status(`BPM de la Pista ${i ? 'B' : 'A'}: ${d.bpm.toFixed(2)}`);
}

// Tap tempo: toca al ritmo (mínimo 4 toques); al dejar de tocar se aplica
const taps = [[], []], tapTimer = [null, null];
function tap(i, btn) {
    if (!decks[i]) return;
    const now = performance.now();
    const t = taps[i];
    if (t.length && now - t[t.length - 1] > 2000) t.length = 0;
    t.push(now);
    clearTimeout(tapTimer[i]);
    if (t.length < 4) { btn.textContent = `👆 ${t.length}…`; return; }
    const iv = t.slice(1).map((x, k) => x - t[k]).sort((a, b) => a - b);
    const bpm = 60000 / iv[Math.floor(iv.length / 2)];
    btn.textContent = `👆 ${bpm.toFixed(1)}`;
    tapTimer[i] = setTimeout(() => {
        t.length = 0;
        btn.textContent = '👆 Tap';
        setBpm(i, bpm);
    }, 1200);
}

// Metrónomo: clics sobre la rejilla de beats mientras suena la pista
function scheduleClicks(i) {
    const d = decks[i];
    if (!live || live.deck !== i || !deckEl(i).querySelector('.metro').checked) return;
    const p = beatLen(d), now = audioCtx.currentTime;
    const toCtx = t => live.startAt + (t - live.offset);
    if (live.nextK == null) live.nextK = Math.ceil((live.offset + Math.max(0, now - live.startAt) - d.offset) / p);
    const kRef = barRefK(d);
    for (;;) {
        const t = d.offset + live.nextK * p, when = toCtx(t);
        if (when > now + 0.25) break;
        live.nextK++;
        if (when < now) continue;
        const accent = ((live.nextK - 1 - kRef) % 4 + 4) % 4 === 0;
        const o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.frequency.value = accent ? 1760 : 1100;
        g.gain.setValueAtTime(0.5, when);
        g.gain.exponentialRampToValueAtTime(0.001, when + 0.04);
        o.connect(g).connect(audioCtx.destination);
        o.start(when); o.stop(when + 0.05);
    }
}

function setCue(i, t) {
    const d = decks[i];
    d.cue = snap(d, Math.max(0, Math.min(d.duration, t)));
    scheduleRefresh();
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
    return overlapSec() * (i === 0 ? syncInfo().sA : syncInfo().sB);
}

// Línea verde (sugerencia) con "asa" para arrastrar
function drawCueLine(g, x, h, dpr) {
    g.fillStyle = LINE;
    g.fillRect(x - 1.5 * dpr, 0, 3 * dpr, h);
    g.beginPath();
    g.moveTo(x - 7 * dpr, 0); g.lineTo(x + 7 * dpr, 0); g.lineTo(x, 9 * dpr);
    g.closePath(); g.fill();
    g.beginPath();
    g.moveTo(x - 7 * dpr, h); g.lineTo(x + 7 * dpr, h); g.lineTo(x, h - 9 * dpr);
    g.closePath(); g.fill();
}
// Cabezal de reproducción (amarillo)
const HEAD = '#ffd23f';
function drawPlayhead(g, x, h, dpr) {
    g.fillStyle = HEAD;
    g.fillRect(x - dpr, 0, 2 * dpr, h);
    g.beginPath();
    g.arc(x, h / 2, 4 * dpr, 0, 2 * Math.PI);
    g.fill();
}
// Posición actual de la pista i (o null si no está sonando)
function livePos(i) {
    if (!live || live.deck !== i) return null;
    const lat = audioCtx.outputLatency || audioCtx.baseLatency || 0;
    return Math.max(0, Math.min(decks[i].duration, live.offset + audioCtx.currentTime - live.startAt - lat));
}

// Línea blanca punteada (punto elegido por el sistema)
function drawFinalLine(g, x, h, dpr) {
    g.save();
    g.strokeStyle = '#fff';
    g.lineWidth = 2 * dpr;
    g.setLineDash([5 * dpr, 4 * dpr]);
    g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke();
    g.restore();
}

// Coros detectados: franja amarilla arriba con C1, C2, C3…; intro movido: marca ▸
function drawSections(g, d, w, h, dpr) {
    if (!d.struct) return;
    g.font = `bold ${9 * dpr}px sans-serif`;
    d.struct.choruses.forEach((c, n) => {
        const x0 = c.t0 / d.duration * w, x1 = c.t1 / d.duration * w;
        g.fillStyle = n === 1 ? 'rgba(255,210,63,0.95)' : 'rgba(255,210,63,0.55)';
        g.fillRect(x0, 0, x1 - x0, 10 * dpr);
        g.fillStyle = '#222';
        g.fillText('C' + (n + 1), x0 + 2 * dpr, 8.5 * dpr);
    });
    const xi = d.struct.inPoint / d.duration * w;
    g.fillStyle = 'rgba(46,204,113,0.9)';
    g.beginPath(); g.moveTo(xi, h - 10 * dpr); g.lineTo(xi + 8 * dpr, h - 5 * dpr); g.lineTo(xi, h); g.fill();
}

function drawOverview(i) {
    const d = decks[i], c = deckEl(i).querySelector('.overview');
    const { w, h, dpr } = fitCanvas(c);
    if (!w || !h) return; // vista oculta (modo Live)
    const g = c.getContext('2d');
    if (!d.wave || d.wave.width !== w || d.wave.height !== h) {
        d.wave = document.createElement('canvas');
        d.wave.width = w; d.wave.height = h;
        const wg = d.wave.getContext('2d');
        wg.fillStyle = '#000'; wg.fillRect(0, 0, w, h);
        drawWave(wg, d.buffer.getChannelData(0), 0, d.buffer.length, w, h, COLORS[i]);
    }
    g.drawImage(d.wave, 0, 0);
    drawSections(g, d, w, h, dpr);
    const xf = d.final / d.duration * w;
    const span = transitionSpan(i) / d.duration * w;
    if (span) {
        g.fillStyle = 'rgba(255,255,255,0.18)';
        g.fillRect(xf, 0, Math.max(span, 2 * dpr), h);
    }
    if (Math.abs(d.final - d.cue) > 0.01) drawFinalLine(g, xf, h, dpr);
    drawCueLine(g, d.cue / d.duration * w, h, dpr);
    const pos = livePos(i);
    if (pos != null) drawPlayhead(g, pos / d.duration * w, h, dpr);
}

const ZOOM_WIN = 12; // segundos visibles en el zoom
const dragWin = [null, null]; // ventana congelada mientras se arrastra
function zoomRange(i) {
    if (dragWin[i]) return dragWin[i];
    const pos = livePos(i);
    if (pos != null) return [pos - ZOOM_WIN / 3, pos + 2 * ZOOM_WIN / 3]; // el zoom sigue a la canción
    const d = decks[i];
    return [d.cue - ZOOM_WIN / 2, d.cue + ZOOM_WIN / 2];
}

function drawZoom(i) {
    const d = decks[i], c = deckEl(i).querySelector('.zoom');
    const { w, h, dpr } = fitCanvas(c);
    if (!w || !h) return;
    const g = c.getContext('2d');
    g.fillStyle = '#000';
    g.fillRect(0, 0, w, h);
    const [t0, t1] = zoomRange(i);
    const sr = d.buffer.sampleRate;
    const toX = t => (t - t0) / (t1 - t0) * w;
    // Zona de traslapo
    const span = transitionSpan(i);
    if (span) {
        g.fillStyle = 'rgba(255,255,255,0.12)';
        g.fillRect(toX(d.final), 0, toX(d.final + span) - toX(d.final), h);
    }
    // Onda (solo la parte que existe)
    const a = Math.max(0, t0), b = Math.min(d.duration, t1);
    const xa = Math.floor(toX(a)), xb = Math.ceil(toX(b));
    g.save();
    g.translate(xa, 0);
    drawWave(g, d.buffer.getChannelData(0), Math.floor(a * sr), Math.floor(b * sr), xb - xa, h, COLORS[i] + 'b0');
    g.restore();
    // Rejilla de beats: el punto elegido es el "1"
    const p = beatLen(d);
    const kRef = barRefK(d);
    g.font = `${11 * dpr}px monospace`;
    for (let k = Math.ceil((t0 - d.offset) / p); d.offset + k * p <= t1; k++) {
        const t = d.offset + k * p;
        if (t < 0) continue;
        const rel = ((k - kRef) % 4 + 4) % 4;
        const x = toX(t);
        g.fillStyle = rel === 0 ? 'rgba(255,255,255,0.7)' : 'rgba(255,255,255,0.18)';
        g.fillRect(x - (rel === 0 ? dpr : dpr / 2), 0, rel === 0 ? 2 * dpr : dpr, h);
        if (rel === 0) g.fillText('1', x + 3 * dpr, h - 4 * dpr);
    }
    if (Math.abs(d.final - d.cue) > 0.01) drawFinalLine(g, toX(d.final), h, dpr);
    drawCueLine(g, toX(d.cue), h, dpr);
    const pos = livePos(i);
    if (pos != null) drawPlayhead(g, toX(pos), h, dpr);
}

function refreshDeck(i) {
    const d = decks[i];
    if (!d) return;
    const el = deckEl(i);
    el.querySelector('.bpm').value = d.bpm.toFixed(2);
    el.querySelector('.cue-time').textContent = fmt(d.cue);
    el.querySelector('.info').textContent = `${d.name} · ${fmt(d.duration)}` +
        (decks[0] && decks[1] ? ` · volumen ${dB(d.gain)}` : '');
    const si = el.querySelector('.struct-info');
    if (d.struct) {
        const ch = d.struct.choruses.map(c => fmt(c.t0).slice(0, -3)).join(', ');
        si.textContent = d.struct.method === 'coro'
            ? `Coros (C): ${ch} · ${i === 0 ? 'salida al final del 2.º coro: ' + fmt(d.struct.outPoint).slice(0, -3) : 'intro movido (▸): ' + fmt(d.struct.inPoint).slice(0, -3)}`
            : (i === 0 ? `No encontré un 2.º coro claro: salida en un final de frase (${fmt(d.struct.outPoint).slice(0, -3)})`
                       : `Intro movido (▸): ${fmt(d.struct.inPoint).slice(0, -3)}`);
    } else si.textContent = '';
    const fi = el.querySelector('.final-info');
    if (decks[0] && decks[1] && $('auto').checked && d.struct) {
        const isStruct = Math.abs(d.final - structPoint(i, d)) < 0.05;
        fi.textContent = isStruct
            ? `✔ Punto de mezcla: ${fmt(d.final)} (${i === 0 ? 'final del 2.º coro' : 'intro movido'})`
            : `➜ Punto de mezcla: ${fmt(d.final)} (inicio de compás más cercano a tu línea)`;
    } else if (decks[0] && decks[1] && $('auto').checked) {
        const nb = Math.round((d.final - d.cue) / beatLen(d));
        fi.textContent = nb === 0
            ? `✔ Tu sugerencia ya es el punto más limpio (${fmt(d.final)})`
            : `➜ Punto elegido: ${fmt(d.final)} (${Math.abs(nb)} beat${Math.abs(nb) > 1 ? 's' : ''} ${nb > 0 ? 'después' : 'antes'} de tu sugerencia)`;
    } else {
        fi.textContent = decks[0] && decks[1] ? `Punto exacto: ${fmt(d.cue)}` : '';
    }
    drawOverview(i);
    drawZoom(i);
}

function refreshAll() {
    [0, 1].forEach(choosePoint);
    updateMixPanel();
    [0, 1].forEach(refreshDeck);
    clearPreviews();
}

let rafPending = false;
function scheduleRefresh() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => { rafPending = false; refreshAll(); });
}

function updateMixPanel() {
    const ready = decks[0] && decks[1];
    $('mixPanel').hidden = !ready;
    if (!ready) return;
    const { sA, sB, T } = syncInfo();
    const pc = x => `${x >= 1 ? '+' : ''}${((x - 1) * 100).toFixed(1)} %`;
    const info = $('syncInfo');
    info.innerHTML = `Tempo en la mezcla: <b>${T.toFixed(1)} BPM</b><br>` +
        `A: ${decks[0].bpm.toFixed(1)} → ${(decks[0].bpm * sA).toFixed(1)} (${pc(sA)}) · ` +
        `B: ${decks[1].bpm.toFixed(1)} → ${(decks[1].bpm * sB).toFixed(1)} (${pc(sB)})<br>` +
        `Después del traslapo, B vuelve poco a poco a su velocidad normal.`;
    const big = Math.abs(sA - 1) > 0.08;
    info.classList.toggle('warn', big);
    if (big) info.innerHTML += '<br>⚠️ Tempos muy distintos: el tono cambiará notablemente durante la mezcla.';
    if (recommendedStyle() === 'cut') info.innerHTML += '<br>✂️ Con esta diferencia de tempo te recomiendo el <b>corte en el compás</b>: cada canción conserva su tempo y tono.';
    $('overlapVal').textContent = `${overlapSec().toFixed(1)} s (${overlapBeats()} beats)`;
}

// ===== REPRODUCCIÓN EN VIVO =====
function stopLive() {
    if (!live) return;
    const l = live;
    live = null;
    try { l.src.stop(); } catch (e) {}
    l.onStop && l.onStop();
}

function play(buffer, offset, onStop, onTick, gain = 1, deck = null) {
    ctx();
    stopLive();
    const src = audioCtx.createBufferSource();
    src.buffer = buffer;
    const g = audioCtx.createGain();
    g.gain.value = gain;
    src.connect(g).connect(audioCtx.destination);
    const startAt = audioCtx.currentTime;
    src.start(0, offset);
    const me = { src, onStop, deck, offset, startAt };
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
    document.querySelectorAll('.listen').forEach(b => b.textContent = '▶ Escuchar');
    document.querySelectorAll('.preview .play').forEach(b => b.textContent = '▶ Preview');
}

// ===== MOTOR DE MEZCLA (render offline: rápido y exacto) =====
async function renderMix(style, full) {
    const A = decks[0], B = decks[1];
    const cut = style === 'cut';
    let { sA, sB } = syncInfo();
    if (cut) { sA = 1; sB = 1; }                 // en el corte nadie cambia de tempo
    const sr = 44100;
    const beat = commonBeat();                 // beat durante el traslapo
    const barA = 4 * beatLen(A), barB = 4 * beatLen(B), bar = 4 * beat;
    const phase = +$('phase').value / 1000;
    const cueA = A.final, cueB = B.final;

    // --- A: suena normal y en los últimos compases antes del traslapo cambia poco a poco a sA ---
    let lead = full ? cueA : Math.min(cueA, 4 * barA);          // tiempo de render antes del traslapo
    let rampA = cut ? 0 : Math.min(lead, 8 * barA);
    let advA = (lead - rampA) + rampA * (1 + sA) / 2;            // cuánto avanza A en ese tiempo
    if (advA > cueA) { const k = cueA / advA; lead *= k; rampA *= k; advA = cueA; }
    const tMix = lead;                                           // inicio del traslapo en el render

    // --- B: entra a sB y después del traslapo vuelve poco a poco a 1 ---
    const remB = B.duration - cueB;                              // audio de B disponible
    const fade = cut ? 0.02 : Math.min(overlapSec(), remB / sB);
    const rampB = 8 * barB;
    let afterB;                                                  // tiempo de render que dura B tras el traslapo
    const left = remB - fade * sB, rampUse = rampB * (sB + 1) / 2;
    if (left <= 0) afterB = 0;
    else if (left <= rampUse) afterB = left / ((sB + 1) / 2);
    else afterB = rampB + (left - rampUse);
    const tail = full ? afterB : Math.min((cut ? 8 : 4) * bar, afterB);
    const total = tMix + fade + Math.max(0, tail);

    const oc = new OfflineAudioContext(2, Math.ceil(total * sr), sr);

    // Salida: ganancia + limitador para que no sature
    const master = oc.createGain();
    master.gain.value = 0.9;
    const lim = oc.createDynamicsCompressor();
    lim.threshold.value = -2; lim.knee.value = 0; lim.ratio.value = 20;
    lim.attack.value = 0.002; lim.release.value = 0.15;
    master.connect(lim).connect(oc.destination);

    const chain = d => {
        const src = oc.createBufferSource();
        src.buffer = d.buffer;
        const norm = oc.createGain();           // igualación de volumen
        norm.gain.value = d.gain;
        const eq = oc.createBiquadFilter();
        eq.type = 'lowshelf'; eq.frequency.value = 180; eq.gain.value = 0;
        const g = oc.createGain();
        src.connect(norm).connect(eq).connect(g).connect(master);
        return { src, eq, g };
    };
    const a = chain(A), b = chain(B);

    a.src.playbackRate.value = 1;
    if (rampA > 0) {
        a.src.playbackRate.setValueAtTime(1, tMix - rampA);
        a.src.playbackRate.linearRampToValueAtTime(sA, tMix);
    } else a.src.playbackRate.value = sA;
    a.src.start(0, cueA - advA);

    const tEnd = tMix + fade;
    b.src.playbackRate.value = sB;
    b.src.playbackRate.setValueAtTime(sB, tEnd);
    b.src.playbackRate.linearRampToValueAtTime(1, tEnd + rampB);
    let bOff = cueB - phase * sB, bWhen = tMix;
    if (bOff < 0) { bWhen += -bOff / sB; bOff = 0; }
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

    if (cut) {
        // A se corta al cerrar el compás (microfundido de 20 ms para evitar el "clic"); B entra en el "1"
        a.g.gain.setValueAtTime(1, tMix - 0.02);
        a.g.gain.linearRampToValueAtTime(0, tMix);
        b.g.gain.setValueAtTime(0, tMix);
        b.g.gain.linearRampToValueAtTime(1, tMix + 0.005);
    } else if (style === 'suave') {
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
    if (previewSet.length && live && live.deck === null) stopLive();
    previewSet = [];
    $('previews').innerHTML = '';
}

async function generatePreviews() {
    ctx();
    stopLive();
    clearPreviews();
    $('btnRender').disabled = true;
    try {
        const rec = recommendedStyle();
        const order = [...STYLES].sort((x, y) => (y.id === rec) - (x.id === rec))
            .map(st => st.id === rec ? { ...st, name: st.name + ' ⭐ recomendado' } : st);
        for (const st of order) {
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
            // Rojo (A) → morado (traslapo) → azul (B)
            const x1 = r.tMix / r.total * w, x2 = (r.tMix + r.fade) / r.total * w;
            const grad = ig.createLinearGradient(x1, 0, x2, 0);
            grad.addColorStop(0, COLORS[0]);
            grad.addColorStop(1, COLORS[1]);
            ig.fillStyle = 'rgba(255,255,255,0.12)';
            ig.fillRect(x1, 0, x2 - x1, h);
            drawWave(ig, r.buffer.getChannelData(0), 0, r.buffer.length, w, h, grad);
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

// ===== ESCUCHAR UNA PISTA (con cabezal de avance) =====
function startDeckPlay(i, from) {
    const d = decks[i]; if (!d) return;
    const el = deckEl(i);
    stopLive(); // cerrar antes la reproducción anterior (su cierre reinicia los botones)
    resetListenButtons();
    el.querySelector('.listen').textContent = '⏹ Detener';
    el.querySelector('.mark').disabled = false;
    const t = el.querySelector('.play-time');
    play(d.buffer, Math.max(0, Math.min(d.duration - 0.05, from)), () => {
        el.querySelector('.listen').textContent = '▶ Escuchar';
        el.querySelector('.mark').disabled = true;
        t.textContent = 'Toca ▶ Escuchar y marca el punto mientras suena';
        drawOverview(i); drawZoom(i);
    }, () => {
        const pos = livePos(i);
        if (pos == null) return;
        t.textContent = `▶ ${fmt(pos)}`;
        scheduleClicks(i);
        drawOverview(i); drawZoom(i);
    }, d.gain, i);
}

// Si la pista sonaba al empezar a arrastrar, sigue sonando desde la nueva línea verde
function pauseForDrag(i) {
    const was = !!(live && live.deck === i);
    stopLive();
    return was;
}

// ===== EVENTOS =====
// Arrastre de la línea verde en la vista general (sigue al dedo)
function bindOverviewDrag(i, canvas) {
    let dragging = false, wasPlaying = false;
    const at = e => {
        const d = decks[i]; if (!d) return;
        const r = canvas.getBoundingClientRect();
        setCue(i, (e.clientX - r.left) / r.width * d.duration);
    };
    canvas.addEventListener('pointerdown', e => {
        if (!decks[i]) return;
        dragging = true;
        canvas.setPointerCapture(e.pointerId);
        wasPlaying = pauseForDrag(i);
        at(e);
    });
    canvas.addEventListener('pointermove', e => dragging && at(e));
    const end = () => {
        if (dragging && wasPlaying) startDeckPlay(i, decks[i].cue);
        dragging = false; wasPlaying = false;
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
}

// Arrastre en el zoom: la ventana queda fija mientras deslizas; un toque sin arrastrar salta al punto
function bindZoomDrag(i, canvas) {
    let start = null;
    canvas.addEventListener('pointerdown', e => {
        const d = decks[i]; if (!d) return;
        canvas.setPointerCapture(e.pointerId);
        dragWin[i] = zoomRange(i);
        const wasPlaying = pauseForDrag(i);
        start = { x: e.clientX, cue: d.cue, moved: false, wasPlaying };
    });
    canvas.addEventListener('pointermove', e => {
        if (!start) return;
        const r = canvas.getBoundingClientRect();
        const [t0, t1] = dragWin[i];
        const dx = e.clientX - start.x;
        if (Math.abs(dx) > 4) start.moved = true;
        if (start.moved) setCue(i, start.cue + dx / r.width * (t1 - t0));
    });
    const end = e => {
        if (!start) return;
        if (!start.moved && e.type === 'pointerup') {
            const r = canvas.getBoundingClientRect();
            const [t0, t1] = dragWin[i];
            setCue(i, t0 + (e.clientX - r.left) / r.width * (t1 - t0));
        }
        const resume = start.wasPlaying;
        start = null;
        dragWin[i] = null;
        scheduleRefresh();
        if (resume) startDeckPlay(i, decks[i].cue);
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
}

document.querySelectorAll('.deck').forEach(el => {
    const i = +el.dataset.deck;
    el.querySelector('input[type=file]').addEventListener('change', e => {
        const f = e.target.files[0];
        if (f) loadDeck(i, f);
        e.target.value = '';
    });
    el.querySelector('.bpm').addEventListener('change', e => setBpm(i, parseFloat(e.target.value)));
    const tapBtn = el.querySelector('.tap');
    tapBtn.addEventListener('pointerdown', e => { e.preventDefault(); tap(i, tapBtn); });
    el.querySelector('.metro').addEventListener('change', e => { if (!e.target.checked && live) live.nextK = null; });
    el.querySelectorAll('[data-bpm]').forEach(b =>
        b.addEventListener('click', () => decks[i] && setBpm(i, decks[i].bpm * +b.dataset.bpm)));
    el.querySelectorAll('[data-move]').forEach(b =>
        b.addEventListener('click', () => moveCue(i, +b.dataset.move)));

    el.querySelector('.struct-btn').addEventListener('click', () => {
        const d = decks[i]; if (!d) return;
        const sp = structPoint(i, d);
        if (sp == null) { status('No hay estructura detectada para esta canción'); return; }
        d.cue = sp; refreshAll();
    });
    bindOverviewDrag(i, el.querySelector('.overview'));
    bindZoomDrag(i, el.querySelector('.zoom'));

    el.querySelector('.listen').addEventListener('click', () => {
        if (!decks[i]) return;
        if (live && live.deck === i) { stopLive(); return; }
        startDeckPlay(i, decks[i].cue);
    });
    // Fija la línea verde donde va la canción, sin detenerla
    const markBtn = el.querySelector('.mark');
    markBtn.addEventListener('click', () => {
        const pos = livePos(i);
        if (pos == null) return;
        setCue(i, pos);
        markBtn.textContent = `✔ Marcado en ${fmt(decks[i].cue)}`;
        markBtn.classList.add('done');
        clearTimeout(markBtn._t);
        markBtn._t = setTimeout(() => {
            markBtn.textContent = '📍 Marcar punto de mezcla aquí';
            markBtn.classList.remove('done');
        }, 1500);
    });
    // Saltar 10 s atrás/adelante (no mueve la línea verde)
    el.querySelectorAll('.seek').forEach(b => b.addEventListener('click', () => {
        const d = decks[i]; if (!d) return;
        const pos = livePos(i);
        startDeckPlay(i, (pos != null ? pos : d.cue) + +b.dataset.seek);
    }));
});

$('overlap').addEventListener('input', () => refreshAll());
$('auto').addEventListener('change', () => refreshAll());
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
