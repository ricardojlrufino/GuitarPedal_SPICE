using Circuit;
using ComputerAlgebra;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using Util;

namespace ProcessWav
{
    class Program
    {
        const string Usage = @"Usage: process-wav <input.wav> <circuit.schx> <output.wav> [options]
       process-wav --list-pots <circuit.schx>

Passes a WAV file through a LiveSPICE circuit (offline, not real time).
Multi-channel input is mixed down to mono. The circuit needs exactly one Input
component; the output is the sum of all Speaker components.

Options:
  --oversample N     Oversampling factor (default 8)
  --iterations N     Max Newton iterations per sample (default 8)
  --gain-in dB       Gain applied to the input before the circuit (default 0)
  --gain-out dB      Gain applied to the output (default 0)
  --pot NAME=VALUE   Set a potentiometer / variable resistor (0..1). Repeatable.
  --switch NAME=POS  Set a switch (SPDT, SP3T, ...) to a position, 0-based. Repeatable.
  --float            Write 32-bit float WAV instead of 16-bit PCM
  --list-pots        List the controls (pots and switches) of the circuit and exit
  --stats-json FILE  Write timing stats ({solveSeconds, simSeconds, realtime, peak}) as JSON
  --progress         Print 'PROGRESS <0..1>' lines on stderr while simulating
  -v                 Verbose circuit analysis log";

        static int Main(string[] args)
        {
            var pos = new List<string>();
            int oversample = 8, iterations = 8;
            double gainIn = 0, gainOut = 0;
            bool asFloat = false, listPots = false, verbose = false, progress = false;
            string? statsJson = null;
            var pots = new Dictionary<string, double>();
            var switches = new Dictionary<string, int>();
            try
            {
                for (int i = 0; i < args.Length; i++)
                {
                    string a = args[i];
                    string Next() => i + 1 < args.Length ? args[++i] : throw new ArgumentException($"{a} needs a value");
                    double D(string s) => double.Parse(s, CultureInfo.InvariantCulture);
                    switch (a)
                    {
                        case "--oversample": oversample = int.Parse(Next()); break;
                        case "--iterations": iterations = int.Parse(Next()); break;
                        case "--gain-in": gainIn = D(Next()); break;
                        case "--gain-out": gainOut = D(Next()); break;
                        case "--float": asFloat = true; break;
                        case "--list-pots": listPots = true; break;
                        case "-v": verbose = true; break;
                        case "--progress": progress = true; break;
                        case "--stats-json": statsJson = Next(); break;
                        case "-h": case "--help": Console.WriteLine(Usage); return 0;
                        case "--switch":
                            {
                                var sv = args[++i].Split(new[] { '=' }, 2);
                                if (sv.Length != 2) throw new ArgumentException("--switch expects NAME=POSITION");
                                switches[sv[0]] = int.Parse(sv[1], CultureInfo.InvariantCulture);
                            }
                            break;
                        case "--pot":
                            var kv = Next().Split('=', 2);
                            if (kv.Length != 2) throw new ArgumentException("--pot expects NAME=VALUE");
                            pots[kv[0]] = D(kv[1]);
                            break;
                        default:
                            if (a.StartsWith("--")) throw new ArgumentException("Unknown option " + a);
                            pos.Add(a); break;
                    }
                }
                if (listPots ? pos.Count != 1 : pos.Count != 3) { Console.Error.WriteLine(Usage); return 2; }
            }
            catch (Exception ex) when (ex is ArgumentException || ex is FormatException)
            {
                Console.Error.WriteLine("Error: " + ex.Message + "\n\n" + Usage);
                return 2;
            }

            ILog log = new ConsoleLog() { Verbosity = verbose ? MessageType.Info : MessageType.Error };
            string schx = listPots ? pos[0] : pos[1];
            var solveClock = Stopwatch.StartNew();
            var circuit = Schematic.Load(schx, log).Build(log);

            if (listPots)
            {
                foreach (var p in circuit.Components.OfType<IPotControl>())
                    Console.WriteLine($"{((Component)p).Name,-12} {p.PotValue:G3}  group='{p.Group}'  ({p.GetType().Name})");
                foreach (var b in circuit.Components.OfType<IButtonControl>())
                    Console.WriteLine($"{((Component)b).Name,-12} position {b.Position} of {b.NumPositions}  group='{b.Group}'  ({b.GetType().Name})");
                return 0;
            }

            foreach (var kv in switches)
            {
                var matches = circuit.Components.OfType<IButtonControl>().Where(b => ((Component)b).Name == kv.Key).ToList();
                if (matches.Count == 0)
                {
                    Console.Error.WriteLine($"Error: no switch named '{kv.Key}'. Use --list-pots.");
                    return 2;
                }
                foreach (var b in matches) b.Position = Math.Clamp(kv.Value, 0, b.NumPositions - 1);
            }

            foreach (var kv in pots)
            {
                var matches = circuit.Components.OfType<IPotControl>().Where(p => ((Component)p).Name == kv.Key).ToList();
                if (matches.Count() == 0)
                {
                    Console.Error.WriteLine($"Error: no control named '{kv.Key}'. Use --list-pots.");
                    return 2;
                }
                foreach (var p in matches) p.PotValue = Math.Clamp(kv.Value, 0, 1);
            }

            var inputs = circuit.Components.OfType<Input>().ToList();
            var speakers = circuit.Components.OfType<Speaker>().ToList();
            if (inputs.Count != 1) { Console.Error.WriteLine($"Error: circuit needs exactly one Input, found {inputs.Count}."); return 1; }
            if (speakers.Count == 0) { Console.Error.WriteLine("Error: circuit has no Speaker (output) component."); return 1; }

            // Read audio (mono mixdown).
            float[] raw = Wav.Read(pos[0], out int sampleRate, out int channels);
            int frames = raw.Length / channels;
            var input = new double[frames];
            double gi = Math.Pow(10, gainIn / 20);
            for (int n = 0; n < frames; n++)
            {
                double sum = 0;
                for (int c = 0; c < channels; c++) sum += raw[n * channels + c];
                input[n] = sum / channels * gi;
            }
            Console.WriteLine($"Input: {frames} frames @ {sampleRate} Hz, {channels} ch ({frames / (double)sampleRate:F2} s)");

            var sw = Stopwatch.StartNew();
            Console.Write("Analyzing and solving circuit... ");
            var analysis = circuit.Analyze();
            var solution = TransientSolution.Solve(analysis, (Real)1 / (sampleRate * oversample), log);
            double solveSeconds = solveClock.Elapsed.TotalSeconds;
            Console.WriteLine($"{solveSeconds:F2} s");

            Expression sumOut = 0;
            foreach (var s in speakers) sumOut += s.Out;
            var sim = new Simulation(solution)
            {
                Oversample = oversample,
                Iterations = iterations,
                Input = new[] { inputs[0].In },
                Output = new[] { sumOut },
            };

            var output = new float[frames];
            double go = Math.Pow(10, gainOut / 20), peak = 0;
            const int Chunk = 4096;
            var inBuf = new double[Chunk];
            var outBuf = new double[Chunk];
            sw.Restart();
            try
            {
                for (int pos0 = 0; pos0 < frames; pos0 += Chunk)
                {
                    int N = Math.Min(Chunk, frames - pos0);
                    if (inBuf.Length != N) { inBuf = new double[N]; outBuf = new double[N]; }
                    Array.Copy(input, pos0, inBuf, 0, N);
                    sim.Run(inBuf, outBuf);
                    for (int n = 0; n < N; n++)
                    {
                        double v = outBuf[n] * go;
                        output[pos0 + n] = (float)v;
                        peak = Math.Max(peak, Math.Abs(v));
                    }
                    if (!Console.IsOutputRedirected) Console.Write($"\rSimulating: {100.0 * (pos0 + N) / frames:F0}%");
                    if (progress) Console.Error.WriteLine("PROGRESS " + ((pos0 + N) / (double)frames).ToString("0.####", CultureInfo.InvariantCulture));
                }
            }
            catch (SimulationDiverged ex)
            {
                Console.Error.WriteLine($"\nError: simulation diverged at sample {ex.At}. Try a lower input level (--gain-in -6), more --oversample, or more --iterations.");
                return 1;
            }
            double secs = sw.Elapsed.TotalSeconds;
            Console.WriteLine($"\rSimulated in {secs:F2} s ({frames / (double)sampleRate / secs:F2}x real time), peak {peak:F3} ({20 * Math.Log10(Math.Max(peak, 1e-9)):F1} dBFS)");
            if (peak > 1 && !asFloat)
                Console.WriteLine("Warning: output clips in 16-bit. Use --gain-out or --float.");

            if (statsJson != null)
                File.WriteAllText(statsJson, string.Format(CultureInfo.InvariantCulture,
                    "{{\"solveSeconds\":{0},\"simSeconds\":{1},\"realtime\":{2},\"peak\":{3}}}",
                    solveSeconds, secs, frames / (double)sampleRate / secs, peak));
            Wav.Write(pos[2], output, sampleRate, asFloat);
            Console.WriteLine("Wrote " + pos[2]);
            return 0;
        }
    }
}
