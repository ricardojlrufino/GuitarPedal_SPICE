// Web Worker hosting the .NET WebAssembly runtime with the LiveSPICE engine.
import { dotnet } from './_framework/dotnet.js';

let exports = null;

const { setModuleImports, getAssemblyExports, getConfig } = await dotnet
    .withDiagnosticTracing(false)
    .create();

setModuleImports('worker.js', {
    reportProgress: (fraction) => self.postMessage({ type: 'progress', fraction }),
});

const config = getConfig();
const asm = await getAssemblyExports(config.mainAssemblyName);
exports = asm.Engine;
const editor = asm.Editor;
await dotnet.run();   // runs Main(), which returns immediately; the runtime stays alive

self.onmessage = (e) => {
    const m = e.data;
    try {
        if (m.type === 'ed') {          // generic call into the Editor class: {fn, args}
            const r = editor[m.fn](...m.args);
            self.postMessage({ type: 'ed', id: m.id, result: r === undefined ? null : r });
        } else if (m.type === 'load') {
            const info = JSON.parse(exports.LoadCircuit(m.xml));
            self.postMessage({ type: 'loaded', id: m.id, info });
        } else if (m.type === 'svg') {
            self.postMessage({ type: 'svg', id: m.id, svg: exports.RenderSvg(m.xml) });
        } else if (m.type === 'spice') {
            self.postMessage({ type: 'spice', id: m.id, text: exports.ExportSpice(m.xml) });
        } else if (m.type === 'process') {
            const t0 = performance.now();
            const out64 = exports.Process(m.xml, JSON.stringify(m.options), m.input);
            const stats = JSON.parse(exports.LastStats());
            stats.totalSeconds = (performance.now() - t0) / 1000;
            const out = new Float32Array(out64.length);
            for (let i = 0; i < out.length; i++) out[i] = out64[i];
            self.postMessage({ type: 'done', id: m.id, output: out, stats }, [out.buffer]);
        }
    } catch (err) {
        self.postMessage({ type: 'error', id: m.id, message: String(err && err.message || err) });
    }
};
self.postMessage({ type: 'ready' });
