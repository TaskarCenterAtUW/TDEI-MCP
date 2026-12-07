const TYPES = "city|town|village|borough|township|municipality|county|parish";
const LEADING = new RegExp(`^\\s*(?:${TYPES})\\s+of\\s+`, "i");
const TRAILING = new RegExp(`\\s+(?:${TYPES})(?=\\s*(?:,|$))`, "i");

/**
 * Drop a place-type word ("city", "County", …) from a dataset place query:
 * dataset names are "Richland…", not "Richland city". Leaves the value alone
 * when stripping would empty it, the word is mid-name ("Seattle City Light"),
 * or it holds a `{{…}}` placeholder.
 */
export function stripPlaceType(place: string): string {
  if (place.includes("{{")) return place;
  const cleaned = place
    .replace(LEADING, "")
    .replace(TRAILING, "")
    .replace(/^[ ,.-]+|[ ,.-]+$/g, "");
  return cleaned || place;
}

/** Clean the `place`, `city` and `county` args of a `tdei_find_datasets` call. */
export function stripPlaceTypeArgs<T extends { place?: string; city?: string; county?: string }>(args: T): T {
  const out: { place?: string; city?: string; county?: string } = { ...args };
  for (const key of ["place", "city", "county"] as const) {
    const value = out[key];
    if (typeof value === "string") out[key] = stripPlaceType(value);
  }
  return out as T;
}
