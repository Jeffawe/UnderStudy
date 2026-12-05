/**
 * An object without its undefined fields. With `exactOptionalPropertyTypes`
 * an optional field may be absent but not `undefined`, so options built from
 * optional inputs go through this instead of `...(x ? { x } : {})` per field.
 */
export const defined = <T extends object>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
