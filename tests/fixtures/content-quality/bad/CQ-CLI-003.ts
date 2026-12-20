declare const program: {
  option(flag: string, help: string): void;
};

program.option("--output", "Write output to a file");
program.option("--verbose", "Show extra detail");

export const usage = `Usage: tool [options]
  --output   Write output to a file`;
