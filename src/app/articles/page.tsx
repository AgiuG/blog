import ClientArticlesPage from "./ClientArticlesPage";
import { getAllJournalArticles } from "@/src/lib/journalArticles";
import { getOrcidArticles, mergeArticles } from "@/src/lib/orcid";
import { translateArticles } from "@/src/lib/translate";

// Render on each request so new ORCID works show up without a redeploy.
// The ORCID responses and translations are cached at the edge.
export const dynamic = "force-dynamic";

export default async function ArticlesPage() {
  const manual = getAllJournalArticles();
  const manualIds = new Set(manual.map((a) => a.id));
  const merged = mergeArticles(manual, await getOrcidArticles());

  // Only articles that came from ORCID need translating; hand-written ones already are.
  const translated = await translateArticles(merged.filter((a) => !manualIds.has(a.id)));
  const byId = new Map(translated.map((a) => [a.id, a]));

  return <ClientArticlesPage journalArticles={merged.map((a) => byId.get(a.id) ?? a)} />;
}
