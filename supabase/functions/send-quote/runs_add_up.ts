// A per-run send quotes each party only what is on the runs. The fence page puts
// removal, custom lines and off-run gates on the runs only through its who-pays
// gap fill, so a job saved without it sends run quotes that add up to less than
// the whole job (two live jobs, November 2026). Refuse that send
// before any document is made or any email goes out.

/** Cents of slack for per-line and per-run rounding. */
export const RUNS_ADD_UP_TOLERANCE_INC = 1;

type Refusal = {
  status: 400;
  body: {
    success: false;
    code: "RUNS_DO_NOT_ADD_UP";
    error: string;
    runs_total_inc: number;
    job_total_inc: number;
  };
};

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const money = (v: number) => "$" + v.toFixed(2);

// deno-lint-ignore no-explicit-any
export function runsDoNotAddUpRefusal(pricingJson: any): Refusal | null {
  const pj = pricingJson || {};
  const runs = Array.isArray(pj.runs) ? pj.runs : [];
  if (runs.length === 0) return null;
  const jobTotal = num(pj.totalIncGST ?? pj.total ?? pj.grandTotal);
  if (!(jobTotal > 0)) return null; // the pricing gate refuses this on its own
  const runsTotal = Math.round(
    // deno-lint-ignore no-explicit-any
    runs.reduce((s: number, r: any) => {
      const t = r?.totals || {};
      const parts = num(t.client_share_inc) + num(t.neighbour_share_inc);
      return s + (parts > 0 ? parts : num(t.run_total_inc));
    }, 0) * 100,
  ) / 100;
  if (Math.abs(runsTotal - jobTotal) <= RUNS_ADD_UP_TOLERANCE_INC) return null;
  return {
    status: 400,
    body: {
      success: false,
      code: "RUNS_DO_NOT_ADD_UP",
      error:
        `The run quotes add up to ${money(runsTotal)} but the job is ${money(jobTotal)} inc GST. ` +
        "Something on the job (removal, a custom line or a gate) is on no run. " +
        "Open the job in the scoping tool, check who pays for each extra, save, and send again. No quote was sent.",
      runs_total_inc: runsTotal,
      job_total_inc: Math.round(jobTotal * 100) / 100,
    },
  };
}
