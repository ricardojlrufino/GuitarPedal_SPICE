using Circuit;
using ComputerAlgebra;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices.JavaScript;
using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Util;

/// <summary>
/// LiveSPICE engine exposed to JavaScript. All methods are synchronous; run them in a Web Worker.
/// Errors are reported as exceptions (JS sees a JSException with the message).
/// </summary>
public static partial class Engine
{
    internal class StringLog : ILog
    {
        public readonly StringBuilder Text = new StringBuilder();
        public override string ToString() => Text.ToString();
        public void WriteLine(MessageType Type, string Format, params object[] Args)
        {
            if (Type == MessageType.Error || Type == MessageType.Warning)
                Text.AppendLine(Args.Length > 0 ? string.Format(Format, Args) : Format);
        }
        public void WriteLines(MessageType Type, IEnumerable<string> Lines)
        {
            foreach (var l in Lines) WriteLine(Type, l);
        }
    }

    static Circuit.Circuit Build(string xml, StringLog log)
    {
        var schematic = Schematic.Deserialize(XElement.Parse(xml), log);
        return schematic.Build(log);
    }

    /// <summary>Renders the schematic of a .schx as an SVG document.</summary>
    [JSExport]
    public static string RenderSvg(string schxXml)
    {
        var schematic = Schematic.Deserialize(XElement.Parse(schxXml), new StringLog());
        return SchematicSvg.SvgRenderer.Render(schematic, true, 1);
    }

    /// <summary>Exports a .schx as a SPICE netlist (.cir) compatible with LTspice.</summary>
    [JSExport]
    public static string ExportSpice(string schxXml) => SpiceNetlist.Export(Build(schxXml, new StringLog()));

    [JSImport("reportProgress", "worker.js")]
    static partial void ReportProgress(double fraction);

    /// <summary>Parses a .schx and returns JSON: {name, description, pots:[{name,value,group}], switches:[{name,position,count,group}], inputs, outputs}.</summary>
    [JSExport]
    public static string LoadCircuit(string schxXml)
    {
        var log = new StringLog();
        var c = Build(schxXml, log);
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms))
        {
            w.WriteStartObject();
            w.WriteString("name", c.Name ?? "");
            w.WriteString("description", c.Description ?? "");
            w.WriteNumber("inputs", c.Components.OfType<Input>().Count());
            w.WriteNumber("outputs", c.Components.OfType<Speaker>().Count());
            w.WriteStartArray("pots");
            foreach (var p in c.Components.OfType<IPotControl>())
            {
                w.WriteStartObject();
                w.WriteString("name", ((Component)p).Name);
                w.WriteNumber("value", p.PotValue);
                w.WriteString("group", p.Group ?? "");
                w.WriteString("type", p.GetType().Name);
                w.WriteEndObject();
            }
            w.WriteEndArray();
            w.WriteStartArray("switches");
            foreach (var b in c.Components.OfType<IButtonControl>())
            {
                w.WriteStartObject();
                w.WriteString("name", ((Component)b).Name);
                w.WriteNumber("position", b.Position);
                w.WriteNumber("count", b.NumPositions);
                w.WriteString("group", b.Group ?? "");
                w.WriteString("type", b.GetType().Name);
                w.WriteEndObject();
            }
            w.WriteEndArray();
            w.WriteString("log", log.ToString());
            w.WriteEndObject();
        }
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    // Cache of the last solved circuit; solving is the expensive symbolic step.
    static string? cacheKey;
    static TransientSolution? cacheSolution;
    static Circuit.Circuit? cacheCircuit;

    static string lastStats = "{}";
    /// <summary>JSON stats of the last Process call: {solveSeconds, simSeconds, realtime, peak}.</summary>
    [JSExport]
    public static string LastStats() => lastStats;

    /// <summary>
    /// Runs a mono signal through the circuit.
    /// options JSON: {sampleRate, oversample, iterations, gainInDb, gainOutDb, pots:{name:value}, switches:{name:position}}
    /// </summary>
    [JSExport]
    public static double[] Process(string schxXml, string optionsJson, double[] input)
    {
        using var doc = JsonDocument.Parse(optionsJson);
        var o = doc.RootElement;
        int sampleRate = o.GetProperty("sampleRate").GetInt32();
        int oversample = o.GetProperty("oversample").GetInt32();
        int iterations = o.GetProperty("iterations").GetInt32();
        double gi = Math.Pow(10, o.GetProperty("gainInDb").GetDouble() / 20);
        double go = Math.Pow(10, o.GetProperty("gainOutDb").GetDouble() / 20);
        bool fresh = o.TryGetProperty("fresh", out var fr) && fr.GetBoolean();   // bypass the solver cache
        var pots = new SortedDictionary<string, double>();
        foreach (var p in o.GetProperty("pots").EnumerateObject()) pots[p.Name] = p.Value.GetDouble();
        var switches = new SortedDictionary<string, int>();      // switch positions change the equations, so they are part of the solver cache key
        if (o.TryGetProperty("switches", out var sws))
            foreach (var p in sws.EnumerateObject()) switches[p.Name] = p.Value.GetInt32();

        var log = new StringLog();
        string key = $"{schxXml.GetHashCode()}|{sampleRate}|{oversample}|" + string.Join(",", pots.Select(k => $"{k.Key}={k.Value:R}")) + "|" + string.Join(",", switches.Select(k => $"{k.Key}={k.Value}"));
        var sw = Stopwatch.StartNew();
        double solveSeconds = 0;
        if (fresh || key != cacheKey)
        {
            var circuit = Build(schxXml, log);
            foreach (var kv in pots)
                foreach (var p in circuit.Components.OfType<IPotControl>().Where(p => ((Component)p).Name == kv.Key))
                    p.PotValue = Math.Clamp(kv.Value, 0, 1);
            foreach (var kv in switches)
                foreach (var b in circuit.Components.OfType<IButtonControl>().Where(b => ((Component)b).Name == kv.Key))
                    b.Position = Math.Clamp(kv.Value, 0, b.NumPositions - 1);

            if (circuit.Components.OfType<Input>().Count() != 1)
                throw new InvalidOperationException("The circuit needs exactly one Input component.");
            if (!circuit.Components.OfType<Speaker>().Any())
                throw new InvalidOperationException("The circuit has no Speaker (output) component.");

            var analysis = circuit.Analyze();
            cacheSolution = TransientSolution.Solve(analysis, (Real)1 / (sampleRate * oversample), log);
            cacheCircuit = circuit;
            cacheKey = key;
            solveSeconds = sw.Elapsed.TotalSeconds;
        }
        var C = cacheCircuit!;

        Expression sumOut = 0;
        foreach (var s in C.Components.OfType<Speaker>()) sumOut += s.Out;
        var sim = new Simulation(cacheSolution!)
        {
            Oversample = oversample,
            Iterations = iterations,
            Input = new[] { C.Components.OfType<Input>().Single().In },
            Output = new[] { sumOut },
        };

        int frames = input.Length;
        var output = new double[frames];
        const int Chunk = 2048;
        var inBuf = new double[Chunk];
        var outBuf = new double[Chunk];
        double peak = 0;
        sw.Restart();
        try
        {
            for (int pos = 0; pos < frames; pos += Chunk)
            {
                int N = Math.Min(Chunk, frames - pos);
                if (inBuf.Length != N) { inBuf = new double[N]; outBuf = new double[N]; }
                for (int n = 0; n < N; n++) inBuf[n] = input[pos + n] * gi;
                sim.Run(inBuf, outBuf);
                for (int n = 0; n < N; n++)
                {
                    double v = outBuf[n] * go;
                    output[pos + n] = v;
                    peak = Math.Max(peak, Math.Abs(v));
                }
                ReportProgress((pos + N) / (double)frames);
            }
        }
        catch (SimulationDiverged ex)
        {
            throw new InvalidOperationException(
                $"Simulation diverged at sample {ex.At}. Try a lower input gain, more oversampling or more iterations.");
        }
        double simSeconds = sw.Elapsed.TotalSeconds;
        lastStats = JsonSerializer.Serialize(new Dictionary<string, double>
        {
            ["solveSeconds"] = solveSeconds,
            ["simSeconds"] = simSeconds,
            ["realtime"] = frames / (double)sampleRate / Math.Max(simSeconds, 1e-9),
            ["peak"] = peak,
        });
        return output;
    }
}
