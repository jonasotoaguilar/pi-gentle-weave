/** Errors raised for naming input that cannot be used safely. */
export class NamingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NamingError";
  }
}
