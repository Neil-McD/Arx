// "29" or "29.50" a month, in cents; null when it is not a price.
export function monthlyCentsFromText(text: string): number | null {
  const cleaned = text.trim().replace(/^\$/, "");
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(cleaned)) return null;
  const cents = Math.round(Number(cleaned) * 100);
  return cents > 0 ? cents : null;
}
