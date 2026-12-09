import type { JournalArticle } from "./journalArticles";

/** Your ORCID iD (e.g. "0000-0002-1825-0097"). Leave empty to disable the sync. */
export const ORCID_ID = "0009-0007-8286-3801";

const API = "https://pub.orcid.org/v3.0";
const CACHE_SECONDS = 60 * 60 * 6; // re-check ORCID every 6 hours
const TIMEOUT_MS = 5000;

type Value = { value: string } | null | undefined;
type ExternalIds = {
  "external-id"?: {
    "external-id-type": string;
    "external-id-value": string;
    "external-id-relationship"?: string;
  }[];
} | null;

interface OrcidWork {
  "put-code": number;
  title?: { title?: Value; "translated-title"?: (Value & { "language-code"?: string }) | null } | null;
  "journal-title"?: Value;
  "short-description"?: string | null;
  type?: string;
  "publication-date"?: { year?: Value; month?: Value; day?: Value } | null;
  "external-ids"?: ExternalIds;
  url?: Value;
  contributors?: { contributor?: { "credit-name"?: Value }[] } | null;
}

async function fetchJson<T>(url: string): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
      // Cloudflare Workers edge cache; ignored when running locally.
      cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true },
    } as RequestInit);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

const orcidFetch = <T>(path: string) => fetchJson<T>(`${API}${path}`);

/** Abstracts from Crossref/ORCID come as JATS XML (<jats:p>...); keep only the text. */
function cleanAbstract(raw?: string | null): string | undefined {
  const text = raw
    ?.replace(/<jats:title>[^<]*<\/jats:title>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  return text || undefined;
}

const MAX_TAGS = 6;

/**
 * ORCID has no keywords for works, so tags come from OpenAlex. Its keywords
 * are extracted automatically and are always in English.
 */
async function getOpenAlexKeywords(doi: string): Promise<string[]> {
  try {
    const data = await fetchJson<{ keywords?: { display_name?: string }[] }>(
      `https://api.openalex.org/works/doi:${encodeURIComponent(doi)}?select=keywords`,
    );
    return (data.keywords ?? [])
      .map((k) => k.display_name?.trim())
      .filter((k): k is string => !!k)
      .map((k) => k.charAt(0).toUpperCase() + k.slice(1))
      .slice(0, MAX_TAGS);
  } catch {
    return [];
  }
}

/** Fallback for works whose ORCID record has no abstract. */
async function getCrossrefAbstract(doi: string): Promise<string | undefined> {
  try {
    const data = await fetchJson<{ message?: { abstract?: string } }>(
      `https://api.crossref.org/works/${encodeURIComponent(doi)}`,
    );
    return cleanAbstract(data.message?.abstract);
  } catch {
    return undefined;
  }
}

const pad = (v: Value) => (v?.value ? v.value.padStart(2, "0") : "01");

function toArticle(work: OrcidWork): JournalArticle | null {
  const title = work.title?.title?.value?.trim();
  if (!title) return null;

  const year = work["publication-date"]?.year?.value;
  const date = year
    ? `${year}-${pad(work["publication-date"]?.month)}-${pad(work["publication-date"]?.day)}`
    : "1970-01-01";

  const doi = work["external-ids"]?.["external-id"]?.find(
    (id) => id["external-id-type"] === "doi" && id["external-id-relationship"] !== "part-of",
  )?.["external-id-value"];

  const translated = work.title?.["translated-title"]?.value?.trim();
  const abstract = cleanAbstract(work["short-description"]);
  const authors =
    work.contributors?.contributor
      ?.map((c) => c["credit-name"]?.value?.trim())
      .filter((n): n is string => !!n) ?? [];

  return {
    id: `orcid-${work["put-code"]}`,
    // ORCID stores one title (plus an optional translation); use it for both languages.
    title: { en: title, pt: translated || title },
    journal: work["journal-title"]?.value?.trim() ?? "",
    authors,
    date,
    doi,
    url: work.url?.value || (doi ? `https://doi.org/${doi}` : undefined),
    abstract: abstract ? { en: abstract, pt: abstract } : undefined,
  };
}

/** Fetches the public works of an ORCID record. Returns [] on any failure. */
export async function getOrcidArticles(orcidId: string = ORCID_ID): Promise<JournalArticle[]> {
  if (!orcidId) return [];
  try {
    const summary = await orcidFetch<{ group?: { "work-summary": { "put-code": number }[] }[] }>(
      `/${orcidId}/works`,
    );
    const putCodes = (summary.group ?? []).map((g) => g["work-summary"][0]["put-code"]);
    if (putCodes.length === 0) return [];

    // The bulk endpoint accepts up to 100 put-codes per request.
    const chunks: number[][] = [];
    for (let i = 0; i < putCodes.length; i += 100) chunks.push(putCodes.slice(i, i + 100));

    const results = await Promise.all(
      chunks.map((c) => orcidFetch<{ bulk?: { work?: OrcidWork }[] }>(`/${orcidId}/works/${c.join(",")}`)),
    );

    const articles = results
      .flatMap((r) => r.bulk ?? [])
      .map((b) => (b.work ? toArticle(b.work) : null))
      .filter((a): a is JournalArticle => a !== null);

    await Promise.all(
      articles
        .filter((a) => a.doi)
        .map(async (a) => {
          const [abstract, keywords] = await Promise.all([
            a.abstract ? undefined : getCrossrefAbstract(a.doi!),
            getOpenAlexKeywords(a.doi!),
          ]);
          if (abstract) a.abstract = { en: abstract, pt: abstract };
          if (keywords.length) a.tags = { en: keywords, pt: keywords };
        }),
    );

    return articles;
  } catch (err) {
    console.error("Failed to load ORCID works:", err);
    return [];
  }
}

const norm = (s?: string) => s?.toLowerCase().replace(/[^a-z0-9]/g, "") ?? "";

/**
 * Merges ORCID works with the hand-written list. Hand-written entries win
 * (they have translations, tags and abstracts); ORCID only adds what is missing.
 */
export function mergeArticles(manual: JournalArticle[], orcid: JournalArticle[]): JournalArticle[] {
  const dois = new Set(manual.map((a) => a.doi?.toLowerCase()).filter(Boolean));
  const titles = new Set(manual.flatMap((a) => [norm(a.title.en), norm(a.title.pt)]));

  const extra = orcid.filter(
    (a) => !(a.doi && dois.has(a.doi.toLowerCase())) && !titles.has(norm(a.title.en)),
  );

  return [...manual, ...extra].sort((a, b) => b.date.trim().localeCompare(a.date.trim()));
}
