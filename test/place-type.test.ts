import { strict as assert } from "node:assert";
import test from "node:test";

import { stripPlaceType, stripPlaceTypeArgs } from "../src/intents/place-type.js";

test("stripPlaceType", () => {
  const cases: Array<[string, string]> = [
    ["Richland city", "Richland"],
    ["City of Seattle", "Seattle"],
    ["King County", "King"],
    ["Richland city, WA", "Richland"],
    ["Richland, WA", "Richland"],
    ["Richland city, Washington", "Richland"],
    ["Portland, ME", "Portland"],
    ["Paris, France", "Paris, France"],
    ["Richland City Light", "Richland City Light"],
    ["Seattle City Light", "Seattle City Light"],
    ["Cityview", "Cityview"],
    ["City", "City"],
    ["{{place}} city", "{{place}} city"],
  ];
  for (const [input, expected] of cases) assert.equal(stripPlaceType(input), expected, input);
});

test("stripPlaceTypeArgs cleans place, city and county only", () => {
  assert.deepEqual(
    stripPlaceTypeArgs({ place: "Richland city", city: "City of Seattle", county: "King County", region: "WA city" }),
    {
      place: "Richland",
      city: "Seattle",
      county: "King",
      region: "WA city",
    },
  );
});
