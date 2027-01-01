/**
 * The next id after every `prefix` and number in `ids`, such as `c3` after `c2`.
 * A file can hold any number, and past 2^53 adding one to a `number` can give
 * the same number again.
 */
export function nextId(prefix: "c" | "s", ids: Iterable<string>): string {
  let highest = BigInt(0);
  for (const id of ids) {
    if (!id.startsWith(prefix) || !/^\d+$/.test(id.slice(1))) continue;
    const number = BigInt(id.slice(1));
    if (number > highest) highest = number;
  }
  return `${prefix}${highest + BigInt(1)}`;
}
