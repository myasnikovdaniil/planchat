import { expect, test } from "bun:test";
import { answerOrder } from "../ui/answer-order.ts";

test("an answer older than one already taken is dropped; newer ones are all taken", () => {
  const o = answerOrder();
  const [a, b, c] = [o.next(), o.next(), o.next()];
  expect(o.take(b)).toBe(true);
  expect(o.take(a)).toBe(false); // sent before b, arrived after it
  expect(o.take(b)).toBe(false); // the same answer twice
  expect(o.take(c)).toBe(true);
});

test("answers that arrive in order are all taken, however many requests are in flight", () => {
  const o = answerOrder();
  const sent = Array.from({ length: 5 }, () => o.next());
  expect(sent.map((n) => o.take(n))).toEqual([true, true, true, true, true]);
});
