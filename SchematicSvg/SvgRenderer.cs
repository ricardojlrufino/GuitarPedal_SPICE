using Circuit;
using System;
using System.Globalization;
using System.Linq;
using System.Text;

namespace SchematicSvg
{
    /// <summary>Renders a LiveSPICE schematic to SVG, mirroring SchematicControls' WPF drawing.</summary>
    public static class SvgRenderer
    {
        static string F(double v) => v.ToString("0.##", CultureInfo.InvariantCulture);

        static string Color(EdgeType e) => e switch
        {
            EdgeType.Wire => "#00008b",
            EdgeType.Black => "#000000",
            EdgeType.Gray => "#808080",
            EdgeType.Red => "#ff0000",
            EdgeType.Green => "#00c000",
            EdgeType.Blue => "#0000ff",
            EdgeType.Yellow => "#d0b000",
            EdgeType.Cyan => "#00b0b0",
            EdgeType.Magenta => "#ff00ff",
            EdgeType.Orange => "#ff8c00",
            _ => "#000000",
        };

        static double Align(Alignment a) => a switch { Alignment.Near => 0.0, Alignment.Center => 0.5, _ => 1.0 };
        static int Cos(int t) => (((t % 4) + 4) % 4) switch { 0 => 1, 2 => -1, _ => 0 };
        static int Sin(int t) => Cos(t - 1);

        /// <summary>Complete standalone SVG document of a schematic.</summary>
        public static string Render(Schematic schematic, bool text = true, double scale = 2)
        {
            var lo = schematic.LowerBound; var hi = schematic.UpperBound;
            const int Pad = 20;
            double vx = lo.x - Pad, vy = lo.y - Pad, vw = hi.x - lo.x + 2 * Pad, vh = hi.y - lo.y + 2 * Pad;

            var sb = new StringBuilder();
            sb.AppendLine($"<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"{F(vx)} {F(vy)} {F(vw)} {F(vh)}\" width=\"{F(vw * scale)}\" height=\"{F(vh * scale)}\" stroke-linecap=\"round\" stroke-linejoin=\"round\">");
            sb.AppendLine($"<rect x=\"{F(vx)}\" y=\"{F(vy)}\" width=\"{F(vw)}\" height=\"{F(vh)}\" fill=\"#fff\"/>");
            sb.Append(RenderBody(schematic, text, null));
            sb.AppendLine("</svg>");
            return sb.ToString();
        }

        /// <summary>
        /// The drawing of a schematic as SVG elements (no &lt;svg&gt; wrapper). When <paramref name="idOf"/> is given the
        /// output is meant for interactive editing: every element is a group with data-id / data-b (bounds) attributes,
        /// with an invisible hit area, and unconnected terminals are drawn in red.
        /// </summary>
        public static string RenderBody(Schematic schematic, bool text, Func<Element, int>? idOf)
        {
            bool edit = idOf != null;
            var sb = new StringBuilder();
            sb.AppendLine("<g fill=\"none\" stroke-width=\"1\">");

            foreach (var w in schematic.Wires)
            {
                if (edit)
                {
                    var lo = w.LowerBound; var hi = w.UpperBound;
                    sb.AppendLine($"<g class=\"el wire\" data-id=\"{idOf(w)}\" data-b=\"{lo.x},{lo.y},{hi.x},{hi.y}\">");
                    sb.AppendLine($"<line class=\"hit\" x1=\"{w.A.x}\" y1=\"{w.A.y}\" x2=\"{w.B.x}\" y2=\"{w.B.y}\" stroke=\"transparent\" stroke-width=\"5\" pointer-events=\"stroke\"/>");
                }
                sb.AppendLine($"<line x1=\"{w.A.x}\" y1=\"{w.A.y}\" x2=\"{w.B.x}\" y2=\"{w.B.y}\" stroke=\"{Color(EdgeType.Wire)}\"/>");
                foreach (var p in new[] { w.A, w.B })
                {
                    bool loose = edit && w.Terminals.All(t => t.ConnectedTo == null);
                    sb.AppendLine($"<rect x=\"{F(p.x - 0.9)}\" y=\"{F(p.y - 0.9)}\" width=\"1.8\" height=\"1.8\" fill=\"{Color(EdgeType.Wire)}\" stroke=\"none\"/>");
                }
                if (edit) sb.AppendLine("</g>");
            }

            foreach (var sym in schematic.Symbols)
            {
                var layout = sym.Component.LayoutSymbol();
                if (edit)
                {
                    var lo = sym.LowerBound; var hi = sym.UpperBound;
                    sb.AppendLine($"<g class=\"el sym\" data-id=\"{idOf(sym)}\" data-b=\"{lo.x},{lo.y},{hi.x},{hi.y}\" data-name=\"{System.Security.SecurityElement.Escape(sym.Component.ToString())}\">");
                    sb.AppendLine($"<rect class=\"hit\" x=\"{lo.x}\" y=\"{lo.y}\" width=\"{hi.x - lo.x}\" height=\"{hi.y - lo.y}\" fill=\"transparent\" stroke=\"none\" pointer-events=\"all\"/>");
                }
                else sb.AppendLine($"<g id=\"{System.Security.SecurityElement.Escape(sym.Component.Name)}\">");
                DrawLayout(sb, layout, sym.Position, sym.Rotation, sym.Flip, text, edit);
                sb.AppendLine("</g>");
            }
            sb.AppendLine("</g>");
            return sb.ToString();
        }

        /// <summary>A single component drawn at the origin (for palette previews and the placement ghost).</summary>
        public static string RenderComponent(Component c, bool text, int rotation, bool flip)
        {
            var sb = new StringBuilder();
            sb.AppendLine("<g fill=\"none\" stroke-width=\"1\">");
            DrawLayout(sb, c.LayoutSymbol(), new Coord(0, 0), rotation, flip, text, false);
            sb.AppendLine("</g>");
            return sb.ToString();
        }

        static void DrawLayout(StringBuilder sb, SymbolLayout layout, Coord position, int rotation, bool flip, bool text, bool edit)
        {
            int cos = Cos(rotation), sin = Sin(rotation);
            // Same mapping as Circuit.Symbol.MapToGlobal (layout space -> schematic space, y down).
            (double x, double y) T(Circuit.Point p)
            {
                double x = p.x, y = flip ? p.y : -p.y;
                return (x * cos + y * sin + position.x, y * cos - x * sin + position.y);
            }
            double det = flip ? 1 : -1;
            string S(EdgeType e) => $"stroke=\"{Color(e)}\"";
            string Fill(bool fill, EdgeType e) => fill ? $"fill=\"{Color(e)}\"" : "fill=\"none\"";

            foreach (var l in layout.Lines)
            {
                var a = T(l.x1); var b = T(l.x2);
                sb.AppendLine($"<line x1=\"{F(a.x)}\" y1=\"{F(a.y)}\" x2=\"{F(b.x)}\" y2=\"{F(b.y)}\" {S(l.Edge)}/>");
            }
            foreach (var r in layout.Rectangles)
            {
                var a = T(r.x1); var b = T(r.x2);
                sb.AppendLine($"<rect x=\"{F(Math.Min(a.x, b.x))}\" y=\"{F(Math.Min(a.y, b.y))}\" width=\"{F(Math.Abs(b.x - a.x))}\" height=\"{F(Math.Abs(b.y - a.y))}\" {S(r.Edge)} {Fill(r.Fill, r.Edge)}/>");
            }
            foreach (var e in layout.Ellipses)
            {
                var a = T(e.x1); var b = T(e.x2);
                sb.AppendLine($"<ellipse cx=\"{F((a.x + b.x) / 2)}\" cy=\"{F((a.y + b.y) / 2)}\" rx=\"{F(Math.Abs(b.x - a.x) / 2)}\" ry=\"{F(Math.Abs(b.y - a.y) / 2)}\" {S(e.Edge)} {Fill(e.Fill, e.Edge)}/>");
            }
            foreach (var c in layout.Curves)
            {
                var pts = c.x.Select(T).Select(p => $"{F(p.x)},{F(p.y)}");
                sb.AppendLine($"<polyline points=\"{string.Join(" ", pts)}\" {S(c.Edge)}/>");
            }
            foreach (var arc in layout.Arcs)
            {
                var s = T(arc.Center + new Circuit.Point(Math.Cos(arc.StartAngle), Math.Sin(arc.StartAngle)) * arc.Radius);
                var e = T(arc.Center + new Circuit.Point(Math.Cos(arc.EndAngle), Math.Sin(arc.EndAngle)) * arc.Radius);
                bool large = Math.Abs(arc.StartAngle - arc.EndAngle) > Math.PI;
                bool clockwise = (arc.Direction == Direction.Clockwise) ^ (det > 0);
                double r = Math.Abs(arc.Radius);
                sb.AppendLine($"<path d=\"M{F(s.x)},{F(s.y)} A{F(r)},{F(r)} 0 {(large ? 1 : 0)} {(clockwise ? 1 : 0)} {F(e.x)},{F(e.y)}\" {S(arc.Type)}/>");
            }
            if (text)
            {
                foreach (var t in layout.Texts)
                {
                    double size = t.Size switch { Size.Small => 0.5, Size.Large => 1.5, _ => 1.0 };
                    double fs = 10 * size;
                    string str = t.String ?? "";
                    if (str.Length == 0) continue;
                    double tw = 0.6 * fs * str.Length, th = fs;
                    var p = T(t.x);
                    var q1 = T(new Circuit.Point(t.x.x - Align(t.HorizontalAlign), t.x.y + (1 - Align(t.VerticalAlign))));
                    var q2 = T(new Circuit.Point(t.x.x - (1 - Align(t.HorizontalAlign)), t.x.y + Align(t.VerticalAlign)));
                    double p1x = (q1.x - p.x) * tw, p1y = (q1.y - p.y) * th;
                    double p2x = (q2.x - p.x) * tw, p2y = (q2.y - p.y) * th;
                    double rx = Math.Min(p.x + p1x, p.x - p2x), ry = Math.Min(p.y + p1y, p.y - p2y);
                    sb.AppendLine($"<text x=\"{F(rx + tw / 2)}\" y=\"{F(ry + th / 2)}\" font-family=\"Courier New, monospace\" font-size=\"{F(fs)}\" text-anchor=\"middle\" dominant-baseline=\"central\" fill=\"#000\" stroke=\"none\" pointer-events=\"none\">{System.Security.SecurityElement.Escape(str)}</text>");
                }
            }
            foreach (var term in layout.Terminals)
            {
                var p = T(layout.MapTerminal(term));
                string col = edit && term.ConnectedTo == null ? Color(EdgeType.Red) : Color(EdgeType.Wire);
                sb.AppendLine($"<rect x=\"{F(p.x - 1)}\" y=\"{F(p.y - 1)}\" width=\"2\" height=\"2\" fill=\"{col}\" stroke=\"none\"/>");
            }
        }
    }
}
