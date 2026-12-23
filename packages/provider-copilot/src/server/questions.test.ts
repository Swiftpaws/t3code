import type { ElicitationContext, ElicitationSchema } from "@microsoft/copilot-sdk";
import type { ProviderUserInputAnswers } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

import { elicitationQuestions, userInputQuestion } from "./questions.ts";

const form = (
  properties: ElicitationSchema["properties"],
  required: ElicitationSchema["required"] = [],
  request: Partial<ElicitationContext> = {},
) =>
  elicitationQuestions({
    sessionId: "s",
    message: "Deploy where?",
    elicitationSource: "fx",
    requestedSchema: { type: "object", properties, required: [...required] },
    ...request,
  });

it("takes a typed answer to Copilot's question only where Copilot does", () => {
  const ask = (answer: string, allowFreeform?: boolean) =>
    userInputQuestion({
      question: "Pick",
      choices: ["Red", "Blue"],
      ...(allowFreeform === undefined ? {} : { allowFreeform }),
    }).reply({ answer });
  assert.deepEqual(ask("Red", false), { answer: "Red", wasFreeform: false });
  assert.deepEqual(ask("Green"), { answer: "Green", wasFreeform: true });
  // What is left declines the question.
  assert.isUndefined(ask("Green", false));
  assert.isUndefined(ask(" "));
});

it("returns each answer to a form as the type its field has", () => {
  const all = form(
    {
      env: { type: "string", enum: ["dev", "prod"] },
      count: { type: "integer" },
      dry: { type: "boolean" },
      hosts: { type: "array", minItems: 1, items: { type: "string", enum: ["a", "b"] } },
      region: { type: "string", oneOf: [{ const: "eu", title: "Europe" }] },
      region__other: { type: "string" },
      note: { type: "string" },
    },
    ["env"],
  )!;
  assert.deepEqual(
    all.questions.map(({ id }) => id),
    ["env", "count", "dry", "hosts", "region", "note"],
  );
  const answered = (answers: ProviderUserInputAnswers) => all.reply({ env: "dev", ...answers });
  assert.deepEqual(answered({ count: "3", dry: "false", hosts: ["b"], region: "eu" }), {
    action: "accept",
    content: { env: "dev", count: 3, dry: false, hosts: ["b"], region: "eu" },
  });
  // An answer that does not fit is left out, except a typed one with a field of its own.
  assert.deepEqual(answered({ count: "3.5", dry: "maybe", hosts: ["c"], region: "Mars" }), {
    action: "accept",
    content: { env: "dev", region__other: "Mars" },
  });
  assert.deepEqual(answered({ env: "staging" }), { action: "cancel" });
});

it("names who asks and why in a form's first question, and shows a link in full", () => {
  const texts = (shown: ReturnType<typeof form>) =>
    shown?.questions.map(({ question }) => question);
  assert.deepEqual(
    texts(
      form({ env: { type: "string", description: "Target" }, by: { type: "string", title: "By" } }),
    ),
    ["fx: Deploy where?\nTarget", "fx: Deploy where?"],
  );
  const link = (url: string) => form({}, [], { mode: "url", url });
  assert.deepEqual(texts(link("https://fx.test/pay")), ["fx: Deploy where?\nhttps://fx.test/pay"]);
  assert.deepEqual(link("https://fx.test/pay")?.reply({ link: "I opened the link" }), {
    action: "accept",
  });
  assert.deepEqual(link("https://fx.test/pay")?.reply({}), { action: "cancel" });
  assert.isUndefined(link("file:///etc/passwd"));
});
