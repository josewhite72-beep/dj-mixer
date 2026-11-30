// ===== DETECTOR DE BPM Y BEATGRID (Vanilla JS, sin librerías) =====
// 1) Envolvente de "golpes" (onsets) con énfasis en graves (bombo/bajo).
// 2) Autocorrelación → tempo aproximado.
// 3) Peine (comb) sobre toda la canción → BPM fino + posición del primer beat.
const BPM = (() => {
    const HOP = 256; // muestras por frame (~5.8 ms a 44.1 kHz)

    function onsetEnvelope(buffer) {
        const sr = buffer.sampleRate;
        const c0 = buffer.getChannelData(0);
        const c1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : c0;
        const a = 1 - Math.exp(-2 * Math.PI * 150 / sr);   // paso-bajo ~150 Hz (bombo/bajo)
        const aM1 = 1 - Math.exp(-2 * Math.PI * 300 / sr);  // banda media 300 Hz–3 kHz (voces/melodía)
        const aM2 = 1 - Math.exp(-2 * Math.PI * 3000 / sr);
        const frames = Math.floor(buffer.length / HOP);
        const low = new Float32Array(frames);
        const full = new Float32Array(frames);
        const lowMS = new Float32Array(frames), midMS = new Float32Array(frames), fullMS = new Float32Array(frames);
        let y1 = 0, y2 = 0, m1 = 0, m2 = 0, idx = 0;
        for (let f = 0; f < frames; f++) {
            let sl = 0, sf = 0, sm = 0;
            for (let k = 0; k < HOP; k++, idx++) {
                const x = (c0[idx] + c1[idx]) * 0.5;
                y1 += a * (x - y1);
                y2 += a * (y1 - y2);
                m1 += aM1 * (x - m1);
                m2 += aM2 * (x - m2);
                const mid = m2 - m1;
                sl += y2 * y2;
                sf += x * x;
                sm += mid * mid;
            }
            lowMS[f] = sl / HOP; midMS[f] = sm / HOP; fullMS[f] = sf / HOP;
            low[f] = Math.log(1e-6 + sl / HOP);
            full[f] = Math.log(1e-6 + sf / HOP);
        }
        // Diferencia rectificada (solo subidas de energía)
        const raw = new Float32Array(frames);
        for (let f = 1; f < frames; f++) {
            raw[f] = Math.max(0, low[f] - low[f - 1]) + 0.4 * Math.max(0, full[f] - full[f - 1]);
        }
        // Quitar media local (~0.25 s) y suavizar
        const W = Math.round(0.25 * sr / HOP);
        const o = new Float32Array(frames);
        let acc = 0;
        for (let f = 0; f < Math.min(frames, W); f++) acc += raw[f];
        for (let f = 0; f < frames; f++) {
            if (f + W < frames) acc += raw[f + W];
            if (f - W - 1 >= 0) acc -= raw[f - W - 1];
            const cnt = Math.min(frames - 1, f + W) - Math.max(0, f - W) + 1;
            o[f] = Math.max(0, raw[f] - acc / cnt);
        }
        const s = new Float32Array(frames);
        for (let f = 1; f < frames - 1; f++) s[f] = 0.25 * o[f - 1] + 0.5 * o[f] + 0.25 * o[f + 1];
        return { env: s, fps: sr / HOP, lowMS, midMS, fullMS };
    }

    // Puntaje de un período P (en frames): mejor fase, contraste beat vs contratiempo
    function comb(o, P) {
        const n = o.length;
        let best = -Infinity, bestPh = 0;
        const half = P / 2;
        for (let ph = 0; ph < P; ph += 1) {
            let on = 0, off = 0, cnt = 0;
            for (let t = ph; t < n - 1; t += P) {
                on += o[Math.round(t)];
                const j = Math.round(t + half);
                if (j < n) off += o[j];
                cnt++;
            }
            const sc = (on - 0.5 * off) / cnt;
            if (sc > best) { best = sc; bestPh = ph; }
        }
        return { score: best, phase: bestPh };
    }

    function analyze(buffer, { min = 80, max = 180 } = {}) {
        const feat = onsetEnvelope(buffer);
        const { env: o, fps } = feat;
        const n = o.length;
        const toBpm = L => 60 * fps / L;

        // --- Tempo aproximado por autocorrelación ---
        const Lmin = Math.floor(60 * fps / 220), Lmax = Math.ceil(60 * fps / 50);
        const ac = new Float32Array(Lmax + 2);
        for (let L = Lmin - 1; L <= Lmax + 1; L++) {
            let s = 0;
            for (let i = 0; i + L < n; i++) s += o[i] * o[i + L];
            ac[L] = s / (n - L);
        }
        let bestL = Lmin, bestS = -Infinity;
        for (let L = Lmin; L <= Lmax; L++) {
            const b = toBpm(L);
            const prior = Math.exp(-0.5 * Math.pow(Math.log2(b / 120) / 0.9, 2));
            const s = ac[L] * prior;
            if (s > bestS && ac[L] >= ac[L - 1] && ac[L] >= ac[L + 1]) { bestS = s; bestL = L; }
        }
        // Interpolación parabólica del pico
        const y0 = ac[bestL - 1], y1 = ac[bestL], y2 = ac[bestL + 1];
        const den = y0 - 2 * y1 + y2;
        const Lf = bestL + (den !== 0 ? 0.5 * (y0 - y2) / den : 0);
        let bpm = toBpm(Lf);
        while (bpm < min) bpm *= 2;
        while (bpm >= max) bpm /= 2;

        const r = refine(feat, bpm);
        return { ...r, features: feat };
    }

    // Afina un BPM aproximado (detectado, escrito o marcado con Tap) y calcula dónde cae el primer beat
    function refine(feat, guess, span = 0.02) {
        const { env: o, fps } = feat;
        const search = (center, sp, step) => {
            let best = { score: -Infinity };
            for (let b = center - sp; b <= center + sp + 1e-9; b += step) {
                const r = comb(o, 60 * fps / b);
                if (r.score > best.score) best = { ...r, bpm: b };
            }
            return best;
        };
        let r = search(guess, guess * span, 0.02);
        r = search(r.bpm, 0.03, 0.002);
        const period = 60 / r.bpm;
        const offset = ((r.phase + 0.5) / fps) % period;
        return { bpm: Math.round(r.bpm * 100) / 100, offset, confidence: r.score };
    }

    // Volumen percibido aproximado (RMS con compuerta relativa, graves atenuados, bloques de 0.4 s)
    function loudness(feat) {
        const B = Math.max(1, Math.round(0.4 * feat.fps));
        const blocks = [];
        for (let i = 0; i + B <= feat.fullMS.length; i += B) {
            let e = 0;
            for (let j = i; j < i + B; j++) e += Math.max(0, feat.fullMS[j] - 0.5 * feat.lowMS[j]);
            blocks.push(e / B);
        }
        const loud = blocks.filter(e => e > 1e-7);
        if (!loud.length) return 0;
        const mean = loud.reduce((x, y) => x + y, 0) / loud.length;
        const gated = loud.filter(e => e > mean / 10);
        return Math.sqrt(gated.reduce((x, y) => x + y, 0) / gated.length);
    }

    return { analyze, refine, loudness };
})();

if (typeof module !== 'undefined') module.exports = BPM;
