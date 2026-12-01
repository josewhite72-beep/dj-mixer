'use strict';
// ===== DETECTOR DE ESTRUCTURA (coros, intro movido y "1" del compás) =====
// 1) Por beat: huella de notas (cromagrama, 12 notas) y de timbre (8 bandas).
// 2) "1" del compás: donde más cambia la armonía y más fuerte golpea el bajo.
// 3) Secciones: cortes donde la música cambia (novedad en la matriz de similitud por compás).
// 4) Coro: el grupo de secciones que se repite y tiene más energía.
// 5) Salida = final del 2.º coro · Entrada = primer compás donde el ritmo entra y se mantiene.
const Structure = (() => {
    const N = 4096;

    // ---------- FFT (radix-2) ----------
    const fftTables = (() => {
        const rev = new Uint32Array(N), cos = new Float64Array(N / 2), sin = new Float64Array(N / 2);
        const bits = Math.log2(N);
        for (let i = 0; i < N; i++) {
            let r = 0;
            for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
            rev[i] = r;
        }
        for (let i = 0; i < N / 2; i++) { cos[i] = Math.cos(-2 * Math.PI * i / N); sin[i] = Math.sin(-2 * Math.PI * i / N); }
        const win = new Float64Array(N);
        for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
        return { rev, cos, sin, win };
    })();

    function magSpectrum(x, start, re, im, mag) {
        const { rev, cos, sin, win } = fftTables;
        for (let i = 0; i < N; i++) {
            const v = x[start + i] || 0;
            re[rev[i]] = v * win[i];
            im[rev[i]] = 0;
        }
        for (let size = 2; size <= N; size <<= 1) {
            const half = size >> 1, step = N / size;
            for (let i = 0; i < N; i += size) {
                for (let j = 0, k = 0; j < half; j++, k += step) {
                    const a = i + j, b = a + half;
                    const tr = re[b] * cos[k] - im[b] * sin[k];
                    const ti = re[b] * sin[k] + im[b] * cos[k];
                    re[b] = re[a] - tr; im[b] = im[a] - ti;
                    re[a] += tr; im[a] += ti;
                }
            }
        }
        for (let i = 0; i < N / 2; i++) mag[i] = Math.sqrt(re[i] * re[i] + im[i] * im[i]);
    }

    const norm = v => { let s = 0; for (const x of v) s += x * x; s = Math.sqrt(s) || 1; return v.map(x => x / s); };
    const cosSim = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
    const mean = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);
    const std = a => { const m = mean(a); return Math.sqrt(mean(a.map(x => (x - m) ** 2))) || 1; };
    const zs = a => { const m = mean(a), s = std(a); return a.map(x => (x - m) / s); };

    // ---------- Huellas por beat ----------
    function beatFeatures(buffer, bpm, offset) {
        const sr = buffer.sampleRate;
        const c0 = buffer.getChannelData(0);
        const c1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : c0;
        const p = 60 / bpm;
        const nBeats = Math.floor((buffer.duration - offset) / p);
        const re = new Float64Array(N), im = new Float64Array(N), mag = new Float64Array(N / 2);
        const mono = new Float32Array(N);
        // Mapa bin → nota y bin → banda de timbre
        const pc = new Int8Array(N / 2).fill(-1), band = new Int8Array(N / 2).fill(-1);
        const edges = [40, 100, 200, 400, 800, 1600, 3200, 6400, 12000];
        for (let k = 1; k < N / 2; k++) {
            const f = k * sr / N;
            if (f > 65 && f < 4200) pc[k] = ((Math.round(12 * Math.log2(f / 440) + 69) % 12) + 12) % 12;
            for (let b = 0; b < 8; b++) if (f >= edges[b] && f < edges[b + 1]) band[k] = b;
        }
        const chroma = [], timbre = [];
        for (let k = 0; k < nBeats; k++) {
            const ch = new Array(12).fill(0), tb = new Array(8).fill(0);
            for (const fr of [0.25, 0.75]) {
                const center = Math.round((offset + (k + fr) * p) * sr);
                const s0 = center - N / 2;
                for (let i = 0; i < N; i++) { const j = s0 + i; mono[i] = j >= 0 && j < c0.length ? (c0[j] + c1[j]) * 0.5 : 0; }
                magSpectrum(mono, 0, re, im, mag);
                for (let b = 1; b < N / 2; b++) {
                    const m = mag[b];
                    if (pc[b] >= 0) ch[pc[b]] += m;
                    if (band[b] >= 0) tb[band[b]] += m * m;
                }
            }
            chroma.push(norm(ch.map(v => Math.log(1 + v))));
            timbre.push(tb.map(v => Math.log(1e-9 + v)));
        }
        return { chroma, timbre, nBeats, p };
    }

    // Energía (log) de graves y total por intervalo de tiempo, desde las envolventes del detector de BPM
    function energyIn(feat, key, t0, t1) {
        const a = Math.max(0, Math.floor(t0 * feat.fps)), b = Math.min(feat[key].length, Math.ceil(t1 * feat.fps));
        if (b <= a) return Math.log(1e-6);
        let s = 0;
        for (let i = a; i < b; i++) s += feat[key][i];
        return Math.log(1e-6 + s / (b - a));
    }

    // ---------- "1" del compás ----------
    function findDownbeat(F, feat, offset) {
        const n = F.nBeats;
        const hchange = [0], low = [];
        for (let k = 1; k < n; k++) hchange.push(1 - cosSim(F.chroma[k - 1], F.chroma[k]));
        for (let k = 0; k < n; k++) {
            const t = offset + k * F.p;
            low.push(energyIn(feat, 'lowMS', t, t + 0.1) - energyIn(feat, 'lowMS', t - 0.1, t));
        }
        const zh = zs(hchange), zl = zs(low);
        let best = 0, bestS = -Infinity;
        const scores = [];
        for (let m = 0; m < 4; m++) {
            const idx = [];
            for (let k = m; k < n; k += 4) idx.push(k);
            const s = mean(idx.map(k => zh[k])) + 0.5 * mean(idx.map(k => zl[k]));
            scores.push(s);
            if (s > bestS) { bestS = s; best = m; }
        }
        const sorted = [...scores].sort((a, b) => b - a);
        return { m: best, confidence: sorted[0] - sorted[1] };
    }

    // ---------- Análisis completo ----------
    function analyze(buffer, res) {
        const { bpm, offset, features: feat } = res;
        const F = beatFeatures(buffer, bpm, offset);
        const { m, confidence: dbConf } = findDownbeat(F, feat, offset);
        const p = F.p, beatT = k => offset + k * p;

        // Compases
        const nBars = Math.floor((F.nBeats - m) / 4);
        const tz = F.timbre.length ? F.timbre[0].map((_, j) => zs(F.timbre.map(t => t[j]))) : [];
        const bars = [];
        for (let b = 0; b < nBars; b++) {
            const k0 = m + 4 * b;
            const ch = new Array(12).fill(0), tb = new Array(8).fill(0);
            for (let k = k0; k < k0 + 4; k++) {
                F.chroma[k].forEach((v, j) => ch[j] += v);
                tb.forEach((_, j) => tb[j] += tz[j][k] / 4);
            }
            const t0 = beatT(k0), t1 = beatT(k0 + 4);
            bars.push({
                t0, t1,
                chroma: norm(ch), timbre: tb,
                low: energyIn(feat, 'lowMS', t0, t1),
                full: energyIn(feat, 'fullMS', t0, t1),
                mid: energyIn(feat, 'midMS', t0, t1),
            });
        }
        const out = { downbeatBeat: m, downbeatConf: dbConf, bars, sections: [], choruses: [], inPoint: null, outPoint: null, method: 'none' };
        if (nBars < 16) return finish(out);

        // Vector por compás: armonía + timbre (+ energía) para comparar compases entre sí
        const fz = zs(bars.map(b => b.full));
        const mz = zs(bars.map(b => b.mid));     // medios: voz / melodía
        const vec = bars.map((b, i) => norm([...b.chroma.map(v => v * 1.0), ...norm(b.timbre).map(v => v * 0.6), fz[i] * 0.25, mz[i] * 0.25]));
        const S = vec.map(a => vec.map(b => cosSim(a, b)));

        // Novedad (núcleo de tablero de ajedrez, 4 compases por lado) + saltos de energía
        const K = 4, nov = new Array(nBars).fill(0);
        for (let i = K; i <= nBars - K; i++) {
            let s = 0;
            for (let a = -K; a < K; a++) for (let b = -K; b < K; b++) {
                const sign = (a < 0) === (b < 0) ? 1 : -1;
                s += sign * S[i + a][i + b];
            }
            const eJump = Math.abs(mean(fz.slice(i, i + K)) - mean(fz.slice(i - K, i)))
                        + Math.abs(mean(mz.slice(i, i + K)) - mean(mz.slice(i - K, i)));
            nov[i] = s / (4 * K * K) + 0.25 * eJump;
        }
        // Cortes: picos de novedad, mínimo 4 compases entre sí, preferencia por múltiplos de 4
        const nz = zs(nov);
        const cand = [];
        for (let i = K; i <= nBars - K; i++) {
            if (nz[i] > 0.3 && nz[i] >= (nz[i - 1] ?? -Infinity) && nz[i] >= (nz[i + 1] ?? -Infinity)) cand.push(i);
        }
        cand.sort((a, b) => nz[b] - nz[a]);
        const cuts = [];
        for (const c of cand) {
            let b = c;
            const r = b % 4;
            if (r === 1) b -= 1; else if (r === 3) b += 1;   // ajusta a frases de 4 compases
            if (b > 0 && b < nBars && cuts.every(x => Math.abs(x - b) >= 4)) cuts.push(b);
        }
        cuts.sort((a, b) => a - b);
        const bounds = [0, ...cuts, nBars];
        let secs = [];
        for (let i = 0; i < bounds.length - 1; i++) secs.push({ s: bounds[i], e: bounds[i + 1] });

        secs.forEach(x => { x.energy = mean(fz.slice(x.s, x.e)); x.midE = mean(mz.slice(x.s, x.e)); });
        // Similitud entre secciones (alineando desde el inicio de cada una)
        const secSim = (A, B) => {
            const L = Math.min(A.e - A.s, B.e - B.s);
            let s = 0;
            for (let t = 0; t < L; t++) s += S[A.s + t][B.s + t];
            return s / L;
        };
        const pairs = [];
        for (let i = 0; i < secs.length; i++) for (let j = i + 1; j < secs.length; j++) pairs.push(secSim(secs[i], secs[j]));
        const thr = Math.max(0.8, mean(pairs) + 0.5 * std(pairs));
        // Agrupar secciones parecidas
        let g = 0;
        secs.forEach(s => s.g = -1);
        for (let i = 0; i < secs.length; i++) {
            if (secs[i].g >= 0) continue;
            secs[i].g = g;
            for (let j = i + 1; j < secs.length; j++) {
                const A = secs[i], B = secs[j];
                // Mismo grupo solo si suenan parecido Y tienen energía y medios (voz) parecidos
                if (B.g < 0 && secSim(A, B) > thr && Math.abs(A.energy - B.energy) < 0.6 && Math.abs(A.midE - B.midE) < 0.6) B.g = g;
            }
            g++;
        }
        // Unir secciones vecinas del mismo grupo
        secs = secs.reduce((acc, s) => {
            const last = acc[acc.length - 1];
            if (last && last.g === s.g) { last.e = s.e; } else acc.push({ ...s });
            return acc;
        }, []);
        secs.forEach(s => {
            s.t0 = bars[s.s].t0; s.t1 = bars[s.e - 1].t1;
            s.energy = mean(fz.slice(s.s, s.e));
            s.midE = mean(mz.slice(s.s, s.e));
        });

        // Coro: grupo repetido (≥2 veces) con más energía; desempate por repeticiones
        const groups = {};
        secs.forEach(s => (groups[s.g] = groups[s.g] || []).push(s));
        let chorusG = null, bestScore = -Infinity;
        for (const [gid, list] of Object.entries(groups)) {
            if (list.length < 2) continue;
            const len = mean(list.map(s => s.e - s.s));
            if (len < 4) continue;
            const sc = mean(list.map(s => s.energy + 0.5 * s.midE)) + 0.25 * Math.min(list.length, 4) - (list[0].s === 0 ? 1 : 0);
            if (sc > bestScore) { bestScore = sc; chorusG = +gid; }
        }
        out.sections = secs.map(s => ({ t0: s.t0, t1: s.t1, group: s.g, bars: s.e - s.s }));
        if (chorusG !== null) {
            out.choruses = groups[chorusG].map(s => ({ t0: s.t0, t1: s.t1 }));
            secs.forEach(s => s.chorus = s.g === chorusG);
        }

        // ----- Entrada: primer compás donde el ritmo (graves) entra y se mantiene 4 compases -----
        const lows = bars.map(b => b.low);
        const ref = [...lows].sort((a, b) => a - b)[Math.floor(lows.length * 0.5)];
        let inBar = 0;
        for (let b = 0; b + 4 <= nBars && bars[b].t0 < buffer.duration * 0.4; b++) {
            if (lows.slice(b, b + 4).every(v => v > ref - 1.2)) { inBar = b; break; }
        }
        out.inPoint = bars[inBar].t0;

        // ----- Salida: final del 2.º coro (o plan B) -----
        if (out.choruses.length >= 2) {
            out.outPoint = out.choruses[1].t1;
            out.method = 'coro';
        } else {
            // Plan B: final de frase entre 2:30 y 3:00 (o 55–75 % si es corta) donde baja la energía
            const lo = Math.min(150, buffer.duration * 0.55), hi = Math.min(180, buffer.duration * 0.75);
            let best = null, bestDrop = -Infinity;
            for (let b = 4; b < nBars - 4; b += 4) {
                if (bars[b].t0 < lo || bars[b].t0 > hi) continue;
                const drop = mean(fz.slice(b - 4, b)) - mean(fz.slice(b, b + 4));
                if (drop > bestDrop) { bestDrop = drop; best = b; }
            }
            if (best === null) best = Math.min(nBars - 1, Math.round(nBars * 0.65 / 4) * 4);
            out.outPoint = bars[best].t0;
            out.method = 'respaldo';
        }
        return finish(out);
    }

    function finish(out) {
        if (out.inPoint == null && out.bars.length) out.inPoint = out.bars[0].t0;
        if (out.outPoint == null && out.bars.length) out.outPoint = out.bars[Math.floor(out.bars.length * 0.7)].t0;
        delete out.bars_vec;
        return out;
    }

    return { analyze };
})();

if (typeof module !== 'undefined') module.exports = Structure;
