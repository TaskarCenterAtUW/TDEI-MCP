const TYPES = "city|town|village|borough|township|municipality|county|parish";
const STATES =
  "AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC|Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming";
const STATE_SUFFIX = new RegExp(`\\s*,\\s*(?:${STATES})\\s*$`, "i");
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
  const base = place.includes(",") ? place.replace(STATE_SUFFIX, "") : place;
  const cleaned = base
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
