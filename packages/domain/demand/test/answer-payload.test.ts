import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPayload } from "../src/answers.ts";
import { DemandPayloadError } from "../src/results.ts";

const requestId = "00000000-0000-4000-8000-000000000001";
const personId = "00000000-0000-4000-8000-000000000002";

function rejects(run: () => void, issue?: string): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof DemandPayloadError);
    if (issue) assert.ok(error.issues.includes(issue));
    return true;
  });
}

test("answerSeats accepts one web yes for the second person", () => {
  assert.doesNotThrow(() => checkPayload.answerSeats({
    request_id: requestId,
    answers: [{ person_id: personId, value: "yes" }],
    source: "web",
  }));
});

test("answerSeats rejects a repeated person, an empty list, source phoned, and an extra key", () => {
  rejects(() => checkPayload.answerSeats({
    request_id: requestId,
    answers: [
      { person_id: personId, value: "yes" },
      { person_id: personId, value: "no" },
    ],
    source: "web",
  }), "answers: each person is answered once per command");
  rejects(() => checkPayload.answerSeats({ request_id: requestId, answers: [], source: "web" }));
  rejects(() => checkPayload.answerSeats({
    request_id: requestId,
    answers: [{ person_id: personId, value: "yes" }],
    source: "phoned",
  }));
  rejects(() => checkPayload.answerSeats({
    request_id: requestId,
    answers: [{ person_id: personId, value: "yes" }],
    source: "web",
    extra: true,
  }));
});

test("phonedAnswer accepts no and rejects an extra key and value maybe", () => {
  assert.doesNotThrow(() => checkPayload.phonedAnswer({
    occurrence_id: requestId, person_id: personId, value: "no",
  }));
  rejects(() => checkPayload.phonedAnswer({
    occurrence_id: requestId, person_id: personId, value: "no", extra: true,
  }));
  rejects(() => checkPayload.phonedAnswer({
    occurrence_id: requestId, person_id: personId, value: "maybe",
  }));
});

test("editLegs accepts one required leg and rejects two declined or two withdrawn legs", () => {
  assert.doesNotThrow(() => checkPayload.editLegs({
    request_id: requestId, outbound: "required", return: "declined",
  }));
  assert.doesNotThrow(() => checkPayload.editLegs({
    request_id: requestId, outbound: "withdrawn", return: "required",
  }));
  rejects(() => checkPayload.editLegs({
    request_id: requestId, outbound: "declined", return: "declined",
  }), "legs: an edit keeps at least one required leg; cancel the request instead");
  rejects(() => checkPayload.editLegs({
    request_id: requestId, outbound: "withdrawn", return: "withdrawn",
  }), "legs: an edit keeps at least one required leg; cancel the request instead");
});
