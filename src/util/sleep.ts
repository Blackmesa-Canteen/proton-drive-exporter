export type Sleep = (ms: number) => Promise<void>;

/** Resolves after `ms` milliseconds. Injected wherever pacing matters, so tests can stub it. */
export const sleep: Sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
