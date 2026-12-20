declare const program: {
  option(flag: string, help: string): void;
};

program.option("--output", "Write output to a file");
program.option("--verbose", "Show extra detail");

export const usage = `Usage: tool [options]
  --output   Write output to a file
  --verbose  Show extra detail`;

throw new Error(
  "Config file not found because HOME is unset. Run with --config to choose another file",
);
