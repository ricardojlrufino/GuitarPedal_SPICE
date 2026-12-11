using System;
using System.IO;
using System.Text;

namespace ProcessWav
{
    /// <summary>Minimal WAV reader/writer (PCM 8/16/24/32 and IEEE float 32/64).</summary>
    static class Wav
    {
        public static float[] Read(string path, out int sampleRate, out int channels)
        {
            using var br = new BinaryReader(File.OpenRead(path));
            if (Encoding.ASCII.GetString(br.ReadBytes(4)) != "RIFF") throw new InvalidDataException("Not a RIFF/WAV file.");
            br.ReadUInt32();
            if (Encoding.ASCII.GetString(br.ReadBytes(4)) != "WAVE") throw new InvalidDataException("Not a WAVE file.");

            int format = 0, bits = 0;
            sampleRate = 0; channels = 0;
            byte[]? data = null;
            while (br.BaseStream.Position + 8 <= br.BaseStream.Length)
            {
                string id = Encoding.ASCII.GetString(br.ReadBytes(4));
                uint size = br.ReadUInt32();
                long next = br.BaseStream.Position + size + (size & 1);
                if (id == "fmt ")
                {
                    format = br.ReadUInt16();
                    channels = br.ReadUInt16();
                    sampleRate = br.ReadInt32();
                    br.ReadInt32(); br.ReadUInt16();
                    bits = br.ReadUInt16();
                    if (format == 0xFFFE && size >= 40)
                    {
                        br.ReadUInt16(); br.ReadUInt16(); br.ReadUInt32();
                        format = br.ReadUInt16(); // first 2 bytes of the SubFormat GUID
                    }
                }
                else if (id == "data")
                {
                    data = br.ReadBytes((int)Math.Min(size, br.BaseStream.Length - br.BaseStream.Position));
                }
                br.BaseStream.Position = Math.Min(next, br.BaseStream.Length);
            }
            if (data == null || channels == 0) throw new InvalidDataException("Missing fmt or data chunk.");

            int bytes = bits / 8;
            int count = data.Length / bytes;
            var s = new float[count];
            for (int i = 0; i < count; i++)
            {
                int o = i * bytes;
                s[i] = (format, bits) switch
                {
                    (1, 8) => (data[o] - 128) / 128f,
                    (1, 16) => BitConverter.ToInt16(data, o) / 32768f,
                    (1, 24) => (((data[o] << 8) | (data[o + 1] << 16) | (data[o + 2] << 24)) >> 8) / 8388608f,
                    (1, 32) => BitConverter.ToInt32(data, o) / 2147483648f,
                    (3, 32) => BitConverter.ToSingle(data, o),
                    (3, 64) => (float)BitConverter.ToDouble(data, o),
                    _ => throw new NotSupportedException($"Unsupported WAV format {format}/{bits} bit."),
                };
            }
            return s;
        }

        public static void Write(string path, float[] samples, int sampleRate, bool floatFormat)
        {
            using var bw = new BinaryWriter(File.Create(path));
            int bits = floatFormat ? 32 : 16;
            int dataSize = samples.Length * bits / 8;
            bw.Write(Encoding.ASCII.GetBytes("RIFF")); bw.Write(36 + dataSize);
            bw.Write(Encoding.ASCII.GetBytes("WAVE"));
            bw.Write(Encoding.ASCII.GetBytes("fmt ")); bw.Write(16);
            bw.Write((ushort)(floatFormat ? 3 : 1)); bw.Write((ushort)1);
            bw.Write(sampleRate); bw.Write(sampleRate * bits / 8);
            bw.Write((ushort)(bits / 8)); bw.Write((ushort)bits);
            bw.Write(Encoding.ASCII.GetBytes("data")); bw.Write(dataSize);
            foreach (float f in samples)
            {
                if (floatFormat) bw.Write(f);
                else bw.Write((short)Math.Round(Math.Clamp(f, -1f, 1f) * 32767f));
            }
        }
    }
}
