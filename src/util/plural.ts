/** A count with its noun: "1 stage", "3 stages", or `many` for an irregular plural ("2 panel lenses"). */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
