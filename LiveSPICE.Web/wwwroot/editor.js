// Circuit editor UI. The schematic model, connectivity rules, undo/redo live in C# (Editor.cs, running in a
// dedicated WebAssembly worker); this module only draws the SVG scene and sends commands.
import { initTabs } from './ui.js';
const $ = (id) => document.getElementById(id);
const GRID = 5;
const snap = (v) => Math.round(v / GRID) * GRID;
const NS = 'http://www.w3.org/2000/svg';

function makeChannel() {
    const w = new Worker('worker.js', { type: 'module' }), pending = new Map(); let nid = 1;
    const ready = new Promise((res, rej) => {
        w.onerror = (e) => rej(new Error('Falha ao iniciar o worker do editor: ' + (e.message || e)));
        w.onmessage = (e) => {
            const m = e.data;
            if (m.type === 'ready') return res();
            const p = pending.get(m.id); if (!p) return; pending.delete(m.id);
            m.type === 'error' ? p.reject(new Error(m.message)) : p.resolve(m.result);
        };
    });
    return { ready, call: (fn, ...args) => ready.then(() => new Promise((resolve, reject) => {
        const id = nid++; pending.set(id, { resolve, reject }); w.postMessage({ type: 'ed', id, fn, args });
    })) };
}

export function initEditor(api) {
    const card = $('stepEditor'), svg = $('edSvg'), scene = $('edScene'), overlay = $('edOverlay');
    const showTab = initTabs($('rightPane'));
    let ch = null;                                  // lazily created channel
    const E = (fn, ...a) => ch.call(fn, ...a);
    const st = {
        open: false, sel: new Set(), tool: 'select', placing: null, cam: { x: -100, y: -100, s: 2 },
        sc: null, drag: null, wirePending: null, clip: null, pasteN: 0, space: false, mouse: { x: 0, y: 0 },
        palette: null, lastVersion: -1, appliedVersion: -1, checkTimer: 0,
    };

    // ───── camera / coordinates ─────
    function applyCam() {
        const r = svg.getBoundingClientRect(), c = st.cam;
        svg.setAttribute('viewBox', `${c.x} ${c.y} ${r.width / c.s} ${r.height / c.s}`);
        const minor = c.s >= 2.5 ? GRID : GRID * 5, pat = $('edGridPat');
        pat.setAttribute('width', minor); pat.setAttribute('height', minor);
        pat.firstElementChild.setAttribute('cx', 0); pat.firstElementChild.setAttribute('cy', 0);
        pat.firstElementChild.setAttribute('r', Math.max(0.35, 0.9 / c.s));
        $('edZoom').textContent = Math.round(c.s * 50) + '%';
    }
    function world(e) {
        const p = svg.createSVGPoint(); p.x = e.clientX; p.y = e.clientY;
        const q = p.matrixTransform(svg.getScreenCTM().inverse()); return { x: q.x, y: q.y };
    }
    function fit() {
        const b = st.sc && st.sc.elements > 0 ? st.sc.bounds : [-100, -60, 100, 60], r = svg.getBoundingClientRect();
        const w = Math.max(b[2] - b[0], 40) + 80, h = Math.max(b[3] - b[1], 40) + 80;
        st.cam.s = Math.min(r.width / w, r.height / h, 4);
        st.cam.x = (b[0] + b[2]) / 2 - r.width / st.cam.s / 2; st.cam.y = (b[1] + b[3]) / 2 - r.height / st.cam.s / 2;
        applyCam();
    }
    function zoomAt(f, cx, cy) {
        const r = svg.getBoundingClientRect(), c = st.cam, ns = Math.min(12, Math.max(0.3, c.s * f));
        const wx = c.x + (cx - r.left) / c.s, wy = c.y + (cy - r.top) / c.s;
        c.s = ns; c.x = wx - (cx - r.left) / ns; c.y = wy - (cy - r.top) / ns; applyCam();
    }

    // ───── scene ─────
    async function refresh() {
        const sc = JSON.parse(await E('Scene')); st.sc = sc;
        const doc = new DOMParser().parseFromString(`<svg xmlns="${NS}">${sc.svg}</svg>`, 'image/svg+xml');
        scene.replaceChildren(...[...doc.documentElement.childNodes].map(n => document.importNode(n, true)));
        const present = new Set([...scene.querySelectorAll('.el')].map(e => +e.dataset.id));
        for (const id of [...st.sel]) if (!present.has(id)) st.sel.delete(id);
        paintSelection(); updateToolbar(); renderProps();
        $('edDirty').textContent = sc.version !== st.appliedVersion ? '● changes will be applied when you press Process' : '';
        clearTimeout(st.checkTimer); st.checkTimer = setTimeout(runCheck, 400);
    }
    async function runCheck() {
        const badge = $('edBadge'), box = $('edBadgeBox'), tb = $('edTabBadge');
        try {
            const items = JSON.parse(await E('Check')), log = $('edLog');
            log.innerHTML = '';
            const errs = items.filter(i => i.type === 'error').length, warns = items.length - errs;
            if (!items.length) log.innerHTML = '<span class="ok">✓ No errors or warnings.</span>';
            for (const i of items) { const d = document.createElement('div'); d.className = i.type; d.textContent = (i.type === 'error' ? '✖ ' : '⚠ ') + i.msg; log.appendChild(d); }
            box.className = 'cv-badge ' + (errs ? 'err' : warns ? 'warn' : 'ok');
            badge.textContent = errs ? `✖ ${errs} error${errs > 1 ? 's' : ''}${warns ? ` · ${warns} warning${warns > 1 ? 's' : ''}` : ''}` : warns ? `⚠ ${warns} warning${warns > 1 ? 's' : ''}` : '✓ Circuit is valid';
            tb.hidden = !items.length; tb.textContent = items.length; tb.classList.toggle('warn', !errs);
        } catch (e) { $('edLog').textContent = 'Check failed: ' + e.message; box.className = 'cv-badge err'; badge.textContent = 'check failed'; }
    }
    $('edBadgeBox').onclick = () => showTab('check');
    function paintSelection() { for (const el of scene.querySelectorAll('.el')) el.classList.toggle('sel', st.sel.has(+el.dataset.id)); }
    const ids = () => JSON.stringify([...st.sel]);
    async function run(fn, ...a) { try { await E(fn, ...a); } catch (e) { api.showError('Editor: ' + e.message); } await refresh(); }

    // ───── toolbar ─────
    function updateToolbar() {
        const sc = st.sc || {}, has = st.sel.size > 0;
        $('edUndo').disabled = !sc.canUndo; $('edRedo').disabled = !sc.canRedo;
        for (const id of ['edRotate', 'edFlip', 'edCopy', 'edDelete']) $(id).disabled = !has && !(st.placing && (id === 'edRotate' || id === 'edFlip'));
        $('edPaste').disabled = !st.clip;
        $('edToolSel').classList.toggle('active', st.tool === 'select');
        $('edToolWire').classList.toggle('active', st.tool === 'wire');
        svg.style.cursor = st.tool === 'wire' ? 'crosshair' : st.tool === 'place' ? 'none' : 'default';
        $('edHint').textContent = st.tool === 'place' ? `Placing ${st.placing?.name || ''}: click to place · R rotate · F flip · hold Ctrl to keep placing · Esc cancel`
            : st.tool === 'wire' ? 'Drag (or click, then click) to draw wires · Esc returns to selection'
            : 'Click or drag to select and move · wheel = zoom · middle/right button or Space+drag = pan';
    }
    function setTool(t) { st.tool = t; if (t !== 'place') { st.placing = null; $('edGhost').replaceChildren(); } st.wirePending = null; overlay.querySelector('#edWire')?.replaceChildren(); updateToolbar(); }

    const actions = {
        edUndo: () => run('Undo'), edRedo: () => run('Redo'),
        edRotate: () => { if (st.placing) { st.placing.rot = (st.placing.rot + 1) % 4; ghost(); } else if (st.sel.size) run('Rotate', ids(), 1); },
        edFlip: () => { if (st.placing) { st.placing.flip = !st.placing.flip; ghost(); } else if (st.sel.size) run('Flip', ids()); },
        edDelete: async () => { if (!st.sel.size) return; const j = ids(); st.sel.clear(); await run('Delete', j); },
        edCopy: async () => { if (st.sel.size) { st.copyP = E('Copy', ids()); st.clip = await st.copyP; st.pasteN = 0; updateToolbar(); } },
        edPaste: async () => {
            if (st.copyP) await st.copyP;      // a copy may still be in flight
            if (!st.clip) return; st.pasteN++;
            try { const n = JSON.parse(await E('Paste', st.clip, 10 * st.pasteN, 10 * st.pasteN)); st.sel = new Set(n); } catch (e) { api.showError(e.message); }
            await refresh();
        },
        edToolSel: () => setTool('select'), edToolWire: () => setTool('wire'),
        edFit: () => fit(),
        edNew: async () => { if (!confirmDiscard()) return; await E('New', 'New circuit'); st.sel.clear(); st.appliedVersion = -1; await refresh(); fit(); },
        edSave: async () => {
            const xml = await E('Save'), name = (st.sc?.name || api.fileName()).replace(/[^\w\- ]+/g, '_');
            const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([xml], { type: 'application/xml' }));
            a.download = name + '.schx'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        },
        edZoomIn: () => zoomAt(1.25, ...center()), edZoomOut: () => zoomAt(0.8, ...center()),
        themeBtn: () => setTheme(!card.querySelector('.canvas-wrap').classList.contains('dark')),
    };
    const center = () => { const r = svg.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
    function setTheme(dark) { card.querySelector('.canvas-wrap').classList.toggle('dark', dark); try { localStorage.setItem('ed.dark', dark ? '1' : '0'); } catch { } }
    setTheme(localStorage.getItem('ed.dark') !== '0');
    async function apply() {
        try { const xml = await E('Save'); await api.applyXml(xml, st.sc?.name || 'Edited circuit'); st.appliedVersion = st.sc.version; $('edDirty').textContent = ''; return true; }
        catch (e) { api.showError('Could not apply: ' + e.message); return false; }
    }
    const confirmDiscard = () => !st.sc || st.sc.version === st.appliedVersion || st.sc.version === 0 || confirm('Discard the changes that have not been applied to the simulator yet?');
    for (const [id, fn] of Object.entries(actions)) $(id).onclick = fn;
    $('edSvgBtn').onclick = async () => { try { await api.exportSvg(await E('Save'), st.sc?.name || api.fileName()); } catch (e) { api.showError(e.message); } };
    $('edSpiceBtn').onclick = async () => { try { await api.exportSpice(await E('Save'), st.sc?.name || api.fileName()); } catch (e) { api.showError('SPICE export failed: ' + e.message); } };
    $('edOpenFile').onchange = async (e) => {
        const f = e.target.files[0]; e.target.value = ''; if (!f) return;
        try { await E('Load', await f.text()); st.sel.clear(); st.appliedVersion = -1; await refresh(); fit(); } catch (err) { api.showError('Invalid file: ' + err.message); }
    };

    // ───── placing ─────
    async function ghost() {
        const p = st.placing; if (!p) return;
        const svgText = await E('ProtoSvg', p.protoId, p.rot, p.flip);
        const doc = new DOMParser().parseFromString(`<svg xmlns="${NS}">${svgText}</svg>`, 'image/svg+xml');
        $('edGhost').replaceChildren(...[...doc.documentElement.childNodes].map(n => document.importNode(n, true)));
        moveGhost();
    }
    function moveGhost() { $('edGhost').setAttribute('transform', `translate(${snap(st.mouse.x)} ${snap(st.mouse.y)})`); }
    function startPlacing(protoId, name) { st.sel.clear(); paintSelection(); st.tool = 'place'; st.placing = { protoId, rot: 0, flip: false, name }; updateToolbar(); ghost(); svg.focus({ preventScroll: true }); }

    // ───── palette ─────
    // Items are regrouped for pedal / preamp work. `quick` are the parts used constantly.
    const QUICK = ['Input', 'Speaker', 'Ground', 'Resistor', 'Capacitor', 'Potentiometer', 'Diode', 'BJT', 'JFET', 'Triode', 'Op-Amp', 'SPDT', 'Rail', 'Inductor', 'Pentode', 'Transformer'];
    const QUICK_LABEL = { Potentiometer: 'Pot', 'Op-Amp': 'Op-Amp', Transformer: 'Xfmr', Speaker: 'Output', Ground: 'Ground' };
    const GROUPS = [
        ['Input, output & power', ['Input', 'Speaker', 'Voltage Source', 'Current Source', 'Named Voltage', 'Named Current', 'Rail', 'Ground', 'Port']],
        ['Passives', ['Resistor', 'Capacitor', 'Inductor', 'Potentiometer', 'Variable Resistor', 'Transformer', 'Center Tap Transformer']],
        ['Semiconductors', ['Diode', 'BJT', 'JFET', 'Op-Amp', 'Ideal Op-Amp']],
        ['Tubes', ['Triode', 'Pentode']],
        ['Switches', ['SPDT', 'SP3T', 'SP4T', 'SP5T']],
        ['Wiring & utilities', ['Wire', 'Named Wire', 'Label', 'Circuit', 'Buffer', 'Delay Buffer']],
    ];
    const LIB_TITLE = { Diodes: 'Diode models', Transistors: 'Transistor models', OpAmps: 'Op-amp models', Tubes: 'Tube models' };
    let thumbIO = null;
    async function fillThumb(div) {
        try {
            const text = await E('ProtoSvg', div._id, 0, false);
            const doc = new DOMParser().parseFromString(`<svg xmlns="${NS}">${text}</svg>`, 'image/svg+xml');
            const sv = document.createElementNS(NS, 'svg');
            sv.append(...[...doc.documentElement.children].map(n => document.importNode(n, true)));
            sv.querySelectorAll('text').forEach(t => t.remove());          // labels are noise at thumbnail size
            const tw = document.createTreeWalker(sv, NodeFilter.SHOW_TEXT), junk = []; while (tw.nextNode()) junk.push(tw.currentNode); junk.forEach(n => n.remove());
            div.appendChild(sv);
            const b = sv.getBBox(), pad = 5;
            sv.setAttribute('viewBox', `${b.x - pad} ${b.y - pad} ${Math.max(b.width, 8) + 2 * pad} ${Math.max(b.height, 8) + 2 * pad}`);
        } catch { /* thumbnail is optional */ }
    }
    function thumb(id) { const d = document.createElement('div'); d.className = 'thumb'; d._id = id; thumbIO.observe(d); return d; }
    function palItem(it, tag) {
        const b = document.createElement('button'); b.className = 'palItem'; b.title = it.desc || it.name;
        b.dataset.q = (it.name + ' ' + (it.desc || '') + ' ' + tag).toLowerCase();
        const t = document.createElement('span'); t.className = 't'; t.innerHTML = '<b></b><small></small>';
        t.firstChild.textContent = it.name; t.lastChild.textContent = it.desc && it.desc !== it.name ? it.desc : tag;
        b.append(thumb(it.id), t); b.onclick = () => startPlacing(it.id, it.name); return b;
    }
    async function buildPalette() {
        if (st.palette) return;
        st.palette = JSON.parse(await E('Palette'));
        const box = $('edPalette'); box.innerHTML = '';
        thumbIO = new IntersectionObserver((es) => { for (const en of es) if (en.isIntersecting) { thumbIO.unobserve(en.target); fillThumb(en.target); } }, { root: box, rootMargin: '120px' });
        const generic = (st.palette.find(c => c.category === 'Generic') || { items: [] }).items;
        const byName = new Map(); for (const it of generic) if (!byName.has(it.name)) byName.set(it.name, it);
        // quick-access grid
        const q = document.createElement('div'); q.className = 'quick'; q.id = 'edQuick';
        for (const n of QUICK) {
            const it = byName.get(n); if (!it) continue;
            const b = document.createElement('button'); b.className = 'qbtn'; b.title = it.desc || it.name;
            const lab = document.createElement('span'); lab.textContent = QUICK_LABEL[n] || n;
            b.append(thumb(it.id), lab); b.onclick = () => startPlacing(it.id, it.name); q.appendChild(b);
        }
        box.appendChild(q);
        const addGroup = (title, items, tag, open) => {
            if (!items.length) return;
            const d = document.createElement('details'); d.className = 'pgroup'; d.open = open;
            const s = document.createElement('summary'); s.innerHTML = '<span></span> <span class="n"></span>'; s.firstChild.textContent = title; s.lastChild.textContent = `(${items.length})`; d.appendChild(s);
            for (const it of items) d.appendChild(palItem(it, tag)); box.appendChild(d);
        };
        const used = new Set();
        GROUPS.forEach(([title, names], i) => {
            const items = []; for (const it of generic) if (names.includes(it.name) && !used.has(it)) { items.push(it); used.add(it); }
            addGroup(title, items, title, i === 1);
        });
        addGroup('Other', generic.filter(it => !used.has(it)), 'Other', false);
        for (const cat of st.palette) if (LIB_TITLE[cat.category]) addGroup(LIB_TITLE[cat.category], cat.items, LIB_TITLE[cat.category], false);
    }
    $('edSearch').oninput = (e) => {
        const q = e.target.value.trim().toLowerCase();
        $('edQuick').hidden = !!q;
        for (const d of $('edPalette').querySelectorAll('.pgroup')) {
            let any = 0;
            for (const b of d.querySelectorAll('.palItem')) { const m = !q || b.dataset.q.includes(q); b.hidden = !m; any += m; }
            d.hidden = !any; if (q) d.open = true;
        }
    };

    // ───── properties panel ─────
    async function renderProps() {
        const box = $('edProps'); box.innerHTML = '';
        if (st.sel.size === 0) {
            box.innerHTML = '<h3>Circuit</h3>';
            box.append(field('Name', st.sc?.name || '', async (v) => { await E('SetMeta', v, st.sc.description || ''); await refresh(); }),
                       field('Description', st.sc?.description || '', async (v) => { await E('SetMeta', st.sc.name || '', v); await refresh(); }));
            const p = document.createElement('p'); p.className = 'muted small';
            p.textContent = `${st.sc?.elements ?? 0} elements. Select a component to edit its properties.`; box.appendChild(p); return;
        }
        if (st.sel.size > 1) { box.innerHTML = `<h3>${st.sel.size} elements selected</h3>`; return; }
        const id = [...st.sel][0], info = JSON.parse(await E('GetProps', id));
        if (!st.sel.has(id)) return;
        box.innerHTML = ''; const h = document.createElement('h3'); h.textContent = info.title || 'Elemento'; box.appendChild(h);
        for (const p of info.props || []) {
            const commit = async (v) => {
                const err = await E('SetProp', id, p.name, String(v));
                if (err) { api.showError(`${p.name}: ${err}`); } else api.showError('');
                await refresh();
            };
            if (p.kind === 'bool') box.appendChild(field(p.name, p.value === 'True', commit, 'bool', p.desc));
            else if (p.kind === 'enum') box.appendChild(field(p.name, p.value, commit, 'enum', p.desc, p.options));
            else box.appendChild(field(p.name, p.value, commit, 'text', p.desc));
        }
    }
    function field(label, value, onCommit, kind = 'text', desc = '', options = []) {
        const l = document.createElement('label'); l.title = desc; const s = document.createElement('span'); s.textContent = label; l.appendChild(s);
        let inp;
        if (kind === 'bool') { inp = document.createElement('input'); inp.type = 'checkbox'; inp.checked = !!value; inp.onchange = () => onCommit(inp.checked ? 'True' : 'False'); }
        else if (kind === 'enum') { inp = document.createElement('select'); for (const o of options) inp.add(new Option(o, o)); inp.value = value; inp.onchange = () => onCommit(inp.value); }
        else { inp = document.createElement('input'); inp.type = 'text'; inp.value = value; inp.onchange = () => onCommit(inp.value); inp.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter') inp.blur(); }; }
        l.appendChild(inp); return l;
    }

    // ───── pointer interaction ─────
    const el = (n, a) => { const e = document.createElementNS(NS, n); for (const k in a) e.setAttribute(k, a[k]); return e; };
    function wirePath(a, b) {
        if (a.x === b.x || a.y === b.y) return [a, b];
        return Math.abs(b.x - a.x) >= Math.abs(b.y - a.y) ? [a, { x: b.x, y: a.y }, b] : [a, { x: a.x, y: b.y }, b];
    }
    function drawWirePreview(pts) {
        const g = $('edWire'); g.replaceChildren();
        if (!pts) return;
        g.appendChild(el('polyline', { points: pts.map(p => `${p.x},${p.y}`).join(' '), fill: 'none', stroke: '#1e90ff', 'stroke-width': 1, 'stroke-dasharray': '2 1' }));
        g.appendChild(el('rect', { x: pts[0].x - 1.2, y: pts[0].y - 1.2, width: 2.4, height: 2.4, fill: '#1e90ff' }));
    }
    async function commitWire(pts) { if (pts.length > 1) await run('AddWire', JSON.stringify(pts.map(p => [p.x, p.y]))); }

    svg.addEventListener('contextmenu', (e) => e.preventDefault());
    svg.addEventListener('wheel', (e) => { e.preventDefault(); zoomAt(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX, e.clientY); }, { passive: false });

    // Cancel the browser's default mouse handling (text-selection drag + auto-scroll would shift coordinates mid-drag).
    svg.addEventListener('mousedown', (e) => e.preventDefault());
    svg.addEventListener('selectstart', (e) => e.preventDefault());
    svg.addEventListener('pointerdown', (e) => {
        e.preventDefault(); svg.focus({ preventScroll: true }); const w = world(e), p = { x: snap(w.x), y: snap(w.y) };
        if (e.button === 1 || e.button === 2 || (e.button === 0 && st.space)) {
            st.drag = { type: 'pan', cx: e.clientX, cy: e.clientY, ox: st.cam.x, oy: st.cam.y }; svg.setPointerCapture(e.pointerId); e.preventDefault(); return;
        }
        if (e.button !== 0) return;
        if (st.tool === 'place' && st.placing) {
            const pl = st.placing;
            E('Add', pl.protoId, p.x, p.y, pl.rot, pl.flip).then(async (id) => {
                if (!e.ctrlKey) { setTool('select'); st.sel = new Set([id]); } await refresh();
            }).catch(err => api.showError(err.message));
            return;
        }
        if (st.tool === 'wire') {
            if (st.wirePending) { const pts = wirePath(st.wirePending, p); st.wirePending = null; drawWirePreview(null); commitWire(pts); return; }
            st.drag = { type: 'wire', start: p, cur: p, moved: false }; svg.setPointerCapture(e.pointerId); return;
        }
        const target = e.target.closest && e.target.closest('.el');
        if (target) {
            const id = +target.dataset.id;
            if (e.shiftKey) { st.sel.has(id) ? st.sel.delete(id) : st.sel.add(id); }
            else if (!st.sel.has(id)) st.sel = new Set([id]);
            paintSelection(); renderProps(); updateToolbar();
            showTab('props');
            if (st.sel.has(id)) { st.drag = { type: 'move', start: p, dx: 0, dy: 0 }; svg.setPointerCapture(e.pointerId); }
        } else {
            if (!e.shiftKey) { st.sel.clear(); paintSelection(); renderProps(); updateToolbar(); }
            st.drag = { type: 'marquee', a: w, b: w, base: new Set(st.sel) }; svg.setPointerCapture(e.pointerId);
        }
    });

    svg.addEventListener('pointermove', (e) => {
        const w = world(e); st.mouse = w; const p = { x: snap(w.x), y: snap(w.y) };
        $('edCoord').textContent = `${p.x}, ${p.y}`;
        if (st.tool === 'place') moveGhost();
        const d = st.drag;
        if (st.tool === 'wire' && !d && st.wirePending) drawWirePreview(wirePath(st.wirePending, p));
        if (!d) return;
        if (d.type === 'pan') { st.cam.x = d.ox - (e.clientX - d.cx) / st.cam.s; st.cam.y = d.oy - (e.clientY - d.cy) / st.cam.s; applyCam(); }
        else if (d.type === 'wire') { d.cur = p; d.moved = d.moved || p.x !== d.start.x || p.y !== d.start.y; drawWirePreview(wirePath(d.start, p)); }
        else if (d.type === 'move') {
            d.dx = p.x - d.start.x; d.dy = p.y - d.start.y;
            for (const g of scene.querySelectorAll('.el.sel')) g.setAttribute('transform', `translate(${d.dx} ${d.dy})`);
        } else if (d.type === 'marquee') {
            d.b = w; const x = Math.min(d.a.x, w.x), y = Math.min(d.a.y, w.y);
            const r = $('edMarquee'); r.setAttribute('x', x); r.setAttribute('y', y); r.setAttribute('width', Math.abs(w.x - d.a.x)); r.setAttribute('height', Math.abs(w.y - d.a.y)); r.style.display = '';
        }
    });

    svg.addEventListener('pointerup', async (e) => {
        const d = st.drag; st.drag = null; if (!d) return;
        const w = world(e), p = { x: snap(w.x), y: snap(w.y) };
        if (d.type === 'wire') {
            if (d.moved) { drawWirePreview(null); await commitWire(wirePath(d.start, p)); }
            else { st.wirePending = d.start; drawWirePreview([d.start, d.start]); }      // click-click mode
        } else if (d.type === 'move') {
            if (d.dx || d.dy) await run('Move', ids(), d.dx, d.dy);
            else for (const g of scene.querySelectorAll('.el.sel')) g.removeAttribute('transform');
        } else if (d.type === 'marquee') {
            $('edMarquee').style.display = 'none';
            const x1 = Math.min(d.a.x, w.x), x2 = Math.max(d.a.x, w.x), y1 = Math.min(d.a.y, w.y), y2 = Math.max(d.a.y, w.y);
            if (x2 - x1 > 1 || y2 - y1 > 1) {
                const sel = new Set(d.base);
                for (const g of scene.querySelectorAll('.el')) {
                    const [bx1, by1, bx2, by2] = g.dataset.b.split(',').map(Number);
                    if (bx1 <= x2 && bx2 >= x1 && by1 <= y2 && by2 >= y1) sel.add(+g.dataset.id);
                }
                st.sel = sel; paintSelection(); renderProps(); updateToolbar();
            }
        }
    });

    // ───── keyboard ─────
    window.addEventListener('keyup', (e) => { if (e.code === 'Space') st.space = false; });
    window.addEventListener('keydown', async (e) => {
        const tg = e.target; if (!st.open || tg.tagName === 'INPUT' || tg.tagName === 'SELECT' || tg.tagName === 'TEXTAREA' || (tg.closest && tg.closest('.knob, .swc'))) return;
        if (e.code === 'Space' && document.activeElement !== svg) return;      // Space plays audio unless the canvas has focus (pan)
        const ctrl = e.ctrlKey || e.metaKey; let used = true;
        if (e.code === 'Space') st.space = true;
        else if (ctrl && e.key.toLowerCase() === 'z') (e.shiftKey ? actions.edRedo : actions.edUndo)();
        else if (ctrl && e.key.toLowerCase() === 'y') actions.edRedo();
        else if (ctrl && e.key.toLowerCase() === 'c') actions.edCopy();
        else if (ctrl && e.key.toLowerCase() === 'x') { await actions.edCopy(); actions.edDelete(); }
        else if (ctrl && e.key.toLowerCase() === 'v') actions.edPaste();
        else if (ctrl && e.key.toLowerCase() === 'a') { st.sel = new Set([...scene.querySelectorAll('.el')].map(g => +g.dataset.id)); paintSelection(); renderProps(); updateToolbar(); }
        else if (e.key === 'Delete' || e.key === 'Backspace') actions.edDelete();
        else if (e.key === 'Escape') { if (st.wirePending) { st.wirePending = null; drawWirePreview(null); } else setTool('select'); }
        else if (!ctrl && e.key.toLowerCase() === 'r') actions.edRotate();
        else if (!ctrl && e.key.toLowerCase() === 'f') actions.edFlip();
        else if (!ctrl && e.key.toLowerCase() === 'w') setTool('wire');
        else if (!ctrl && e.key.toLowerCase() === 'v') setTool('select');
        else if (e.key.startsWith('Arrow') && st.sel.size) {
            const d = { ArrowLeft: [-GRID, 0], ArrowRight: [GRID, 0], ArrowUp: [0, -GRID], ArrowDown: [0, GRID] }[e.key]; run('Move', ids(), d[0], d[1]);
        } else used = false;
        if (used) { e.preventDefault(); e.stopPropagation(); }
    });
    new ResizeObserver(() => st.open && applyCam()).observe(svg);

    if (new URLSearchParams(location.search).has('debug')) window.edDebug = (fn, ...a) => E(fn, ...a);   // dev hook

    // ───── public ─────
    return {
        async open(xml, name) {
            st.open = true;
            if (!ch) { ch = makeChannel(); }
            $('edDirty').textContent = 'loading editor…'; $('edBadge').textContent = 'loading…';
            try {
                await ch.ready; await buildPalette();
                if (xml) await E('Load', xml); else await E('New', name || 'New circuit');
                st.sel.clear(); setTool('select'); st.appliedVersion = 0; applyCam(); await refresh(); fit();
                st.appliedVersion = st.sc.version; $('edDirty').textContent = '';
                if (document.activeElement === document.body) svg.focus({ preventScroll: true });
            } catch (e) { api.showError('Editor: ' + e.message); }
        },
        isOpen: () => st.open,
        isDirty: () => !!st.sc && st.sc.version !== st.appliedVersion,
        apply, showTab, refit: () => { applyCam(); },
    };
}
