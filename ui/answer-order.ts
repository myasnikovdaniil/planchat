// Answers to repeated requests for the same thing can arrive out of order. One that is older than
// an answer already applied is stale; every newer one is applied, so a burst of requests never
// starves the page the way "only the last request counts" would.

export interface AnswerOrder {
  /** Number the next request. */
  next(): number;
  /** True for the answer to request `n` when it is newer than every answer taken so far; it is then taken. */
  take(n: number): boolean;
}

export function answerOrder(): AnswerOrder {
  let sent = 0;
  let taken = 0;
  return {
    next: () => ++sent,
    take: (n) => {
      if (n <= taken) return false;
      taken = n;
      return true;
    },
  };
}
