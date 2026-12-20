export function invalid(): never {
  throw new Error("Invalid configuration value");
}

export function missing(): never {
  throw new Error(
    "Config file not found because HOME is unset. Run with --config to choose another file",
  );
}
