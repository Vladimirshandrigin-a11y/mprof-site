import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnosePriorityResponse } from "./ai-gateway-schema.cjs";

const valid = { expensePriorities: ["логистика"], productPriorities: ["Psynthetic_1"] };
const allowed = { expensePriorities: ["логистика"], productPriorities: ["Psynthetic_1"] };
const diagnose = (content, finish = "stop") => diagnosePriorityResponse(content, finish, allowed);

test("accepts the exact response used by the seeded live QA contract", () => {
  assert.equal(diagnose(JSON.stringify(valid)), null);
});

test("enforces the expense array boundaries for a nonempty QA fixture", () => {
  const candidates = ["логистика", "хранение", "реклама", "налог", "себестоимость", "прочее"];
  const validate = (numberOfItems) => diagnosePriorityResponse(
    JSON.stringify({ ...valid, expensePriorities: candidates.slice(0, numberOfItems) }),
    "stop",
    { ...allowed, expensePriorities: candidates },
  );
  assert.equal(validate(1), null);
  assert.equal(validate(5), null);
  assert.deepEqual(validate(0), {
    path: "$.expensePriorities", expected: "1–5 items in this fixture", actual: "array", reason: "fixture_empty",
  });
  assert.deepEqual(validate(6), {
    path: "$.expensePriorities", expected: "1–5 items in this fixture", actual: "array", reason: "too_many_items",
  });
});

test("identifies each different rejection without echoing model-controlled data", () => {
  const marker = "RAW_DO_NOT_LOG";
  const cases = [
    [JSON.stringify(valid), "length", "$.choices[0].finish_reason", "unexpected_finish", "string"],
    [null, "stop", "$.choices[0].message.content", "invalid_content_type", "null"],
    ["```json\n" + JSON.stringify(valid) + "\n```", "stop", "$.choices[0].message.content", "invalid_json", "string"],
    ["{" + marker, "stop", "$.choices[0].message.content", "invalid_json", "string"],
    ["[]", "stop", "$", "wrong_type", "array"],
    [JSON.stringify({ expensePriorities: valid.expensePriorities }), "stop", "$.productPriorities", "required", "missing"],
    [JSON.stringify({ ...valid, productPriorities: { items: valid.productPriorities } }), "stop", "$.productPriorities", "wrong_type", "object"],
    [JSON.stringify({ ...valid, productPriorities: [42] }), "stop", "$.productPriorities[0]", "wrong_type", "number"],
    [JSON.stringify({ ...valid, productPriorities: [marker] }), "stop", "$.productPriorities[0]", "unknown_identifier", "string"],
    [JSON.stringify({ ...valid, [marker]: marker }), "stop", "$", "extra_field", "object"],
  ];

  for (const [content, finish, path, reason, actual] of cases) {
    const issue = diagnose(content, finish);
    assert.deepEqual({ path: issue?.path, reason: issue?.reason, actual: issue?.actual }, { path, reason, actual });
    assert.ok(issue.expected);
    assert.ok(!JSON.stringify(issue).includes(marker));
  }
});
