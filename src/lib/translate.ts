import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { JournalArticle } from "./journalArticles";

/**
 * Translates ORCID-only articles (title, abstract, tags) to EN and PT with
 * Cloudflare Workers AI. Each translation is cached for 30 days, so the model
 * runs only once per article. Without the AI binding the articles are returned
 * unchanged. In `next dev` it is off unless TRANSLATE_IN_DEV=true.
 */

const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const PROMPT_VERSION = "v1"; // bump to re-translate everything
const CACHE_SECONDS = 60 * 60 * 24 * 30;

interface Fields {
  title: string;
  abstract?: string;
  tags?: string[];
}
type Translation = { en: Fields; pt: Fields };

interface WorkersAI {
  run(model: string, input: unknown): Promise<{ response?: unknown }>;
}

const SYSTEM_PROMPT = `You translate metadata of academic papers in computer science.
You receive a JSON object with "title", optionally "abstract" and "tags", written in English or Portuguese.
Return a JSON object {"en": {...}, "pt": {...}} where each has the same keys as the input:
- "en": the text in English; "pt": the text in Brazilian Portuguese.
- If the input is already in a language, copy it unchanged for that language.
- Keep the academic register. Keep product names, acronyms and established English terms (e.g. OpenStack, AWS, LLM, serverless) as they are.
- Translate each tag separately, keep the same number of tags, and keep them short.
Return only the JSON object.`;

const fieldsSchema = {
  type: "object",
  properties: {
    title: { type: "string" },
    abstract: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
  },
  required: ["title"],
};

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

function getEdgeCache(): Cache | undefined {
  // `caches.default` only exists in Cloudflare Workers.
  return (globalThis as { caches?: { default?: Cache } }).caches?.default;
}

function isValid(t: unknown, input: Fields): t is Translation {
  const ok = (f: unknown): f is Fields =>
    !!f &&
    typeof (f as Fields).title === "string" &&
    (f as Fields).title.trim() !== "" &&
    (!input.abstract || typeof (f as Fields).abstract === "string") &&
    (!input.tags || (Array.isArray((f as Fields).tags) && (f as Fields).tags!.length > 0));
  return !!t && ok((t as Translation).en) && ok((t as Translation).pt);
}

async function translate(ai: WorkersAI, input: Fields): Promise<Translation | null> {
  const cache = getEdgeCache();
  const key = new Request(
    `https://translations.internal/${await sha256(`${MODEL}|${PROMPT_VERSION}|${JSON.stringify(input)}`)}`,
  );

  const cached = await cache?.match(key);
  if (cached) return (await cached.json()) as Translation;

  const result = await ai.run(MODEL, {
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: JSON.stringify(input) },
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        type: "object",
        properties: { en: fieldsSchema, pt: fieldsSchema },
        required: ["en", "pt"],
      },
    },
    max_tokens: 2048,
    temperature: 0.2,
  });

  const raw = result.response;
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!isValid(parsed, input)) return null;

  await cache?.put(
    key,
    new Response(JSON.stringify(parsed), {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${CACHE_SECONDS}` },
    }),
  );
  return parsed;
}

async function getAI(): Promise<WorkersAI | undefined> {
  try {
    const { env } = await getCloudflareContext({ async: true });
    return (env as { AI?: WorkersAI }).AI;
  } catch {
    return undefined;
  }
}

/** Translates the given articles; any article that fails is returned as it was. */
export async function translateArticles(articles: JournalArticle[]): Promise<JournalArticle[]> {
  // In `next dev` there is no lasting cache, so every reload would spend the
  // shared daily Workers AI quota. Set TRANSLATE_IN_DEV=true to test it locally.
  if (process.env.NODE_ENV === "development" && process.env.TRANSLATE_IN_DEV !== "true") {
    return articles;
  }

  const ai = await getAI();
  if (!ai) return articles;

  return Promise.all(
    articles.map(async (article) => {
      try {
        const t = await translate(ai, {
          title: article.title.en,
          abstract: article.abstract?.en,
          tags: article.tags?.en,
        });
        if (!t) return article;
        return {
          ...article,
          title: { en: t.en.title, pt: t.pt.title },
          abstract: article.abstract && { en: t.en.abstract!, pt: t.pt.abstract! },
          tags: article.tags && { en: t.en.tags!, pt: t.pt.tags! },
        };
      } catch (err) {
        console.error(`Failed to translate ${article.id}:`, err);
        return article;
      }
    }),
  );
}
