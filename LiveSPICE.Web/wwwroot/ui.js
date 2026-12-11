// Small UI helpers: rotary knob (wraps a hidden <input type=range>) and tabs.

const SVGNS = 'http://www.w3.org/2000/svg';
const polar = (r, deg) => [r * Math.sin(deg * Math.PI / 180), -r * Math.cos(deg * Math.PI / 180)];

/**
 * Turns a range <input> into a rotary knob. The input stays in the DOM (hidden) and keeps being the source of truth:
 * dragging the knob sets input.value and dispatches an 'input' event, so existing code that listens to the input works.
 * Drag vertically (Shift = fine), mouse wheel, arrow keys, double-click to reset.
 */
export function knobify(input, { label = '', format = (v) => String(v), size = 58, title = '' } = {}) {
    const min = +input.min, max = +input.max, step = +input.step || 1, def = +input.value;
    const wrap = document.createElement('div');
    wrap.className = 'knob'; wrap.tabIndex = 0; wrap.title = title || (label + ' — arraste, role o mouse ou use as setas · duplo clique restaura');
    wrap.setAttribute('role', 'slider'); wrap.setAttribute('aria-label', label);
    wrap.setAttribute('aria-valuemin', min); wrap.setAttribute('aria-valuemax', max);

    const svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('viewBox', '-32 -32 64 64'); svg.setAttribute('width', size); svg.setAttribute('height', size);
    const mk = (n, a) => { const e = document.createElementNS(SVGNS, n); for (const k in a) e.setAttribute(k, a[k]); svg.appendChild(e); return e; };
    for (let i = 0; i <= 10; i++) {                                   // scale ticks
        const [x1, y1] = polar(27, -135 + 27 * i), [x2, y2] = polar(i % 5 === 0 ? 31 : 29.5, -135 + 27 * i);
        mk('line', { x1, y1, x2, y2, class: 'k-tick' });
    }
    mk('path', { class: 'k-track', d: arc(23, -135, 135) });
    const prog = mk('path', { class: 'k-prog', d: '' });
    mk('circle', { r: 19, class: 'k-skirt' });
    mk('circle', { r: 15.5, class: 'k-cap' });
    const ptr = mk('line', { x1: 0, y1: -4, x2: 0, y2: -15, class: 'k-ptr' });
    const val = document.createElement('div'); val.className = 'kv';
    const lab = document.createElement('div'); lab.className = 'kl'; lab.textContent = label;
    wrap.append(svg, val, lab);

    const clamp = (v) => Math.min(max, Math.max(min, v));
    const quant = (v) => clamp(Math.round((v - min) / step) * step + min);
    function paint() {
        const v = +input.value, a = -135 + 270 * ((v - min) / (max - min || 1));
        ptr.setAttribute('transform', `rotate(${a})`);
        prog.setAttribute('d', a > -134.5 ? arc(23, -135, a) : '');
        val.textContent = format(v); wrap.setAttribute('aria-valuenow', v); wrap.setAttribute('aria-valuetext', format(v));
    }
    function set(v, fire = true) {
        v = quant(v); if (v === +input.value) return;
        input.value = v; paint(); if (fire) input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    wrap.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return; e.preventDefault(); wrap.focus({ preventScroll: true }); wrap.setPointerCapture(e.pointerId);
        const y0 = e.clientY, v0 = +input.value; wrap.classList.add('drag');
        const move = (ev) => set(v0 + ((y0 - ev.clientY) / (ev.shiftKey ? 700 : 160)) * (max - min));
        const up = () => { wrap.classList.remove('drag'); wrap.removeEventListener('pointermove', move); wrap.removeEventListener('pointerup', up); };
        wrap.addEventListener('pointermove', move); wrap.addEventListener('pointerup', up);
    });
    wrap.addEventListener('wheel', (e) => { e.preventDefault(); set(+input.value + (e.deltaY < 0 ? 1 : -1) * step * (e.shiftKey ? 1 : 5)); }, { passive: false });
    wrap.addEventListener('dblclick', () => set(def));
    wrap.addEventListener('keydown', (e) => {
        const big = e.shiftKey ? 10 : 1; let d = 0;
        if (e.key === 'ArrowUp' || e.key === 'ArrowRight') d = step * big; else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') d = -step * big;
        else if (e.key === 'Home') return set(min), e.preventDefault(); else if (e.key === 'End') return set(max), e.preventDefault(); else return;
        e.preventDefault(); e.stopPropagation(); set(+input.value + d);
    });

    input.hidden = true; input.tabIndex = -1;
    if (input.parentNode) input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    wrap.update = paint; paint();
    return wrap;
}

function arc(r, a0, a1) {
    const [x0, y0] = polar(r, a0), [x1, y1] = polar(r, a1);
    return `M${x0.toFixed(2)},${y0.toFixed(2)} A${r},${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)},${y1.toFixed(2)}`;
}

/** Wires up .tab buttons (data-tab) to .tabpane elements (data-pane) inside the same container. */
export function initTabs(root) {
    const tabs = [...root.querySelectorAll('.tab')], panes = [...root.querySelectorAll('.tabpane')];
    const show = (name) => {
        for (const t of tabs) t.classList.toggle('active', t.dataset.tab === name);
        for (const p of panes) p.classList.toggle('active', p.dataset.pane === name);
    };
    for (const t of tabs) t.onclick = () => show(t.dataset.tab);
    return show;
}
