export async function historyOrdinaryControl([sessionId, expression, retryable]) {
  let last;
  await globalThis.h.until(async () => {
    last = await globalThis.h.attempt(
      'Runtime.evaluate',
      { expression, returnByValue: true },
      sessionId
    );
    return !retryable.includes(last.error);
  }, 8000);
  return last?.result && !last.result.exceptionDetails ? last.result.result?.value : last;
}
