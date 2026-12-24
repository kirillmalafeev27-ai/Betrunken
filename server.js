import express from 'express';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;
app.use(express.json());

const AITUNNEL_MODELS = (process.env.AI_MODELS || process.env.AITUNNEL_MODELS || process.env.AI_MODEL ||
  process.env.AITUNNEL_MODEL || 'gpt-6-luna')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);

// Сколько ждать модель. Без таймаута зависший запрос держал соединение бесконечно.
const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 90_000);

// Глубина рассуждения для gpt-5/gpt-6 (reasoning_effort); 'off' — не передавать. Без неё модель
// рассуждает до предела токенов: отвечает дольше таймаута, а вызов оплачивается целиком.
const AI_REASONING_EFFORT = (() => {
  const value = String(process.env.AI_REASONING_EFFORT ?? 'low').trim().toLowerCase();
  return value && value !== 'off' ? value : null;
})();

// Предохранитель: после AI_MAX_FAILURES платных неудач подряд (таймаут, пустой или нечитаемый
// ответ) сервер перестаёт обращаться к модели на AI_PAUSE_MS, каждая следующая пауза вдвое дольше
// (до 6 ч). Игра в это время берёт встроенные вопросы, а запросы клиента ничего не стоят.
// Раньше клиент просил новую партию на каждом вопросе, и каждый неудачный вызов оплачивался.
const AI_MAX_FAILURES = Math.max(1, Number(process.env.AI_MAX_FAILURES || 3));
const AI_PAUSE_MS = Math.max(0, Number(process.env.AI_PAUSE_MS || 10 * 60_000));
const aiGuard = { failures: 0, pauses: 0, pausedUntil: 0 };

function notePaidFailure(reason) {
  aiGuard.failures += 1;
  if (aiGuard.failures < AI_MAX_FAILURES) return;
  aiGuard.failures = 0;
  aiGuard.pauses += 1;
  const pauseMs = Math.min(AI_PAUSE_MS * 2 ** (aiGuard.pauses - 1), 6 * 60 * 60_000);
  aiGuard.pausedUntil = Date.now() + pauseMs;
  console.warn(`[ai] ${AI_MAX_FAILURES} paid failures in a row (last: ${reason}) — AI paused for ${Math.round(pauseMs / 60_000)} min`);
}

function notePaidSuccess() {
  aiGuard.failures = 0;
  aiGuard.pauses = 0;
}

function aiKey() {
  return process.env.AITUNNEL_API_KEY || '';
}

function aiBaseUrl() {
  return (process.env.AI_BASE_URL || 'https://api.aitunnel.ru/v1').replace(/\/$/, '');
}

// Запрос к модели. Следующая модель из списка пробуется, только если эта отказала сразу
// (HTTP-ошибка: модели нет, сервис недоступен) — такой отказ не тарифицируется. Если модель
// приняла запрос, AI Tunnel берёт деньги за всё, что она сгенерировала, даже когда мы не дождались
// ответа. Поэтому на таймауте, обрыве и пустом ответе перебор останавливается: следующая модель
// стоила бы ещё столько же (раньше за один запрос уходило до пяти платных вызовов подряд).
async function requestAiText(prompt, maxTokens, systemPrompt = '') {
  const key = aiKey();
  if (!key) {
    const error = new Error('AITUNNEL_API_KEY is not configured');
    error.statusCode = 503;
    throw error;
  }

  const fail = (statusCode, message) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
  };

  const pausedFor = aiGuard.pausedUntil - Date.now();
  if (pausedFor > 0) {
    throw fail(503, `AI paused after repeated failures, retry in ${Math.ceil(pausedFor / 60_000)} min`);
  }

  const errors = [];
  for (const model of AITUNNEL_MODELS) {
    // Рассуждающие модели не принимают max_tokens и просят max_completion_tokens; старые (gpt-4o)
    // не знают reasoning_effort. На такой отказ (400, бесплатный) та же модель повторяется.
    let tokenField = 'max_tokens';
    let effort = AI_REASONING_EFFORT;
    for (;;) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
      let response;
      let bodyText;
      try {
        response = await fetch(`${aiBaseUrl()}/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            [tokenField]: maxTokens,
            ...(effort ? { reasoning_effort: effort } : {}),
            messages: [
              ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
              { role: 'user', content: prompt },
            ],
          }),
          signal: controller.signal,
        });
        bodyText = await response.text();
      } catch (error) {
        const reason = error?.name === 'AbortError'
          ? `no answer within ${Math.round(AI_TIMEOUT_MS / 1000)} s`
          : error?.message || String(error);
        console.warn(`[ai] ${model}: ${reason} — stop, the call is already billed`);
        notePaidFailure(`${model}: ${reason}`);
        throw fail(504, `AI generation stopped at ${model}: ${reason}`);
      } finally {
        clearTimeout(timer);
      }

      if (!response.ok) {
        if (response.status === 400 && tokenField === 'max_tokens' && /max_completion_tokens/.test(bodyText)) {
          tokenField = 'max_completion_tokens';
          continue;
        }
        if (response.status === 400 && effort && /reasoning/i.test(bodyText)) {
          effort = null;
          continue;
        }
        errors.push(`${model}: HTTP ${response.status} ${bodyText.slice(0, 220)}`);
        break;
      }

      let data;
      try {
        data = JSON.parse(bodyText);
      } catch (_) {
        notePaidFailure(`${model}: answer is not JSON`);
        throw fail(502, `AI generation stopped at ${model}: answer is not JSON`);
      }
      const choice = data.choices?.[0];
      const content = choice?.message?.content;
      if (content && content.trim()) return content.trim();
      notePaidFailure(`${model}: empty response`);
      throw fail(502, `AI generation stopped at ${model}: empty response (finish_reason: ${choice?.finish_reason || '?'})`);
    }
  }

  throw fail(502, `AI generation failed, every model refused: ${errors.join(' | ')}`);
}

const questionPool = {};
const audioQuestionPool = {};
const ttsAudioCache = new Map();
const spectatorRooms = new Map();
const TTS_CACHE_LIMIT = Number(process.env.TTS_CACHE_LIMIT || 180);
const SPECTATOR_ROOM_TTL_MS = 2 * 60 * 60 * 1000;
const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY || process.env.ELEVEN_API_KEY || '';
const ELEVENLABS_VOICE_ID = process.env.ELEVENLABS_VOICE_ID || '21m00Tcm4TlvDq8ikWAM';
const ELEVENLABS_MODEL_ID = process.env.ELEVENLABS_MODEL_ID || 'eleven_turbo_v2_5';

function validSpectatorRoomId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,80}$/.test(value);
}

const spectatorCleanupTimer = setInterval(() => {
  const cutoff = Date.now() - SPECTATOR_ROOM_TTL_MS;
  for (const [roomId, room] of spectatorRooms) {
    if (!room || room.updatedAt < cutoff) spectatorRooms.delete(roomId);
  }
}, 10 * 60 * 1000);
spectatorCleanupTimer.unref?.();

const TOPIC_RULES = {
  'Infinitiv mit zu': `Verwende NUR Verben, die "zu + Infinitiv" verlangen: versuchen, beginnen, anfangen, aufhören, vorhaben, hoffen, vergessen, planen, sich freuen, Lust haben, Es ist wichtig/möglich/schwer... NIEMALS Modalverben (können, müssen, sollen, wollen, dürfen, mögen) — diese stehen mit Infinitiv OHNE "zu"! Richtig: "Er versucht, den Bahnhof zu finden." | Falsch: "Er kann den Bahnhof zu finden."`,

  'Modalverben': `Modalverben: können, müssen, sollen, wollen, dürfen, mögen/möchten. Modalverb auf Position 2, Infinitiv am Satzende OHNE "zu"! Richtig: "Er kann den Bahnhof finden." | Falsch: "Er kann den Bahnhof zu finden."`,

  'Perfekt': `sein + Partizip II bei: Bewegungsverben (gehen→ist gegangen, fahren→ist gefahren, kommen→ist gekommen, fliegen→ist geflogen, laufen→ist gelaufen), Zustandsänderung (einschlafen→ist eingeschlafen, aufwachen, sterben, werden, bleiben). haben + Partizip II bei ALLEN anderen Verben (machen→hat gemacht, essen→hat gegessen, lesen→hat gelesen). Partizip II: ge-...-t (regelmäßig: gemacht, gekauft), ge-...-en (unregelmäßig: gegangen, geschrieben). Verben auf -ieren: KEIN ge- (studiert, telefoniert). Trennbare: ge- zwischen Präfix und Stamm (ein·ge·kauft, auf·ge·standen). Untrennbare (be-, er-, ver-, ent-, zer-, emp-, miss-): KEIN ge- (besucht, verstanden, erzählt).`,

  'Präteritum': `Regelmäßig: Stamm + -te/-test/-te/-ten/-tet/-ten (machte, sagtest). Unregelmäßig: Stammvokalwechsel OHNE -te (gehen→ging, sehen→sah, nehmen→nahm, schreiben→schrieb, lesen→las, sprechen→sprach). Mischverben: Vokalwechsel + -te (bringen→brachte, denken→dachte, kennen→kannte, wissen→wusste).`,

  'Dativ': `Dativpräpositionen: mit, nach, bei, seit, von, zu, aus, gegenüber, ab. Dativverben: helfen, danken, gehören, gefallen, schmecken, passen, gratulieren, antworten, folgen. Formen: dem (m/n), der (f), den + -n (Pl). ein→einem (m/n), eine→einer (f).`,

  'Akkusativ': `Akkusativpräpositionen: durch, für, gegen, ohne, um. Formen: den (m), die (f), das (n), die (Pl). ein→einen (m), eine (f), ein (n). Transitive Verben: sehen, kaufen, essen, trinken, lesen, schreiben, brauchen, haben, finden.`,

  'Genitiv': `Genitivpräpositionen: wegen, trotz, während, innerhalb, außerhalb, statt/anstatt. Maskulin/Neutrum: des/eines + Nomen mit -(e)s (des Mannes, eines Kindes). Feminin: der/einer + Nomen OHNE Endung (der Frau, einer Studentin). Plural: der + Nomen OHNE Endung (der Kinder).`,

  'Adjektivdeklination': `Nach bestimmtem Artikel (der/die/das): -e (Nom. Sg. alle Genera), -en (alle anderen Fälle). Nach unbestimmtem Artikel (ein/kein/mein): -er (Nom.m), -es (Nom./Akk.n), -e (Nom./Akk.f), -en (alle anderen). Ohne Artikel: starke Endungen — Signalendungen des bestimmten Artikels: -er (m.Nom), -e (f.Nom/Akk), -es (n.Nom/Akk), -en (Dat/Gen), -em (m/n.Dat). Richtig: "ein alter Mann" (m.Nom), "mit dem alten Mann" (m.Dat) | Falsch: "ein alten Mann", "mit dem alter Mann"`,

  'Wechselpräpositionen': `an, auf, hinter, in, neben, über, unter, vor, zwischen. Wohin? (Bewegung/Richtung) → Akkusativ: "Ich stelle das Buch auf den Tisch." (stellen, legen, setzen, hängen) Wo? (Position/Ort) → Dativ: "Das Buch steht auf dem Tisch." (stehen, liegen, sitzen, hängen)`,

  'Negation': `"nicht" verneint: Verben, Adjektive, Adverbien, Präpositionalphrasen. Position: vor dem verneinten Element. "kein/keine/keinen/keinem/keiner" ersetzt unbestimmten Artikel oder Nullartikel + Nomen. Richtig: "Ich habe kein Auto." | Falsch: "Ich habe nicht Auto." Richtig: "Ich komme nicht aus Berlin." | Falsch: "Ich komme kein aus Berlin."`,

  'Wortstellung im Hauptsatz': `Finites Verb IMMER auf Position 2! Inversion bei Adverb/Objekt auf Pos.1: Verb Pos.2, Subjekt Pos.3. Richtig: "Gestern ging ich ins Kino." | Falsch: "Gestern ich ging ins Kino."`,

  'Wortstellung im Nebensatz': `Nach Konjunktion (weil, dass, wenn, ob, als, nachdem, obwohl): finites Verb am SATZENDE. Richtig: "Ich weiß, dass er morgen kommt." | Falsch: "Ich weiß, dass er kommt morgen." Perfekt im Nebensatz: "..., weil er nach Hause gegangen ist." (Hilfsverb am Ende!)`,

  'dass-Sätze': `"dass" + Nebensatzwortstellung (Verb am Ende). Richtig: "Ich glaube, dass er recht hat." | Falsch: "Ich glaube, dass er hat recht."`,

  'weil-Sätze': `"weil" + Nebensatzwortstellung (Verb am Ende). Richtig: "Ich bleibe zu Hause, weil ich krank bin." | Falsch: "Ich bleibe zu Hause, weil ich bin krank."`,

  'wenn-Sätze': `"wenn" + Verb am Ende. Hauptsatz nach wenn-Satz: Verb auf Position 1. Richtig: "Wenn es regnet, bleibe ich zu Hause." | Falsch: "Wenn es regnet, ich bleibe zu Hause."`,

  'Relativsätze': `Relativpronomen: Genus/Numerus vom BEZUGSWORT, aber Kasus von der FUNKTION im Nebensatz! Bestimme den Kasus: Was ist die Rolle des Relativpronomens im Nebensatz? Subjekt→Nom, direktes Objekt→Akk, indirektes Objekt→Dat. Nom: der/die/das/die. Akk: den/die/das/die. Dat: dem/der/dem/denen. Gen: dessen/deren. Richtig: "Der Turm, den man sehen kann" (Akk! weil: man sieht DEN Turm). Falsch: "Der Turm, dem man sehen kann." Richtig: "Der Mann, dem ich helfe" (Dat! weil: ich helfe DEM Mann). Verb am Ende des Relativsatzes!`,

  'Konjunktiv II': `Irreale Wünsche, höfliche Bitten, Ratschläge. würde + Infinitiv (Standard). Eigene Formen: wäre, hätte, könnte, müsste, sollte, dürfte, wüsste, käme, ginge, bräuchte. Richtig: "Wenn ich reich wäre, würde ich reisen." | Falsch: "Wenn ich reich würde sein..."`,

  'Passiv': `Vorgangspassiv: werden + Partizip II. "Das Buch wird gelesen." Zustandspassiv: sein + Partizip II. "Das Fenster ist geöffnet." Agens: von + Dativ. Präteritum: wurde + P.II. Perfekt: ist + P.II + worden.`,

  'Präsens': `Konjugation: -e, -st, -t, -en, -t, -en. Stammvokalwechsel (2./3. Sg.): e→i (sprechen→spricht, helfen→hilft), e→ie (lesen→liest, sehen→sieht), a→ä (fahren→fährt, schlafen→schläft). Verben auf -ten/-den: Bindevokal -e- (du arbeitest, er arbeitet).`,

  'Futur I': `werden + Infinitiv. werden: werde, wirst, wird, werden, werdet, werden. Richtig: "Ich werde morgen kommen." | Falsch: "Ich werde morgen zu kommen."`,

  'Imperativ': `du: Stamm (+e optional): "Komm!", "Mach!". e→i/ie bleibt: "Sprich!", "Lies!", "Nimm!" (KEIN -st, KEIN Pronomen). a→ä fällt weg: "Fahr!" (nicht "Fähr!"). ihr: wie Präsens ohne "ihr": "Kommt!", "Lest!". Sie: Infinitiv + Sie: "Kommen Sie!", "Lesen Sie!"`,

  'Artikel': `Bestimmt: der (m), die (f), das (n), die (Pl). Unbestimmt: ein (m/n), eine (f). Genus-Regeln: -ung/-heit/-keit/-schaft/-tion/-tät → die. -chen/-lein → das. -er/-ling → oft der.`,

  'Nominativ': `Subjekt im Nominativ. Prädikativ nach sein/werden/bleiben ebenfalls Nominativ. Richtig: "Der Mann ist ein guter Lehrer." | Falsch: "Der Mann ist einen guten Lehrer."`,
};

function isValidQuestion(q) {
  return (
    q &&
    typeof q.text === 'string' &&
    typeof q.display === 'string' &&
    Array.isArray(q.options) &&
    q.options.length === 4 &&
    typeof q.correct === 'number' &&
    q.correct >= 0 &&
    q.correct <= 3
  );
}

function normalizeAnswerText(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/[„“"]/g, '')
    .trim()
    .toLowerCase();
}

function answerLetterToIndex(letter) {
  const value = String(letter || '').trim().toUpperCase();
  return ['A', 'B', 'C', 'D'].indexOf(value);
}

function shuffle(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// ── Ответ модели: разбор с допуском отклонений от формата ──
// Модели (gpt-6-luna в том числе) пишут задания не всегда «genau so»: с жирным шрифтом и
// заголовками, «Lösungen:» с двоеточием, «1)» вместо «1.», ключом одной строкой. Раньше такой
// ответ — уже оплаченный — целиком уходил в брак.
function normalizeModelText(rawText) {
  return String(rawText || '')
    .replace(/\r/g, '')
    .replace(/^[ \t]*```[^\n]*$/gm, '')
    .replace(/\*\*|`/g, '')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*[-*•][ \t]+(?=\(?[ABCD][).:]|\d{1,2}[.)]\s)/gim, '')
    .replace(/^[ \t]*Aufgabe[ \t]+(\d{1,2})[ \t]*(?:[:.)][ \t]*|$)/gim, '$1. ')
    .trim();
}

// Начало раздела ответов. Строка «Antworten Sie …» в тексте задания им не считается.
const SOLUTION_MARKER =
  /\n[ \t]*(?:={2,}[ \t]*)?(?:LÖSUNGEN|LOESUNGEN|LÖSUNGSSCHLÜSSEL|LOESUNGSSCHLUESSEL|ANTWORTEN|ANTWORTSCHLÜSSEL|SCHLÜSSEL|SCHLUESSEL|KEYS)\b[ \t]*(?:\([^)\n]*\))?[ \t]*[:=]?[ \t]*(?:={2,})?(?=[ \t]*(?:\n|$|\d))/i;
// «1: A = текст», «1. B) текст», «1 – C».
const KEY_LINE =
  /(?:^|\n)\s*(\d{1,2})\s*[.):=\-–—]\s*\(?([ABCD])\b\)?(?:\s*[=:\-–—]?\s*(.+?))?\s*(?=\n|$)/gi;
// «1-A, 2-C, 3-B» одной строкой.
const KEY_COMPACT = /(\d{1,2})\s*[.):=\-–—]\s*\(?([ABCD])\b/gi;
// Решение в самом задании: «Lösung: C», «Richtige Antwort: B) текст». «Antwort: — Ja» — реплика.
const INLINE_KEY =
  /^(?:Lösung|Loesung|Richtige Antwort|Antwort)\s*:\s*\(?([ABCD])\b\)?(?:\s*[=:\-–—]?\s*(.+))?$/i;

function makeAnswerKey(letter, answer) {
  const index = answerLetterToIndex(letter);
  if (index < 0) return null;
  const answerText = String(answer || '').replace(/^\(?[ABCD]\)\s*/i, '').trim();
  return { index, answerText: /^[,;]/.test(answerText) ? '' : answerText };
}

function readAnswerKeys(keysText) {
  const keyMap = new Map();
  for (const match of keysText.matchAll(KEY_LINE)) {
    const key = makeAnswerKey(match[2], match[3]);
    if (Number(match[1]) > 0 && key) keyMap.set(Number(match[1]), key);
  }
  for (const match of keysText.matchAll(KEY_COMPACT)) {
    const key = makeAnswerKey(match[2], '');
    if (Number(match[1]) > 0 && key && !keyMap.has(Number(match[1]))) keyMap.set(Number(match[1]), key);
  }
  return keyMap;
}

function inlineAnswerKey(lines) {
  for (const line of lines) {
    const match = line.match(INLINE_KEY);
    if (match) return makeAnswerKey(match[1], match[2]);
  }
  return null;
}

// Начало ответа модели одной строкой — для журнала и ответа API.
function answerSnippet(text, max = 1200) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}


function parseSyntheticQuestions(rawText, expectedCount) {
  const text = normalizeModelText(rawText);
  const solutionMarker = text.match(SOLUTION_MARKER);
  // Без раздела ответов задания всё равно разбираются: ответ может стоять в задании.
  const markerAt = solutionMarker ? solutionMarker.index : text.length;

  const tasksText = text.slice(0, markerAt).replace(/^\s*(?:={2,}\s*)?AUFGABEN\b[ \t]*:?(?:\s*={2,})?\s*/i, '').trim();
  const keysText = (solutionMarker ? text.slice(markerAt + solutionMarker[0].length) : '').trim();
  const keyMap = readAnswerKeys(keysText);

  const blocks = tasksText
    .split(/\n(?=\s*\d{1,2}[.)]\s+)/)
    .map((block) => block.trim())
    .filter(Boolean);

  const parsed = [];
  for (const block of blocks) {
    const numberMatch = block.match(/^\s*(\d{1,2})[.)]\s*(.*)$/m);
    if (!numberMatch) continue;

    const number = Number(numberMatch[1]);
    let key = keyMap.get(number) || null;

    const lines = block.split('\n').map((line) => line.trim()).filter(Boolean);
    const optionLines = [];
    const bodyLines = [];
    for (const line of lines) {
      const optionMatch = line.match(/^\(?([ABCD])[).:]\s*(.+)$/i);
      if (optionMatch) {
        optionLines.push({
          label: optionMatch[1].toUpperCase(),
          value: optionMatch[2].trim()
        });
      } else if (!/^\d{1,2}[.)]\s*$/.test(line)) {
        bodyLines.push(line.replace(/^\d{1,2}[.)]\s*/, '').trim());
      }
    }

    if (!key) key = inlineAnswerKey(bodyLines);
    if (!key) continue;

    if (optionLines.length !== 4) continue;
    const orderedOptions = ['A', 'B', 'C', 'D'].map((label) => optionLines.find((option) => option.label === label)?.value || '');
    if (orderedOptions.some((option) => !option)) continue;

    const uniqueOptions = new Set(orderedOptions.map(normalizeAnswerText));
    if (uniqueOptions.size !== 4) continue;

    if (key.answerText) {
      const keyText = normalizeAnswerText(key.answerText);
      const optionText = normalizeAnswerText(orderedOptions[key.index]);
      if (keyText && keyText !== optionText) continue;
    }

    const instructionLine = bodyLines.find((line) => /^Anweisung\s*:/i.test(line));
    const displayLine = bodyLines.find((line) => /^(Satz|Aufgabe|Wörter|Woerter)\s*:/i.test(line));
    const instruction = instructionLine ?
      instructionLine.replace(/^Anweisung\s*:\s*/i, '').trim() :
      'Wähle die richtige Option.';
    const display = displayLine ?
      displayLine.replace(/^(Satz|Aufgabe|Wörter|Woerter)\s*:\s*/i, '').trim() :
      bodyLines.filter((line) => !/^Anweisung\s*:/i.test(line))[0];

    const question = {
      text: instruction,
      display,
      options: orderedOptions,
      correct: key.index
    };

    if (isValidQuestion(question)) parsed.push(question);
    if (parsed.length >= expectedCount) break;
  }

  return parsed;
}

function parseJsonQuestions(rawText) {
  const text = String(rawText || '').trim();
  const jsonMatch = text.match(/\[[\s\S]*\]/);
  const jsonStr = jsonMatch ? jsonMatch[0] : text;
  let parsed;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    // Не JSON — негодный, но оплаченный ответ: его учитывает маршрут.
    return [];
  }
  return Array.isArray(parsed) ? parsed.filter(isValidQuestion) : [];
}

function stripOuterQuotes(value) {
  return String(value || '')
    .replace(/^[\s"'`«»„“”]+|[\s"'`«»„“”]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseAudioPairs(rawText, expectedCount) {
  const text = String(rawText || '')
    .replace(/\r/g, '')
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```/g, ''))
    .trim();
  if (!text) return [];

  const chunks = text
    .split(/\n+|(?=\s*\d{1,2}[\).]\s+)/)
    .map((line) => line.trim())
    .filter(Boolean);

  const parsed = [];
  const seen = new Set();
  for (const chunk of chunks) {
    let line = chunk
      .replace(/^\s*(?:[-*•]\s*)?(?:\d{1,2}[\).:-]\s*)?/, '')
      .trim();
    if (!line || /^(paare|pairs|sätze|saetze|sentences|antworten|translations)/i.test(line)) continue;

    let match = line.match(/^(?:DE|Deutsch|Original)\s*:\s*(.+?)\s*(?:RU|Russisch|Russian|Русский|Перевод)\s*:\s*(.+)$/i);
    if (!match) match = line.match(/^(.+?)\s*(?:—|–|->|=>|\|)\s*(.+)$/);
    if (!match) match = line.match(/^(.+?)\s+-\s+(.+)$/);
    if (!match) match = line.match(/^(.+?)\s*:\s*(.+)$/);
    if (!match) continue;

    const de = stripOuterQuotes(match[1]);
    const ru = stripOuterQuotes(match[2]);
    if (!de || !ru) continue;
    if (/[А-Яа-яЁё]/.test(de)) continue;
    if (!/[А-Яа-яЁё]/.test(ru)) continue;
    if (de.length < 8 || ru.length < 8 || de.length > 220 || ru.length > 220) continue;

    const key = normalizeAnswerText(de);
    if (seen.has(key)) continue;
    seen.add(key);
    parsed.push({ de, ru });
    if (parsed.length >= expectedCount) break;
  }
  return parsed;
}

function capitalizeLikeSource(value, source) {
  if (!value) return value;
  return /^[А-ЯЁ]/.test(source || '') ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function replaceFirstWordPair(text, from, to) {
  const re = new RegExp(`(^|[\\s,.;:!?("«])(${from})(?=$|[\\s,.;:!?)"»])`, 'iu');
  const match = text.match(re);
  if (!match) return '';
  const replacement = capitalizeLikeSource(to, match[2]);
  return text.replace(re, `${match[1]}${replacement}`);
}

function buildRussianDistractors(correct, allPairs) {
  const base = stripOuterQuotes(correct).replace(/\s+/g, ' ');
  const normalizedCorrect = normalizeAnswerText(base);
  const options = [];
  const add = (value) => {
    const option = stripOuterQuotes(value).replace(/\s+/g, ' ');
    if (!option) return;
    const norm = normalizeAnswerText(option);
    if (!norm || norm === normalizedCorrect) return;
    if (options.some((existing) => normalizeAnswerText(existing) === norm)) return;
    options.push(option);
  };

  const pairRules = [
    ['может', 'должен'],
    ['должен', 'может'], ['можем', 'должны'], ['должны', 'можем'],
    ['хочет', 'должен'], ['хочу', 'должен'], ['нужно', 'можно'],
    ['можно', 'нужно'],
    ['покупаю', 'продаю'], ['купить', 'продать'], ['купил', 'продал'],
    ['прибывает', 'отправляется'], ['пришел', 'ушел'], ['пришла', 'ушла'],
    ['оставил', 'положил'], ['оставила', 'положила'], ['стоит', 'лежит'],
    ['лежит', 'стоит'], ['поставил', 'положил'], ['положил', 'поставил'],
    ['знаю', 'умею'], ['умею', 'знаю'], ['получил', 'стал'], ['получила', 'стала'],
    ['к врачу', 'в аптеку'], ['в аптеку', 'к врачу'], ['на столе', 'в столе'],
    ['в городе', 'за городом'], ['к станции', 'на станции'], ['на станции', 'к станции'],
  ];

  for (const [from, to] of pairRules) add(replaceFirstWordPair(base, from, to));

  const neighbors = (allPairs || [])
    .map((pair) => pair.ru)
    .filter(Boolean)
    .sort((a, b) => Math.abs(a.length - base.length) - Math.abs(b.length - base.length));
  for (const neighbor of neighbors) add(neighbor);

  return options.slice(0, 3);
}

function formatAudioQuestion(pair, allPairs, level, lexicalTopic) {
  const distractors = buildRussianDistractors(pair.ru, allPairs);
  if (distractors.length < 3) return null;
  const correctAnswer = stripOuterQuotes(pair.ru);
  const options = shuffle([correctAnswer, ...distractors]).slice(0, 4);
  const correct = options.findIndex((option) => normalizeAnswerText(option) === normalizeAnswerText(correctAnswer));
  if (correct < 0) return null;
  const uniqueOptions = new Set(options.map(normalizeAnswerText));
  if (uniqueOptions.size !== 4) return null;

  return {
    mode: 'audio',
    level,
    topic: lexicalTopic || 'Audio',
    text: 'Прослушай немецкое предложение и выбери точный русский перевод.',
    display: 'Немецкая фраза звучит вслух. Выбери перевод на яблоке.',
    audioText: pair.de,
    options,
    correct
  };
}

function normalizeAudioQuestion(raw, level, lexicalTopic) {
  if (!raw || typeof raw !== 'object') return null;
  const audioText = stripOuterQuotes(raw.audioText || raw.audio || raw.de || raw.satz || raw.sentence);
  if (!audioText || /[А-Яа-яЁё]/.test(audioText)) return null;

  const options = Array.isArray(raw.options)
    ? raw.options.map((option) => stripOuterQuotes(option)).filter(Boolean)
    : [];
  if (options.length !== 4) return null;
  if (options.some((option) => !/[А-Яа-яЁё]/.test(option))) return null;

  let correct;
  if (typeof raw.correct === 'number') {
    correct = raw.correct;
  } else if (/^[0-3]$/.test(String(raw.correct || '').trim())) {
    correct = Number(String(raw.correct).trim());
  } else {
    correct = answerLetterToIndex(raw.correct);
  }
  if (correct < 0 && raw.correctAnswer) {
    const correctAnswer = normalizeAnswerText(raw.correctAnswer);
    correct = options.findIndex((option) => normalizeAnswerText(option) === correctAnswer);
  }
  if (!Number.isInteger(correct) || correct < 0 || correct > 3) return null;

  const uniqueOptions = new Set(options.map(normalizeAnswerText));
  if (uniqueOptions.size !== 4) return null;

  const q = {
    mode: 'audio',
    level,
    topic: lexicalTopic || 'Audio',
    text: raw.text || 'Прослушай немецкое предложение и выбери точный русский перевод.',
    display: raw.display || 'Немецкая фраза звучит вслух. Выбери перевод на яблоке.',
    audioText,
    options,
    correct
  };

  return isValidAudioQuestion(q) ? q : null;
}

function parseJsonAudioQuestions(rawText, expectedCount, level, lexicalTopic) {
  const text = String(rawText || '').trim();
  const jsonMatch = text.match(/\[[\s\S]*\]/);
  const jsonStr = jsonMatch ? jsonMatch[0] : text;
  const parsed = JSON.parse(jsonStr);
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map((item) => normalizeAudioQuestion(item, level, lexicalTopic))
    .filter(Boolean)
    .slice(0, expectedCount);
}

function isValidAudioQuestion(q) {
  return isValidQuestion(q) && typeof q.audioText === 'string' && q.audioText.trim().length > 0;
}

function buildAudioPrompt({ level, lexicalTopic, questionsCount, exclude }) {
  const excludePart = exclude && exclude.length
    ? `\nНе используй эти немецкие предложения повторно: ${exclude.slice(-12).map((item) => `"${item}"`).join(', ')}\n`
    : '';

  return `Du bist ein erfahrener DaF-Lehrer und baust Hoerverstehen-Aufgaben mit starken, fairen Distraktoren.

Erstelle genau ${questionsCount} kurze deutsche Hoerverstehen-Aufgaben mit exakter russischer Uebersetzung und drei falschen russischen Optionen.
Niveau: ${level}. Verwende keine Grammatik und keinen Wortschatz ueber ${level}.
Lexikalisches Thema: ${lexicalTopic || 'Alltag'}.
${excludePart}
Qualitaetsregeln:
1. Jeder deutsche Satz ist natuerlich, vollstaendig und 6 bis 14 Woerter lang.
2. Die richtige russische Option ist eine genaue Uebersetzung des deutschen Satzes.
3. Die drei falschen Optionen sind KEINE zufaelligen Saetze und KEINE billigen Negations-/Zeitwechsel.
4. Jede falsche Option muss eine realistische Hoer-/Lernfalle sein: aehnlich klingendes oder leicht verwechselbares deutsches Wort, trennbares Praefix, Modalverb, Praeposition, Kasusbeziehung, Bewegungsrichtung, false friend, Verbvalenz oder nahes Wortfeld.
5. Die falschen Optionen behalten denselben Satzrahmen wie die richtige Option, aendern aber genau ein wichtiges Bedeutungselement.
6. Waehle die beste Fallenart selbst. Wenn dir keine starken Distraktoren einfallen, formuliere den deutschen Satz neu.
7. Alle vier Optionen sind auf Russisch, gleich plausibel kurz und eindeutig voneinander verschieden.

Ausgabe NUR als JSON-Array, kein Markdown, keine Erklaerungen:
[
  {
    "audioText": "Ich hole das Rezept in der Apotheke ab.",
    "options": [
      "Я забираю рецепт в аптеке.",
      "Я отдаю рецепт в аптеке.",
      "Я забираю чек в аптеке.",
      "Я забираю рецепт у врача."
    ],
    "correct": 0
  }
]

Schreibe jetzt genau ${questionsCount} Objekte.`;
}

function putTtsCache(key, entry) {
  if (ttsAudioCache.has(key)) ttsAudioCache.delete(key);
  ttsAudioCache.set(key, entry);
  while (ttsAudioCache.size > TTS_CACHE_LIMIT) {
    const oldestKey = ttsAudioCache.keys().next().value;
    ttsAudioCache.delete(oldestKey);
  }
}

function buildSyntheticPrompt({ level, lexicalTopic, grammarTopic, isWortstellung, questionsCount, exclude, topicRule }) {
  const topicPart = topicRule ? `\nSpezifische Regel für "${grammarTopic}":\n${topicRule}\n` : '';
  const excludePart = exclude && exclude.length
    ? `\nVerwende diese Sätze nicht erneut: ${exclude.slice(-10).map((item) => `"${item}"`).join(', ')}\n`
    : '';
  const taskKind = isWortstellung
    ? 'Wortstellungsübungen. Die Aufgabe-Zeile enthält durcheinander gebrachte Wörter oder Satzteile.'
    : 'Lückenübungen. Die Aufgabe-Zeile enthält einen deutschen Satz mit genau einer Lücke ___.';

  return `Du bist ein erfahrener DaF-Lehrer und erstellst Multiple-Choice-Übungen.

Erstelle genau ${questionsCount} deutsche Grammatikübungen.
Niveau: ${level}. Verwende keine Grammatik und keinen Wortschatz über ${level}.
Grammatikthema: ${grammarTopic}.
Lexikalisches Thema: ${lexicalTopic || 'frei'}.
Übungstyp: ${taskKind}
${topicPart}${excludePart}
Qualitätsregeln:
1. Jede Aufgabe hat genau vier Antwortmöglichkeiten A, B, C, D.
2. Genau eine Antwort ist grammatisch korrekt.
3. Die falschen Antworten sind plausibel, aber eindeutig falsch.
4. Die richtige Antwort muss absolut korrekt sein. Wenn du unsicher bist, formuliere die Aufgabe neu.
5. Löse jede deiner Aufgaben selbst und schreibe die Schlüssel erst nach der Selbstprüfung.
6. In den Lösungen muss der Buchstabe und der exakte Text der richtigen Option stehen.
7. Keine abgeschnittenen Sätze. Keine Erklärungen. Kein JSON. Kein Markdown.

Ausgabeformat, exakt so:
AUFGABEN
1. Anweisung: Wähle die richtige Option.
Satz: ...
A) ...
B) ...
C) ...
D) ...

2. Anweisung: Wähle die richtige Option.
Satz: ...
A) ...
B) ...
C) ...
D) ...

LOESUNGEN
1: A = exakter Text der Option A
2: C = exakter Text der Option C

Schreibe jetzt den vollständigen Block mit ${questionsCount} Aufgaben und danach den Lösungen.`;
}

app.get('/healthz', (req, res) => {
  res.json({ ok: true });
});

app.post('/api/generate-questions', async (req, res) => {
  const { level, lexicalTopic, grammarTopic, isWortstellung, count, exclude } = req.body;

  if (!level || !grammarTopic) {
    return res.status(400).json({ error: 'level and grammarTopic are required' });
  }

  if (!aiKey()) {
    return res.status(503).json({ error: 'AITUNNEL_API_KEY is not configured' });
  }

  const questionsCount = count || 10;
  const cacheKey = `${level}:${grammarTopic}:${lexicalTopic || ''}:${isWortstellung ? 'w' : 'g'}`;

  if (questionPool[cacheKey] && questionPool[cacheKey].length >= questionsCount) {
    const cached = questionPool[cacheKey].splice(0, questionsCount);
    res.json({ questions: cached });
    return;
  }

  let excludeNote = '';
  if (exclude && exclude.length > 0) {
    const short = exclude.slice(-10).map(t => `"${t}"`).join(', ');
    excludeNote = `\nVerwende diese Sätze NICHT: ${short}`;
  }

  const topicRule = TOPIC_RULES[grammarTopic] || '';

  let taskDescription;
  if (isWortstellung) {
    taskDescription = `Erstelle ${questionsCount} Wortstellungsübungen für Deutsch (Niveau ${level}).
Grammatikthema: ${grammarTopic}.
${lexicalTopic ? `Lexikalisches Thema: ${lexicalTopic}. Alle Sätze müssen Wörter aus diesem Thema verwenden.` : ''}

Format:
- "display": Wörter/Phrasen durch " / " getrennt in ZUFÄLLIGER Reihenfolge (NICHT in der korrekten Reihenfolge!)
- "options": 4 vollständige deutsche Sätze — NUR EINER ist grammatisch korrekt
- "correct": Index der korrekten Option (0–3), GLEICHMÄSSIG verteilt
- "text": Kurze Anweisung auf Russisch (z.B. "Расставь слова в правильном порядке:")

Regeln für Wortstellungsübungen:
- Die Wörter in "display" MÜSSEN durcheinander sein — NICHT in der korrekten Reihenfolge!
- NUR EIN Satz darf korrekt sein. Inversionen (z.B. "Morgen gehe ich" statt "Ich gehe morgen") sind AUCH korrekt — biete sie NICHT als falsche Option an!
- Falsche Optionen: klare Wortstellungsfehler (Verb nicht auf Position 2 im Hauptsatz, Verb nicht am Ende im Nebensatz usw.)
- Jeder Satz ANDERS (verschiedene Subjekte, Verben, Situationen)`;
  } else {
    taskDescription = `Erstelle ${questionsCount} Grammatikübungen (Lückenübungen) für Deutsch (Niveau ${level}).
Grammatikthema: ${grammarTopic}.
${lexicalTopic ? `Lexikalisches Thema: ${lexicalTopic}. Alle Sätze müssen Wörter aus diesem Thema verwenden.` : ''}

Format:
- "display": Deutscher Satz mit Lücke ___ an der relevanten Stelle
- "options": 4 Optionen auf Deutsch — NUR EINE ist grammatisch korrekt
- "correct": Index der korrekten Option (0–3), GLEICHMÄSSIG verteilt
- "text": Kurze Anweisung auf Russisch (z.B. "Выбери правильный вариант:")

Regeln für Lückenübungen:
- Falsche Optionen: EINE klare Fehlerart (falscher Kasus, falscher Artikel, falsche Endung, falsche Konjugation)
- Keine absurden oder offensichtlich falschen Optionen — sie müssen plausibel aussehen
- Jeder Satz ANDERS (verschiedene Subjekte, Verben, Situationen)`;
  }

  const prompt = buildSyntheticPrompt({
    level,
    lexicalTopic,
    grammarTopic,
    isWortstellung,
    questionsCount,
    exclude,
    topicRule
  });

  let text;
  try {
    text = await requestAiText(prompt, 8192);
  } catch (error) {
    return res.status(error.statusCode || 502).json({ error: error.message || 'AI request failed' });
  }

  try {
    let valid = parseSyntheticQuestions(text, questionsCount);
    if (!valid.length) {
      valid = parseJsonQuestions(text);
    }

    if (!valid.length) {
      console.error('No valid questions parsed. Raw text:', answerSnippet(text, 600));
      notePaidFailure('unreadable answer');
      return res.status(502).json({ error: 'No valid synthetic questions in LLM response', detail: answerSnippet(text) });
    }

    if (valid.length > questionsCount) {
      if (!questionPool[cacheKey]) questionPool[cacheKey] = [];
      questionPool[cacheKey].push(...valid.slice(questionsCount));
    }

    notePaidSuccess();
    res.json({ questions: valid.slice(0, questionsCount) });
  } catch (err) {
    console.error('Synthetic parse error:', err.message, 'Raw text:', answerSnippet(text, 600));
    notePaidFailure('parse error');
    res.status(502).json({ error: 'Failed to parse LLM response', detail: err.message });
  }
});

app.post('/api/generate-audio-questions', async (req, res) => {
  const { level, lexicalTopic, count, exclude } = req.body;

  if (!level) {
    return res.status(400).json({ error: 'level is required' });
  }

  if (!aiKey()) {
    return res.status(503).json({ error: 'AITUNNEL_API_KEY is not configured' });
  }

  const questionsCount = count || 10;
  const cacheKey = `audio:${level}:${lexicalTopic || ''}`;

  if (audioQuestionPool[cacheKey] && audioQuestionPool[cacheKey].length >= questionsCount) {
    const cached = audioQuestionPool[cacheKey].splice(0, questionsCount);
    res.json({ questions: cached });
    return;
  }

  const prompt = buildAudioPrompt({
    level,
    lexicalTopic,
    questionsCount: Math.max(questionsCount, 10),
    exclude
  });

  let text;
  try {
    text = await requestAiText(prompt, 4096);
  } catch (error) {
    return res.status(error.statusCode || 502).json({ error: error.message || 'AI request failed' });
  }

  try {
    let valid = [];
    try {
      valid = parseJsonAudioQuestions(text, Math.max(questionsCount, 10), level, lexicalTopic);
    } catch (jsonErr) {
      valid = [];
    }

    if (!valid.length) {
      const pairs = parseAudioPairs(text, Math.max(questionsCount, 10));
      valid = pairs
        .map((pair) => formatAudioQuestion(pair, pairs, level, lexicalTopic))
        .filter(isValidAudioQuestion);
    }

    if (!valid.length) {
      console.error('No valid audio questions parsed. Raw text:', answerSnippet(text, 600));
      notePaidFailure('unreadable answer');
      return res.status(502).json({ error: 'No valid audio questions in LLM response', detail: answerSnippet(text) });
    }

    if (valid.length > questionsCount) {
      if (!audioQuestionPool[cacheKey]) audioQuestionPool[cacheKey] = [];
      audioQuestionPool[cacheKey].push(...valid.slice(questionsCount));
    }

    notePaidSuccess();
    res.json({ questions: valid.slice(0, questionsCount) });
  } catch (err) {
    console.error('Audio parse error:', err.message, 'Raw text:', answerSnippet(text, 600));
    notePaidFailure('parse error');
    res.status(502).json({ error: 'Failed to parse audio LLM response', detail: err.message });
  }
});

app.post('/api/tts', async (req, res) => {
  const text = String(req.body?.text || '').replace(/\s+/g, ' ').trim();
  if (!text) return res.status(400).json({ error: 'text is required' });
  if (text.length > 420) return res.status(400).json({ error: 'text is too long' });
  if (!ELEVENLABS_API_KEY) {
    return res.status(503).json({ error: 'ELEVENLABS_API_KEY is not configured' });
  }

  const cacheKey = `${ELEVENLABS_VOICE_ID}:${ELEVENLABS_MODEL_ID}:${text}`;
  const cached = ttsAudioCache.get(cacheKey);
  if (cached) {
    res.setHeader('Content-Type', cached.contentType);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-TTS-Cache', 'HIT');
    return res.send(cached.buffer);
  }

  try {
    const ttsResponse = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(ELEVENLABS_VOICE_ID)}`, {
      method: 'POST',
      headers: {
        'Accept': 'audio/mpeg',
        'Content-Type': 'application/json',
        'xi-api-key': ELEVENLABS_API_KEY,
      },
      body: JSON.stringify({
        text,
        model_id: ELEVENLABS_MODEL_ID,
        voice_settings: {
          stability: 0.45,
          similarity_boost: 0.75,
          use_speaker_boost: true
        }
      }),
    });

    if (!ttsResponse.ok) {
      const detail = await ttsResponse.text().catch(() => '');
      return res.status(502).json({ error: 'ElevenLabs TTS failed', detail: detail.slice(0, 500) });
    }

    const contentType = ttsResponse.headers.get('content-type') || 'audio/mpeg';
    const buffer = Buffer.from(await ttsResponse.arrayBuffer());
    if (!buffer.length) return res.status(502).json({ error: 'ElevenLabs returned empty audio' });

    putTtsCache(cacheKey, { buffer, contentType });
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-TTS-Cache', 'MISS');
    res.send(buffer);
  } catch (err) {
    console.error('ElevenLabs TTS error:', err);
    res.status(502).json({ error: 'ElevenLabs TTS request failed', detail: err?.message || String(err) });
  }
});

app.put('/api/spectator/:roomId/state', (req, res) => {
  const { roomId } = req.params;
  if (!validSpectatorRoomId(roomId)) {
    return res.status(400).json({ error: 'Invalid spectator room id' });
  }
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({ error: 'Invalid spectator snapshot' });
  }

  spectatorRooms.set(roomId, {
    snapshot: req.body,
    updatedAt: Date.now(),
  });
  res.setHeader('Cache-Control', 'no-store');
  res.status(204).end();
});

app.get('/api/spectator/:roomId/state', (req, res) => {
  const { roomId } = req.params;
  if (!validSpectatorRoomId(roomId)) {
    return res.status(400).json({ error: 'Invalid spectator room id' });
  }

  const room = spectatorRooms.get(roomId);
  res.setHeader('Cache-Control', 'no-store');
  if (!room) return res.status(204).end();
  res.json({
    snapshot: room.snapshot,
    updatedAt: room.updatedAt,
  });
});


app.use((req, res, next) => {
  if (req.path.endsWith('.glb')) {
    res.type('model/gltf-binary');
  }
  next();
});

app.use(express.static(__dirname, {
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    } else if (filePath.endsWith('.glb')) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (filePath.endsWith('.js') || filePath.endsWith('.mjs')) {
      res.setHeader('Content-Type', 'application/javascript; charset=UTF-8');
    }
  },
}));

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Betrunken listening on :${PORT}`);
});
