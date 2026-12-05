/**
 * Line two lists up by their longest common run (LCS): which items of `a` and
 * `b` are the same, in order, and which are only in one of them — so one
 * inserted item shows as one insertion, not as every item after it changing.
 *
 * Used for step ids carried across a re-save, a flow lined up against the one
 * it extends, a run's path against earlier runs, and a variant against main.
 */

/** One position: both (`i` in a, `j` in b, the same item), only `i` (removed), or only `j` (added). */
export type Pair = { i: number; j: number } | { i: number; j?: undefined } | { i?: undefined; j: number };

/** Pure: `a` and `b` (by length) lined up, in order. `same(i, j)`: is a[i] b[j]? */
export function align(n: number, m: number, same: (i: number, j: number) => boolean): Pair[] {
  const lcs = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    lcs[i]![j] = same(i, j) ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  }
  const out: Pair[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (same(i, j)) out.push({ i: i++, j: j++ });
    else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ i: i++ });
    else out.push({ j: j++ });
  }
  while (i < n) out.push({ i: i++ });
  while (j < m) out.push({ j: j++ });
  return out;
}
