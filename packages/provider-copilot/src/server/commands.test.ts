import { assert, it } from "@effect/vitest";

import { skillCommandText, skillNames, slashCommand } from "./commands.ts";

it("reads a command only from the start of a message", () => {
  assert.deepEqual(slashCommand("/usage\n"), { name: "usage", input: undefined });
  assert.deepEqual(slashCommand(" /dotnet:csharp-expert tidy\nthis file "), {
    name: "dotnet:csharp-expert",
    input: "tidy\nthis file",
  });
  assert.isUndefined(slashCommand("use /usage please"));
  assert.isUndefined(slashCommand("/etc/hosts is a file"));
});

it("turns a picked skill into the command Copilot runs, and nothing else", () => {
  const names = skillNames([
    { name: "grilling", kind: "skill" },
    { name: "dotnet:csharp-expert", kind: "skill" },
    // Copilot would run its own command under these names.
    { name: "review", kind: "builtin" },
    { name: "Review", kind: "skill" },
    { name: "exit", kind: "builtin", aliases: ["quit"] },
    { name: "quit", kind: "skill" },
  ]);
  const command = (text: string, inlineContextLength?: number) =>
    skillCommandText(text, (name) => names.has(name), inlineContextLength);
  assert.strictEqual(command("$grilling this plan"), "/grilling this plan");
  assert.strictEqual(command("$dotnet:csharp-expert"), "/dotnet:csharp-expert");
  const context = "So far: hello.\n\n";
  assert.strictEqual(command(`${context}$grilling it`, context.length), "/grilling it");
  for (const text of [
    "$quit",
    "$Review it",
    "$100 is too much",
    "try $grilling",
    "$grilling, please",
  ]) {
    assert.strictEqual(command(text), text);
    assert.strictEqual(command(context + text, context.length), context + text);
  }
});
