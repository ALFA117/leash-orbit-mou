/**
 * Records the simulateTransaction calls made while `fn` runs. @stellar/stellar-sdk
 * 17 talks to the RPC through the global fetch, so wrapping it captures the exact
 * transaction the @x402/stellar client simulates. A test can then check why the
 * client's own payload fails, not a payload this package built.
 *
 * (An HTTP proxy would not work: the client's AssembledTransaction refuses an
 * http:// RPC URL.) Requests are forwarded unchanged; nothing else is recorded.
 */
export async function recordSimulations<T>(fn: () => Promise<T>): Promise<{ simulated: string[]; result?: T; error?: unknown }> {
  const simulated: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (typeof init?.body === "string") {
      try {
        const body = JSON.parse(init.body) as { method?: string; params?: { transaction?: unknown } };
        if (body.method === "simulateTransaction" && typeof body.params?.transaction === "string") simulated.push(body.params.transaction);
      } catch {
        /* not JSON-RPC */
      }
    }
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    return { simulated, result: await fn() };
  } catch (error) {
    return { simulated, error };
  } finally {
    globalThis.fetch = realFetch;
  }
}
