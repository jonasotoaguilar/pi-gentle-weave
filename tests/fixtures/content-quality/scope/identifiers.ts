// biome-ignore-all lint/correctness/noUnusedVariables: scope fixture identifiers are intentionally unused
declare const userName: string;

const route = "src/deep/file.ts";
const pattern = /user_id_\d+/;
const query = "SELECT user_id FROM users WHERE id = 1";
const url = "https://example.com/users/user_id";
const greeting = `Hello ${userName}, welcome`;
export const view = { label: `Hello ${userName}, welcome back` };
