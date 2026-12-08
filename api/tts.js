/* VozFénix — voz neural (Gemini TTS). La clave vive SOLO en el servidor (variable de entorno). */
const VOICES = ["Kore", "Aoede", "Sulafat", "Charon", "Algieba", "Achird", "Leda", "Puck"];
const MODEL = "gemini-2.5-flash-preview-tts";

function pcmToWav(pcm, rate) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8);
  h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

module.exports = async (req, res) => {
  if (req.method !== "POST") { res.status(405).json({ error: "method" }); return; }
  const key = process.env.GEMINI_API_KEY;
  if (!key) { res.status(500).json({ error: "no_key" }); return; }
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = null; } }
  const text = ((body && body.text) || "").toString().slice(0, 600);
  const voice = ((body && body.voice) || "Kore").toString();
  if (!text.trim()) { res.status(400).json({ error: "empty" }); return; }
  if (!VOICES.includes(voice)) { res.status(400).json({ error: "voice" }); return; }
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
        }
      })
    });
    if (r.status === 429) { res.status(429).json({ error: "quota" }); return; }
    if (r.status === 503) { res.status(503).json({ error: "saturated" }); return; }
    if (!r.ok) { res.status(502).json({ error: "upstream", code: r.status }); return; }
    const j = await r.json();
    const part = j && j.candidates && j.candidates[0] && j.candidates[0].content &&
      j.candidates[0].content.parts && j.candidates[0].content.parts[0];
    const b64 = part && part.inlineData && part.inlineData.data;
    if (!b64) { res.status(502).json({ error: "no_audio" }); return; }
    const wav = pcmToWav(Buffer.from(b64, "base64"), 24000);
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.status(200).end(wav);
  } catch (e) {
    res.status(502).json({ error: "fetch_failed" });
  }
};
