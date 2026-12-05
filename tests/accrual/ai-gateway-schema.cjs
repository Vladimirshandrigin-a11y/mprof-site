const fields = [
  ["expensePriorities", 5],
  ["productPriorities", 15],
];

function jsonType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

// Reports only the first failure. Never include a model-supplied key or value.
function diagnosePriorityResponse(content, finish, inputIds) {
  if (finish !== "stop") {
    return { path: "$.choices[0].finish_reason", expected: "stop", actual: jsonType(finish), reason: "unexpected_finish" };
  }
  if (typeof content !== "string") {
    return { path: "$.choices[0].message.content", expected: "JSON string", actual: jsonType(content), reason: "invalid_content_type" };
  }

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { path: "$.choices[0].message.content", expected: "unwrapped JSON", actual: "string", reason: "invalid_json" };
  }

  if (jsonType(parsed) !== "object") {
    return { path: "$", expected: "object", actual: jsonType(parsed), reason: "wrong_type" };
  }
  for (const [field, limit] of fields) {
    const fieldPath = "$." + field;
    if (!Object.hasOwn(parsed, field)) {
      return { path: fieldPath, expected: "array", actual: "missing", reason: "required" };
    }
    const items = parsed[field];
    if (!Array.isArray(items)) {
      return { path: fieldPath, expected: "array", actual: jsonType(items), reason: "wrong_type" };
    }

    // The seeded QA scenarios contain candidates in both arrays.
    if (items.length === 0 || items.length > limit) {
      return { path: fieldPath, expected: "1–" + limit + " items in this fixture", actual: "array", reason: items.length === 0 ? "fixture_empty" : "too_many_items" };
    }

    for (const [index, item] of items.entries()) {
      if (typeof item !== "string" || !inputIds[field].includes(item)) {
        return {
          path: fieldPath + "[" + index + "]",
          expected: "string matching a fixture input identifier",
          actual: jsonType(item),
          reason: typeof item === "string" ? "unknown_identifier" : "wrong_type",
        };
      }
    }
  }

  if (Object.keys(parsed).length !== fields.length) {
    return { path: "$", expected: "expensePriorities and productPriorities only", actual: "object", reason: "extra_field" };
  }
  return null;
}

module.exports = { diagnosePriorityResponse };
