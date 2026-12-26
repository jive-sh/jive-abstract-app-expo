import { afterAll, expect, test } from "bun:test";
import { Option } from "effect";
import { environmentVariable } from "./environment";
import { replaceVariable } from "./test-support.test";

afterAll(replaceVariable({ name: "JIVE_APP_EXPO_TEST_VARIABLE", value: "token" }));

test("reads a variable as it is now, and an empty one as not set", () => {
  expect(environmentVariable("JIVE_APP_EXPO_TEST_VARIABLE")).toEqual(Option.some("token"));
  process.env["JIVE_APP_EXPO_TEST_VARIABLE"] = "";
  expect(environmentVariable("JIVE_APP_EXPO_TEST_VARIABLE")).toEqual(Option.none());
  delete process.env["JIVE_APP_EXPO_TEST_VARIABLE"];
  expect(environmentVariable("JIVE_APP_EXPO_TEST_VARIABLE")).toEqual(Option.none());
});
