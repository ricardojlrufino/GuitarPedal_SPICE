using Circuit;
using System;
using System.Globalization;
using System.IO;
using System.Linq;
using Util;

namespace SchematicSvg
{
    class Program
    {
        const string Usage = "Usage: schematic-svg <circuit.schx> <output.svg> [--no-text] [--scale N]";

        static int Main(string[] args)
        {
            bool text = true; double scale = 2;
            var pos = new System.Collections.Generic.List<string>();
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--no-text") text = false;
                else if (args[i] == "--scale" && i + 1 < args.Length) scale = double.Parse(args[++i], CultureInfo.InvariantCulture);
                else pos.Add(args[i]);
            }
            if (pos.Count != 2) { Console.Error.WriteLine(Usage); return 2; }

            var schematic = Schematic.Load(pos[0], new ConsoleLog() { Verbosity = MessageType.Error });
            File.WriteAllText(pos[1], SvgRenderer.Render(schematic, text, scale));
            Console.WriteLine($"Wrote {pos[1]} ({schematic.Symbols.Count()} symbols, {schematic.Wires.Count()} wires)");
            return 0;
        }
    }
}
