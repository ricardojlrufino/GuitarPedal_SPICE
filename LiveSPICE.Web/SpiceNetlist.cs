using Circuit;
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;
using Component = Circuit.Component;

/// <summary>Exports a built <see cref="Circuit.Circuit"/> as a SPICE netlist (.cir) that LTspice can open.</summary>
public static class SpiceNetlist
{
    static string N(double v) => v.ToString("R", CultureInfo.InvariantCulture);
    static double Val(Quantity q, double fallback)
    {
        try { double d = (double)q; return double.IsNaN(d) ? fallback : d; } catch { return fallback; }
    }

    public static string Export(Circuit.Circuit c)
    {
        var sb = new StringBuilder();                          // component lines
        var pars = new List<string>();                         // .param lines
        var potNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        bool hasInput = false;
        var nodeNames = new Dictionary<Node, string>();
        var used = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var models = new Dictionary<string, string>();       // model name -> .model line
        int nc = 0, auto = 0;

        string Node(Terminal t)
        {
            var n = t.ConnectedTo;
            if (n == null) return "NC" + (++nc);                       // dangling terminal gets its own node
            if (nodeNames.TryGetValue(n, out var s)) return s;
            string raw = n.Name ?? "";
            if (raw.Equals("GND", StringComparison.OrdinalIgnoreCase) || raw == "0") s = "0";
            else
            {
                s = new string(raw.Where(ch => char.IsLetterOrDigit(ch)).ToArray());
                if (s.Length == 0 || raw.StartsWith("_")) s = Suggest(n);      // unnamed net: name it after what is connected
                if (s.Length == 0 || !used.Add(s)) { do s = "N" + (++auto).ToString("000"); while (!used.Add(s)); }
            }
            nodeNames[n] = s; return s;
        }
        string Suggest(Node n)
        {
            string best = ""; int bestRank = int.MaxValue;
            foreach (var t in n.Connected)
            {
                string nm = new string((t.Owner.Name ?? "").Where(ch => char.IsLetterOrDigit(ch) || ch == '_').ToArray());
                int rank; string cand;
                switch (t.Owner)
                {
                    case Speaker sp when ReferenceEquals(t, sp.Anode): rank = 0; cand = "OUT"; break;
                    case Input i when ReferenceEquals(t, i.Anode): rank = 1; cand = "IN"; break;
                    case Rail: rank = 2; cand = "VCC"; break;
                    case BipolarJunctionTransistor q:
                        rank = 3; cand = nm + (ReferenceEquals(t, q.Collector) ? "_c" : ReferenceEquals(t, q.Base) ? "_b" : "_e"); break;
                    case JunctionFieldEffectTransistor j:
                        rank = 3; cand = nm + (ReferenceEquals(t, j.Drain) ? "_d" : ReferenceEquals(t, j.Gate) ? "_g" : "_s"); break;
                    case Triode tr:
                        rank = 3; cand = nm + (ReferenceEquals(t, tr.Plate) ? "_p" : ReferenceEquals(t, tr.Grid) ? "_g" : "_k"); break;
                    case IdealOpAmp o when ReferenceEquals(t, o.Out): rank = 4; cand = nm + "_out"; break;
                    default: continue;
                }
                if (rank < bestRank) { bestRank = rank; best = cand; }
            }
            return best;
        }
        string PotParams(string name, SweepType sweep, double wipe)
        {
            string nm = new string(name.Where(ch => char.IsLetterOrDigit(ch) || ch == '_').ToArray()), u = nm; int k = 1;
            while (!potNames.Add(u)) u = nm + "_" + (++k);
            bool rev = sweep >= SweepType.ReverseLinear;
            string x = $"min(max(pos_{u},0.001),0.999)", xs = rev ? $"(1-{x})" : x;
            string w = sweep switch
            {
                SweepType.Logarithmic or SweepType.ReverseLogarithmic => $"(exp(2*x_{u})-1)/(exp(2)-1)",
                SweepType.AntiLogarithmic or SweepType.ReverseAntiLogarithmic => $"1-(exp(2*(1-x_{u}))-1)/(exp(2)-1)",
                SweepType.Sigmoid or SweepType.ReverseSigmoid => $"1/(1+pwr(x_{u}/(1-x_{u}),-1.8))",
                SweepType.AntiSigmoid or SweepType.ReverseAntiSigmoid => $"1/(1+pwr(x_{u}/(1-x_{u}),-{N(1 / 1.8)}))",
                _ => $"x_{u}",
            };
            pars.Add($".param pos_{u}={N(wipe)}   ; {name}: knob position 0..1 ({sweep})");
            pars.Add($".param x_{u}={{{xs}}}");
            pars.Add($".param w_{u}={{{w}}}");
            return u;
        }
        string Id(Component comp, string prefix)
        {
            string name = new string((comp.Name ?? "").Where(ch => char.IsLetterOrDigit(ch) || ch == '_').ToArray());
            return name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ? name : prefix + name;
        }
        void Line(string s) => sb.AppendLine(s);

        string title = string.IsNullOrWhiteSpace(c.Name) ? "LiveSPICE circuit" : c.Name.Replace('\n', ' ');

        foreach (var comp in c.Components)
        {
            switch (comp)
            {
                case Ground: case Label: case Port: case NamedWire: break;      // only define nodes
                case Speaker s:
                {
                    double z = Val(s.Impedance, double.PositiveInfinity);
                    Line($"{Id(s, "R")} {Node(s.Anode)} {Node(s.Cathode)} {(double.IsInfinity(z) ? "1Meg" : N(z))}   ; speaker/output load");
                    break;
                }
                case Input i:
                    if (!hasInput) { hasInput = true; pars.Add($".param sig_f=1k sig_amp={N(Val(i.V0dBFS, 1))}   ; test signal: frequency and amplitude"); }
                    Line($"{Id(i, "V")} {Node(i.Anode)} {Node(i.Cathode)} SINE(0 {{sig_amp}} {{sig_f}}) AC 1   ; audio input");
                    break;
                case VoltageSource v:
                {
                    double dc; bool isDc = true;
                    try { dc = (double)v.Voltage; } catch { dc = 0; isDc = false; }
                    Line($"{Id(v, "V")} {Node(v.Anode)} {Node(v.Cathode)} " + (isDc ? $"DC {N(dc)}" : "SINE(0 1 100)"));
                    break;
                }
                case Rail r:
                    Line($"{Id(r, "V")} {Node(r.Terminal)} 0 DC {N(Val(r.Voltage, 0))}");
                    break;
                case CurrentSource cs:
                    Line($"{Id(cs, "I")} {Node(cs.Anode)} {Node(cs.Cathode)} DC {N(Val(cs.Current, 0))}");
                    break;
                case Resistor r:
                    Line($"{Id(r, "R")} {Node(r.Anode)} {Node(r.Cathode)} {N(Val(r.Resistance, 0))}");
                    break;
                case Capacitor cap:
                    Line($"{Id(cap, "C")} {Node(cap.Anode)} {Node(cap.Cathode)} {N(Val(cap.Capacitance, 0))}");
                    break;
                case Inductor l:
                    Line($"{Id(l, "L")} {Node(l.Anode)} {Node(l.Cathode)} {N(Val(l.Inductance, 0))}");
                    break;
                case Conductor w:
                    Line($"{Id(w, "R")} {Node(w.Anode)} {Node(w.Cathode)} 1u   ; short");
                    break;
                case VariableResistor vr:
                {
                    string u = PotParams(vr.Name, vr.Sweep, vr.Wipe);
                    Line($"{Id(vr, "R")} {Node(vr.Anode)} {Node(vr.Cathode)} {{{N(Val(vr.Resistance, 0))}*w_{u}}}");
                }
                    break;
                case Potentiometer p:
                {
                    double r = Val(p.Resistance, 0);
                    string u = PotParams(p.Name, p.Sweep, p.Wipe);
                    string a = Node(p.Anode), k = Node(p.Cathode), wp = Node(p.Wiper), id = Id(p, "R");
                    Line($"{id}a {k} {wp} {{{N(r)}*w_{u}}}   ; {p.Name}: cathode-wiper");
                    Line($"{id}b {a} {wp} {{{N(r)}*(1-w_{u})}}   ; {p.Name}: anode-wiper");
                    break;
                }
                case Diode d:
                {
                    string m = "D_" + (d.PartNumber is { Length: > 0 } pn ? new string(pn.Where(char.IsLetterOrDigit).ToArray()) : d.Name);
                    models[m] = $".model {m} D(IS={N(Val(d.IS, 1e-12))} N={N(Val(d.n, 1))})";
                    Line($"{Id(d, "D")} {Node(d.Anode)} {Node(d.Cathode)} {m}");
                    break;
                }
                case BipolarJunctionTransistor q:
                {
                    string m = (q.PartNumber is { Length: > 0 } pn ? "Q_" + new string(pn.Where(char.IsLetterOrDigit).ToArray()) : "Q_" + q.Name);
                    models[m] = $".model {m} {q.Type}(IS={N(Val(q.IS, 1e-12))} BF={N(Val(q.BF, 100))} BR={N(Val(q.BR, 1))})";
                    Line($"{Id(q, "Q")} {Node(q.Collector)} {Node(q.Base)} {Node(q.Emitter)} {m}");
                    break;
                }
                case JunctionFieldEffectTransistor j:
                {
                    string m = (j.PartNumber is { Length: > 0 } pn ? "J_" + new string(pn.Where(char.IsLetterOrDigit).ToArray()) : "J_" + j.Name);
                    models[m] = $".model {m} {(j.Type == JfetType.N ? "NJF" : "PJF")}(Beta={N(Val(j.Beta, 1e-4))} Vto={N(Val(j.Vt0, -2))} Lambda={N(Val(j.Lambda, 0))} IS={N(Val(j.IS, 1e-14))} N={N(Val(j.n, 1))})";
                    Line($"{Id(j, "J")} {Node(j.Drain)} {Node(j.Gate)} {Node(j.Source)} {m}");
                    break;
                }
                case OpAmp o:                       // must precede IdealOpAmp (base class); mirrors OpAmp.Analyze
                {
                    string id = new string(o.Name.Where(ch => char.IsLetterOrDigit(ch) || ch == '_').ToArray());
                    string pp = $"{id}_pp", pos = Node(o.Positive), neg = Node(o.Negative), outn = Node(o.Out);
                    double aol = Val(o.Aol, 1e6), gbp = Val(o.GBP, 1e6), rp = 1000;
                    Line($"* op-amp {o.Name}: input resistance, gain stage with single pole (GBP), rail limiter, output resistance");
                    Line($"Rin_{id} {neg} {pos} {N(Val(o.Rin, 1e6))}");
                    Line($"G_{id} {pp} 0 {neg} {pos} {N(aol / rp)}");
                    Line($"Rp_{id} {pp} 0 {N(rp)}");
                    Line($"Cp_{id} {pp} 0 {N(1 / (2 * Math.PI * rp * gbp / aol))}");
                    var tv = o.Terminals.ToArray();   // Positive, Negative, Out, Vcc+, Vcc-
                    if (tv.Length >= 5 && tv[3].IsConnected && tv[4].IsConnected)
                    {
                        models["D_OPAMPLIM"] = ".model D_OPAMPLIM D(IS=8e-16 N=1)";
                        Line($"Vhi_{id} {Node(tv[3])} {id}_cc 2");          // clamp ≈ Vcc+ - 2 V
                        Line($"Dhi_{id} {pp} {id}_cc D_OPAMPLIM");
                        Line($"Vlo_{id} {Node(tv[4])} {id}_ee -2");         // clamp ≈ Vcc- + 2 V
                        Line($"Dlo_{id} {id}_ee {pp} D_OPAMPLIM");
                    }
                    Line($"Rout_{id} {pp} {outn} {N(Val(o.Rout, 100))}");
                    break;
                }
                case IdealOpAmp o:
                    Line($"{Id(o, "E")} {Node(o.Out)} 0 {Node(o.Positive)} {Node(o.Negative)} 1e9");
                    break;
                case SinglePoleSwitch sw:
                    for (int i = 0; i < sw.Throws.Length; i++)
                        Line(i == sw.Position
                            ? $"R{sw.Name}_{i} {Node(sw.Common)} {Node(sw.Throws[i])} 1m   ; {sw.Name} position {i + 1}"
                            : $"* {sw.Name} throw {i + 1} open");
                    break;
                case Circuit.Switch sw:
                    Line(sw.Closed ? $"{Id(sw, "R")} {Node(sw.Anode)} {Node(sw.Cathode)} 1m   ; closed switch" : $"* {sw.Name} open");
                    break;
                case Transformer t:
                {
                    double lp = 1, k = (double)t.Turns.D / t.Turns.N; string id = Id(t, "L");
                    Line($"{id}p {Node(t.Terminals.ElementAt(0))} {Node(t.Terminals.ElementAt(1))} {N(lp)}");
                    Line($"{id}s {Node(t.Terminals.ElementAt(2))} {Node(t.Terminals.ElementAt(3))} {N(lp * k * k)}");
                    Line($"K{t.Name} {id}p {id}s 0.9999");
                    break;
                }
                case CenterTapTransformer t:
                {
                    double k = (double)t.Turns.D / t.Turns.N / 2; string id = Id(t, "L");
                    var term = t.Terminals.ToArray();      // pa, pc, sa, st, sc
                    Line($"{id}p {Node(term[0])} {Node(term[1])} 1");
                    Line($"{id}s1 {Node(term[2])} {Node(term[3])} {N(k * k)}");
                    Line($"{id}s2 {Node(term[3])} {Node(term[4])} {N(k * k)}");
                    Line($"K{t.Name} {id}p {id}s1 {id}s2 0.9999");
                    break;
                }
                case Triode t:                      // no built-in triode in LTspice: Child-Langmuir behavioural current source
                    Line($"B{t.Name} {Node(t.Plate)} {Node(t.Cathode)} I={N(t.K)}*pwr(max(V({Node(t.Grid)},{Node(t.Cathode)})+V({Node(t.Plate)},{Node(t.Cathode)})/{N(t.Mu)},0),1.5)   ; triode approximation");
                    break;
                default:
                    Line($"* UNSUPPORTED component {comp.TypeName} {comp.Name} — not exported");
                    break;
            }
        }
        var outSb = new StringBuilder();
        outSb.AppendLine("* " + title);
        outSb.AppendLine("* Exported from LiveSPICE Web. Knob positions are .param values (pos_<name>, 0..1); switches are exported at their current position.");
        foreach (var l in pars) outSb.AppendLine(l);
        outSb.Append(sb);
        foreach (var m in models.Values) outSb.AppendLine(m);
        outSb.AppendLine(hasInput ? ".tran 0 {20/sig_f} 0 {1/(200*sig_f)}   ; 20 cycles of the test signal" : ".tran 0 0.05 0 10u");
        outSb.AppendLine("*.ac dec 50 10 20k");
        outSb.AppendLine("*.op");
        outSb.AppendLine(".end");
        return outSb.ToString();
    }
}
