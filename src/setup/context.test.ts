import { describe, expect, test } from "bun:test";
import { answerIsYes } from "./context";

describe("answerIsYes", () => {
	test("an empty line takes the prompt's default", () => {
		for (const line of ["", "  ", "\n"]) {
			expect(answerIsYes(line, true)).toBe(true);
			expect(answerIsYes(line, false)).toBe(false);
		}
	});

	test("y and yes are yes and anything else is no, whatever the default", () => {
		for (const defaultYes of [true, false]) {
			for (const line of ["y", "Y", " yes ", "YES"]) expect(answerIsYes(line, defaultYes)).toBe(true);
			for (const line of ["n", "no", "N", "yep", "q"]) expect(answerIsYes(line, defaultYes)).toBe(false);
		}
	});
});
