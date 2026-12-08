/**
 * Comparison of two TDEI dataset records (tdei_compare_datasets).
 *
 * TDEI has no comparison endpoint. This compares what the API reports for each
 * dataset: the dataset record (status, lineage, project group, service,
 * metadata) and, for OSW, the per-entity-type totals from the synchronous
 * tag-quality metric. It never compares geometry, tags of individual features,
 * or file contents.
 */

type Json = Record<string, unknown>;

export type BoundingBox = [minLon: number, minLat: number, maxLon: number, maxLat: number];

/** Entity types the OSW tag-quality metric accepts (the TDEI tag-quality.json schema). */
export const OSW_ENTITY_TYPES: readonly string[] = [
  "Footway",
  "Crossing",
  "Sidewalk",
  "TrafficIsland",
  "Pedestrian",
  "Steps",
  "LivingStreet",
  "PrimaryStreet",
  "SecondaryStreet",
  "TertiaryStreet",
  "ResidentialStreet",
  "ServiceRoad",
  "Driveway",
  "Alley",
  "ParkingAisle",
  "UnclassifiedRoad",
  "TrunkRoad",
  "GenericCurb",
  "FlushCurb",
  "RaisedCurb",
  "RolledCurb",
  "CurbRamp",
  "PedestrianZone",
  "Fence",
];

function asRecord(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

function pick(record: Json | undefined, ...path: string[]): unknown {
  let node: unknown = record;
  for (const key of path) node = asRecord(node)?.[key];
  return node;
}

function visitCoordinates(node: unknown, visit: (lon: number, lat: number) => void): void {
  if (!Array.isArray(node)) return;
  if (node.length >= 2 && typeof node[0] === "number" && typeof node[1] === "number") {
    visit(node[0], node[1]);
    return;
  }
  for (const child of node) visitCoordinates(child, visit);
}

/** Bounding box of the dataset's `dataset_area` (a GeoJSON FeatureCollection), if it has one. */
export function datasetBoundingBox(dataset: Json): BoundingBox | undefined {
  const area = pick(dataset, "metadata", "dataset_detail", "dataset_area");
  const features = asRecord(area)?.features;
  if (!Array.isArray(features)) return undefined;
  let box: BoundingBox | undefined;
  for (const feature of features) {
    visitCoordinates(pick(asRecord(feature), "geometry", "coordinates"), (lon, lat) => {
      box = box
        ? [Math.min(box[0], lon), Math.min(box[1], lat), Math.max(box[2], lon), Math.max(box[3], lat)]
        : [lon, lat, lon, lat];
    });
  }
  return box;
}

/** Metadata fields that are compared one by one. */
const COMPARED_FIELDS: ReadonlyArray<readonly [label: string, path: readonly string[]]> = [
  ["name", ["metadata", "dataset_detail", "name"]],
  ["version", ["metadata", "dataset_detail", "version"]],
  ["collection_date", ["metadata", "dataset_detail", "collection_date"]],
  ["valid_from", ["metadata", "dataset_detail", "valid_from"]],
  ["valid_to", ["metadata", "dataset_detail", "valid_to"]],
  ["collected_by", ["metadata", "dataset_detail", "collected_by"]],
  ["collection_method", ["metadata", "dataset_detail", "collection_method"]],
  ["data_source", ["metadata", "dataset_detail", "data_source"]],
  ["schema_version", ["metadata", "dataset_detail", "schema_version"]],
  ["status", ["status"]],
  ["confidence_level", ["confidence_level"]],
  ["derived_from_dataset_id", ["derived_from_dataset_id"]],
  ["project_group", ["project_group", "name"]],
  ["service", ["service", "name"]],
];

export interface FieldDiff {
  field: string;
  a: unknown;
  b: unknown;
  equal: boolean;
}

export interface EntityCount {
  entityType: string;
  a: number | null;
  b: number | null;
  /** b minus a, when both are known. */
  delta: number | null;
  equal: boolean;
}

export interface CompareSummary {
  tdeiDatasetId: string;
  dataType: string | undefined;
  name: unknown;
  version: unknown;
  status: unknown;
  viewerAccessAllowed: boolean | undefined;
}

export interface CompareResult {
  a: CompareSummary;
  b: CompareSummary;
  /** Every compared metadata field, equal or not. */
  metadata: FieldDiff[];
  differingFields: string[];
  boundingBox: { a: BoundingBox | null; b: BoundingBox | null; equal: boolean | null };
  lineage: { bDerivedFromA: boolean; aDerivedFromB: boolean; sameSource: boolean };
  /** Totals per entity type, or why none are available. */
  entityCounts:
    { available: true; source: string; rows: EntityCount[]; equal: boolean } | { available: false; reason: string };
  /** True only when every compared metadata field, the bounding box and (when available) the counts match. */
  matches: boolean;
  limits: string;
}

export const COMPARE_LIMITS =
  "Compares the dataset records (status, lineage, project group, service, metadata, bounding box of dataset_area) and, for OSW, the entity totals per type from the tag-quality metric. It cannot compare geometry or the tags of individual features, so equal totals do not prove identical data.";

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function toCount(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}

/** Totals per entity type from a tag-quality response (an array of rows, or one row). */
export function entityTotals(raw: unknown): Map<string, number> {
  const rows = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const totals = new Map<string, number>();
  for (const row of rows) {
    const record = asRecord(row);
    const type = record?.entity_type;
    const count = toCount(record?.total_entity_count ?? record?.totalEntityCount);
    if (typeof type === "string" && count !== null) totals.set(type, count);
  }
  return totals;
}

function summary(dataset: Json, id: string, dataType: string | undefined): CompareSummary {
  const viewer = pick(dataset, "project_group", "dataset_viewer_allowed");
  return {
    tdeiDatasetId: id,
    dataType,
    name: pick(dataset, "metadata", "dataset_detail", "name") ?? null,
    version: pick(dataset, "metadata", "dataset_detail", "version") ?? null,
    status: dataset.status ?? null,
    viewerAccessAllowed: typeof viewer === "boolean" ? viewer : undefined,
  };
}

export function compareDatasetRecords(input: {
  idA: string;
  idB: string;
  datasetA: Json;
  datasetB: Json;
  dataType?: string | undefined;
  countsA?: Map<string, number> | undefined;
  countsB?: Map<string, number> | undefined;
  countsUnavailable?: string | undefined;
}): CompareResult {
  const metadata: FieldDiff[] = COMPARED_FIELDS.map(([field, path]) => {
    const a = pick(input.datasetA, ...path) ?? null;
    const b = pick(input.datasetB, ...path) ?? null;
    return { field, a, b, equal: sameValue(a, b) };
  });
  const boxA = datasetBoundingBox(input.datasetA) ?? null;
  const boxB = datasetBoundingBox(input.datasetB) ?? null;
  const boundingBox = {
    a: boxA,
    b: boxB,
    equal: boxA && boxB ? sameValue(boxA, boxB) : boxA === boxB ? null : false,
  };
  const sourceA = input.datasetA.derived_from_dataset_id;
  const sourceB = input.datasetB.derived_from_dataset_id;
  const lineage = {
    bDerivedFromA: sourceB === input.idA,
    aDerivedFromB: sourceA === input.idB,
    sameSource: typeof sourceA === "string" && sourceA === sourceB,
  };

  let entityCounts: CompareResult["entityCounts"];
  if (input.countsA && input.countsB) {
    const types = [...new Set([...input.countsA.keys(), ...input.countsB.keys()])];
    const rows: EntityCount[] = types.map((entityType) => {
      const a = input.countsA?.get(entityType) ?? null;
      const b = input.countsB?.get(entityType) ?? null;
      return { entityType, a, b, delta: a !== null && b !== null ? b - a : null, equal: a === b };
    });
    entityCounts = {
      available: true,
      source: "POST /api/v1/osw/quality-metric/tag/{tdei_dataset_id} (total_entity_count per entity_type)",
      rows,
      equal: rows.every((row) => row.equal),
    };
  } else {
    entityCounts = {
      available: false,
      reason: input.countsUnavailable ?? "Entity totals are only available for OSW datasets.",
    };
  }

  const differingFields = metadata.filter((row) => !row.equal).map((row) => row.field);
  // A clone or version copy legitimately differs in identity fields; "matches" is about content fields only.
  const identity = new Set(["status", "derived_from_dataset_id"]);
  const contentDiffers = differingFields.some((field) => !identity.has(field));
  return {
    a: summary(input.datasetA, input.idA, input.dataType),
    b: summary(input.datasetB, input.idB, input.dataType),
    metadata,
    differingFields,
    boundingBox,
    lineage,
    entityCounts,
    matches: !contentDiffers && boundingBox.equal !== false && (!entityCounts.available || entityCounts.equal),
    limits: COMPARE_LIMITS,
  };
}
