import { describe, expect, test } from "bun:test"
import { trailingCommand } from "../src/plugin.js"

const COMMANDS = ["osaurus-model-discovery", "osaurus-model-info"]

describe("trailingCommand", () => {
  test("finds a command at the end of an Xcode-style prompt", () => {
    expect(trailingCommand("<context>file.swift</context>\n\n/osaurus-model-discovery", COMMANDS)).toBe(
      "osaurus-model-discovery",
    )
  })

  test("ignores trailing whitespace", () => {
    expect(trailingCommand("hello /osaurus-model-info  \n", COMMANDS)).toBe("osaurus-model-info")
  })

  test("leaves a prompt that already starts with the command alone", () => {
    expect(trailingCommand("/osaurus-model-discovery", COMMANDS)).toBeUndefined()
  })

  test("requires the slash to start a word", () => {
    expect(trailingCommand("see dir/osaurus-model-info", COMMANDS)).toBeUndefined()
  })

  test("ignores unrelated text", () => {
    expect(trailingCommand("scan for models", COMMANDS)).toBeUndefined()
  })
})
