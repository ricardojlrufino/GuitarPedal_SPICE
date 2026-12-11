// LiveSPICE Web — UI thread. The circuit engine (.NET WebAssembly) lives in worker.js.
const $ = (id) => document.getElementById(id);
import { initEditor } from './editor.js';
import { knobify } from './ui.js';
const SAMPLE_RATE = 48000;

// ───────────────────────── engine worker ─────────────────────────
let worker, workerReady, nextId = 1, pending = new Map(), onProgress = null;

function startWorker() {
    worker = new Worker('worker.js', { type: 'module' });
    workerReady = new Promise((resolve, reject) => {
        worker.onerror = (e) => { reject(new Error('Falha ao iniciar o worker: ' + (e.message || e))); };
        worker.onmessage = (e) => {
            const m = e.data;
            if (m.type === 'ready') return resolve();
            if (m.type === 'progress') return onProgress && onProgress(m.fraction);
            const p = pending.get(m.id);
            if (!p) return;
            pending.delete(m.id);
            m.type === 'error' ? p.reject(new Error(m.message)) : p.resolve(m);
        };
    });
}
function call(msg, transfer = []) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.postMessage({ ...msg, id }, transfer);
    });
}

// ───────────────────────── state ─────────────────────────
const S = {
    ctx: null, inBuf: null, outBuf: null,
    xml: null, info: null, pots: {},
    which: 'A', playing: false, offset: 0, startCtxTime: 0, startOffset: 0, src: null, gain: null,
    matchGain: 1, busy: false, ready: false, results: {}, outKind: null, native: false, abort: null,
};
const audioCtx = () => {
    if (!S.ctx) { S.ctx = new AudioContext({ sampleRate: SAMPLE_RATE }); S.gain = S.ctx.createGain(); S.gain.connect(S.ctx.destination); }
    if (S.ctx.state === 'suspended') S.ctx.resume();
    return S.ctx;
};
const fmtTime = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
const db = (x) => (20 * Math.log10(Math.max(x, 1e-9))).toFixed(1) + ' dBFS';
function showError(msg) { const e = $('error'); e.hidden = !msg; e.textContent = msg || ''; }

// ───────────────────────── circuits ─────────────────────────
async function loadCircuitList() {
    try {
        const list = await (await fetch('circuits/index.json')).json();
        const groups = {};
        for (const c of list) (groups[c.group] ||= []).push(c);
        const sel = $('circuitSelect');
        for (const [g, items] of Object.entries(groups)) {
            const og = document.createElement('optgroup'); og.label = g;
            for (const c of items) { const o = new Option(c.name, c.file); og.appendChild(o); }
            sel.appendChild(og);
        }
        const def = [...sel.options].find(o => /Bassman Preamp\+Tone/.test(o.text)) || sel.options[0];
        if (def) { sel.value = def.value; await selectCircuit(await (await fetch(def.value)).text()); }
    } catch (e) { $('circuitInfo').textContent = 'Lista de circuitos indisponível: ' + e.message; }
}

async function selectCircuit(xml) {
    S.xml = xml; S.info = null; S.pots = {};
    $('pots').innerHTML = ''; $('circuitInfo').textContent = 'analisando…';
    clearOutput(); updateButtons();
    try {
        await workerReady;
        const { info } = await call({ type: 'load', xml });
        S.info = info;
        $('circuitInfo').textContent = [info.name, `${info.inputs} entrada(s), ${info.outputs} saída(s)`].filter(Boolean).join(' · ');
        if (info.inputs !== 1 || info.outputs < 1) showError('Este circuito precisa de exatamente 1 componente Input e ao menos 1 Speaker.'); else showError('');
        for (const p of info.pots) {
            S.pots[p.name] = p.value;
            const r = document.createElement('input');
            Object.assign(r, { type: 'range', min: 0, max: 1, step: 0.01, value: p.value });
            $('pots').appendChild(r);
            knobify(r, { label: p.name, format: (v) => (v * 10).toFixed(1), title: `${p.name}${p.group ? ' (grupo ' + p.group + ')' : ''} — arraste, role o mouse ou use as setas · duplo clique restaura` });
            r.addEventListener('input', () => { S.pots[p.name] = +r.value; });
        }
    } catch (e) { $('circuitInfo').textContent = ''; showError('Não foi possível ler o circuito: ' + e.message); S.xml = null; }
    updateButtons();
}

// ───────────────────────── SVG export ─────────────────────────
async function exportSvg(xml, name) {
    await workerReady;
    const { svg } = await call({ type: 'svg', xml });
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    a.download = (name || 'schematic') + '.svg'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ───────────────────────── audio input ─────────────────────────
function setInput(audioBuffer, label) {
    const n = audioBuffer.length, mono = new Float32Array(n);
    for (let c = 0; c < audioBuffer.numberOfChannels; c++) {
        const d = audioBuffer.getChannelData(c);
        for (let i = 0; i < n; i++) mono[i] += d[i] / audioBuffer.numberOfChannels;
    }
    const buf = audioCtx().createBuffer(1, n, audioBuffer.sampleRate);
    buf.copyToChannel(mono, 0);
    S.inBuf = buf; stopPlayback(true); clearOutput();
    $('inputInfo').textContent = `${label} · ${fmtTime(buf.duration)} · ${buf.sampleRate} Hz`;
    S.which = 'A'; drawAll(); updateButtons();
}
async function decodeBlob(blob, label) {
    try { setInput(await audioCtx().decodeAudioData(await blob.arrayBuffer()), label); showError(''); }
    catch (e) { showError('Não foi possível decodificar o áudio: ' + e.message); }
}
$('audioFile').onchange = (e) => { const f = e.target.files[0]; if (f) decodeBlob(f, f.name); e.target.value = ''; };
for (const ev of ['dragenter', 'dragover']) addEventListener(ev, (e) => { e.preventDefault(); document.body.classList.add('dragging'); });
for (const ev of ['dragleave', 'drop']) addEventListener(ev, (e) => { e.preventDefault(); document.body.classList.remove('dragging'); });
addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) decodeBlob(f, f.name); });

$('demoBtn').onclick = () => setInput(makeDemo(), 'Sinal de teste');
function makeDemo() {   // plucked low-E style notes with harmonics, 4 s
    const ctx = audioCtx(), dur = 4, n = SAMPLE_RATE * dur, buf = ctx.createBuffer(1, n, SAMPLE_RATE), d = buf.getChannelData(0);
    const notes = [[0, 82.4], [1, 110], [2, 146.8], [3, 196]];
    for (const [t0, f] of notes) for (let i = Math.floor(t0 * SAMPLE_RATE); i < Math.min(n, (t0 + 1) * SAMPLE_RATE); i++) {
        const t = i / SAMPLE_RATE - t0, env = Math.exp(-3 * t) * Math.min(1, t * 200);
        let v = 0; for (let k = 1; k <= 6; k++) v += Math.sin(2 * Math.PI * f * k * t) / k;
        d[i] += 0.35 * env * v;
    }
    return buf;
}

// recording
let rec = null;
$('recBtn').onclick = async () => {
    if (rec) { rec.recorder.stop(); return; }
    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
        const chunks = [], recorder = new MediaRecorder(stream), t0 = performance.now();
        const tick = setInterval(() => $('inputInfo').textContent = `Gravando… ${((performance.now() - t0) / 1000).toFixed(1)} s`, 100);
        rec = { recorder };
        recorder.ondataavailable = (e) => chunks.push(e.data);
        recorder.onstop = async () => {
            clearInterval(tick); stream.getTracks().forEach(t => t.stop()); rec = null;
            $('recBtn').classList.remove('recording'); $('recBtn').textContent = '● Gravar';
            await decodeBlob(new Blob(chunks, { type: recorder.mimeType }), 'Gravação');
        };
        recorder.start(); $('recBtn').classList.add('recording'); $('recBtn').textContent = '■ Parar';
    } catch (e) { showError('Microfone indisponível: ' + e.message); }
};

// ───────────────────────── processing ─────────────────────────
function clearOutput() { S.outBuf = null; S.results = {}; renderComparison(); if (S.which === 'B') { stopPlayback(true); S.which = 'A'; } drawAll(); updateButtons(); }
function options() {
    return {
        sampleRate: S.inBuf.sampleRate, oversample: +$('oversample').value, iterations: +$('iterations').value,
        gainInDb: +$('gainIn').value, gainOutDb: +$('gainOut').value, pots: S.pots,
    };
}
// Runs one backend and resolves to {output: Float32Array, stats}.
const KIND_LABEL = { wasm: 'Navegador (WASM)', native: 'Python · .NET nativo' };
const bytesToB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
function b64ToF32(b64) { const bin = atob(b64), u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); return new Float32Array(u8.buffer); }

async function runWasm(fresh) {
    const f32 = S.inBuf.getChannelData(0), input = new Float64Array(f32.length);
    for (let i = 0; i < f32.length; i++) input[i] = f32[i];
    const m = await call({ type: 'process', xml: S.xml, options: { ...options(), fresh }, input }, [input.buffer]);
    return { output: m.output, stats: m.stats };
}
async function runNative() {
    const t0 = performance.now(), ac = new AbortController(); S.abort = ac;
    const f32 = S.inBuf.getChannelData(0);
    const res = await fetch('api/process', {
        method: 'POST', signal: ac.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ xml: S.xml, options: options(), input: bytesToB64(new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength)) }),
    });
    if (!res.ok) throw new Error('Backend nativo: HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200));
    const reader = res.body.getReader(), dec = new TextDecoder(); let buf = '', done = null;
    for (;;) {
        const { value, done: end } = await reader.read();
        if (value) buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
            if (!line) continue;
            const m = JSON.parse(line);
            if (m.type === 'progress') onProgress && onProgress(m.fraction);
            else if (m.type === 'error') throw new Error(m.message);
            else if (m.type === 'done') done = m;
        }
        if (end) break;
    }
    S.abort = null;
    if (!done) throw new Error('O backend nativo encerrou sem resultado.');
    const stats = done.stats; stats.totalSeconds = (performance.now() - t0) / 1000;
    return { output: b64ToF32(done.output), stats };
}

async function processNow(mode = 'selected') {
    if (!S.ready || !S.inBuf || !S.xml || S.busy) return;
    showError('');
    if (editor.isDirty() && !(await editor.apply())) return false;          // edits are applied automatically before simulating
    if (!S.xml) return false;
    S.busy = true; updateButtons(); stopPlayback(true);
    $('progress').hidden = false; $('cancelBtn').hidden = false; $('progress').value = 0;
    const kinds = mode === 'both' ? ['native', 'wasm'] : [$('backend').value];
    let ok = false;
    try {
        for (const kind of kinds) {
            const t0 = performance.now(), tag = mode === 'both' ? `[${KIND_LABEL[kind]}] ` : '';
            $('processInfo').textContent = tag + (kind === 'wasm' ? 'resolvendo o circuito…' : 'enviando ao backend nativo…');
            onProgress = (f) => { $('progress').value = f; $('processInfo').textContent = `${tag}simulando ${(f * 100).toFixed(0)}% · ${((performance.now() - t0) / 1000).toFixed(1)} s`; };
            const key = JSON.stringify([S.xml.length, S.xml.slice(0, 200), options(), S.inBuf.length]);
            const { output, stats } = kind === 'native' ? await runNative() : await runWasm(mode === 'both');
            S.results[kind] = { output, stats, key };
            applyOutput(output, kind);
            const st = stats;
            $('processInfo').textContent = `${KIND_LABEL[kind]}: pronto em ${st.totalSeconds.toFixed(1)} s (solver ${st.solveSeconds.toFixed(1)} s, simulação ${st.realtime.toFixed(2)}× tempo real)`;
        }
        ok = true; renderComparison(); if (mode === 'both') editor.showTab('sim');
    } catch (e) { showError(e.name === 'AbortError' ? 'Cancelado.' : e.message); $('processInfo').textContent = ''; }
    onProgress = null; S.abort = null; S.busy = false; $('progress').hidden = true; $('cancelBtn').hidden = true; updateButtons();
    return ok && !!S.outBuf;
}
function applyOutput(f32, kind) {
    const out = audioCtx().createBuffer(1, f32.length, S.inBuf.sampleRate);
    out.copyToChannel(f32, 0);
    S.outBuf = out; S.outKind = kind;
    const rmsIn = rms(S.inBuf.getChannelData(0)), rmsOut = rms(f32), peakOut = peak(f32);
    S.matchGain = rmsOut > 1e-9 ? Math.min(rmsIn / rmsOut, 0.99 / Math.max(peakOut, 1e-9)) : 1;
    S.which = 'B'; drawAll();
}

// Comparison table: last result of each engine for the same circuit/parameters.
function renderComparison() {
    const rows = Object.entries(S.results).filter(([, r]) => r);
    $('stepCompare').hidden = rows.length === 0;
    const body = $('cmpTable').tBodies[0]; body.innerHTML = '';
    const best = (f) => Math.min(...rows.map(([, r]) => f(r.stats)));
    const cell = (v, good) => `<td class="${good ? 'best' : ''}">${v}</td>`;
    for (const [kind, r] of rows) {
        const st = r.stats, cached = kind === 'wasm' && st.solveSeconds === 0;
        const tr = document.createElement('tr');
        tr.innerHTML = `<td>${KIND_LABEL[kind]}</td>` +
            cell(cached ? '(cache)' : st.solveSeconds.toFixed(2) + ' s', rows.length > 1 && !cached && st.solveSeconds === best(x => x.solveSeconds)) +
            cell(st.simSeconds.toFixed(2) + ' s', rows.length > 1 && st.simSeconds === best(x => x.simSeconds)) +
            cell(st.realtime.toFixed(2) + '×', rows.length > 1 && st.realtime === Math.max(...rows.map(([, q]) => q.stats.realtime))) +
            cell(st.totalSeconds.toFixed(2) + ' s', rows.length > 1 && st.totalSeconds === best(x => x.totalSeconds)) +
            `<td>${db(st.peak)}</td>`;
        body.appendChild(tr);
    }
    let note = '';
    const w = S.results.wasm, n = S.results.native;
    if (w && n) {
        if (w.key !== n.key) note = 'Os dois resultados foram gerados com parâmetros diferentes; rode "Rodar nos dois" para uma comparação direta.';
        else if (w.output.length !== n.output.length) note = 'As saídas têm tamanhos diferentes.';
        else {
            let maxd = 0, se = 0, sr = 0;
            for (let i = 0; i < n.output.length; i++) { const d = w.output[i] - n.output[i]; maxd = Math.max(maxd, Math.abs(d)); se += d * d; sr += n.output[i] * n.output[i]; }
            const rel = Math.sqrt(se / Math.max(sr, 1e-30));
            note = `Diferença entre as saídas: máx |Δ| = ${maxd.toExponential(2)} · erro RMS relativo = ${(rel * 100).toExponential(2)} %. ` +
                `Nativo é ${(w.stats.simSeconds / n.stats.simSeconds).toFixed(1)}× mais rápido na simulação` +
                (w.stats.solveSeconds > 0 ? ` e ${(w.stats.solveSeconds / n.stats.solveSeconds).toFixed(1)}× no solver.` : '.');
        }
    } else note = 'Rode o outro motor com os mesmos parâmetros para comparar.';
    $('cmpNote').textContent = note + ' O tempo "total" do nativo inclui a partida do processo .NET e a transferência do áudio.';
}
$('processBtn').onclick = () => processNow('selected');
$('bothBtn').onclick = () => processNow('both');
$('cancelBtn').onclick = async () => {       // the WASM engine call is synchronous: restart the worker
    if (S.abort) { S.abort.abort(); return; }
    for (const p of pending.values()) p.reject(new Error('Cancelado.'));
    pending.clear(); worker.terminate(); S.ready = false; setEngine('reiniciando motor…');
    startWorker(); await workerReady; S.ready = true; setEngine('motor pronto', 'ok');
    if (S.xml) selectCircuit(S.xml);
};
const rms = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * a[i]; return Math.sqrt(s / a.length); };
const peak = (a) => { let p = 0; for (let i = 0; i < a.length; i++) p = Math.max(p, Math.abs(a[i])); return p; };

// ───────────────────────── waveform drawing ─────────────────────────
function drawWave(canvas, buf, color, peakLabel) {
    const dpr = devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
    canvas.width = Math.max(1, Math.floor(w * dpr)); canvas.height = Math.floor(h * dpr);
    const g = canvas.getContext('2d'); g.scale(dpr, dpr); g.clearRect(0, 0, w, h);
    g.strokeStyle = '#2c313a'; g.beginPath(); g.moveTo(0, h / 2); g.lineTo(w, h / 2); g.stroke();
    if (!buf) { peakLabel.textContent = ''; return; }
    const d = buf.getChannelData(0), n = d.length, pk = Math.max(peak(d), 1e-6);
    peakLabel.textContent = 'pico ' + db(pk) + ' · RMS ' + db(rms(d));
    g.fillStyle = color;
    const step = n / w;
    for (let x = 0; x < w; x++) {
        let mn = 1, mx = -1; const a = Math.floor(x * step), b = Math.min(n, Math.max(a + 1, Math.floor((x + 1) * step)));
        for (let i = a; i < b; i++) { const v = d[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
        const y1 = h / 2 - (mx / pk) * (h / 2 - 2), y2 = h / 2 - (mn / pk) * (h / 2 - 2);
        g.fillRect(x, y1, 1, Math.max(1, y2 - y1));
    }
}
function drawAll() {
    drawWave($('canvasA'), S.inBuf, '#5aa9ff', $('peakA'));
    drawWave($('canvasB'), S.outBuf, '#ff9f1a', $('peakB'));
    $('engineB').textContent = S.outBuf && S.outKind ? '· ' + KIND_LABEL[S.outKind] : '';
    for (const t of document.querySelectorAll('.track')) t.classList.toggle('active', t.dataset.which === S.which);
    updatePlayhead();
}
addEventListener('resize', drawAll);
new ResizeObserver(() => drawAll()).observe($('waves'));

// ───────────────────────── playback / A-B ─────────────────────────
const curBuf = () => (S.which === 'B' && S.outBuf) ? S.outBuf : S.inBuf;
function position() {
    if (!S.playing) return S.offset;
    const dur = curBuf().duration; let p = S.startOffset + (S.ctx.currentTime - S.startCtxTime);
    return $('loop').checked ? p % dur : Math.min(p, dur);
}
function stopSource() { if (S.src) { S.src.onended = null; try { S.src.stop(); } catch { } S.src.disconnect(); S.src = null; } }
function startAt(offset) {
    const ctx = audioCtx(); stopSource();
    const buf = curBuf(); if (!buf) return;
    const src = ctx.createBufferSource(); src.buffer = buf; src.loop = $('loop').checked; src.connect(S.gain);
    S.gain.gain.value = (S.which === 'B' && $('match').checked) ? S.matchGain : 1;
    src.onended = () => { if (S.src === src) { S.src = null; S.playing = false; S.offset = 0; updateButtons(); } };
    src.start(0, Math.min(offset, buf.duration - 0.001));
    S.src = src; S.startCtxTime = ctx.currentTime; S.startOffset = offset; S.playing = true; updateButtons();
}
function stopPlayback(reset) { if (S.playing) S.offset = position(); stopSource(); S.playing = false; if (reset) S.offset = 0; updateButtons(); }
function togglePlay() { if (!S.inBuf) return; if (S.playing) stopPlayback(false); else startAt(S.offset >= curBuf().duration - 0.01 ? 0 : S.offset); }
function select(which) {
    if (which === 'B' && !S.outBuf) return;
    if (which === S.which) return;
    const pos = position(), was = S.playing; S.which = which;
    if (was) startAt(pos); else S.offset = pos;
    drawAll(); updateButtons();
}
function seek(frac) { const t = Math.max(0, Math.min(1, frac)) * S.inBuf.duration; if (S.playing) startAt(t); else S.offset = t; }
$('playBtn').onclick = togglePlay;
$('stopBtn').onclick = () => stopPlayback(true);
for (const b of document.querySelectorAll('.seg button')) b.onclick = () => select(b.dataset.which);
for (const t of document.querySelectorAll('.track')) t.querySelector('.label').onclick = (e) => { e.stopPropagation(); select(t.dataset.which); };
$('loop').onchange = () => { if (S.src) S.src.loop = $('loop').checked; };
$('match').onchange = () => { if (S.playing) S.gain.gain.value = (S.which === 'B' && $('match').checked) ? S.matchGain : 1; };
$('waves').addEventListener('pointerdown', (e) => {
    if (!S.inBuf) return;
    const c = $('canvasA'), r = c.getBoundingClientRect();
    const move = (ev) => seek((ev.clientX - r.left) / r.width);
    move(e); const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); };
    addEventListener('pointermove', move); addEventListener('pointerup', up);
});
addEventListener('keydown', (e) => {
    const tg = e.target; if (tg.tagName === 'SELECT' || tg.tagName === 'TEXTAREA' || (tg.tagName === 'INPUT' && tg.type !== 'checkbox' && tg.type !== 'range') || (tg.closest && tg.closest('.knob'))) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code === 'Space' && document.activeElement !== $('edSvg')) { e.preventDefault(); togglePlay(); }
    else if (e.code === 'KeyA' && !e.shiftKey) select('A');
    else if (e.code === 'KeyB' && !e.shiftKey) select('B');
});
function updatePlayhead() {
    const ph = $('playhead'), c = $('canvasA');
    if (!S.inBuf) { ph.style.display = 'none'; $('timeLabel').textContent = '0:00.0 / 0:00.0'; return; }
    const pos = position(), dur = S.inBuf.duration;
    ph.style.display = 'block'; ph.style.left = (c.offsetLeft + (pos / dur) * c.clientWidth - 1) + 'px';
    $('timeLabel').textContent = `${fmtTime(pos)} / ${fmtTime(dur)}`;
}
(function raf() { updatePlayhead(); requestAnimationFrame(raf); })();

// WAV export (16-bit PCM is lossy for >0 dBFS, so use 32-bit float)
function wavBlob(buf, gain) {
    const d = buf.getChannelData(0), n = d.length, ab = new ArrayBuffer(44 + n * 4), v = new DataView(ab);
    const s = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    s(0, 'RIFF'); v.setUint32(4, 36 + n * 4, true); s(8, 'WAVE'); s(12, 'fmt '); v.setUint32(16, 16, true);
    v.setUint16(20, 3, true); v.setUint16(22, 1, true); v.setUint32(24, buf.sampleRate, true);
    v.setUint32(28, buf.sampleRate * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 32, true);
    s(36, 'data'); v.setUint32(40, n * 4, true);
    for (let i = 0; i < n; i++) v.setFloat32(44 + i * 4, d[i] * gain, true);
    return new Blob([ab], { type: 'audio/wav' });
}
$('dlBtn').onclick = () => {
    if (!S.outBuf) return;
    const a = document.createElement('a'); a.href = URL.createObjectURL(wavBlob(S.outBuf, $('match').checked ? S.matchGain : 1));
    a.download = ($('circuitSelect').selectedOptions[0]?.text || 'processed') + '.wav'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};

// ───────────────────────── circuit editor ─────────────────────────
const editor = initEditor({
    showError,
    exportSvg,
    fileName: () => ($('circuitSelect').selectedOptions[0]?.text || 'circuito').replace(/^✎\s*/, '').replace(/ \(editado\)$/, ''),
    async applyXml(xml, name) {                    // use the edited circuit in the simulator
        const key = 'custom:edited', sel = $('circuitSelect');
        S.custom[key] = xml;
        let opt = [...sel.options].find(o => o.value === key);
        if (!opt) { opt = new Option('', key); sel.add(opt, 0); }
        opt.textContent = '✎ ' + name + ' (editado)';
        sel.value = key;
        await selectCircuit(xml);
        if (S.info && (S.info.inputs !== 1 || S.info.outputs < 1))
            showError('Circuito aplicado, mas para simular ele precisa de exatamente 1 Input e ao menos 1 Speaker.');
    },
});
$('editBtn').onclick = () => { if (!S.xml) return; if (!editor.isDirty() || confirm('Recarregar o editor com o circuito do simulador? As alterações não aplicadas serão perdidas.')) editor.open(S.xml, 'Novo circuito'); };

// ───────────────────────── UI glue ─────────────────────────
function updateButtons() {
    $('processBtn').disabled = !(S.ready && S.inBuf && S.xml && S.info && S.info.inputs === 1 && S.info.outputs > 0) || S.busy;
    $('bothBtn').hidden = !S.native; $('bothBtn').disabled = $('processBtn').disabled;
    $('playBtn').disabled = !S.inBuf; $('playBtn').textContent = S.playing ? '❚❚ Pausar' : '► Tocar';
    $('stopBtn').disabled = !S.inBuf;
    $('selA').disabled = !S.inBuf; $('selB').disabled = !S.outBuf; $('dlBtn').disabled = !S.outBuf;
    $('selA').classList.toggle('active', S.which === 'A'); $('selB').classList.toggle('active', S.which === 'B');
}
function setEngine(text, cls = '') { const p = $('engineStatus'); p.textContent = text; p.className = 'pill ' + cls; }
S.custom = {};
let lastSel = '';
async function openCircuit(xml) { await selectCircuit(xml); if (S.xml) editor.open(S.xml); }
const discardOk = () => !editor.isDirty() || confirm('Há alterações não aplicadas no editor. Descartar e abrir outro circuito?');
$('circuitSelect').onfocus = () => { lastSel = $('circuitSelect').value; };
$('circuitSelect').onchange = async (e) => {
    if (!discardOk()) { e.target.value = lastSel; return; }
    lastSel = e.target.value;
    await openCircuit(e.target.value.startsWith('custom:') ? S.custom[e.target.value] : await (await fetch(e.target.value)).text());
};
$('circuitFile').onchange = async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f && discardOk()) await openCircuit(await f.text()); };

// layout: collapsible side panes and dock, resizable dock
const LAYOUT_KEY = 'ui.layout';
const layout = (() => { try { return JSON.parse(localStorage.getItem(LAYOUT_KEY)) || {}; } catch { return {}; } })();
const saveLayout = () => { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch { } };
function applyLayout() {
    for (const side of ['left', 'right', 'dock']) document.body.classList.toggle('hide-' + side, !!layout[side]);
    if (layout.dockH) document.documentElement.style.setProperty('--dock-h', layout.dockH + 'px');
    $('dockToggle').textContent = (layout.dock ? '⌃' : '⌄') + ' Áudio';
    for (const b of document.querySelectorAll('.edge-toggle')) { const side = b.dataset.collapse; b.textContent = (side === 'left') === !layout[side] ? '‹' : '›'; }
    requestAnimationFrame(() => { dispatchEvent(new Event('resize')); });
}
for (const b of document.querySelectorAll('[data-collapse]')) b.onclick = () => { layout[b.dataset.collapse] = !layout[b.dataset.collapse]; saveLayout(); applyLayout(); };
$('dockToggle').onclick = () => { layout.dock = !layout.dock; saveLayout(); applyLayout(); };
$('dockSplit').addEventListener('pointerdown', (e) => {
    e.preventDefault(); $('dockSplit').setPointerCapture(e.pointerId);
    const y0 = e.clientY, h0 = $('dock').getBoundingClientRect().height;
    const move = (ev) => { layout.dockH = Math.round(Math.min(innerHeight * 0.7, Math.max(150, h0 + (y0 - ev.clientY)))); document.documentElement.style.setProperty('--dock-h', layout.dockH + 'px'); };
    const up = () => { saveLayout(); $('dockSplit').removeEventListener('pointermove', move); $('dockSplit').removeEventListener('pointerup', up); };
    $('dockSplit').addEventListener('pointermove', move); $('dockSplit').addEventListener('pointerup', up);
});
applyLayout();
const dbFmt = (v) => (v > 0 ? '+' : '') + v + ' dB';
knobify($('gainIn'), { label: 'Entrada', format: dbFmt, size: 46, title: 'Ganho aplicado ao áudio antes do circuito (simula a saída da guitarra / nível do pedal anterior)' });
knobify($('gainOut'), { label: 'Saída', format: dbFmt, size: 46, title: 'Ganho aplicado ao áudio depois do circuito' });

(async () => {
    startWorker();
    const t0 = performance.now();
    try { await workerReady; S.ready = true; setEngine(`motor pronto (${((performance.now() - t0) / 1000).toFixed(1)} s)`, 'ok'); }
    catch (e) { setEngine('erro no motor', 'bad'); showError(e.message); }
    try {
        const st = await (await fetch('api/status', { cache: 'no-store' })).json();
        if (st.native) {
            S.native = true; const o = $('backend').querySelector('option[value=native]');
            o.disabled = false; o.textContent = 'Python · .NET nativo'; $('backend').value = 'native';
        }
    } catch { /* static hosting: only the WASM engine is available */ }
    await loadCircuitList();
    lastSel = $('circuitSelect').value; if (S.xml) editor.open(S.xml);
    updateButtons(); drawAll();
    if (new URLSearchParams(location.search).has('selftest')) runSelfTest();
})();

// `?selftest` — used for automated verification in a headless browser.
async function runSelfTest() {
    const out = { steps: [] };
    try {
        setInput(makeDemo(), 'selftest');
        const both = new URLSearchParams(location.search).get('selftest') === 'both';
        const ok = await processNow(both ? 'both' : 'selected');
        if (both) { const w = S.results.wasm, n = S.results.native; out.cmp = { wasm: w && w.stats, native: n && n.stats, note: $('cmpNote').textContent }; }
        out.ok = ok; out.error = $('error').textContent; out.info = $('processInfo').textContent;
        if (ok) {
            const a = S.inBuf.getChannelData(0), b = S.outBuf.getChannelData(0);
            out.peakIn = peak(a); out.peakOut = peak(b); out.rmsIn = rms(a); out.rmsOut = rms(b); out.frames = b.length;
            out.finite = b.every ? Array.prototype.every.call(b, Number.isFinite) : true;
        }
    } catch (e) { out.ok = false; out.error = String(e); }
    $('selftest').textContent = JSON.stringify(out); document.title = 'SELFTEST_DONE';
}
