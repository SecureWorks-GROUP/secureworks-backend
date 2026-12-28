// The API hands back at most 1,000 rows a read and does not say it stopped, so
// a longer list reads as a smaller total. This reads every page in a fixed
// order. If any page fails it logs and returns nothing: part of a total would
// look like the whole of it.
const PAGE = 1000;

export async function readAllRows(
  what: string,
  // deno-lint-ignore no-explicit-any
  build: () => any,
  // Together these must tell every row apart.
  order: string[] = ["id"],
  // deno-lint-ignore no-explicit-any
): Promise<any[]> {
  // deno-lint-ignore no-explicit-any
  const rows: any[] = [];
  for (let start = 0;; start += PAGE) {
    let query = build();
    for (const column of order) query = query.order(column, { ascending: true });
    const { data, error } = await query.range(start, start + PAGE - 1);
    if (error) {
      console.error(`[all_rows] ${what} read failed code=${error.code ?? "unknown"}`);
      return [];
    }
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE) return rows;
  }
}
