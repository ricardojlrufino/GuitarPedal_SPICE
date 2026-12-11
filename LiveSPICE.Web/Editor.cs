using Circuit;
using SchematicSvg;
using System;
using System.Collections.Generic;
using System.ComponentModel;
using Component = Circuit.Component;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices.JavaScript;
using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Util;

/// <summary>
/// Schematic editor model, ported from the WPF editor (LiveSPICE/Controls/Editor). The schematic, its connectivity
/// rules, undo/redo and wire handling live here (C#); the browser only draws the SVG and sends commands.
/// Elements are addressed by integer ids; points are schematic coordinates (grid = 5).
/// </summary>
public static partial class Editor
{
    // ───────────── state ─────────────
    static Schematic sch = new Schematic(new Engine.StringLog());
    static readonly Dictionary<Element, int> ids = new();
    static readonly Dictionary<int, Element> byId = new();
    static int nextId = 1;
    static string circuitName = "", circuitDescription = "";

    static int Id(Element e)
    {
        if (!ids.TryGetValue(e, out int id)) { id = nextId++; ids[e] = id; byId[id] = e; }
        return id;
    }
    static List<Element> Els(string json)
    {
        var list = new List<Element>();
        foreach (var n in JsonSerializer.Deserialize<int[]>(json) ?? Array.Empty<int>())
            if (byId.TryGetValue(n, out var e) && sch.Elements.Contains(e)) list.Add(e);
        return list;
    }

    // ───────────── edits (undo/redo) ─────────────
    abstract class Edit { public abstract void Do(); public abstract void Undo(); }
    class Group : Edit
    {
        public readonly List<Edit> Items = new();
        public override void Do() { foreach (var i in Items) i.Do(); }
        public override void Undo() { for (int i = Items.Count - 1; i >= 0; i--) Items[i].Undo(); }
    }
    class AddEls : Edit
    {
        readonly List<Element> e; public AddEls(IEnumerable<Element> e) { this.e = e.ToList(); }
        public override void Do() => sch.Add(e); public override void Undo() => sch.Remove(e);
    }
    class RemoveEls : Edit
    {
        readonly List<Element> e; public RemoveEls(IEnumerable<Element> e) { this.e = e.ToList(); }
        public override void Do() => sch.Remove(e); public override void Undo() => sch.Add(e);
    }
    class MoveEls : Edit
    {
        readonly List<Element> e; readonly Coord d;
        public MoveEls(IEnumerable<Element> e, Coord d) { this.e = e.ToList(); this.d = d; }
        public override void Do() { foreach (var i in e) i.Move(d); } public override void Undo() { foreach (var i in e) i.Move(-d); }
    }
    class RotateEls : Edit
    {
        readonly List<Element> e; readonly int d; readonly Circuit.Point at;
        public RotateEls(IEnumerable<Element> e, int d, Circuit.Point at) { this.e = e.ToList(); this.d = d; this.at = at; }
        public override void Do() { foreach (var i in e) i.RotateAround(d, at); } public override void Undo() { foreach (var i in e) i.RotateAround(-d, at); }
    }
    class FlipEls : Edit
    {
        readonly List<Element> e; readonly double y;
        public FlipEls(IEnumerable<Element> e, double y) { this.e = e.ToList(); this.y = y; }
        public override void Do() { foreach (var i in e) i.FlipOver(y); } public override void Undo() { foreach (var i in e) i.FlipOver(y); }
    }
    // Values are stored as text: types like Quantity are mutable (Set() changes the object in place),
    // so a saved "old value" object would silently change together with the property.
    class SetPropEdit : Edit
    {
        readonly Component c; readonly PropertyInfo p; readonly string oldT, newT;
        public SetPropEdit(Component c, PropertyInfo p, string oldT, string newT) { this.c = c; this.p = p; this.oldT = oldT; this.newT = newT; }
        void Apply(string t) => p.SetValue(c, TypeDescriptor.GetConverter(p.PropertyType).ConvertFromString(null, CultureInfo.InvariantCulture, t));
        public override void Do() => Apply(newT);
        public override void Undo() => Apply(oldT);
    }

    // Wraps an edit whose first Do() has already been performed.
    class AlreadyDone : Edit
    {
        readonly Edit inner; bool first = true;
        public AlreadyDone(Edit inner) { this.inner = inner; }
        public override void Do() { if (first) first = false; else inner.Do(); }
        public override void Undo() => inner.Undo();
    }

    static readonly List<Edit> undo = new(), redo = new();
    static Group? group; static int groupDepth;
    static int version;

    static void Do(Edit e)
    {
        e.Do();
        if (group != null) { group.Items.Add(e); return; }
        undo.Add(e); redo.Clear(); version++;
    }
    static void BeginGroup() { if (groupDepth++ == 0) group = new Group(); }
    static void EndGroup()
    {
        if (--groupDepth > 0) return;
        var g = group!; group = null;
        if (g.Items.Count > 0) { undo.Add(g); redo.Clear(); version++; }
    }
    static void Reset(Schematic s)
    {
        sch = s; ids.Clear(); byId.Clear(); undo.Clear(); redo.Clear(); version = 0; group = null; groupDepth = 0;
        circuitName = s.Circuit.Name ?? ""; circuitDescription = s.Circuit.Description ?? "";
    }

    // ───────────── document ─────────────
    [JSExport] public static void New(string name) { var s = new Schematic(new Engine.StringLog()); s.Circuit.Name = name; Reset(s); }

    [JSExport]
    public static void Load(string xml) => Reset(Schematic.Deserialize(XElement.Parse(xml), new Engine.StringLog()));

    [JSExport]
    public static string Save()
    {
        sch.Circuit.Name = circuitName; sch.Circuit.Description = circuitDescription;
        return new XDocument(sch.Serialize()).ToString();
    }

    [JSExport]
    public static void SetMeta(string name, string description) { circuitName = name; circuitDescription = description; version++; }

    /// <summary>JSON: {svg, bounds:[x1,y1,x2,y2], canUndo, canRedo, version, name, description, elements}</summary>
    [JSExport]
    public static string Scene()
    {
        var lo = sch.LowerBound; var hi = sch.UpperBound;
        var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms))
        {
            w.WriteStartObject();
            w.WriteString("svg", SvgRenderer.RenderBody(sch, true, Id));
            w.WriteStartArray("bounds"); w.WriteNumberValue(lo.x); w.WriteNumberValue(lo.y); w.WriteNumberValue(hi.x); w.WriteNumberValue(hi.y); w.WriteEndArray();
            w.WriteBoolean("canUndo", undo.Count > 0); w.WriteBoolean("canRedo", redo.Count > 0);
            w.WriteNumber("version", version);
            w.WriteString("name", circuitName); w.WriteString("description", circuitDescription);
            w.WriteNumber("elements", sch.Elements.Count);
            w.WriteEndObject();
        }
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    [JSExport] public static bool Undo() { if (undo.Count == 0) return false; var e = undo[^1]; undo.RemoveAt(undo.Count - 1); e.Undo(); redo.Add(e); version++; return true; }
    [JSExport] public static bool Redo() { if (redo.Count == 0) return false; var e = redo[^1]; redo.RemoveAt(redo.Count - 1); e.Do(); undo.Add(e); version++; return true; }

    // ───────────── component library ─────────────
    static List<Component>? protos; static string? paletteJson;

    static readonly Type[] Common =
    {
        typeof(Conductor), typeof(Ground), typeof(Rail), typeof(Resistor), typeof(Capacitor), typeof(Inductor),
        typeof(VoltageSource), typeof(CurrentSource), typeof(NamedWire), typeof(Circuit.Label),
    };

    [JSExport]
    public static string Palette()
    {
        if (paletteJson != null) return paletteJson;
        protos = new List<Component>();
        var cats = new List<(string name, List<(int id, string name, string desc)> items)>();
        void Add(string cat, Component c, string? name = null, string? desc = null)
        {
            // Read everything first: some types (e.g. Specialization) throw until they are configured.
            string n = name ?? (string.IsNullOrEmpty(c.PartNumber) ? c.TypeName : c.PartNumber);
            string d = desc ?? c.Description ?? "";
            c.LayoutSymbol();
            var list = cats.FirstOrDefault(x => x.name == cat).items;
            if (list == null) { list = new(); cats.Add((cat, list)); }
            protos.Add(c);
            list.Add((protos.Count - 1, n, d));
        }
        Component? Make(Type t) { try { return (Component)Activator.CreateInstance(t)!; } catch { return null; } }

        foreach (var t in Common) { try { if (Make(t) is Component c) Add("Comuns", c); } catch { } }
        var skip = new HashSet<string> { "Error", "Warning", "UnserializedComponent" };
        foreach (var t in typeof(Component).Assembly.GetTypes()
                     .Where(t => t.IsPublic && !t.IsAbstract && typeof(Component).IsAssignableFrom(t) && t.GetCustomAttribute<ObsoleteAttribute>() == null && !skip.Contains(t.Name))
                     .OrderBy(t => t.Name))
        { try { if (Make(t) is Component c) Add("Genéricos", c); } catch { } }

        var asm = typeof(Editor).Assembly;
        foreach (var res in asm.GetManifestResourceNames().Where(n => n.StartsWith("lib/")).OrderBy(n => n))
        {
            string cat = Path.GetFileNameWithoutExtension(res.Substring(4));
            try
            {
                using var st = asm.GetManifestResourceStream(res)!;
                var doc = XDocument.Load(st);
                foreach (var x in doc.Element("Library")?.Elements("Component") ?? Enumerable.Empty<XElement>())
                {
                    try { Add(cat, Component.Deserialize(x)); } catch { }
                }
            }
            catch { }
        }

        var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms))
        {
            w.WriteStartArray();
            foreach (var (name, items) in cats)
            {
                w.WriteStartObject(); w.WriteString("category", name); w.WriteStartArray("items");
                foreach (var (id, n, d) in items) { w.WriteStartObject(); w.WriteNumber("id", id); w.WriteString("name", n); w.WriteString("desc", d); w.WriteEndObject(); }
                w.WriteEndArray(); w.WriteEndObject();
            }
            w.WriteEndArray();
        }
        return paletteJson = Encoding.UTF8.GetString(ms.ToArray());
    }

    /// <summary>SVG of a library component centered at the origin (placement ghost).</summary>
    [JSExport]
    public static string ProtoSvg(int protoId, int rotation, bool flip)
    {
        Palette();
        return SvgRenderer.RenderComponent(protos![protoId], false, rotation, flip);
    }

    // ───────────── editing commands ─────────────
    static Coord Snap(double x, double y) => new Coord((int)Math.Round(x / 5.0) * 5, (int)Math.Round(y / 5.0) * 5);

    /// <summary>Place a copy of a library component. Returns the new element id.</summary>
    [JSExport]
    public static int Add(int protoId, int x, int y, int rotation, bool flip)
    {
        Palette();
        var c = protos![protoId].Clone();
        c.Name = Component.UniqueName(sch.Symbols.Select(s => s.Component.Name), c.Name);
        var sym = new Symbol(c) { Position = Snap(x, y), Rotation = rotation, Flip = flip };
        Do(new AddEls(new Element[] { sym }));
        return Id(sym);
    }

    [JSExport]
    public static void Move(string idsJson, int dx, int dy)
    {
        var e = Els(idsJson);
        if (e.Count > 0 && (dx != 0 || dy != 0)) Do(new MoveEls(e, new Coord(dx, dy)));
    }

    static (Coord lo, Coord hi) Bounds(List<Element> e) =>
        (new Coord(e.Min(i => i.LowerBound.x), e.Min(i => i.LowerBound.y)), new Coord(e.Max(i => i.UpperBound.x), e.Max(i => i.UpperBound.y)));
    static Coord Center(List<Element> e) { var (lo, hi) = Bounds(e); return Snap((lo.x + hi.x) / 2.0, (lo.y + hi.y) / 2.0); }

    [JSExport]
    public static void Rotate(string idsJson, int delta)
    {
        var e = Els(idsJson); if (e.Count == 0) return;
        var c = Center(e); Do(new RotateEls(e, delta, new Circuit.Point(c.x, c.y)));
    }

    [JSExport]
    public static void Flip(string idsJson)
    {
        var e = Els(idsJson); if (e.Count == 0) return;
        Do(new FlipEls(e, Center(e).y));
    }

    [JSExport]
    public static void Delete(string idsJson)
    {
        var e = Els(idsJson); if (e.Count > 0) Do(new RemoveEls(e));
    }

    // Port of SchematicEditor.AddWire: merge overlapping wires and split at every terminal/junction on the segment.
    static void AddWireSegment(Coord A, Coord B)
    {
        if (A == B) return;
        if (A.x != B.x && A.y != B.y) throw new ArgumentException("Wires must be horizontal or vertical.");

        BeginGroup();
        var overlapping = sch.Wires.Where(i =>
            Wire.PointOnLine(A, i.A, i.B) && Wire.PointOnLine(B, i.A, i.B) && (
                Wire.PointOnSegment(A, i.A, i.B) || Wire.PointOnSegment(B, i.A, i.B) ||
                Wire.PointOnSegment(i.A, A, B) || Wire.PointOnSegment(i.B, A, B))).ToList();

        var a = new Coord(Math.Min(A.x, B.x), Math.Min(A.y, B.y));
        var b = new Coord(Math.Max(A.x, B.x), Math.Max(A.y, B.y));
        foreach (var w in overlapping)
        {
            a = new Coord(Math.Min(a.x, Math.Min(w.A.x, w.B.x)), Math.Min(a.y, Math.Min(w.A.y, w.B.y)));
            b = new Coord(Math.Max(b.x, Math.Max(w.A.x, w.B.x)), Math.Max(b.y, Math.Max(w.A.y, w.B.y)));
        }

        var terminals = new List<Coord> { a, b };
        foreach (var i in sch.Elements.Where(i => i.Intersects(a - 1, b + 1)).ToList())
        {
            foreach (var j in i.Terminals)
            {
                if (Wire.PointOnSegment(i.MapTerminal(j), a, b))
                {
                    if (!(i is Wire) || i.Terminals.Any(k => !Wire.PointOnLine(i.MapTerminal(k), a, b)))
                        terminals.Add(i.MapTerminal(j));
                }
            }
            if (i is Wire w)
            {
                var ia = w.MapTerminal(w.Anode); var ib = w.MapTerminal(w.Cathode);
                if (Wire.PointOnLine(A, ia, ib) && !Wire.PointOnLine(B, ia, ib)) terminals.Add(A);
                else if (Wire.PointOnLine(B, ia, ib) && !Wire.PointOnLine(A, ia, ib)) terminals.Add(B);
            }
        }
        terminals.Sort((t1, t2) => t1.x == t2.x ? t1.y.CompareTo(t2.y) : t1.x.CompareTo(t2.x));

        if (overlapping.Count > 0) Do(new RemoveEls(overlapping));
        for (int i = 0; i < terminals.Count - 1; i++)
            if (terminals[i] != terminals[i + 1])
                Do(new AddEls(new Element[] { new Wire(terminals[i], terminals[i + 1]) }));
        EndGroup();
    }

    /// <summary>pointsJson: [[x,y],[x,y],...] polyline of horizontal/vertical segments.</summary>
    [JSExport]
    public static void AddWire(string pointsJson)
    {
        var p = JsonSerializer.Deserialize<int[][]>(pointsJson)!;
        BeginGroup();
        try { for (int i = 0; i < p.Length - 1; i++) AddWireSegment(Snap(p[i][0], p[i][1]), Snap(p[i + 1][0], p[i + 1][1])); }
        finally { EndGroup(); }
    }

    // ───────────── clipboard ─────────────
    [JSExport]
    public static string Copy(string idsJson)
    {
        var x = new XElement("Schematic");
        foreach (var e in Els(idsJson)) x.Add(e.Serialize());
        return x.ToString();
    }

    /// <summary>Pastes serialized elements offset by (dx,dy); returns the ids of the new elements as JSON.</summary>
    [JSExport]
    public static string Paste(string xml, int dx, int dy)
    {
        var items = XElement.Parse(xml).Elements("Element").Select(Element.Deserialize).ToList();
        if (items.Count == 0) return "[]";
        var d = new Coord(dx, dy);
        foreach (var e in items) e.Move(d);
        var names = sch.Symbols.Select(s => s.Component.Name).ToList();
        foreach (var s in items.OfType<Symbol>())
        {
            s.Component.Name = Component.UniqueName(names, s.Component.Name);
            names.Add(s.Component.Name);
        }
        Do(new AddEls(items));
        return JsonSerializer.Serialize(items.Select(Id));
    }

    // ───────────── properties ─────────────
    static IEnumerable<PropertyInfo> EditableProps(Component c) =>
        c.GetType().GetProperties(BindingFlags.Instance | BindingFlags.Public)
            .Where(p => p.GetCustomAttribute<Serialize>() != null && p.CanWrite &&
                        (p.GetCustomAttribute<BrowsableAttribute>()?.Browsable ?? true));

    static string ToText(PropertyInfo p, object? v) =>
        TypeDescriptor.GetConverter(p.PropertyType).ConvertToString(null, CultureInfo.InvariantCulture, v) ?? "";

    [JSExport]
    public static string GetProps(int id)
    {
        var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms))
        {
            w.WriteStartObject();
            if (byId.TryGetValue(id, out var el) && el is Symbol sym)
            {
                var c = sym.Component;
                w.WriteString("title", c.ToString());
                w.WriteNumber("rotation", sym.Rotation); w.WriteBoolean("flip", sym.Flip);
                w.WriteStartArray("props");
                foreach (var p in EditableProps(c))
                {
                    w.WriteStartObject();
                    w.WriteString("name", p.Name);
                    w.WriteString("desc", p.GetCustomAttribute<DescriptionAttribute>()?.Description ?? "");
                    w.WriteString("value", ToText(p, p.GetValue(c)));
                    string kind = p.PropertyType == typeof(bool) ? "bool" : p.PropertyType.IsEnum ? "enum" : "text";
                    w.WriteString("kind", kind);
                    if (kind == "enum") { w.WriteStartArray("options"); foreach (var n in Enum.GetNames(p.PropertyType)) w.WriteStringValue(n); w.WriteEndArray(); }
                    w.WriteEndObject();
                }
                w.WriteEndArray();
            }
            else if (byId.TryGetValue(id, out var el2) && el2 is Wire wire)
            {
                w.WriteString("title", "Fio"); w.WriteStartArray("props"); w.WriteEndArray();
            }
            w.WriteEndObject();
        }
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    /// <summary>Sets a property from its text form. Returns "" on success or an error message.</summary>
    [JSExport]
    public static string SetProp(int id, string name, string text)
    {
        if (!byId.TryGetValue(id, out var el) || el is not Symbol sym) return "Componente não encontrado.";
        var p = EditableProps(sym.Component).FirstOrDefault(x => x.Name == name);
        if (p == null) return "Propriedade desconhecida.";
        try
        {
            string oldT = ToText(p, p.GetValue(sym.Component));
            new SetPropEdit(sym.Component, p, oldT, text).Do();                                   // validates the text (throws on bad input) and applies it
            string newT = ToText(p, p.GetValue(sym.Component));
            if (newT == oldT) return "";
            Do(new AlreadyDone(new SetPropEdit(sym.Component, p, oldT, newT)));
            return "";
        }
        catch (Exception ex) { return (ex.InnerException ?? ex).Message; }
    }

    // ───────────── validation ─────────────
    class ListLog : ILog
    {
        public readonly List<(string type, string msg)> Items = new();
        public void WriteLine(MessageType Type, string Format, params object[] Args)
        {
            if (Type == MessageType.Error || Type == MessageType.Warning)
                Items.Add((Type == MessageType.Error ? "error" : "warning", Args.Length > 0 ? string.Format(Format, Args) : Format));
        }
        public void WriteLines(MessageType Type, IEnumerable<string> Lines) { foreach (var l in Lines) WriteLine(Type, l); }
    }

    /// <summary>Builds a copy of the schematic (Build() modifies connectivity) and reports errors/warnings as JSON.</summary>
    [JSExport]
    public static string Check()
    {
        var log = new ListLog();
        try { Schematic.Deserialize(XElement.Parse(Save()), log).Build(log); }
        catch (Exception ex) { if (!log.Items.Any(i => i.type == "error")) log.Items.Add(("error", ex.Message)); }
        return JsonSerializer.Serialize(log.Items.Select(i => new { i.type, i.msg }));
    }
}
