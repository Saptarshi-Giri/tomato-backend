import 'dotenv/config';
import { GoogleGenAI } from '@google/genai';

console.log('key set:', !!process.env.GEMINI_API_KEY);
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
try {
  const r = await ai.models.generateContent({
    model: process.env.GEMINI_MODEL ?? 'gemini-2.5-flash',
    contents: 'Reply with the word ok',
  });
  console.log('OK:', r.text);
} catch (e) {
  console.error('FAILED:', e.status ?? '', e.message);
}