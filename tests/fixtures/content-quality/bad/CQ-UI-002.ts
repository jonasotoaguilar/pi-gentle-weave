declare const err: Error;
declare const name: string;

export const view = {
  label: `Failed to save: ${err.message}`,
  hint: `Hello ${name}, welcome back`,
};
