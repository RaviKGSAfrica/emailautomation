// Extracts audit-relevant details from an inbound email body using Gemini.
// Returns a flat JSON object merged into leads.specs. Returns null when the
// API key is missing or the call fails — extraction is best-effort.

const MODEL = "gemini-2.0-flash";

export async function extractAuditSpecs(
  text: string
): Promise<Record<string, unknown> | null> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !text?.trim()) return null;

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text: `Extract audit-relevant information from this business email as JSON.

Keys (omit anything not clearly stated):
- company: sender's company name
- contact_name: sender's name/title
- company_size or employee_count: number of employees if mentioned
- industry
- systems: IT systems / processes mentioned (array of strings)
- requested_scope: what audit/certification they want (e.g. "ISO 9001 certification")
- standards: certification standards mentioned (array, e.g. ["ISO 9001:2015","ISO 14001"])
- preferred_window: preferred audit timing if mentioned
- urgency: "low"|"medium"|"high" if implied
- intent: short summary of what they want

Return ONLY a JSON object, no markdown.`,
                },
                { text: text.slice(0, 12000) },
              ],
            },
          ],
          generationConfig: { responseMimeType: "application/json" },
        }),
      }
    );

    if (!res.ok) {
      console.error("Gemini extraction failed:", res.status, await res.text());
      return null;
    }

    const data = await res.json();
    const content = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!content) return null;

    const parsed = JSON.parse(content);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (err) {
    console.error("Gemini extraction error:", (err as Error).message);
    return null;
  }
}
