export const tool = {
  name: "getUser",
  description: "get user",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "query" },
    },
  },
};
