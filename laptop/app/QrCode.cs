// Minimal pure C# QR Code encoder (Byte mode, EC Level M, Versions 1-8).
// License: MIT (self-contained, zero external dependencies).

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Text;

namespace Trex3MuseConnector
{
    public static class QrCode
    {
        // Version info for EC Level M (1-indexed; index 0 unused).
        // Each entry: { totalDataCodewords, ecCodewordsPerBlock, numBlocksGroup1, dataCodewordsGroup1, numBlocksGroup2, dataCodewordsGroup2 }
        private static readonly int[][] EcLevelM = new int[][]
        {
            null,
            new int[] { 16,  10, 1, 16, 0,  0 }, // v1 (21x21, max 14 bytes)
            new int[] { 28,  16, 1, 28, 0,  0 }, // v2 (25x25, max 26 bytes)
            new int[] { 44,  26, 1, 44, 0,  0 }, // v3 (29x29, max 42 bytes)
            new int[] { 64,  18, 2, 32, 0,  0 }, // v4 (33x33, max 62 bytes)
            new int[] { 86,  24, 2, 43, 0,  0 }, // v5 (37x37, max 84 bytes)
            new int[] { 108, 16, 4, 27, 0,  0 }, // v6 (41x41, max 106 bytes)
            new int[] { 124, 18, 4, 31, 0,  0 }, // v7 (45x45, max 122 bytes)
            new int[] { 154, 22, 2, 38, 2, 39 }, // v8 (49x49, max 152 bytes)
        };

        private static readonly int[][] AlignmentCenters = new int[][]
        {
            null,
            new int[] { },
            new int[] { 6, 18 },
            new int[] { 6, 22 },
            new int[] { 6, 26 },
            new int[] { 6, 30 },
            new int[] { 6, 34 },
            new int[] { 6, 22, 38 },
            new int[] { 6, 24, 42 },
        };

        // Precomputed format strings (EC Level M = 00, masks 0..7) with BCH(15,5) and mask 0x5412.
        private static readonly int[] FormatBitsM = new int[]
        {
            0x5412, 0x5125, 0x5E7C, 0x5B4B, 0x45F9, 0x40CE, 0x4F97, 0x4AA0
        };

        // Version info strings (versions 7..8, BCH(18,6)).
        private static readonly int[] VersionBits = new int[]
        {
            0, 0, 0, 0, 0, 0, 0, 0x07C94, 0x085BC
        };

        private static readonly int[] GfExp = new int[512];
        private static readonly int[] GfLog = new int[256];

        static QrCode()
        {
            int x = 1;
            for (int i = 0; i < 255; i++)
            {
                GfExp[i] = x;
                GfLog[x] = i;
                x <<= 1;
                if ((x & 0x100) != 0) x ^= 0x11D;
            }
            for (int i = 255; i < 512; i++) GfExp[i] = GfExp[i - 255];
        }

        private static int GfMul(int a, int b)
        {
            if (a == 0 || b == 0) return 0;
            return GfExp[GfLog[a] + GfLog[b]];
        }

        private static byte[] ComputeRsEcc(byte[] data, int ecLen)
        {
            // Generator polynomial for degree ecLen
            int[] gen = new int[ecLen + 1];
            gen[0] = 1;
            for (int i = 0; i < ecLen; i++)
            {
                int root = GfExp[i];
                for (int j = i + 1; j >= 1; j--)
                {
                    gen[j] = gen[j - 1] ^ GfMul(gen[j], root);
                }
                gen[0] = GfMul(gen[0], root);
            }

            // Divide data * x^ecLen by gen
            int[] rem = new int[ecLen];
            for (int i = 0; i < data.Length; i++)
            {
                int factor = data[i] ^ rem[0];
                for (int j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
                rem[ecLen - 1] = 0;
                if (factor != 0)
                {
                    for (int j = 0; j < ecLen; j++)
                    {
                        // gen is stored ascending; highest non-leading coeff is gen[ecLen-1-j]
                        rem[j] ^= GfMul(gen[ecLen - 1 - j], factor);
                    }
                }
            }
            byte[] res = new byte[ecLen];
            for (int i = 0; i < ecLen; i++) res[i] = (byte)rem[i];
            return res;
        }

        private static void AppendBits(List<bool> bits, int value, int length)
        {
            for (int i = length - 1; i >= 0; i--)
            {
                bits.Add(((value >> i) & 1) != 0);
            }
        }

        public static bool[,] Encode(string text)
        {
            byte[] payload = Encoding.UTF8.GetBytes(text ?? "");
            int version = 0;
            for (int v = 1; v < EcLevelM.Length; v++)
            {
                // Byte mode: 4 mode bits + 8 count bits (v1..v9) + 8*len bits
                int totalDataBits = EcLevelM[v][0] * 8;
                if (12 + payload.Length * 8 <= totalDataBits)
                {
                    version = v;
                    break;
                }
            }
            if (version == 0)
            {
                throw new ArgumentException("QR payload too long (max 152 UTF-8 bytes).");
            }

            int[] info = EcLevelM[version];
            int totalDataCw = info[0];
            int ecPerBlock = info[1];
            int g1Blocks = info[2];
            int g1DataCw = info[3];
            int g2Blocks = info[4];
            int g2DataCw = info[5];

            // Build bit stream
            var bits = new List<bool>(totalDataCw * 8);
            AppendBits(bits, 0x4, 4); // Byte mode
            AppendBits(bits, payload.Length, 8);
            foreach (byte b in payload) AppendBits(bits, b, 8);

            int maxBits = totalDataCw * 8;
            int termLen = Math.Min(4, maxBits - bits.Count);
            AppendBits(bits, 0, termLen);
            while (bits.Count % 8 != 0) bits.Add(false);

            byte[] dataCw = new byte[totalDataCw];
            int byteCount = bits.Count / 8;
            for (int i = 0; i < byteCount; i++)
            {
                int val = 0;
                for (int j = 0; j < 8; j++) val = (val << 1) | (bits[i * 8 + j] ? 1 : 0);
                dataCw[i] = (byte)val;
            }
            byte[] pad = new byte[] { 0xEC, 0x11 };
            for (int i = byteCount; i < totalDataCw; i++) dataCw[i] = pad[(i - byteCount) % 2];

            // Split into blocks & compute ECC
            var dataBlocks = new List<byte[]>();
            var ecBlocks = new List<byte[]>();
            int offset = 0;
            for (int b = 0; b < g1Blocks; b++)
            {
                byte[] blk = new byte[g1DataCw];
                Array.Copy(dataCw, offset, blk, 0, g1DataCw);
                offset += g1DataCw;
                dataBlocks.Add(blk);
                ecBlocks.Add(ComputeRsEcc(blk, ecPerBlock));
            }
            for (int b = 0; b < g2Blocks; b++)
            {
                byte[] blk = new byte[g2DataCw];
                Array.Copy(dataCw, offset, blk, 0, g2DataCw);
                offset += g2DataCw;
                dataBlocks.Add(blk);
                ecBlocks.Add(ComputeRsEcc(blk, ecPerBlock));
            }

            // Interleave codewords
            var finalCw = new List<byte>();
            int maxDataLen = Math.Max(g1DataCw, g2DataCw);
            for (int i = 0; i < maxDataLen; i++)
            {
                for (int b = 0; b < dataBlocks.Count; b++)
                {
                    if (i < dataBlocks[b].Length) finalCw.Add(dataBlocks[b][i]);
                }
            }
            for (int i = 0; i < ecPerBlock; i++)
            {
                for (int b = 0; b < ecBlocks.Count; b++)
                {
                    finalCw.Add(ecBlocks[b][i]);
                }
            }

            // Build function matrix
            int size = 17 + version * 4;
            bool[,] isFunc = new bool[size, size];
            bool[,] modules = new bool[size, size];

            PlaceFinder(modules, isFunc, 0, 0, size);
            PlaceFinder(modules, isFunc, size - 7, 0, size);
            PlaceFinder(modules, isFunc, 0, size - 7, size);

            // Timing patterns
            for (int i = 8; i < size - 8; i++)
            {
                bool dark = (i % 2 == 0);
                modules[6, i] = dark; isFunc[6, i] = true;
                modules[i, 6] = dark; isFunc[i, 6] = true;
            }

            // Alignment patterns
            int[] centers = AlignmentCenters[version];
            for (int i = 0; i < centers.Length; i++)
            {
                for (int j = 0; j < centers.Length; j++)
                {
                    int r = centers[i], c = centers[j];
                    if ((i == 0 && j == 0) || (i == 0 && j == centers.Length - 1) || (i == centers.Length - 1 && j == 0))
                        continue;
                    PlaceAlignment(modules, isFunc, r, c);
                }
            }

            // Dark module & reserve format info areas
            modules[size - 8, 8] = true;
            isFunc[size - 8, 8] = true;
            for (int i = 0; i < 9; i++)
            {
                if (i != 6)
                {
                    isFunc[8, i] = true;
                    isFunc[i, 8] = true;
                }
            }
            for (int i = 0; i < 8; i++)
            {
                isFunc[8, size - 1 - i] = true;
                isFunc[size - 1 - i, 8] = true;
            }

            // Reserve & write version info for v7+
            if (version >= 7)
            {
                int vbits = VersionBits[version];
                for (int i = 0; i < 18; i++)
                {
                    bool bit = ((vbits >> i) & 1) != 0;
                    int r = i / 3;
                    int c = size - 11 + (i % 3);
                    modules[r, c] = bit; isFunc[r, c] = true;
                    modules[c, r] = bit; isFunc[c, r] = true;
                }
            }

            // Place data bits (zigzag)
            int bitIdx = 0;
            int totalBits = finalCw.Count * 8;
            bool upward = true;
            for (int col = size - 1; col >= 1; col -= 2)
            {
                if (col == 6) col--;
                for (int step = 0; step < size; step++)
                {
                    int r = upward ? (size - 1 - step) : step;
                    for (int dc = 0; dc < 2; dc++)
                    {
                        int c = col - dc;
                        if (isFunc[r, c]) continue;
                        bool dark = false;
                        if (bitIdx < totalBits)
                        {
                            dark = ((finalCw[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) != 0;
                            bitIdx++;
                        }
                        modules[r, c] = dark;
                    }
                }
                upward = !upward;
            }

            // Try all 8 masks and pick the lowest penalty
            int bestMask = 0;
            int bestPenalty = int.MaxValue;
            bool[,] bestMatrix = null;

            for (int mask = 0; mask < 8; mask++)
            {
                bool[,] m = (bool[,])modules.Clone();
                for (int r = 0; r < size; r++)
                {
                    for (int c = 0; c < size; c++)
                    {
                        if (!isFunc[r, c] && MaskCondition(mask, r, c))
                        {
                            m[r, c] = !m[r, c];
                        }
                    }
                }
                WriteFormatInfo(m, size, FormatBitsM[mask]);
                int penalty = ComputePenalty(m, size);
                if (penalty < bestPenalty)
                {
                    bestPenalty = penalty;
                    bestMask = mask;
                    bestMatrix = m;
                }
            }

            return bestMatrix;
        }

        private static bool MaskCondition(int mask, int r, int c)
        {
            switch (mask)
            {
                case 0: return (r + c) % 2 == 0;
                case 1: return r % 2 == 0;
                case 2: return c % 3 == 0;
                case 3: return (r + c) % 3 == 0;
                case 4: return ((r / 2) + (c / 3)) % 2 == 0;
                case 5: return ((r * c) % 2) + ((r * c) % 3) == 0;
                case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 == 0;
                case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 == 0;
                default: return false;
            }
        }

        private static void WriteFormatInfo(bool[,] m, int size, int bits)
        {
            for (int i = 0; i <= 5; i++) m[8, i] = ((bits >> i) & 1) != 0;
            m[8, 7] = ((bits >> 6) & 1) != 0;
            m[8, 8] = ((bits >> 7) & 1) != 0;
            m[7, 8] = ((bits >> 8) & 1) != 0;
            for (int i = 9; i < 15; i++) m[14 - i, 8] = ((bits >> i) & 1) != 0;

            for (int i = 0; i < 8; i++) m[size - 1 - i, 8] = ((bits >> i) & 1) != 0;
            for (int i = 8; i < 15; i++) m[8, size - 15 + i] = ((bits >> i) & 1) != 0;
        }

        private static void PlaceFinder(bool[,] m, bool[,] isFunc, int top, int left, int size)
        {
            for (int dr = -1; dr <= 7; dr++)
            {
                for (int dc = -1; dc <= 7; dc++)
                {
                    int r = top + dr, c = left + dc;
                    if (r < 0 || r >= size || c < 0 || c >= size) continue;
                    bool inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
                    bool dark = inOuter && (
                        dr == 0 || dr == 6 || dc == 0 || dc == 6 ||
                        (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
                    );
                    m[r, c] = dark;
                    isFunc[r, c] = true;
                }
            }
        }

        private static void PlaceAlignment(bool[,] m, bool[,] isFunc, int cr, int cc)
        {
            for (int dr = -2; dr <= 2; dr++)
            {
                for (int dc = -2; dc <= 2; dc++)
                {
                    int r = cr + dr, c = cc + dc;
                    bool dark = Math.Abs(dr) == 2 || Math.Abs(dc) == 2 || (dr == 0 && dc == 0);
                    m[r, c] = dark;
                    isFunc[r, c] = true;
                }
            }
        }

        private static int ComputePenalty(bool[,] m, int size)
        {
            int penalty = 0;
            // Rule 1: runs >= 5
            for (int r = 0; r < size; r++)
            {
                int run = 1;
                for (int c = 1; c < size; c++)
                {
                    if (m[r, c] == m[r, c - 1]) run++;
                    else { if (run >= 5) penalty += 3 + (run - 5); run = 1; }
                }
                if (run >= 5) penalty += 3 + (run - 5);
            }
            for (int c = 0; c < size; c++)
            {
                int run = 1;
                for (int r = 1; r < size; r++)
                {
                    if (m[r, c] == m[r - 1, c]) run++;
                    else { if (run >= 5) penalty += 3 + (run - 5); run = 1; }
                }
                if (run >= 5) penalty += 3 + (run - 5);
            }
            // Rule 2: 2x2 blocks
            for (int r = 0; r < size - 1; r++)
            {
                for (int c = 0; c < size - 1; c++)
                {
                    bool v = m[r, c];
                    if (m[r, c + 1] == v && m[r + 1, c] == v && m[r + 1, c + 1] == v) penalty += 3;
                }
            }
            // Rule 4: dark ratio
            int dark = 0;
            for (int r = 0; r < size; r++)
                for (int c = 0; c < size; c++)
                    if (m[r, c]) dark++;
            int pct = dark * 100 / (size * size);
            penalty += Math.Abs(pct - 50) / 5 * 10;
            return penalty;
        }

        public static Bitmap RenderBitmap(string text, int scale = 6, int quietModules = 4)
        {
            bool[,] matrix = Encode(text);
            int size = matrix.GetLength(0);
            int imgSize = (size + quietModules * 2) * scale;
            var bmp = new Bitmap(imgSize, imgSize);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.Clear(Color.White);
                for (int r = 0; r < size; r++)
                {
                    for (int c = 0; c < size; c++)
                    {
                        if (matrix[r, c])
                        {
                            g.FillRectangle(Brushes.Black, (c + quietModules) * scale, (r + quietModules) * scale, scale, scale);
                        }
                    }
                }
            }
            return bmp;
        }
    }
}
